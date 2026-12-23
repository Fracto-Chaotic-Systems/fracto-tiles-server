import { window_fields } from "@fracto/sdk/terrain/Dependencies.js";
import { randomUUID } from "node:crypto";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { mesh_sync_error as fail } from "@fracto/sdk/terrain/SyncProtocol.js";

export const CHECK_SIZE = 64;
const INTERVAL = 15 * 60_000,
  PAGE_DELAY = 10_000;

// The publication list is independent of delivery state. Only validations
// eligible while sending was enabled enter it. Older installations can
// also walk their retained outbox without a migration scan at startup.
export class Reconciliation {
  constructor(queue) {
    this.q = queue;
    this.state = new SqliteCollection(queue.db, "mesh-reconciliation");
    queue.db.exec(`CREATE TABLE IF NOT EXISTS mesh_publications(
     peer TEXT, ns TEXT, code TEXT, sha TEXT, PRIMARY KEY(peer,ns,code)
   ) WITHOUT ROWID`);
    this.pages = ["mesh_publications", "mesh_outbox"].map((table) => ({
      end: queue.db.prepare(
        "SELECT code FROM " +
          table +
          " WHERE peer=? AND ns=? ORDER BY code DESC LIMIT 1",
      ),
      rows: queue.db.prepare(
        "SELECT code,sha FROM " +
          table +
          " WHERE peer=? AND ns=? AND code>? AND code<=? ORDER BY code LIMIT ?",
      ),
    }));
    this.delivery = queue.db.prepare(
      "SELECT state FROM mesh_outbox WHERE peer=? AND ns=? AND code=?",
    );
    this.remember = queue.db.prepare(
      "INSERT OR IGNORE INTO mesh_publications(peer,ns,code,sha) VALUES(?,?,?,?)",
    );
    this.restore = queue.db
      .prepare(`INSERT INTO mesh_outbox(peer,ns,code,sha,state,due,attempts,lease,detail,updated)
     VALUES(?,?,?,?,?,?,0,NULL,'reconciled',?)
     ON CONFLICT(peer,ns,code) DO UPDATE SET state=excluded.state,due=excluded.due,
       attempts=0,lease=NULL,detail=excluded.detail,updated=excluded.updated
     WHERE mesh_outbox.sha=excluded.sha AND mesh_outbox.state!='pending' AND mesh_outbox.state!=excluded.state`);
  }
  key(peer) {
    return JSON.stringify([this.q.ns, peer]);
  }
  summary(peer) {
    const s = this.state.get(this.key(peer)) ?? {};
    return {
      checked: s.checked ?? 0,
      repairs: s.repairs ?? 0,
      checkFailures: s.failures ?? 0,
      lastCheck: s.lastCheck ?? null,
      lastCheckFailure: s.lastFailure ?? null,
    };
  }
  next(peer) {
    const q = this.q,
      settings = q.settings.get(peer);
    if (
      !settings.enabled ||
      settings.direction === "receive" ||
      q.store.sync_owner
    )
      return;
    const now = q.now(),
      key = this.key(peer);
    let s = this.state.get(key);
    if (!s) {
      this.state.set(key, { due: now + 60_000 });
      return;
    }
    if (now < s.due) return;
    if (!s.end) {
      s.end = this.pages
        .map((p) => p.end.get(peer, q.ns)?.code ?? "")
        .sort()
        .pop();
      s.after = "";
    }
    const candidates = new Map();
    for (const page of this.pages) {
      for (const row of page.rows.all(peer, q.ns, s.after, s.end, CHECK_SIZE)) {
        if (!candidates.has(row.code)) candidates.set(row.code, row.sha);
      }
    }
    const codes = [...candidates.keys()].sort().slice(0, CHECK_SIZE);
    const records = [];
    for (const code of codes) {
      const sha = candidates.get(code),
        delivery = this.delivery.get(peer, q.ns, code);
      if (
        (q.flight && !q.flight.eligible(code)) ||
        delivery?.state === "pending" ||
        !q.store.is_validated(code, sha)
      )
        continue;
      const r = q.store.inventory.get(code);
      records.push({
        ...window_fields(r, q.store.inventory.profile),
        short_code: code,
        status: "ready",
        sha256: sha,
        bytes: r.compressed_bytes,
      });
    }
    s.page = {
      revision: settings.revision,
      lease: randomUUID(),
      records,
      last: codes.at(-1) ?? s.end,
    };
    s.due = now + 90_000;
    if (!records.length) {
      this.advance(key, s, now);
      return;
    }
    this.state.set(key, s);
    return { lease: s.page.lease, records };
  }
  advance(key, s, now) {
    s.checked = (s.checked ?? 0) + s.page.records.length;
    s.after = s.page.last;
    delete s.page;
    if (s.after >= s.end) {
      s.end = null;
      s.lastCheck = now;
      s.due = now + INTERVAL;
    } else s.due = now + PAGE_DELAY;
    this.state.set(key, s);
  }
  finish({ peer, lease, results }) {
    const q = this.q,
      key = this.key(peer),
      settings = q.settings.get(peer);
    const s = this.state.get(key),
      now = q.now();
    if (!s?.page || s.page.lease !== lease || s.due <= now)
      return { accepted: false };
    if (
      s.page.revision !== settings.revision ||
      q.store.sync_owner ||
      results == null
    ) {
      if (results == null) {
        s.failures = (s.failures ?? 0) + 1;
        s.lastFailure = now;
      }
      delete s.page;
      s.due = now + settings.retry * 1000;
      this.state.set(key, s);
      return { accepted: false };
    }
    const records = s.page.records;
    if (
      !Array.isArray(results) ||
      results.length !== records.length ||
      results.some(
        (r, i) =>
          r?.code !== records[i].short_code ||
          r.sha256 !== records[i].sha256 ||
          !["missing", "duplicate", "conflict", "retry"].includes(r.status),
      )
    )
      throw fail("invalid_mesh_request", 400);
    let queued = 0;
    q.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { code, sha256, status } of results) {
        if (status === "retry" || !q.store.is_validated(code, sha256)) continue;
        this.remember.run(peer, q.ns, code, sha256);
        const state =
          status === "missing"
            ? "pending"
            : status === "duplicate"
              ? "delivered"
              : "conflict";
        const changed = this.restore.run(
          peer,
          q.ns,
          code,
          sha256,
          state,
          now,
          now,
        ).changes;
        if (state === "pending") queued += changed;
      }
      s.repairs = (s.repairs ?? 0) + queued;
      this.advance(key, s, now);
      q.db.exec("COMMIT");
    } catch (e) {
      q.db.exec("ROLLBACK");
      throw e;
    }
    return { accepted: true, queued };
  }
}
