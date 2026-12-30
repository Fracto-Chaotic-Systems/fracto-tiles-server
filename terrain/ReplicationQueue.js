import { Reconciliation } from "./Reconciliation.js";
import { ReplicationSettings } from "./ReplicationSettings.js";
import { window_fields } from "@fracto/sdk/terrain/Dependencies.js";
import { randomUUID } from "node:crypto";
import {
  MESH_BATCH_BYTES,
  MESH_BATCH_FILES,
  OPERATOR_REPLICATION_FILES,
  mesh_sync_error as fail,
} from "@fracto/sdk/terrain/SyncProtocol.js";

// Connection-local triggers put the outbox entry in the same commit as the
// durable validation receipt. Offline peers never participate in that commit.
// A lossless fallback is always available in the durable outbox.
export class RecentMeshes {
  entries = new Map();
  size = 0;
  constructor(limit = 64 * 1024 ** 2) { this.limit = limit; }
  drop(code) {
    const old = this.entries.get(code);
    if (old) this.size -= old.bytes.length;
    this.entries.delete(code);
  }
  put(code, sha, bytes) {
    this.drop(code);
    if (bytes.length > this.limit) return;
    this.entries.set(code, {sha, bytes});
    this.size += bytes.length;
    while (this.size > this.limit || this.entries.size > 512)
      this.drop(this.entries.keys().next().value);
  }
  get(code, sha) {
    const item = this.entries.get(code);
    return item?.sha === sha ? item.bytes : undefined;
  }
}

