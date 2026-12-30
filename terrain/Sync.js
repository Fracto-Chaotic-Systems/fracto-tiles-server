import { REPLICA_TYPE, encodeReplica, decodeReplica } from "@fracto/sdk/terrain/ReplicaFrames.js";
import { window_fields } from "@fracto/sdk/terrain/Dependencies.js";
import {
  WINDOW_SYNC_VERSION,
  WINDOW_SYNC_VERSION_V3,
  check_mesh_record,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import express from "express";
import {
  trace_methods,
  trace_activity,
} from "@fracto/sdk/utils/TelemetryContext.js";
import { flightReplication } from "./FlightReplication.js";
import { MeshReplication } from "./Replication.js";
import {
  replication_peers,
  replication_candidates,
} from "@fracto/sdk/utils/SyncPeers.js";
import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  mesh_relative_path,
  assert_mesh_capacity,
} from "@fracto/sdk/terrain/Paths.js";
import { decode_terrain_mesh } from "@fracto/sdk/terrain/Cache.js";
import { durable_replace } from "@fracto/sdk/terrain/DurableFile.js";
import { TERRAIN_MESH_PROFILE } from "@fracto/sdk/terrain/Profile.js";
import {
  validate_mesh_envelope,
  accept_peer_mesh,
  validate_window_mesh,
} from "@fracto/sdk/terrain/Validation.js";
import {
  MESH_PEER_VALIDATION,
  WINDOW_PEER_VALIDATION,
  WINDOW_PEER_VALIDATION_V3,
  mesh_validation_receipt,
  matches_peer_validation,
} from "@fracto/sdk/terrain/PeerValidation.js";
import {
  prepare_sharing_record,
  preserve_original,
  verify_sharing_mesh,
} from "./SharingValidation.js";
import { paged_mesh_router } from "./PagedSync.js";
import { receive_meshes } from "./Receive.js";

export const MAX_MESH_BYTES = 16 * 1024 * 1024;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = (code, status = 409) =>
  Object.assign(new Error(code), { code, status });
const safe = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    res
      .status(error.status || 503)
      .json({ error: error.status ? error.code : "mesh_sync_storage_failed" });
  }
};

