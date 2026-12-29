import { ProductionMetrics } from "./ProductionMetrics.js";
import { window_codec } from "@fracto/sdk/terrain/WindowCodec.js";
import { window_source_json } from "@fracto/sdk/terrain/WindowWork.js";
import {
  window_fields,
  same_window,
} from "@fracto/sdk/terrain/Dependencies.js";
import { gunzipSync } from "node:zlib";
import { BrowserClaims } from "./BrowserClaims.js";
import {
  begin_activity,
  trace_methods,
  telemetry_context,
} from "@fracto/sdk/utils/TelemetryContext.js";
import MeshMigration from "./MeshMigration.js";
import MeshRepairs from "./MeshRepairs.js";
import MeshFailures from "./MeshFailures.js";
import MeshTargets from "./MeshTargets.js";
import { randomUUID } from "node:crypto";
import { compute_mesh } from "./Compute.js";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { mesh_relative_path } from "@fracto/sdk/terrain/Paths.js";
import { TERRAIN_MESH_PROFILE } from "@fracto/sdk/terrain/Mesh.js";
import {
  decode_terrain_mesh,
  write_terrain_manifest,
} from "@fracto/sdk/terrain/Cache.js";
import { LegacyRecovery } from "./LegacyRecovery.js";
import { digest, publish, publish_group, reject } from "./Publication.js";
import { stage_file } from "@fracto/sdk/terrain/DurableFile.js";
import { MAX_MESH_BYTES } from "./Sync.js";

function recordBrowserTimings(metrics, timings) {
  if (
    typeof timings !== "string" ||
    timings.length > 27 ||
    !/^\d{1,6},\d{1,6},\d{1,6}(,\d{1,6})?$/.test(timings)
  )
    return;
  const names = [
    "browser_source_ms",
    "browser_build_ms",
    "browser_previous_wait_ms",
    "browser_result_ack_ms",
  ];
  timings.split(",").forEach((ms, i) => {
    if (Number(ms) <= 600000) metrics.record(names[i], Number(ms));
  });
}

