import { randomUUID } from "node:crypto";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import {
  MESH_BATCH_FILES,
  OPERATOR_REPLICATION_FILES,
  OPERATOR_REPLICATION_LANES,
  mesh_sync_error as fail,
} from "@fracto/sdk/terrain/SyncProtocol.js";

const range = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
export class ReplicationSettings {
  constructor(queue, defaults) {
    this.q = queue;
    this.config = new SqliteCollection(queue.db, "replication-settings");
    this.metrics = new SqliteCollection(queue.db, "replication-metrics");
    this.recent = new Map();
    this.defaults = defaults;
    for (const peer of queue.peers) this.apply(peer, this.get(peer));
  }
  get tunable() {
    return !!(this.q.flight && this.q.store.v3 && this.q.store.operator);
  }
  key(peer) {
    return JSON.stringify(["operator-v3", this.q.ns, peer]);
  }
  tune(settings) {
    if (!this.tunable) throw fail("mesh_settings_managed", 403);
    if (
      !settings ||
      Object.keys(settings).length !== 3 ||
      !range(settings.batch, 1, OPERATOR_REPLICATION_FILES) ||
      !range(settings.parallel, 1, OPERATOR_REPLICATION_LANES) ||
      typeof settings.revision !== "string"
    )
      throw fail("invalid_mesh_request", 400);
    const peer = this.q.flight.peer;
    if (this.get(peer).revision !== settings.revision)
      throw fail("mesh_settings_changed");
    const { batch, parallel } = settings;
    this.config.set(this.key(peer), {
      batch,
      parallel,
      revision: randomUUID(),
    });
    return this.get(peer);
  }
  get(peer) {
    this.q.check(peer);
    if (this.tunable)
      return { ...this.q.flight.settings, ...this.config.get(this.key(peer)) };
    if (this.q.flight) return this.q.flight.settings;
    const enabled = this.defaults.has(peer);
    return (
      this.config.get(peer) ?? {
        enabled,
        direction: "both",
        batch: MESH_BATCH_FILES,
        parallel: 2,
        retry: 60,
        revision: enabled ? "initial-on" : "initial-off",
      }
    );
  }
  apply(peer, settings) {
    const send = settings.enabled && settings.direction !== "receive";
    this.q.db
      .prepare(
        send
          ? "INSERT OR IGNORE INTO replication_destinations VALUES(?)"
          : "DELETE FROM replication_destinations WHERE peer=?",
      )
      .run(peer);
  }
  save({ peer, settings }) {
    if (this.q.flight) throw fail("mesh_settings_managed", 403);
    const current = this.get(peer);
    if (
      !settings ||
      typeof settings.enabled !== "boolean" ||
      !["both", "send", "receive"].includes(settings.direction) ||
      !range(settings.batch, 1, MESH_BATCH_FILES) ||
      !range(settings.parallel, 1, 2) ||
      !range(settings.retry, 5, 3600)
    )
      throw fail("invalid_mesh_request", 400);
    if (current.revision !== settings.revision)
      throw fail("mesh_settings_changed");
    const { enabled, direction, batch, parallel, retry } = settings;
    const value = {
      enabled,
      direction,
      batch,
      parallel,
      retry,
      revision: randomUUID(),
    };
    const { db } = this.q;
    db.exec("BEGIN IMMEDIATE");
    try {
      this.config.set(peer, value);
      this.apply(peer, value);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return this.status(peer);
  }
  checkReceive(peer) {
    const s = this.get(peer);
    if (!s.enabled || s.direction === "send")
      throw fail("mesh_receiving_disabled", 403);
  }
  getMetrics(peer) {
    return (
      this.metrics.get(JSON.stringify([this.q.ns, peer])) ?? {
        stored: 0,
        duplicates: 0,
        failures: 0,
        bytes: 0,
        lastSync: null,
        lastFailure: null,
      }
    );
  }
  // Count only accepted acknowledgements. A late or duplicate finish never
  // adds bytes. Keep the rolling rate bounded to one sample per second.
  record(peer, results, now) {
    const m = this.getMetrics(peer);
    let bytes = 0;
    for (const r of results) {
      if (r.status === "retry") {
        m.failures++;
        m.lastFailure = now;
      }
      if (this.q.store.operator && ["retry", "conflict"].includes(r.status)) {
        const issue =
          r.status === "conflict"
            ? "mesh_replica_conflict"
            : typeof r.issue === "string" &&
                /^(mesh_[a-z_]{1,48}|invalid_mesh_file|sync_peer_unauthorized)$/.test(
                  r.issue,
                )
              ? r.issue
              : "mesh_sync_failed";
        m.lastIssue = { issue, code: r.code, level: r.code.length, at: now };
      }
      if (r.status === "duplicate") {
        m.duplicates++;
        m.lastSync = now;
      }
      if (r.status === "stored") {
        m.stored++;
        m.lastSync = now;
        bytes += this.q.store.inventory.get(r.code)?.compressed_bytes ?? 0;
      }
    }
    m.bytes += bytes;
    this.metrics.set(JSON.stringify([this.q.ns, peer]), m);
    const samples = this.samples(peer, now);
    const second = Math.floor(now / 1000);
    if (bytes) samples.set(second, (samples.get(second) ?? 0) + bytes);
  }
  samples(peer, now) {
    const samples = this.recent.get(peer) ?? new Map();
    for (const second of samples.keys())
      if (second <= Math.floor(now / 1000) - 60) samples.delete(second);
    this.recent.set(peer, samples);
    return samples;
  }
  status(peer) {
    const settings = this.get(peer),
      now = this.q.now();
    const counts = this.q.db
      .prepare(
        `SELECT count(*) pending,
     count(*) FILTER(WHERE lease IS NOT NULL AND due>?) active,
     count(*) FILTER(WHERE detail='retry' AND lease IS NULL) retrying
     FROM mesh_outbox WHERE peer=? AND ns=? AND state='pending'`,
      )
      .get(now, peer, this.q.ns);
    const conflicts = this.q.db
      .prepare(
        "SELECT count(*) n FROM mesh_outbox WHERE peer=? AND ns=? AND state='conflict'",
      )
      .get(peer, this.q.ns).n;
    const rate =
      [...this.samples(peer, now).values()].reduce((a, b) => a + b, 0) / 60;
    return {
      settings,
      ...(this.tunable && {
        limits: {
          batch: OPERATOR_REPLICATION_FILES,
          parallel: OPERATOR_REPLICATION_LANES,
        },
      }),
      stats: {
        ...this.getMetrics(peer),
        ...this.q.reconciliation.summary(peer),
        ...counts,
        conflicts,
        rate,
      },
    };
  }
}
