import { same_window } from "@fracto/sdk/terrain/Dependencies.js";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
  check_mesh_record,
  compatible_meshes,
  MESH_BATCH_BYTES,
  MESH_BATCH_FILES,
  OPERATOR_REPLICATION_FILES,
  OPERATOR_RECEIVE_FILES,
  mesh_sync_error as fail,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import {
  mesh_validation_receipt,
  matches_peer_validation,
} from "@fracto/sdk/terrain/PeerValidation.js";
import { validate_mesh_envelope } from "@fracto/sdk/terrain/Validation.js";
import { publish, digest } from "./Publication.js";
import { operatorPage } from "./OperatorLevels.js";
import { receiveFlight } from "./ReplicaReceive.js";
import { ReplicationQueue } from "./ReplicationQueue.js";

import { CHECK_SIZE } from "./Reconciliation.js";
function check(records, probe, version, store) {
  const limit =
    store.v3 && store.operator ? OPERATOR_REPLICATION_FILES : MESH_BATCH_FILES;
  if (
    !Array.isArray(records) ||
    !records.length ||
    records.length > (probe ? CHECK_SIZE : limit)
  )
    throw fail("mesh_transfer_limit", 413);
  const codes = new Set();
  let bytes = 0;
  for (const r of records) {
    check_mesh_record(r, version);
    if (
      typeof r.short_code !== "string" ||
      typeof r.sha256 !== "string" ||
      r.status !== "ready" ||
      codes.has(r.short_code)
    )
      throw fail("invalid_mesh_request", 400);
    codes.add(r.short_code);
    bytes += r.bytes;
  }
  if (!probe && bytes > MESH_BATCH_BYTES)
    throw fail("mesh_transfer_limit", 413);
}