export class ReplicationQueue {
  constructor(store, peers, now = Date.now, defaults, flight) {
    this.flight = flight;
    if (store.v3 && flight) store.recentMeshes = new RecentMeshes();
    this.store = store;
    this.db = store.journal.db;
    this.ns = store.inventory.namespace;
    this.now = now;
    this.peers = new Set(peers);
    this.db.exec(`CREATE TABLE IF NOT EXISTS mesh_outbox(
     peer TEXT, ns TEXT, code TEXT, sha TEXT, state TEXT, due INTEGER,
     attempts INTEGER, lease TEXT, detail TEXT, updated INTEGER,
     PRIMARY KEY(peer,ns,code));
     CREATE INDEX IF NOT EXISTS mesh_outbox_due ON mesh_outbox(peer,ns,state,due,code);
     CREATE INDEX IF NOT EXISTS mesh_outbox_lease ON mesh_outbox(lease) WHERE lease IS NOT NULL;
     CREATE TEMP TABLE replication_destinations(peer TEXT PRIMARY KEY);`);
    this.reconciliation = new Reconciliation(this);
    this.settings = new ReplicationSettings(this, defaults ?? this.peers);
    this.db.function("replication_now", now);
    this.db.function("local_mesh_receipt", (code) =>
      Number(
        !store.sync_owner &&
          store.replicaCode !== code &&
          !store.replicaCodes?.has(code) &&
          (!flight || flight.eligible(code)),
      ),
    );
    for (const event of ["INSERT", "UPDATE"]) {
      this.db
        .exec(`CREATE TEMP TRIGGER replicate_${event} AFTER ${event} ON main.inventory_values
       WHEN NEW.collection='validations' AND local_mesh_receipt(NEW.key)
       BEGIN
       INSERT INTO mesh_publications
         SELECT peer,json_extract(NEW.value,'$.namespace'),NEW.key,json_extract(NEW.value,'$.sha256')
         FROM replication_destinations WHERE true
         ON CONFLICT(peer,ns,code) DO UPDATE SET sha=excluded.sha;
       INSERT INTO mesh_outbox
         SELECT peer,json_extract(NEW.value,'$.namespace'),NEW.key,json_extract(NEW.value,'$.sha256'),
           'pending',replication_now(),0,NULL,NULL,replication_now()
         FROM replication_destinations WHERE true
         ON CONFLICT(peer,ns,code) DO UPDATE SET sha=excluded.sha,state='pending',
           due=excluded.due,attempts=0,lease=NULL,detail=NULL,updated=excluded.updated
         WHERE mesh_outbox.sha!=excluded.sha OR mesh_outbox.state='superseded';
       END;`);
    }
    if (store.v3) {
      this.db
        .exec(`CREATE TEMP TRIGGER v3_invalidate AFTER DELETE ON main.inventory_values WHEN OLD.collection='validations'
        BEGIN
          UPDATE mesh_outbox SET state='superseded',lease=NULL,due=0
          WHERE ns=json_extract(OLD.value,'$.namespace') AND code=OLD.key AND sha=json_extract(OLD.value,'$.sha256');
        END;`);
      // Replay only owner commits recovered before the connection-local triggers existed.
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .exec(`UPDATE inventory_values SET value=value WHERE collection='validations'
           AND key IN (SELECT key FROM inventory_values WHERE collection='recovered-outbox')
           AND json_extract(value,'$.sha256')=(SELECT r.value FROM inventory_values r WHERE r.collection='recovered-outbox' AND r.key=inventory_values.key);
           DELETE FROM inventory_values WHERE collection='recovered-outbox'; COMMIT;`);
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
    }
    if (flight?.settings.direction === "send") this.seedRoots(flight.peer);
    // One-time wakeup for the old grant-blocked backlog. Preserve live leases,
    // conflicts, receipts and backoff on subsequent restarts.
    if (flight && store.v3 && store.operator) {
      const key = "replica-index-wakeup:" + this.ns + ":" + flight.peer;
      if (!store.journal.meta.has(key)) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const at = now();
          this.db.prepare(`UPDATE mesh_outbox SET due=?
            WHERE peer=? AND ns=? AND state='pending' AND lease IS NULL
            AND detail='retry' AND due>?`).run(at, flight.peer, this.ns, at);
          store.journal.meta.set(key, true);
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      }
    }
  }
  // The first flight predates the outbox. Probe at most 32 primary keys,
  // preserving acknowledgements, conflicts, leases and retry deadlines.
  seedRoots(peer) {
    const remember = this.db.prepare(
      "INSERT INTO mesh_publications(peer,ns,code,sha) VALUES(?,?,?,?) ON CONFLICT(peer,ns,code) DO UPDATE SET sha=excluded.sha WHERE sha!=excluded.sha",
    );
    const queue = this.db.prepare(
      "INSERT INTO mesh_outbox(peer,ns,code,sha,state,due,attempts,updated) VALUES(?,?,?,?,'pending',?,0,?) ON CONFLICT(peer,ns,code) DO UPDATE SET sha=excluded.sha,state='pending',due=excluded.due,attempts=0,lease=NULL,detail=NULL,updated=excluded.updated WHERE mesh_outbox.sha!=excluded.sha OR mesh_outbox.state='superseded'",
    );
    const now = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (let n = 0; n < 32; n++) {
        const code = n.toString(4).padStart(3, "0");
        if (!this.flight.eligible(code)) continue;
        const r = this.store.inventory.get(code);
        if (r?.status !== "ready" || !this.store.is_validated(code, r.sha256))
          continue;
        remember.run(peer, this.ns, code, r.sha256);
        queue.run(peer, this.ns, code, r.sha256, now, now);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  check(peer) {
    if (!this.peers.has(peer)) throw fail("invalid_mesh_request", 403);
  }
  claim(peer) {
    this.check(peer);
    const settings = this.settings.get(peer);
    if (!settings.enabled || settings.direction === "receive")
      return { records: [] };
    const now = this.now(),
      lease = randomUUID(),
      records = [];
    const rows = this.db
      .prepare(
        `SELECT code,sha FROM mesh_outbox WHERE peer=? AND ns=? AND state='pending'
      AND due<=? AND length(code)<=? ORDER BY due,code LIMIT ?`,
      )
      .all(peer, this.ns, now, settings.maxLevel ?? 34, settings.batch + 1);
    if (!rows.length) return { records };
    // Keep at least a quarter of each lease for the oldest outstanding copies.
    const hot = this.store.operator && this.store.recentMeshes;
    if (hot && hot.entries.size && rows.length > settings.batch) {
      const fresh = this.db.prepare(
        "SELECT code,sha FROM mesh_outbox WHERE peer=? AND ns=? AND state='pending' AND due<=? AND length(code)<=? ORDER BY due DESC,code DESC LIMIT ?"
      ).all(peer, this.ns, now, settings.maxLevel ?? 34, settings.batch);
      const selected = new Set(rows.map(r => r.code));
      rows.splice(Math.ceil(settings.batch / 4), 0, ...fresh.filter(r =>
        !selected.has(r.code) && hot.get(r.code, r.sha)));
    }
    const update = this.db.prepare(
      `UPDATE mesh_outbox SET state=?,lease=?,due=?,attempts=attempts+1,updated=? WHERE peer=? AND ns=? AND code=?`,
    );
    let bytes = 0,
      more = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { code, sha } of rows) {
        const r = this.store.inventory.get(code);
        if (!this.store.is_validated(code, sha)) {
          update.run("superseded", null, 0, now, peer, this.ns, code);
          continue;
        }
        if (
          records.length === settings.batch ||
          bytes + r.compressed_bytes > MESH_BATCH_BYTES
        ) {
          more = true;
          break;
        }
        bytes += r.compressed_bytes;
        records.push({
          ...window_fields(r, this.store.inventory.profile),
          short_code: code,
          status: "ready",
          bytes: r.compressed_bytes,
          sha256: sha,
        });
        update.run("pending", lease, now + 300000, now, peer, this.ns, code);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return {
      lease,
      records,
      ...(more && this.store.v3 && this.store.operator && { more: true }),
      parallel: settings.parallel,
      retry: settings.retry,
    };
  }
  owns(peer, lease, record) {
    this.check(peer);
    return (
      typeof lease === "string" &&
      !!this.db
        .prepare(
          "SELECT 1 FROM mesh_outbox WHERE lease=? AND peer=? AND ns=? AND code=? AND sha=? AND due>?",
        )
        .get(lease, peer, this.ns, record.short_code, record.sha256, this.now())
    );
  }
  finish({ peer, lease, results, timings }) {
    const start = performance.now();
    this.check(peer);
    if (
      typeof lease !== "string" ||
      !Array.isArray(results) ||
      results.length >
        (this.store.v3 && this.store.operator
          ? OPERATOR_REPLICATION_FILES
          : MESH_BATCH_FILES) ||
      results.some(
        (r) =>
          !r ||
          !["stored", "duplicate", "conflict", "retry"].includes(r.status) ||
          typeof r.code !== "string" ||
          typeof r.sha256 !== "string",
      )
    )
      throw fail("invalid_mesh_request", 400);
    const now = this.now(),
      update = this.db.prepare(`UPDATE mesh_outbox SET state=?,lease=NULL,
          due=?+CASE WHEN detail='retry' THEN min(3600000, ?*(1 << min(4,attempts-1))) ELSE ? END,
          detail=?,updated=?
     WHERE lease=? AND peer=? AND ns=? AND code=? AND sha=? AND due>?`);
    const accepted = [];
    const delay = this.settings.get(peer).retry * 1000;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of results) {
        if (this.store.v3 && !this.store.is_validated(r.code, r.sha256))
          continue;
        const state =
          r.status === "retry"
            ? "pending"
            : r.status === "conflict"
              ? "conflict"
              : "delivered";
        const changed = update.run(
          state,
          now,
          delay,
          delay,
          r.status,
          now,
          lease,
          peer,
          this.ns,
          r.code,
          r.sha256,
          now,
        ).changes;
        if (changed) accepted.push(r);
      }
      if (accepted.length) this.settings.record(peer, accepted, now);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    for (const r of accepted)
      if (r.status === "stored" || r.status === "duplicate")
        this.store.recentMeshes?.drop(r.code);
    if (accepted.length && timings && this.store.v3 && this.store.operator) {
      const metrics = this.store.productionMetrics?.stream(accepted[0].code.length, "replica");
      for (const stage of ["replica_offer_ms", "replica_transfer_ms", "replica_batch_ms"])
        metrics?.record(stage, timings[stage]);
      metrics?.record("replica_finish_ms", performance.now() - start);
    }
    return { count: accepted.length };
  }
}