/** Owned by the tiles service, so every received mesh updates its live inventory. */
export class MeshFileSync {
  constructor({
    inventory_store,
    has_active_jobs = () => false,
    capacity = assert_mesh_capacity,
    ttl_ms = 300000,
    read_tile,
    read_tile_bytes,
    protocol_version = 3,
    publish_file = durable_replace,
  }) {
    Object.assign(this, {
      store: inventory_store,
      has_active_jobs,
      capacity,
      ttl_ms,
      read_tile,
      read_tile_bytes,
      protocol_version,
      publish_file,
    });
    if (inventory_store.inventory?.windowed)
      this.protocol_version = inventory_store.v3
        ? WINDOW_SYNC_VERSION_V3
        : WINDOW_SYNC_VERSION;
    this.sessions = new Map();
    trace_methods(this, {
      validate: "mesh.validate",
      read: "mesh.share",
      write: "mesh.receive",
    });
  }
  touch(id, session) {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      if (session.status === "checking") {
        session.abandoned = true;
        return;
      }
      if (session.busy) return this.touch(id, session);
      this.close(id);
    }, this.ttl_ms);
    session.timer.unref?.();
  }
  start() {
    if (
      this.store.sync_owner ||
      this.has_active_jobs() ||
      this.store.journal.pending.size
    )
      throw fail("mesh_jobs_active");
    const id = randomUUID(),
      session = {
        busy: true,
        status: "checking",
        files_checked: 0,
        stage: "scanning",
      };
    this.store.sync_owner = id;
    this.sessions.set(id, session);
    this.touch(id, session);
    session.completion = (async () => {
      try {
        session.catalog = await this.catalog({
          on_progress: (progress) => {
            if (session.abandoned) throw fail("mesh_session_expired", 404);
            Object.assign(session, progress);
          },
        });
        session.status = "ready";
      } catch (error) {
        session.status = "failed";
        session.error = error.status ? error.code : "mesh_sync_storage_failed";
      } finally {
        session.busy = false;
        if (session.abandoned) this.close(id);
        else this.touch(id, session);
      }
    })();
    return { id, status: "checking", files_checked: 0 };
  }
  async open() {
    const { id } = this.start();
    const session = this.sessions.get(id);
    // Legacy callers are actively waiting for acquisition; idle expiry begins
    // once that request can receive its catalog.
    clearTimeout(session.timer);
    await session.completion;
    if (session.error) {
      this.close(id);
      throw fail(session.error, 503);
    }
    if (session.abandoned) throw fail("mesh_session_expired", 404);
    return { id, catalog: session.catalog };
  }
  status(id) {
    const session = this.sessions.get(id);
    if (!session || session.abandoned) throw fail("mesh_session_expired", 404);
    this.touch(id, session);
    return {
      id,
      status: session.status,
      files_checked: session.files_checked,
      stage: session.stage,
      files_total: session.files_total,
      trusted: session.trusted || 0,
      verified: session.verified || 0,
      ...(session.status === "ready" ? { catalog: session.catalog } : {}),
      ...(session.status === "failed" ? { error: session.error } : {}),
    };
  }
  close(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.busy) {
      session.abandoned = true;
      return;
    }
    clearTimeout(session.timer);
    this.sessions.delete(id);
    if (this.store.sync_owner === id) this.store.sync_owner = null;
  }
  async with_session(id, operation) {
    const session = this.sessions.get(id);
    if (!session || this.store.sync_owner !== id)
      throw fail("mesh_session_expired", 404);
    if (session.busy) throw fail("mesh_session_busy");
    session.busy = true;
    try {
      return await operation();
    } finally {
      session.busy = false;
      if (session.abandoned) this.close(id);
      else if (this.sessions.has(id)) this.touch(id, session);
    }
  }
  async catalog(options = {}) {
    await this.store.reconcile({
      ...options,
      on_progress: (progress) =>
        options.on_progress?.({ ...progress, stage: "scanning" }),
    });
    const validation = { recovered: 0, rejected: 0, trusted: 0, verified: 0 };
    const candidates = this.store.inventory.snapshot().records;
    if (candidates.length > 500000) throw fail("mesh_catalog_limit", 413);
    let files_checked = 0;
    const notify = () =>
      options.on_progress?.({
        stage: "validating",
        files_checked,
        files_total: candidates.length,
        trusted: validation.trusted,
        verified: validation.verified,
      });
    notify();
    for (const { short_code } of candidates) {
      const result = await prepare_sharing_record(this, short_code);
      validation.recovered += Number(Boolean(result.recovered));
      validation.rejected += Number(Boolean(result.rejected));
      validation.trusted += Number(Boolean(result.trusted));
      validation.verified += Number(Boolean(result.verified));
      files_checked++;
      notify();
    }
    const records = this.store.inventory
      .snapshot()
      .records.map(({ short_code }) => {
        const record = this.store.inventory.get(short_code);
        return {
          short_code,
          sha256: record.sha256,
          bytes: record.compressed_bytes,
          status: record.status,
          ...window_fields(record, this.store.inventory.profile),
        };
      })
      .sort((a, b) => a.short_code.localeCompare(b.short_code));
    if (records.length > 500000) throw fail("mesh_catalog_limit", 413);
    const catalog = {
      ...this.identity(),
      version: this.store.inventory.windowed ? this.protocol_version : 2,
      validation,
      records,
    };
    if (Buffer.byteLength(JSON.stringify(catalog)) > 64 * 1024 * 1024)
      throw fail("mesh_catalog_limit", 413);
    if (validation.verified)
      await this.store.enqueue(() => this.store.journal.checkpoint());
    return catalog;
  }
  identity() {
    return {
      version: this.protocol_version,
      namespace: this.store.inventory.namespace,
      source_generation: this.store.journal.source_identity?.source_generation,
      profile: this.store.inventory.profile ?? TERRAIN_MESH_PROFILE,
      ...(this.protocol_version >= 3
        ? {
            catalog_modes: ["metadata-v1"],
            transfer_modes: [
              "batch-v1",
              this.store.v3
                ? WINDOW_PEER_VALIDATION_V3
                : this.protocol_version === WINDOW_SYNC_VERSION
                  ? WINDOW_PEER_VALIDATION
                  : MESH_PEER_VALIDATION,
              "group-commit-v1",
            ],
          }
        : {}),
    };
  }
  async filename(code, create = false) {
    return (await this.destination(code, create)).filename;
  }
  async destination(code, create = false, directories) {
    let relative;
    try {
      relative = mesh_relative_path(code, this.store.layout);
    } catch {
      throw fail("invalid_mesh_code", 400);
    }
    const root = path.resolve(this.store.root);
    // Share only concurrent checks from this group, never across requests.
    const ensure = async (dir, make) => {
      if (make)
        await fs.mkdir(dir).catch((e) => {
          if (e.code !== "EEXIST") throw e;
        });
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw fail("unsafe_mesh_path");
    };
    let directory = root;
    for (const part of ["", ...relative.split("/").slice(0, -1)]) {
      if (part) directory = path.join(directory, part);
      let check = directories?.get(directory);
      if (!check) {
        check = ensure(directory, !!part && create);
        directories?.set(directory, check);
      }
      await check;
    }
    const filename = path.join(root, relative);
    try {
      const stat = await fs.lstat(filename);
      if (!stat.isFile() || stat.isSymbolicLink())
        throw fail("unsafe_mesh_path");
      return { filename, exists: true };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return { filename, exists: false };
    }
  }
  async read_bytes(filename) {
    const handle = await fs.open(
      filename,
      constants.O_RDONLY | (constants.O_NOFOLLOW || 0),
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_MESH_BYTES)
        throw fail("mesh_file_limit", 413);
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }
  async validate(code, data, expected, validation, flightPeer = false) {
    if (data.length > MAX_MESH_BYTES) throw fail("mesh_file_limit", 413);
    if (sha(data) !== expected.sha256 || data.length !== expected.bytes)
      throw fail("mesh_checksum_mismatch", 422);
    if (this.store.inventory.windowed) {
      check_mesh_record(expected, this.protocol_version);
      if (
        (this.store.v3 || validation?.profile?.version === 3) &&
        validation !== undefined &&
        !matches_peer_validation(validation, code, expected, this.identity())
      )
        throw fail("mesh_source_mismatch");
      if (expected.short_code !== code || expected.status !== "ready")
        throw fail("mesh_source_mismatch");
      if (
        flightPeer &&
        validation !== undefined &&
        this.store.v3 &&
        this.store.operator &&
        process.env.FRACTO_MESH_TRUST_PEER !== "false"
      )
        return accept_peer_mesh(data, code, this.store, expected);
      return validate_window_mesh(data, code, this.store, {
        record: expected,
        read_tile: this.read_tile,
        reuse_sources: true,
        peerValidated: flightPeer && this.store.v3 && validation !== undefined,
        trusted:
          this.store.is_validated(code, expected.sha256) ||
          (!this.store.v3 &&
            matches_peer_validation(
              validation,
              code,
              expected,
              this.identity(),
            )),
      });
    }
    if (this.store.is_validated(code, expected.sha256)) return;
    if (
      this.protocol_version >= 3 &&
      matches_peer_validation(validation, code, expected, this.identity())
    ) {
      validate_mesh_envelope(data, code, this.store.journal.source_identity);
      return;
    }
    let metadata;
    try {
      metadata = decode_terrain_mesh(data, false).metadata;
    } catch {
      throw fail("invalid_mesh_file", 422);
    }
    if (
      metadata.short_code !== code ||
      metadata.namespace !== this.store.inventory.namespace
    )
      throw fail("mesh_source_mismatch");
    await verify_sharing_mesh(this, code, data);
  }
  async read(code, record) {
    let bytes;
    try {
      bytes = await this.read_bytes(await this.filename(code));
      await this.validate(code, bytes, record);
      await this.store.confirm_validation(code, record.sha256);
    } catch (error) {
      if (error.code !== "unsafe_mesh_path")
        await this.store.observe(code, { force: true });
      throw error;
    }
    return {
      data: bytes.toString("base64"),
      ...(this.protocol_version >= 3 &&
      this.store.is_validated(code, record.sha256)
        ? { validation: mesh_validation_receipt(code, record, this.identity()) }
        : {}),
    };
  }
  // The caller holds the inventory queue. A matching optimistic token is
  // insufficient authority to overwrite a different ready v2 mesh.
  check_destination(code, current, record) {
    if (!this.store.inventory.windowed) return;
    if (this.store.journal.pending.has(code))
      throw fail("mesh_snapshot_changed");
    const row = this.store.inventory.get(code);
    if (
      row?.status === "ready" &&
      row.sha256 !== record.sha256 &&
      current !== null
    )
      throw fail("mesh_snapshot_changed");
  }
  async write(code, { data, record, expected, validation }) {
    const timing = {},
      started = performance.now();
    const timed = async (key, fn) => {
      const t = performance.now();
      try {
        return await fn();
      } finally {
        timing[key] = performance.now() - t;
      }
    };
    const result = (value) => ({
      ...value,
      timing: { ...timing, total_ms: performance.now() - started },
    });
    if (
      typeof data !== "string" ||
      data.length > Math.ceil(MAX_MESH_BYTES / 3) * 4
    )
      throw fail("mesh_file_limit", 413);
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) throw fail("invalid_mesh_file", 422);
    const verified = await timed("validation_ms", () =>
      this.validate(code, bytes, record, validation),
    );
    const queued = performance.now();
    return this.store.enqueue(async () => {
      this.store.assert_window(code, record);
      timing.queue_ms = performance.now() - queued;
      const preconditions = performance.now();
      const filename = await this.filename(code, true);
      let current = null;
      try {
        current = sha(await this.read_bytes(filename));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      timing.preconditions_ms = performance.now() - preconditions;
      this.check_destination(code, current, record);
      if (this.store.inventory.windowed)
        await this.store.pin_sources(verified.metadata);
      if (current === record.sha256) {
        await this.store.observe_file(code, true, true);
        await this.store.confirm_validation_file(code, record.sha256);
        return result({ reused: true });
      }
      if (current !== expected) {
        await this.store.observe_file(code, false, true);
        throw fail("mesh_snapshot_changed");
      }
      await timed("capacity_ms", () => this.capacity(this.store.root));
      if (current !== null && !this.store.inventory.has_ready(code))
        await preserve_original(this, filename, current);
      await timed("intent_ms", () =>
        this.store.journal.append(this.store.intent(code, record)),
      );
      try {
        await timed("publication_ms", () =>
          trace_activity(
            "mesh.publish",
            () => durable_replace(filename, bytes),
            { bytes: bytes.length },
          ),
        );
      } finally {
        const event = await timed("observation_ms", () =>
          this.store.observation_event(code, true, true),
        );
        if (event)
          await timed("observation_commit_ms", () =>
            this.store.journal.append(event),
          );
      }
      await timed("commit_ms", () =>
        this.store.confirm_validation_file(code, record.sha256),
      );
      return result({ stored: true });
    });
  }
  write_batch(transfers) {
    return receive_meshes(
      this,
      transfers.map((item) => ({ ...item, code: item.record.short_code })),
    );
  }
}