import { BlockProduction } from "./BlockProduction.js";
import { StoredSources } from "./StoredSources.js";
export class Production {
  constructor(
    sync,
    {
      now = Date.now,
      leaseMs = 60000,
      localDelay = 15000,
      getLevel,
      browserLimit = 8,
      browserPrefix = "",
    } = {},
  ) {
    this.metrics = new ProductionMetrics(now);
    this.sync = sync;
    this.store = sync.store;
    this.store.productionMetrics = this.metrics;
    this.ns = this.store.inventory.namespace;
    this.db = this.store.journal.db;
    this.jobs = new SqliteCollection(this.db, "production-jobs");
    this.leases = new Map();
    this.browserClaims = new BrowserClaims(() => this.availableClaims());
    if (
      !Number.isSafeInteger(browserLimit) ||
      browserLimit < 0 ||
      browserLimit > 8 ||
      typeof browserPrefix !== "string" ||
      !/^(?:[0-3]{2,34})?$/.test(browserPrefix)
    )
      throw Error("Invalid mesh rollout limits");
    this.configuredBrowserLimit = browserLimit;
    this.browserLimit =
      this.store.v3 && !this.store.operator ? 0 : browserLimit;
    if (this.store.v3) {
      const invalidate = () => {
        this.readerIndex = null;
        this.readWindow = null;
        for (const l of this.leases.values())
          if (
            l.window &&
            !l.committing &&
            !this.store.window_index.matches(l.row.code, l.metadata)
          )
            this.retry(l, "source_changed");
      };
      this.store.on("coverage", invalidate);
      this.store.once("closing", () => this.store.off("coverage", invalidate));
    }
    this.browserPrefix = browserPrefix;
    this.targets = new MeshTargets(this, getLevel);
    this.blocks = new BlockProduction(this);
    this.stored =
      sync.read_tile_bytes && process.env.FRACTO_MESH_STORED_SOURCES !== "false"
        ? new StoredSources((code) => sync.read_tile_bytes(code))
        : null;
    this.store.once?.("closing", () => this.blocks.sweep(true));
    Object.assign(this, { now, leaseMs, localDelay });
    this.db.exec(`CREATE TABLE IF NOT EXISTS production_tiles(
 job TEXT,idx INTEGER,code TEXT,tile TEXT,state TEXT,attempts INTEGER DEFAULT 0,
 result TEXT,token TEXT,principal TEXT,PRIMARY KEY(job,idx),UNIQUE(job,code));
 CREATE INDEX IF NOT EXISTS production_pending ON production_tiles(job,state,idx);
 CREATE UNIQUE INDEX IF NOT EXISTS production_tokens ON production_tiles(token) WHERE token IS NOT NULL;`);
    if (this.store.inventory.windowed) {
      this.repairs = new MeshRepairs(this);
      if (
        (!this.store.v3 || this.store.flight) &&
        !this.store.migration_retired
      )
        this.migration = new MeshMigration(this);
    } else this.recovery = new LegacyRecovery(sync);
    this.failures = new MeshFailures(this);
    trace_methods(this, { claim: "mesh.claim", submit: "mesh.receive" });
    this.resumePolicy();
  }
  resumePolicy() {
    if (
      this.active ||
      (this.store.levelPolicy && !this.store.levelPolicy.ready)
    )
      return;
    for (const [, job] of this.jobs) {
      if (job.status !== "running") continue;
      if (job.cancelling) {
        job.status = "cancelled";
        this.save(job);
        continue;
      }
      if (
        job.namespace !== this.ns ||
        (this.store.levelPolicy && !this.store.levelPolicy.permits(job.level))
      ) {
        job.status = "failed";
        this.save(job);
        continue;
      }
      this.active = job;
      // Inventory startup replays any outstanding publication intent first.
      // Only the owner can persist this digest after numerical verification.
      const interrupted = this.db
        .prepare(
          "SELECT * FROM production_tiles WHERE job=? AND state='leased' AND token IS NOT NULL",
        )
        .all(job.id);
      for (const row of interrupted) {
        const result = JSON.parse(row.result);
        const current = this.store.inventory.get(row.code);
        if (current?.status === "ready" && current.sha256 === result.sha256)
          this.complete(
            { job, row, user: row.principal, token: row.token },
            "created",
            result,
          );
      }
      this.run(
        "UPDATE production_tiles SET state='pending',token=NULL,principal=NULL,result=NULL WHERE job=? AND state='leased'",
        job.id,
      );
      this.start();
    }
  }
  run(sql, ...args) {
    return this.db.prepare(sql).run(...args);
  }
  save(j) {
    this.jobs.set(j.id, j);
  }
  get(id) {
    const j = this.jobs.get(id);
    if (!j) return null;
    const { plan, telemetry_context: _traceContext, ...info } = j;
    if (this.repairs) info.profile = this.store.inventory.profile;
    if (this.repairs)
      info.boundary_policy = this.store.inventory.profile.boundary_policy;
    return info;
  }
  busy() {
    return Boolean(this.active || this.migration?.running);
  }
  eligible(code) {
    return this.repairs
      ? this.repairs.eligible(code)
      : this.recovery.eligible(code);
  }
  enqueue(plan) {
    if (
      this.busy() ||
      this.store.sync_owner ||
      this.store.paged_sync_owner ||
      this.store.journal.pending.size
    )
      reject("mesh production busy");
    this.store.levelPolicy?.require(plan.level);
    if (this.store.fresh && this.targets.config.paused)
      reject("Fresh production paused");
    const { tiles, ...header } = plan;
    if (tiles.some((t) => t.short_code.length !== plan.level))
      reject("Invalid tile level", 400);
    // Keep the same 50-parent status window as the original local queue.
    if (this.jobs.size >= 50) {
      const oldest = [...this.jobs]
        .map(([, job]) => job)
        .sort((a, b) => a.started_at - b.started_at)[0];
      this.run("DELETE FROM production_tiles WHERE job=?", oldest.id);
      this.jobs.delete(oldest.id);
    }
    const j = {
      telemetry_context: telemetry_context(),
      id: randomUUID(),
      namespace: this.ns,
      plan: header,
      distributed: true,
      target_id: header.target_id,
      level: plan.level,
      status: "running",
      started_at: this.now(),
      total: tiles.length,
      missing: plan.missing_tiles.length,
      processed: 0,
      created: 0,
      reused: 0,
      failed: 0,
      held: 0,
    };
    const add = this.db.prepare(
      "INSERT INTO production_tiles(job,idx,code,tile,state) VALUES(?,?,?,?,?)",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      tiles.forEach((tile, i) => {
        const allowed =
          (!this.repairs && !this.store.inventory.has(tile.short_code)) ||
          (header.failure_retry &&
            this.store.inventory.has_ready(tile.short_code)) ||
          this.eligible(tile.short_code);
        if (!allowed) {
          this.failures.record(
            j,
            { code: tile.short_code, tile: JSON.stringify(tile), attempts: 0 },
            "held",
          );
          j.held++;
          j.processed++;
        }
        add.run(
          j.id,
          i,
          tile.short_code,
          JSON.stringify(tile),
          allowed ? "pending" : "held",
        );
      });
      this.save(j);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    if (j.held) this.metrics.stream(j.level, "local").count("held", 0, j.held);
    this.active = j;
    this.start();
    return this.get(j.id);
  }
  start() {
    this.telemetryJob = begin_activity(
      "mesh.production",
      { phase: "queued" },
      this.active?.telemetry_context,
    );
    this.telemetryJob.event("started");
    this.localAt =
      this.now() +
      (this.browserLimit && !this.active.plan.repair ? this.localDelay : 0);
    this.timer = setInterval(
      () =>
        this.telemetryJob
          .run(() => this.tick())
          .catch((error) => {
            this.telemetryJob?.error(error);
            this.fail();
          }),
      250,
    );
    this.timer.unref();
    this.browserClaims.wake(true);
  }
  stop(status) {
    this.blocks.sweep(true);
    clearInterval(this.timer);
    for (const lease of this.leases.values())
      lease.telemetry?.end("canceled", { reason: "production_stopped" });
    this.telemetryJob?.end(
      status === "failed"
        ? "failed"
        : status === "cancelled"
          ? "canceled"
          : "completed",
    );
    this.leases.clear();
    const j = this.active;
    const gapsOnly = status === "failed" && j.processed === j.total &&
      j.source_gaps > 0 && j.failed === j.source_gaps && !j.held;
    if (j.target_id && !gapsOnly && ["failed", "cancelled"].includes(status))
      this.targets.reset();
    if (
      ((j.target_id && !gapsOnly &&
        ["failed", "cancelled"].includes(status) &&
        !(status === "failed" && j.deferred === j.total)) ||
        (j.plan.repair &&
          (status === "cancelled" ||
            (status === "failed" && j.processed < j.total)))) &&
      !this.targets.config.paused
    )
      this.targets.change({
        action: "pause",
        revision: this.targets.config.revision,
      });
    j.status = status;
    this.save(j);
    this.active = null;
    this.browserClaims.wake(true);
    if (
      status === "cancelled" ||
      (status === "failed" && j.processed < j.total)
    )
      this.failures.reset();
    else this.failures.dispatch();
  }
  fail() {
    if (this.active) this.stop("failed");
  }
  async cancel(id) {
    if (this.active?.id === id) {
      this.active.cancelling = true;
      this.save(this.active);
      await this.store.enqueue(() => {
        if (this.active?.id === id) this.stop("cancelled");
      });
    }
    if (!this.active && this.jobs.get(id)?.status === "running") {
      const job = this.jobs.get(id);
      job.status = "cancelled";
      this.save(job);
    }
    return this.get(id);
  }
  check(token, user, ownIntent) {
    const l = this.leases.get(token);
    if (
      !l ||
      (user !== "local" && !this.browserLimit) ||
      l.user !== user ||
      l.until <= this.now() ||
      this.active !== l.job ||
      l.job.cancelling ||
      this.store.inventory.namespace !== this.ns
    )
      reject("inactive attempt");
    this.store.levelPolicy?.require(l.job.level);
    if (
      this.store.levelPolicy &&
      l.policy_revision !== this.store.levelPolicy.state.revision
    )
      reject("inactive attempt");
    if (
      (l.job.plan.repair || (this.repairs && l.expected)) &&
      (l.job.paused || this.repairs.blocked(ownIntent))
    )
      reject("repair paused");
    if (l.window) {
      try {
        this.store.assert_window(l.row.code, l.metadata);
      } catch (error) {
        if (!l.committing) this.retry(l, "source_changed");
        throw error;
      }
    }
    return l;
  }
  release(token, user) {
    const l = this.check(token, user);
    if (l.committing) reject("commit in progress");
    this.retry(l);
  }
  retry(l, diagnostic = "lease_expired") {
    if (!this.leases.delete(l.token)) return;
    this.affinity?.delete(l.user);
    l.telemetry?.error(Error(), {
      reason:
        diagnostic === "lease_expired" ? "lease_expired" : "attempt_retry",
    });
    l.telemetry?.end("failed");
    l.metrics?.count("retries");
    l.job.retries = (l.job.retries || 0) + 1;
    this.save(l.job);
    if (
      this.repairs &&
      l.expected &&
      ["source_missing", "source_read", "publish_failed"].includes(diagnostic)
    )
      this.complete(l, "failed", { reason: "repair_blocked", diagnostic });
    else if (l.row.attempts >= 2 && l.user === "local")
      this.complete(l, "failed", { reason: "attempts_exhausted", diagnostic });
    else
      this.run(
        "UPDATE production_tiles SET state='pending',attempts=attempts+?,token=NULL,principal=NULL,result=NULL WHERE job=? AND idx=?",
        l.block?.bulk ? 1 : 0,
        l.job.id,
        l.row.idx,
      );
    this.browserClaims.wake(true);
  }
  complete(l, state, result) {
    this.completeGroup([{ l, state, result }]);
  }
  completeGroup(rows) {
    if (!rows.length) return;
    const j = rows[0].l.job;
    const before = { ...j };
    const started = performance.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { l, state, result } of rows) {
        this.run(
          "UPDATE production_tiles SET state=?,attempts=attempts+?,result=?,token=?,principal=? WHERE job=? AND idx=?",
          state,
          l.block?.bulk ? 1 : 0,
          JSON.stringify(result),
          l.token,
          l.user,
          j.id,
          l.row.idx,
        );
        if (
          state === "failed" &&
          !result.source_code &&
          this.repairs?.defer(l.row.code, result.diagnostic || "build_failed")
        )
          j.deferred = (j.deferred || 0) + 1;
        this.failures.record(
          j,
          { ...l.row, attempts: l.row.attempts + 1 },
          state,
          result.diagnostic,
          this.now(),
          result.source_code && {
            source_code: result.source_code,
            client: l.user,
            block: l.block?.id,
          },
        );
        if (result.source_code) j.source_gaps = (j.source_gaps || 0) + 1;
        j.processed++;
        j[state]++;
        if (state === "created") j.bytes = (j.bytes || 0) + result.bytes;
        j.short_code = l.row.code;
        if (state === "created" || state === "reused") {
          j.preview_short_code = l.row.code;
          if (this.repairs) j.preview_sha256 = result.sha256;
        }
      }
      this.save(j);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      Object.assign(j, before);
      throw e;
    }
    if (rows[0].l.block)
      rows[0].l.metrics.record(
        "block_completion_ms",
        performance.now() - started,
      );
    for (const { l, state, result } of rows) {
      if (l.metrics) {
        l.metrics.count(state, state === "created" ? result.bytes : 0);
        l.metrics.record("lease_ms", performance.now() - l.started);
      }
      l.telemetry?.end(
        state === "failed"
          ? "failed"
          : state === "created"
            ? "completed"
            : "skipped",
        { reason: state, bytes: result?.bytes || null },
      );
      if (j.target_id && this.targets.run) this.targets.run.processed++;
      this.leases.delete(l.token);
    }
    this.browserClaims.wake(true);
  }

  pause(id, paused) {
    const j = this.active;
    if (!j || j.id !== id || j.cancelling) reject("Job no longer active");
    j.paused = paused;
    this.browserClaims.wake(true);
    this.save(j);
    return this.get(id);
  }
  overview() {
    const j = this.active;
    const leases = [...this.leases.values()].filter(
      (l) => l.until > this.now() || l.committing,
    );
    const live = [
      ...new Set(leases.map((l) => l.user).filter((user) => user !== "local")),
    ];
    for (const b of this.blocks.blocks.values())
      if (!b.closed && !live.includes(b.user)) live.push(b.user);
    const job = j
      ? {
          ...this.get(j.id),
          leased: leases.length,
          clients: live.length,
          queued: Math.max(0, j.total - j.processed - leases.length),
          scope: j.plan.region.scope,
          per_minute:
            (j.created * 60000) / Math.max(1000, this.now() - j.started_at),
        }
      : null;
    return {
      job,
      blocks: this.blocks.status(),
      performance: this.metrics.snapshot(
        this.store.fresh ? this.store.inventory.summary().levels : [],
        this.store.fresh?.counts,
      ),
      workers: {
        active: live.length,
        waiting: this.browserClaims.waiting,
        capacity: this.dynamicBrowsers ? null : this.browserLimit,
      },
      ...(this.repairs
        ? { repairs: this.repairs.view() }
        : { recovery: this.recovery.overview(this.now()) }),
      queue: this.targets.view(),
      rollout: {
        browserLimit: this.dynamicBrowsers ? null : this.browserLimit,
        browserPrefix: this.browserPrefix,
      },
    };
  }
  // Fail closed until a deliberate service restart. Finish any publication
  // already inside the inventory owner before returning pending work to local.
  async drainBrowsers() {
    this.blocks.sweep(true);
    this.browserLimit = 0;
    this.localAt = this.now();
    await this.store.enqueue(() => {
      for (const lease of this.leases.values())
        if (lease.user !== "local" && !lease.accepted) this.retry(lease);
    });
  }
  waitForClaim(user, automate, options = {}) {
    return this.browserClaims.wait(
      user,
      () => {
        if (options.allowed && !options.allowed())
          throw Object.assign(Error("worker access changed"), { status: 403 });
        return this.claim(user, automate, true, options.pipeline);
      },
      {
        ...options,
        abandon: (task) => {
          const lease = this.leases.get(task.token);
          if (lease?.user === user && !lease.committing)
            this.retry(lease, "client_disconnected");
        },
      },
    );
  }
  windowReader() {
    const index = this.store.window_index;
    if (this.readerIndex !== index) {
      this.readerIndex = index;
      const cacheScale = this.dynamicBrowsers ? 3 : Math.min(3, this.browserLimit + 1);
      this.readWindow = window_codec(this.store.inventory.profile).reader({
        source_generation: this.store.source_identity.source_generation,
        has: (code) => index.has(code),
        read_tile: (code) =>
          this.metrics
            .stream(code.length, "source")
            .time("source_ms", () => this.sync.read_tile(code)),
        shared: this.store.v3,
        ...(this.store.operator && this.store.v3 && {
          concurrency: 12,
          capacity: 64 * cacheScale,
          cache_bytes: 128 * 1024 ** 2 * cacheScale,
        }),
        retain_json: !this.store.v3 || this.store.operator,
        expected_digest: this.store.v3
          ? (this.store.operator && index.bulk ? index.bulk : index.observe) ?? ((code) => index.digest(code))
          : undefined,
        on_cache: (event, code) =>
          this.metrics.stream(code.length, "source").count(event),
      });
    }
    return this.readWindow;
  }
  async prepareWindow(l) {
    const started = performance.now();
    // A strip whose sources are all pinned and at hand needs their digests only.
    const metadata =
      l.block?.bulk && (await this.blocks.describe(l.block, l.row.code));
    l.window = metadata
      ? { metadata }
      : await l.telemetry.run(() => this.windowReader()(l.row.code));
    l.metrics.record("window_ms", performance.now() - started);
    l.metadata = l.window.metadata;
    l.sha = l.metadata.source_sha256;
    if (l.user !== "local" && !l.pipeline) l.json = window_source_json(l.window);
    l.prepared = performance.now();
    this.check(l.token, l.user);
    l.telemetry.event("started", {
      reason: "lease_prepared",
      bytes: l.json?.length ?? 0,
    });
    // The strip builder consumes the lease metadata directly.
    if (l.block?.bulk) return { token: l.token };
    return {
      token: l.token,
      ...(l.pipeline && { pipeline: true }),
      job_id: l.job.id,
      scope: l.job.plan.region.scope,
      metadata: structuredClone(l.metadata),
      profile: this.store.inventory.profile,
      work_version: window_codec(this.store.inventory.profile).work,
      source_sha256: l.sha,
      ...window_fields(l.metadata),
      expires: l.until,
      source_url: "/mesh-work/" + l.token + "/source",
      source_bytes: l.json ? Buffer.byteLength(l.json) : 0,
      prepare_ms: performance.now() - started,
    };
  }
  async preparePublication(l, bytes, result, commit) {
    if (
      !this.store.operator ||
      !this.store.v3 ||
      l.expected ||
      l.job.plan.repair
    )
      return commit();
    return this.store.stage(async () => {
      const group = l.stageGroup;
      const { filename, exists } = await l.metrics.time("destination_ms", () =>
        this.sync.destination(l.row.code, true, group?.directories));

      if (exists) reject("unindexed mesh exists");
      const reserve = () => l.metrics.time("capacity_ms", () =>
        this.sync.capacity(this.store.root, group?.size ?? bytes.length));
      if (group) await (group.capacity ??= reserve());
      else await reserve();
      const staged = await l.metrics.time("stage_ms", () =>
        stage_file(filename, bytes),
      );
      try {
        return await l.metrics.time("publication_ms", () =>
          commit({ staged, filename, sha256: result.sha256, bulk: !!group }),
        );
      } finally {
        await staged.discard();
      }
    });
  }
  queuePublication(l, action) {
    if (
      !this.store.operator ||
      !this.store.v3 ||
      l.expected ||
      l.job.plan.repair
    )
      return this.store.enqueue(() => action());
    // Only flushed files enter the queue. Shutdown also waits for staging.
    // Collect nearby commits while another inventory operation is in flight.
    let group = this.publications;
    if (!group || group.actions.length >= (l.block ? 16 : 4)) {
      group = this.publications = { actions: [], completed: [] };
      group.result = this.store.enqueue(async () => {
        if (this.leases.size > 1 && (l.block || group.actions.length === 1))
          await new Promise((resolve) => setTimeout(resolve, 8));
        if (this.publications === group) this.publications = null;
        // Bytes are already allocated. Check remaining reserve once per group.
        await this.sync.capacity(this.store.root, 0);
        l.metrics.count("publish_groups");
        l.metrics.count("publish_files", 0, group.actions.length);
        const results = await l.metrics.time("group_commit_ms", () =>
          publish_group(this.store.journal, group.actions, l.metrics));
        this.completeGroup(group.completed);
        return results;
      });
    }
    const index =
      group.actions.push((append) => action(append, group.completed)) - 1;
    return group.result.then((results) => {
      const outcome = results[index];
      if (outcome.status === "rejected") throw outcome.reason;
      return outcome.value;
    });
  }
  // Operator browsers come and go. Bound outstanding tile buffers across
  // local work, browser computation and publication, never client identities.
  get dynamicBrowsers() {
    return Boolean(this.store.v3 && this.store.operator && this.browserLimit);
  }
  availableClaims() {
    const remaining = 8 - this.singleLeases();
    return this.dynamicBrowsers
      ? remaining
      : Math.min(remaining, this.browserLimit - this.buildingClients());
  }
  singleLeases() {
    let count = 0;
    for (const l of this.leases.values()) if (!l.block) count++;
    return count;
  }
  buildingClients() {
    return [...this.leases.values()].filter(
      (l) => l.user !== "local" && !(l.pipeline && l.committing),
    ).length;
  }
  pendingRow(j, user) {
    const query = this.db.prepare(
      "SELECT * FROM production_tiles WHERE job=? AND state='pending' AND (attempts<2 OR ?=1) AND code GLOB ? AND idx BETWEEN ? AND ? ORDER BY idx LIMIT 1",
    );
    const take = ([first, last]) =>
      query.get(
        j.id,
        user === "local" ? 1 : 0,
        user === "local" ? "*" : this.browserPrefix + "*",
        first,
        last,
      );
    const blocks = j.plan.blocks;
    if (!blocks?.length) return take([0, j.total - 1]);
    if (this.affinityJob !== j.id) {
      this.affinityJob = j.id;
      this.affinity = new Map();
    }
    const now = this.now();
    const occupied = new Set();
    for (const [owner, entry] of this.affinity) {
      if (entry.until <= now) this.affinity.delete(owner);
      else if (owner !== user) occupied.add(entry.block);
    }
    const own = this.affinity.get(user)?.block;
    this.affinity.delete(user);
    // Preferences never lock work. Share the last active blocks immediately.
    for (const block of [
      own,
      ...blocks.filter((b) => b !== own && !occupied.has(b)),
    ]) {
      if (!block) continue;
      const row = take(block);
      if (row) {
        this.affinity.set(user, { block, until: now + this.leaseMs });
        return row;
      }
    }
    return take([0, j.total - 1]);
  }
  async claim(
    user,
    automate = false,
    scheduled = false,
    pipeline = false,
    reservation = null,
  ) {
    pipeline = !!(
      pipeline &&
      this.store.operator &&
      this.store.v3 &&
      user !== "local"
    );
    if (this.store.v3 && !this.store.operator && user !== "local") return null;
    // Immediate legacy requests cannot jump ahead of waiting browsers.
    if (user !== "local" && !scheduled && this.browserClaims.activeRequests) {
      // Legacy controllers may discover a batch for waiting operators, but the
      // queued clients keep priority for its leases.
      if (
        automate &&
        this.browserLimit &&
        !this.browserPrefix &&
        !this.active
      ) {
        await this.targets.discover();
        this.browserClaims.wake(true);
      }
      return null;
    }
    if (!reservation && user !== "local" && this.availableClaims() <= 0)
      return null;
    if (automate && this.browserPrefix && !this.active) return null;
    if (automate && !this.active) await this.targets.discover();
    const j = this.active;
    if (
      !j ||
      j.paused ||
      j.cancelling ||
      (!reservation && this.singleLeases() >= 8) ||
      (j.plan.repair && this.repairs.blocked())
    )
      return null;
    this.store.levelPolicy?.require(j.level);
    const mine = [...this.leases.values()].filter((l) => l.user === user);
    if (
      user !== "local" &&
      !this.dynamicBrowsers &&
      !mine.length &&
      new Set(
        [...this.leases.values()]
          .map((l) => l.user)
          .filter((u) => u !== "local"),
      ).size >= this.browserLimit
    )
      return null;
    if (mine.length && !reservation) {
      if (!pipeline || !mine.every((l) => l.pipeline))
        reject("worker already active", 429);
      if (mine.length > 1 || !mine[0].committing) return null;
    }
    let row = reservation?.row ?? this.pendingRow(j, user);
    if (!row && this.blocks.share(j).length) row = this.pendingRow(j, user);
    if (!row) return null;
    const code = row.code,
      token = randomUUID(),
      tile = JSON.parse(row.tile);
    const metadata = {
      short_code: code,
      namespace: this.ns,
      source_generation: this.store.source_identity.source_generation,
      bounds: tile.bounds,
      coordinate_system: "tile-local-xz-0-to-1",
      runtime_height_scale: "navigator_scope/25",
    };
    const l = {
      metrics: this.metrics.stream(
        j.level,
        user === "local" ? "local" : "browser",
      ),
      started: performance.now(),
      telemetry: begin_activity("mesh.worker", {
        reason: user === "local" ? "local_worker" : "server_observed_browser",
        phase: "queued",
      }),
      token,
      user,
      pipeline,
      block: reservation?.block,
      policy_revision: this.store.levelPolicy?.state.revision,
      job: j,
      row,
      metadata,
      deadline: this.now() + 10 * this.leaseMs,
      until: this.now() + this.leaseMs,
    };
    this.leases.set(token, l);
    // Bulk rows are already leased by the square reservation. Count attempts
    // with the completion or retry write instead of a transaction per centre.
    if (!l.block?.bulk) this.run(
      "UPDATE production_tiles SET state='leased',attempts=attempts+1 WHERE job=? AND idx=?",
      j.id,
      row.idx,
    );
    try {
      if (this.store.fresh && !reservation)
        await this.sync.capacity(this.store.root, 1250000);
      const existing = this.store.inventory.get(code);
      if (existing?.status === "ready") {
        const bytes = await this.sync.read_bytes(
          await this.sync.filename(code),
        );
        this.check(token, user);
        const current = this.store.inventory.get(code);
        if (
          current?.status !== "ready" ||
          current.sha256 !== existing.sha256 ||
          digest(bytes) !== existing.sha256
        )
          reject("inventory changed");
        if (this.store.v3 && !this.store.is_validated(code, existing.sha256)) {
          await this.sync.validate(code, bytes, {
            short_code: code,
            bytes: bytes.length,
            sha256: existing.sha256,
            status: "ready",
            ...window_fields(existing, this.store.inventory.profile),
          });
          await this.store.confirm_validation(code, existing.sha256);
        }
        const result = await this.describe(code, bytes);
        this.check(token, user);
        if (
          this.store.inventory.get(code)?.status !== "ready" ||
          this.store.inventory.get(code)?.sha256 !== result.sha256
        )
          reject("inventory changed");
        this.complete(l, "reused", result);
        return null;
      }
      if (j.plan.repair && existing?.sha256 !== tile.expected_sha256) {
        this.complete(l, "failed", { diagnostic: "publish_failed" });
        return null;
      }
      if (!this.eligible(code)) {
        this.complete(l, "held", {});
        return null;
      }
      l.expected = existing?.sha256;
      if (this.store.inventory.windowed) return await this.prepareWindow(l);
      const source = await l.telemetry.run(() =>
        l.metrics.time("source_ms", () => this.sync.read_tile(code)),
      );
      this.check(token, user);
      if (!source) throw Error("source unavailable");
      l.json = JSON.stringify(source);
      l.sha = digest(l.json);
      l.telemetry.event("started", { reason: "lease_prepared" });
      if (
        existing &&
        this.recovery.records.get(code)?.source_sha256 !== l.sha
      ) {
        this.complete(l, "held", { diagnostic: "source_changed" });
        return null;
      }
      return {
        token,
        job_id: j.id,
        scope: j.plan.region.scope,
        metadata,
        profile: TERRAIN_MESH_PROFILE,
        source_sha256: l.sha,
        expires: l.until,
        source_url: "/mesh-work/" + token + "/source",
      };
    } catch (e) {
      if (["MESH_CAPACITY", "ENOSPC"].includes(e.code)) {
        this.capacityStop();
        throw e;
      }
      if (
        this.store.operator &&
        this.store.v3 &&
        e.sourceFailure &&
        this.leases.get(token) === l
      ) {
        const { source_code, diagnostic } = e.sourceFailure;
        const notify =
          user !== "local" &&
          !this.failures.knownSource(
            source_code,
            j.plan.failure_retry ? j.id : null,
          );
        // Commit the incident and job outcome before notifying the claiming browser.
        this.affinity?.delete(user);
        this.complete(l, "failed", { source_code, diagnostic });
        return notify
          ? { source_failure: { code, source_code, diagnostic } }
          : null;
      }
      if (this.leases.get(token) === l)
        this.retry(
          l,
          e.message === "source unavailable" ||
            e.message?.startsWith("Indexed terrain source unavailable")
            ? "source_missing"
            : "source_read",
        );
      throw e;
    }
  }
  capacityStop() {
    if (!this.targets.config.paused)
      this.targets.change({
        action: "pause",
        revision: this.targets.config.revision,
      });
    this.fail();
  }
  async describe(code, bytes) {
    const { metadata: m, raw_bytes } = this.store.inventory.windowed
      ? await window_codec(this.store.inventory.profile).decode(
          gunzipSync(bytes, { maxOutputLength: MAX_MESH_BYTES }),
        )
      : decode_terrain_mesh(bytes, false);
    return {
      file: mesh_relative_path(code, this.store.layout),
      sha256: digest(bytes),
      bytes: bytes.length,
      raw_bytes,
      vertex_count: m.vertex_count,
      triangle_count: m.triangle_count,
      source_sha256: m.source_sha256,
      ...window_fields(m),
    };
  }
  async submit(token, user, bytes, timings) {
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_MESH_BYTES)
      reject("invalid mesh size", 413);
    const previous = this.db
      .prepare(
        "SELECT code,result FROM production_tiles WHERE token=? AND principal=? AND state='created'",
      )
      .get(token, user);
    if (previous) {
      const saved = JSON.parse(previous.result);
      const record = this.store.inventory.get(previous.code);
      if (
        (saved.submitted_sha256 ?? saved.sha256) !== digest(bytes) ||
        !same_window(saved, record) ||
        record?.status !== "ready" ||
        record.sha256 !== saved.sha256
      )
        reject("conflicting retry");
      if (this.repairs) {
        const actual = await this.sync
          .read_bytes(await this.sync.filename(previous.code))
          .catch((error) => {
            if (error.code === "ENOENT") reject("conflicting retry");
            throw error;
          });
        if (digest(actual) !== saved.sha256) reject("conflicting retry");
      }
      if (!this.store.is_validated(previous.code, saved.sha256))
        await this.store.observe(previous.code, {
          force: true,
          validated_sha256: saved.sha256,
        });
      const latest = this.store.inventory.get(previous.code);
      if (
        latest?.status !== "ready" ||
        latest.sha256 !== saved.sha256 ||
        !same_window(latest, saved)
      )
        reject("conflicting retry");
      return saved;
    }
    const l = this.check(token, user);
    if (l.committing) reject("commit in progress");
    l.committing = true;
    if (l.pipeline) this.browserClaims.wake(true);
    if (l.prepared && user !== "local")
      l.metrics.record("browser_turnaround_ms", performance.now() - l.prepared);
    l.telemetry?.event("result_received", { bytes: bytes.length });
    try {
      let result;
      if (l.window) {
        const submitted = bytes;
        const submitted_sha256 = l.accepted ?? digest(bytes),
          submitted_bytes = bytes.length;
        const verified = l.block
          ? await l.metrics.time("block_validate_ms", () =>
              this.blocks.publisher.verify(this, l, bytes),
            )
          : user === "local" && l.localBuild?.compressed === bytes
            ? l.localBuild
            : await l.telemetry.run(() =>
                compute_mesh(
                  { operation: "verify", window: l.window, bytes },
                  l.metrics,
                ),
              );
        if (!verified || !same_window(verified, l.metadata))
          reject("mesh validation failed", 422);
        const { compressed, ...stats } = verified;
        bytes = Buffer.isBuffer(compressed)
          ? compressed
          : Buffer.from(compressed);
        result = {
          ...stats,
          ...(this.store.v3
            ? {
                profile: l.metadata.profile,
                namespace: l.metadata.namespace,
                source_generation: l.metadata.source_generation,
                work_version: 3,
              }
            : {}),
          submitted_sha256,
          submitted_bytes,
          file: mesh_relative_path(l.row.code, this.store.layout),
          sha256: submitted === compressed ? submitted_sha256 : digest(bytes),
          bytes: bytes.length,
        };
      } else if (user === "local")
        result = await this.describe(l.row.code, bytes);
      else {
        const verified = await l.telemetry.run(() =>
          compute_mesh(
            {
              operation: "verify",
              json: l.json,
              metadata: l.metadata,
              bytes,
            },
            l.metrics,
          ),
        );
        if (!verified) reject("mesh validation failed", 422);
        result = {
          file: mesh_relative_path(l.row.code, this.store.layout),
          sha256: digest(bytes),
          bytes: bytes.length,
          ...verified,
        };
      }
      return await this.preparePublication(l, bytes, result, async (fresh) => {
        const queued = performance.now();
        return this.queuePublication(l, async (append, completed) => {
          l.metrics.record("commit_wait_ms", performance.now() - queued);
          await l.telemetry.run(() =>
            publish(
              this.sync,
              l.row.code,
              bytes,
              l.expected,
              () => {
                this.check(token, user);
                if (!this.eligible(l.row.code)) reject("mesh changed");
                // Bulk leases are recoverable from inventory and the pending row.
                // completeGroup persists the result once for the full group.
                if (!l.stageGroup) this.run(
                  "UPDATE production_tiles SET token=?,principal=?,result=? WHERE job=? AND idx=?",
                  token,
                  user,
                  JSON.stringify(result),
                  l.job.id,
                  l.row.idx,
                );
              },
              true,
              l.window?.metadata,
              l.window ? () => this.check(token, user, l.row.code) : undefined,
              l.metrics,
              append,
              fresh,
            ),
          );
          if (l.pipeline) recordBrowserTimings(l.metrics, timings);
          if (l.block && completed)
            completed.push({ l, state: "created", result });
          else this.complete(l, "created", result);
          return result;
        });
      });
    } catch (e) {
      if (e.status === 422) {
        l.metrics.count("rejected");
        l.committing = false;
      } else if (["MESH_CAPACITY", "ENOSPC"].includes(e.code))
        this.capacityStop();
      else if (this.store.journal.failure) this.fail();
      else
        this.retry(
          l,
          e.message === "mesh_window_mismatch"
            ? "source_changed"
            : "publish_failed",
        );
      throw e;
    }
  }
  async tick() {
    this.blocks.sweep();
    const j = this.active;
    if (!j || this.ticking || j.cancelling) return;
    this.ticking = true;
    try {
      for (const l of this.leases.values())
        if (!l.accepted && !l.committing && l.until <= this.now()) this.retry(l);
      if (j.processed === j.total) {
        const completed = [],
          failed_tiles = [];
        for (const row of this.db
          .prepare("SELECT * FROM production_tiles WHERE job=? ORDER BY idx")
          .iterate(j.id)) {
          if (["created", "reused"].includes(row.state)) {
            const tile = JSON.parse(row.tile);
            delete tile.expected_sha256;
            completed.push({ ...tile, ...JSON.parse(row.result) });
          } else
            failed_tiles.push({
              short_code: row.code,
              reason:
                row.state === "held"
                  ? this.repairs
                    ? "repair_held"
                    : "legacy_review"
                  : "mesh_build_failed",
            });
        }
        j.result = await write_terrain_manifest({
          plan: j.plan,
          cache_root: this.store.root,
          mesh_layout: this.store.layout,
          source_identity: this.store.source_identity,
          completed,
          failed_tiles,
          created: j.created,
          reused: j.reused,
        });
        if (this.active === j && !j.cancelling) this.stop(j.result.status);
      } else if (!j.paused && this.now() >= this.localAt) {
        try {
          const task = await this.claim("local");
          if (task) {
            const l = this.check(task.token, "local");
            if (l.window) {
              const built = await compute_mesh(
                {
                  operation: "build",
                  window: l.window,
                },
                l.metrics,
              );
              l.localBuild = {
                ...built,
                compressed: Buffer.from(built.compressed),
              };
              await this.submit(task.token, "local", l.localBuild.compressed);
              return;
            }
            const compressed = Buffer.from(
              await compute_mesh(
                {
                  operation: "build",
                  json: l.json,
                  metadata: l.metadata,
                },
                l.metrics,
              ),
            );
            await this.submit(task.token, "local", compressed);
          }
        } catch (e) {
          if (this.store.journal.failure) throw e;
          const local = [...this.leases.values()].find(
            (l) => l.job === j && l.user === "local",
          );
          if (local && !local.committing) this.retry(local, "build_failed");
        }
      }
    } finally {
      this.ticking = false;
    }
  }
}
