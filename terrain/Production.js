import { BrowserClaims } from "./BrowserClaims.js";
import {
  begin_activity,
  trace_methods,
  telemetry_context,
} from "@fracto/sdk/utils/TelemetryContext.js";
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
import { LegacyRecovery, digest, publish, reject } from "./LegacyRecovery.js";
import { MAX_MESH_BYTES } from "./Sync.js";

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
    this.recovery = new LegacyRecovery(sync);
    this.sync = sync;
    this.store = sync.store;
    this.ns = this.store.inventory.namespace;
    this.db = this.store.journal.db;
    this.jobs = new SqliteCollection(this.db, "production-jobs");
    this.leases = new Map();
    this.browserClaims = new BrowserClaims(() =>
      Math.min(
        this.browserLimit -
          [...this.leases.values()].filter((l) => l.user !== "local").length,
        8 - this.leases.size,
      ),
    );
    if (
      !Number.isSafeInteger(browserLimit) ||
      browserLimit < 0 ||
      browserLimit > 8 ||
      typeof browserPrefix !== "string" ||
      !/^(?:[0-3]{2,34})?$/.test(browserPrefix)
    )
      throw Error("Invalid mesh rollout limits");
    this.browserLimit = browserLimit;
    this.browserPrefix = browserPrefix;
    this.targets = new MeshTargets(this, getLevel);
    Object.assign(this, { now, leaseMs, localDelay });
    this.db.exec(`CREATE TABLE IF NOT EXISTS production_tiles(
 job TEXT,idx INTEGER,code TEXT,tile TEXT,state TEXT,attempts INTEGER DEFAULT 0,
 result TEXT,token TEXT,principal TEXT,PRIMARY KEY(job,idx),UNIQUE(job,code));
 CREATE INDEX IF NOT EXISTS production_pending ON production_tiles(job,state,idx);
 CREATE UNIQUE INDEX IF NOT EXISTS production_tokens ON production_tiles(token) WHERE token IS NOT NULL;`);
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
    return info;
  }
  busy() {
    return !!this.active;
  }
  enqueue(plan) {
    if (this.active || this.store.sync_owner || this.store.journal.pending.size)
      reject("mesh production busy");
    this.store.levelPolicy?.require(plan.level);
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
          !this.store.inventory.has(tile.short_code) ||
          (header.failure_retry &&
            this.store.inventory.has_ready(tile.short_code)) ||
          this.recovery.eligible(tile.short_code);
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
    this.localAt = this.now() + (this.browserLimit ? this.localDelay : 0);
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
    if (j.target_id && ["failed", "cancelled"].includes(status))
      this.targets.reset();
    if (
      j.target_id &&
      ["failed", "cancelled"].includes(status) &&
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
  check(token, user) {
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
    return l;
  }
  release(token, user) {
    const l = this.check(token, user);
    if (l.committing) reject("commit in progress");
    this.retry(l);
  }
  retry(l, diagnostic = "lease_expired") {
    if (!this.leases.delete(l.token)) return;
    l.telemetry?.error(Error(), {
      reason:
        diagnostic === "lease_expired" ? "lease_expired" : "attempt_retry",
    });
    l.telemetry?.end("failed");
    l.job.retries = (l.job.retries || 0) + 1;
    this.save(l.job);
    if (l.row.attempts >= 2 && l.user === "local")
      this.complete(l, "failed", { reason: "attempts_exhausted", diagnostic });
    else
      this.run(
        "UPDATE production_tiles SET state='pending',token=NULL,principal=NULL,result=NULL WHERE job=? AND idx=?",
        l.job.id,
        l.row.idx,
      );
    this.browserClaims.wake(true);
  }
  complete(l, state, result) {
    const j = l.job;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.run(
        "UPDATE production_tiles SET state=?,result=?,token=?,principal=? WHERE job=? AND idx=?",
        state,
        JSON.stringify(result),
        l.token,
        l.user,
        j.id,
        l.row.idx,
      );
      this.failures.record(
        j,
        { ...l.row, attempts: l.row.attempts + 1 },
        state,
        result.diagnostic,
      );
      j.processed++;
      j[state]++;
      if (state === "created") j.bytes = (j.bytes || 0) + result.bytes;
      j.short_code = l.row.code;
      if (state === "created" || state === "reused")
        j.preview_short_code = l.row.code;
      this.save(j);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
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
    const live = leases.filter((l) => l.user !== "local");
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
    if (!this.summary || this.now() - this.summary.time >= 15000) {
      const rows = this.db
        .prepare(
          "SELECT json_extract(value,'$.state') AS state,count(*) AS n FROM inventory_values WHERE collection=? GROUP BY state",
        )
        .all("legacy-" + this.ns);
      this.summary = {
        time: this.now(),
        counts: Object.fromEntries(rows.map((r) => [r.state, r.n])),
      };
    }
    return {
      job,
      workers: {
        active: live.length,
        waiting: this.browserClaims.waiting,
        capacity: this.browserLimit,
      },
      recovery: this.summary.counts,
      queue: this.targets.view(),
      rollout: {
        browserLimit: this.browserLimit,
        browserPrefix: this.browserPrefix,
      },
    };
  }
  // Fail closed until a deliberate service restart. Finish any publication
  // already inside the inventory owner before returning pending work to local.
  async drainBrowsers() {
    this.browserLimit = 0;
    this.localAt = this.now();
    await this.store.enqueue(() => {
      for (const lease of this.leases.values())
        if (lease.user !== "local") this.retry(lease);
    });
  }
  waitForClaim(user, automate, options = {}) {
    return this.browserClaims.wait(
      user,
      () => {
        if (options.allowed && !options.allowed())
          throw Object.assign(Error("worker access changed"), { status: 403 });
        return this.claim(user, automate, true);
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
  async claim(user, automate = false, scheduled = false) {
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
    if (
      user !== "local" &&
      [...this.leases.values()].filter((l) => l.user !== "local").length >=
        this.browserLimit
    )
      return null;
    if (automate && this.browserPrefix && !this.active) return null;
    if (automate && !this.active) await this.targets.discover();
    const j = this.active;
    if (!j || j.paused || j.cancelling || this.leases.size >= 8) return null;
    this.store.levelPolicy?.require(j.level);
    if ([...this.leases.values()].some((l) => l.user === user))
      reject("worker already active", 429);
    const row = this.db
      .prepare(
        "SELECT * FROM production_tiles WHERE job=? AND state='pending' AND (attempts<2 OR ?=1) AND code GLOB ? ORDER BY idx LIMIT 1",
      )
      .get(
        j.id,
        user === "local" ? 1 : 0,
        user === "local" ? "*" : this.browserPrefix + "*",
      );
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
      telemetry: begin_activity("mesh.worker", {
        reason: user === "local" ? "local_worker" : "server_observed_browser",
        phase: "queued",
      }),
      token,
      user,
      policy_revision: this.store.levelPolicy?.state.revision,
      job: j,
      row,
      metadata,
      deadline: this.now() + 10 * this.leaseMs,
      until: this.now() + this.leaseMs,
    };
    this.leases.set(token, l);
    this.run(
      "UPDATE production_tiles SET state='leased',attempts=attempts+1 WHERE job=? AND idx=?",
      j.id,
      row.idx,
    );
    try {
      const existing = this.store.inventory.get(code);
      if (existing?.status === "ready") {
        const bytes = await this.sync.read_bytes(
          await this.sync.filename(code),
        );
        this.check(token, user);
        if (digest(bytes) !== existing.sha256) reject("inventory changed");
        this.complete(l, "reused", this.describe(code, bytes));
        return null;
      }
      if (!this.recovery.eligible(code)) {
        this.complete(l, "held", {});
        return null;
      }
      l.expected = existing?.sha256;
      const source = await l.telemetry.run(() => this.sync.read_tile(code));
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
      if (this.leases.get(token) === l)
        this.retry(
          l,
          e.message === "source unavailable" ? "source_missing" : "source_read",
        );
      throw e;
    }
  }
  describe(code, bytes) {
    const { metadata: m, raw_bytes } = decode_terrain_mesh(bytes, false);
    return {
      file: mesh_relative_path(code, this.store.layout),
      sha256: digest(bytes),
      bytes: bytes.length,
      raw_bytes,
      vertex_count: m.vertex_count,
      triangle_count: m.triangle_count,
      source_sha256: m.source_sha256,
    };
  }
  async submit(token, user, bytes) {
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
        saved.sha256 !== digest(bytes) ||
        record?.status !== "ready" ||
        record.sha256 !== saved.sha256
      )
        reject("conflicting retry");
      if (!this.store.is_validated(previous.code, saved.sha256))
        await this.store.observe(previous.code, {
          force: true,
          validated_sha256: saved.sha256,
        });
      return saved;
    }
    const l = this.check(token, user);
    if (l.committing) reject("commit in progress");
    l.committing = true;
    l.telemetry?.event("result_received", { bytes: bytes.length });
    try {
      let result;
      if (user === "local") result = this.describe(l.row.code, bytes);
      else {
        const verified = await l.telemetry.run(() =>
          compute_mesh({
            operation: "verify",
            json: l.json,
            metadata: l.metadata,
            bytes,
          }),
        );
        if (!verified) reject("mesh validation failed", 422);
        result = {
          file: mesh_relative_path(l.row.code, this.store.layout),
          sha256: digest(bytes),
          bytes: bytes.length,
          ...verified,
        };
      }
      return await this.store.enqueue(async () => {
        await l.telemetry.run(() =>
          publish(this.sync, l.row.code, bytes, l.expected, () => {
            this.check(token, user);
            if (!this.recovery.eligible(l.row.code)) reject("mesh changed");
            this.run(
              "UPDATE production_tiles SET token=?,principal=?,result=? WHERE job=? AND idx=?",
              token,
              user,
              JSON.stringify(result),
              l.job.id,
              l.row.idx,
            );
          }),
        );
        this.complete(l, "created", result);
        return result;
      });
    } catch (e) {
      if (e.status === 422) {
        l.committing = false;
      } else if (e.code === "MESH_CAPACITY" || this.store.journal.failure)
        this.fail();
      else this.retry(l, "publish_failed");
      throw e;
    }
  }
  async tick() {
    const j = this.active;
    if (!j || this.ticking || j.cancelling) return;
    this.ticking = true;
    try {
      for (const l of this.leases.values())
        if (!l.committing && l.until <= this.now()) this.retry(l);
      if (j.processed === j.total) {
        const completed = [],
          failed_tiles = [];
        for (const row of this.db
          .prepare("SELECT * FROM production_tiles WHERE job=? ORDER BY idx")
          .iterate(j.id)) {
          if (["created", "reused"].includes(row.state))
            completed.push({
              ...JSON.parse(row.tile),
              ...JSON.parse(row.result),
            });
          else
            failed_tiles.push({
              short_code: row.code,
              reason:
                row.state === "held" ? "legacy_review" : "mesh_build_failed",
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
            const compressed = Buffer.from(
              await compute_mesh({
                operation: "build",
                json: l.json,
                metadata: l.metadata,
              }),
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