// The caller mounts this behind require_internal_service, before body parsing.
export function create_mesh_file_sync_router(options) {
  const router = express.Router(),
    sync = new MeshFileSync(options);
  router.use(express.json({ limit: "24mb" }));
  const store = sync.store;
  const flight =
    store.fresh && flightReplication(store, options.env ?? process.env);
  if (store.fresh && !flight) return router;
  const peers =
    flight?.peers ?? options.replicationPeers ?? replication_candidates();
  if (peers.size) {
    const replication = new MeshReplication(
      sync,
      peers.keys(),
      options.production,
      undefined,
      flight?.peers ?? options.replicationPeers ?? replication_peers(),
      flight,
    );
    const policy = replication.queue.settings;
    if (flight)
      store.flight.replicationStatus = () => policy.status(flight.peer);
    const incoming = (body, write, probe = false) => {
      policy.checkReceive(body.peer);
      return replication.receive(body, write, probe);
    };
    router.post("/replication/receive", express.raw({
      type: REPLICA_TYPE, limit: "17mb", inflate: false,
    }));
    const actions = {
      status: ({ peer }) => policy.status(peer),
      save: (body) => policy.save(body),
      tune: (body) => policy.tune(body),
      claim: (body) => replication.claim(body),
      read: (body) => replication.read(body),
      finish: (body) => replication.queue.finish(body),
      checked: (body) => replication.queue.reconciliation.finish(body),
      check: (body) => incoming(body, false, true),
      offer: (body) => incoming(body, false),
      receive: (body) => incoming(body, true),
    };
    for (const [name, fn] of Object.entries(actions)) {
      router.post(
        "/replication/" + name,
        safe(async (req, res) => {
          const body = name === "receive" && Buffer.isBuffer(req.body)
            ? decodeReplica(req.body) : req.body ?? {};
          const result = await fn(body);
          if (name === "read" && body.binary === true && store.v3 && store.operator)
            return res.type(REPLICA_TYPE).send(encodeReplica(result));
          return res.json(result);
        }),
      );
    }
  }
  if (flight) return router;
  router.use("/paged-sessions", paged_mesh_router(sync));
  router.post(
    "/identity",
    safe(async (_req, res) => res.json(sync.identity())),
  );
  router.post(
    "/sessions/start",
    safe(async (_req, res) => res.json(sync.start())),
  );
  router.post(
    "/sessions/:id/status",
    safe(async (req, res) => res.json(sync.status(req.params.id))),
  );
  router.post(
    "/sessions",
    safe(async (_req, res) => {
      const opened = await sync.open();
      if (res.destroyed) {
        sync.close(opened.id);
        return;
      }
      res.json(opened);
    }),
  );
  router.post(
    "/sessions/:id/close",
    safe(async (req, res) => {
      sync.close(req.params.id);
      res.json({ closed: true });
    }),
  );
  router.post(
    "/sessions/:id/catalog",
    safe(async (req, res) =>
      res.json(await sync.with_session(req.params.id, () => sync.catalog())),
    ),
  );
  for (const action of ["read", "write"])
    router.post(
      `/sessions/:id/${action}/:code`,
      safe(async (req, res) =>
        res.json(
          await sync.with_session(req.params.id, () =>
            action === "read"
              ? sync.read(req.params.code, req.body.record)
              : sync.write(req.params.code, req.body),
          ),
        ),
      ),
    );
  return router;
}