export class MeshReplication {
  constructor(sync, peers, production, now, defaults, flight) {
    this.flight = flight;
    this.sync = sync;
    this.store = sync.store;
    this.production = production;
    this.yieldToDelivery = new Set();
    this.queue = new ReplicationQueue(sync.store, peers, now, defaults, flight);
    if (flight && !sync.store.operator)
      sync.store.once("operator", () =>
        this.queue.settings.apply(flight.peer, flight.settings),
      );
  }
  claim({ peer, reconcile }) {
    this.queue.check(peer);
    if (this.store.sync_owner) return { records: [] };
    const identity = this.sync.identity();
    if (this.flight) {
      if (this.store.operator && this.store.v3) {
        // The outbox already proves local publication. It outlives assignments.
        this.flight.check({ flight: this.flight.binding }, [], true);
      } else if (
        this.store.operator
          ? !this.store.levelPolicy.levels.length
          : this.flight.settings.direction !== "send" ||
            !this.store.levelPolicy.permits(3)
      )
        return { records: [] };
      identity.flight = this.flight.binding;
    }
    // Slow polls and failed checks must always leave a turn for deliveries.
    const audit =
      !this.yieldToDelivery.delete(peer) &&
      reconcile &&
      this.queue.reconciliation.next(peer);
    if (audit) {
      this.yieldToDelivery.add(peer);
      this.flight?.check(identity, audit.records, true);
      return { records: [], audit, identity };
    }
    const batch = this.queue.claim(peer);
    const production = this.production;
    const cached = this.store.recentMeshes;
    const warm = cached && batch.records.some(r => cached.get(r.short_code, r.sha256));
    if (batch.more && !warm && production?.active && !production.active.paused) {
      const metrics = this.store.productionMetrics;
      const interval = metrics?.catchupInterval?.(batch.records.length);
      if (interval) {
        batch.pace_ms = interval;
        metrics
          .stream(production.active.level, "replica")
          .record("catchup_interval_ms", interval);
      }
    }
    this.flight?.check(identity, batch.records, true);
    return { ...batch, identity, ...(this.store.operator && this.store.v3 &&
      { binaryAvailable: true, lanes: batch.parallel }) };
  }
  async read({ peer, lease, records, binary }) {
    check(records, false, this.sync.protocol_version, this.store);
    this.flight?.check({ flight: this.flight.binding }, records, true);
    const fast = this.store.v3 && this.store.operator;
    const metrics = fast ? this.store.productionMetrics?.stream(records[0].short_code.length, "replica") : null;
    const started = performance.now();
    const files = [];
    const read = async record => {
      const code = record.short_code;
      const current = () => this.queue.owns(peer, lease, record) &&
        same_window(record, this.store.inventory.get(code));
      if (!current()) {
        if (fast) return;
        throw fail("mesh_snapshot_changed");
      }
      if (!this.store.is_validated(code, record.sha256)) return;
      let bytes = fast && this.store.recentMeshes?.get(code, record.sha256);
      if (bytes) metrics?.count("replica_hot");
      else {
        if (metrics) metrics.count("replica_disk");
        try {
          bytes = await this.sync.read_bytes(await this.sync.filename(code));
        } catch { return; }
        if (digest(bytes) !== record.sha256 || !current() ||
            !this.store.is_validated(code, record.sha256)) return;
      }
      if (bytes.length !== record.bytes) return;
      return {
        record,
        data: fast && binary === true ? bytes : bytes.toString("base64"),
        validation: mesh_validation_receipt(code, record, this.sync.identity()),
      };
    };
    // Bound concurrent fallback opens even for a full backlog lease.
    const width = fast ? 8 : 1;
    for (let i = 0; i < records.length; i += width)
      files.push(...(await Promise.all(records.slice(i, i + width).map(read))).filter(Boolean));
    if (metrics) {
      metrics.record("replica_read_ms", performance.now() - started);
      if (binary === true) metrics.count("replica_binary", 0, files.length);
    }
    return { files };
  }
  busy(code, ownIntent = false) {
    const job = this.production?.active;
    return (
      this.store.sync_owner ||
      (!ownIntent && this.store.journal.pending.has(code)) ||
      (job
        ? this.store.journal.db
            .prepare(
              "SELECT 1 FROM production_tiles WHERE job=? AND code=? AND state IN ('pending','leased')",
            )
            .get(job.id, code)
        : this.sync.has_active_jobs())
    );
  }
  async inspect(record, probe = false) {
    const code = record.short_code;
    if (this.busy(code)) return "retry";
    const current = this.store.inventory.get(code);
    // Offers carry no numerical data. Verify the window on receipt.
    if (
      !current &&
      this.store.window_index?.indexed?.(code) &&
      this.store.window_index.has(code)
    )
      return "missing";
    this.store.assert_window(code, record);
    if (
      !current ||
      (this.store.v3 &&
        current.status === "stale" &&
        current.namespace === this.store.inventory.namespace)
    )
      return "missing";
    if (
      current.status !== "ready" ||
      !same_window(current, record) ||
      current.sha256 !== record.sha256 ||
      current.compressed_bytes !== record.bytes
    )
      return "conflict";
    // A crash after replacement can leave the bytes without a receipt.
    // Request a fresh authenticated payload before restoring that receipt.
    if (!this.store.is_validated(code, record.sha256)) return "missing";
    try {
      const name = await this.sync.filename(code);
      if (probe) {
        return this.store.enqueue(async () => {
          if (this.busy(code) || !this.store.is_validated(code, record.sha256))
            return "retry";
          const change = await this.store.observation_event(code, false, false);
          if (change && change.record === null) return "missing";
          if (change && change.record?.sha256 !== record.sha256)
            return "conflict";
          return "duplicate";
        });
      }
      const bytes = await this.sync.read_bytes(name);
      return bytes.length === record.bytes &&
        digest(bytes) === record.sha256 &&
        this.store.is_validated(code, record.sha256)
        ? "duplicate"
        : "conflict";
    } catch (error) {
      if (error.code === "ENOENT") return "missing";
      throw error;
    }
  }
  async prepareFile({ record, data, validation }, flightPeer = false) {
    const code = record.short_code;
    if (
      (!Buffer.isBuffer(data) && (typeof data !== "string" ||
        data.length !== Math.ceil(record.bytes / 3) * 4)) ||
      ((this.flight || !this.store.inventory.windowed) &&
        !matches_peer_validation(
          validation,
          code,
          record,
          this.sync.identity(),
        ))
    )
      throw fail("invalid_mesh_file", 422);
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "base64");
    if (
      bytes.length !== record.bytes ||
      (!Buffer.isBuffer(data) && bytes.toString("base64") !== data) ||
      (!this.store.inventory.windowed && digest(bytes) !== record.sha256)
    )
      throw fail("mesh_checksum_mismatch", 422);
    let metadata;
    if (this.store.inventory.windowed)
      ({ metadata } = await this.sync.validate(
        code,
        bytes,
        record,
        validation,
        flightPeer,
      ));
    else
      validate_mesh_envelope(bytes, code, this.store.journal.source_identity);
    return { record, code, bytes, metadata };
  }
  async storeFile(file) {
    const prepared = await this.prepareFile(file);
    return this.store.enqueue(() => this.storePrepared(prepared));
  }
  async storePrepared({ record, code, bytes, metadata }) {
    // No network I/O or catalog scan under the owner's lock. Recheck at
    // publication because generation may have won the race since the offer.
    const status = await this.inspect(record);
    if (status !== "missing") return status;
    this.store.replicaCode = code;
    try {
      // Under the owner queue, reconcile a missing path or interrupted
      // receipt only for the expected checksum. Never replace other bytes.
      const existing = this.store.inventory.get(code);
      if (
        this.store.v3 &&
        existing?.status === "stale" &&
        existing.namespace === this.store.inventory.namespace
      ) {
        await publish(
          this.sync,
          code,
          bytes,
          existing.sha256,
          () => {
            if (this.busy(code)) throw fail("mesh_jobs_active");
          },
          true,
          metadata,
        );
        return "stored";
      }
      if (this.busy(code) || (existing && existing.sha256 !== record.sha256))
        return "retry";
      try {
        await this.sync.filename(code);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      const change = await this.store.observation_event(code, false, true);
      if (this.busy(code)) return "retry";
      if (
        change?.record &&
        (change.record.sha256 !== record.sha256 ||
          change.record.status !== "ready")
      )
        return "conflict";
      if (change) await this.store.journal.append(change);
      if (this.store.inventory.has(code)) {
        if (metadata) await this.store.pin_sources(metadata);
        await this.store.confirm_validation_file(code, record.sha256);
        return "duplicate";
      }
      await publish(
        this.sync,
        code,
        bytes,
        undefined,
        () => {
          if (this.busy(code)) throw fail("mesh_jobs_active");
        },
        true,
        metadata ?? record,
      );
      return "stored";
    } catch (e) {
      if (e.message === "unindexed mesh exists") return "conflict";
      throw e;
    } finally {
      delete this.store.replicaCode;
    }
  }
  async receive({ identity, records, files }, write, probe = false) {
    compatible_meshes(this.sync.identity(), identity);
    if (write) {
      const max = this.flight && this.store.v3 && this.store.operator
        ? OPERATOR_RECEIVE_FILES : MESH_BATCH_FILES;
      if (!Array.isArray(files) || files.length > max)
        throw fail("invalid_mesh_request", 400);
      records = files.map((f) => f?.record);
    }
    check(records, probe, this.sync.protocol_version, this.store);
    const operator = this.flight && this.store.v3 && this.store.operator;
    // Authenticate the whole envelope before opening any levels. Membership
    // in each numerical window is checked separately, including at commit.
    this.flight?.check(identity, operator ? [] : records, false);
    const unavailable = new Map();
    if (operator) {
      for (const level of new Set(records.map(r => r.short_code.length))) {
        if (this.store.fresh.counts[level]) continue;
        if (level < 3) {
          unavailable.set(level, "mesh_replica_coverage");
          continue;
        }
        try {
          await operatorPage(this.production, {
            run: this.store.fresh.run, level, local: true,
          });
        } catch (error) {
          // Another lane may have opened it while this request was queued.
          if (!this.store.fresh.counts[level])
            unavailable.set(level, error.code === "ENOSPC" || error.code === "SQLITE_FULL"
              ? "mesh_sync_storage_failed" : "mesh_replica_index");
        }
      }
    }
    if (write && this.flight && this.store.v3)
      return receiveFlight(this, identity, files);
    const results = [];
    for (const [i, r] of records.entries()) {
      let status, issue;
      try {
        if (operator) {
          if (unavailable.has(r.short_code.length))
            throw fail(unavailable.get(r.short_code.length), 409);
          this.flight.check(identity, [r], false);
        }
        status = write
          ? await this.storeFile(files[i])
          : await this.inspect(r, probe);
      } catch (e) {
        // A bad member of a group must not discard successful receipts.
        if (
          records.length === 1 &&
          (e.status === 422 ||
            e.code === "invalid_mesh_file" ||
            e.code === "mesh_source_mismatch")
        )
          throw e;
        status = "retry";
        if (operator) issue = e.code;
      }
      if (operator && status === "retry") issue ??= "mesh_jobs_active";
      results.push({ code: r.short_code, sha256: r.sha256, status, ...(issue && { issue }) });
      await yieldTurn();
    }
    return { results, ...(!write && !probe && this.store.v3 && this.store.operator &&
      {binary: true, receiveLimit: OPERATOR_RECEIVE_FILES}) };
  }
}
