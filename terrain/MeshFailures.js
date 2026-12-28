import { reject } from "./Publication.js";

// Only final tile outcomes enter the registry. This table deliberately has
// no foreign key to the rolling 50-job receipt window.
export default class MeshFailures {
  constructor(p) {
    this.p = p;
    this.db = p.db;
    this.ns = p.ns;
    this.db.exec(`CREATE TABLE IF NOT EXISTS mesh_failures(
      ns TEXT, code TEXT, level INTEGER, tile TEXT, job TEXT,
      reason TEXT, diagnostic TEXT, attempts INTEGER,
      first_at INTEGER, last_at INTEGER, status TEXT, closed_at INTEGER,
      PRIMARY KEY(ns,code));
      CREATE INDEX IF NOT EXISTS mesh_failure_list ON mesh_failures(ns,status,last_at DESC,code);
      CREATE INDEX IF NOT EXISTS mesh_failure_queue ON mesh_failures(ns,status,level,code);
      CREATE TABLE IF NOT EXISTS mesh_source_incidents(
        ns TEXT, code TEXT, job TEXT, source TEXT, client TEXT, diagnostic TEXT, at INTEGER,
        PRIMARY KEY(ns,code,job));
      CREATE TABLE IF NOT EXISTS mesh_source_blocks(ns TEXT,code TEXT,job TEXT,block TEXT, PRIMARY KEY(ns,code,job));
      CREATE INDEX IF NOT EXISTS mesh_source_lookup ON mesh_source_incidents(ns,source);
      CREATE INDEX IF NOT EXISTS mesh_gap_lookup ON mesh_failures(ns,reason,level,status);
      CREATE TABLE IF NOT EXISTS mesh_failure_import(ns TEXT PRIMARY KEY);`);
    // An interrupted retry batch resumes through Production. Unstarted
    // requests are left open for explicit review after a restart.
    this.reset();
    if (
      this.db
        .prepare("SELECT 1 FROM mesh_failure_import WHERE ns=?")
        .get(this.ns)
    )
      return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare(
        "SELECT * FROM production_tiles WHERE job=? AND state IN ('failed','held')",
      );
      for (const job of [...p.jobs]
        .map(([, j]) => j)
        .filter((j) => j.namespace === p.ns)
        .sort((a, b) => a.started_at - b.started_at)) {
        for (const row of rows.iterate(job.id)) {
          if (p.store.inventory.get(row.code)?.status === "ready") continue;
          this.record(job, row, row.state, "historical", job.started_at);
        }
      }
      p.run("INSERT INTO mesh_failure_import VALUES(?)", this.ns);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  reset() {
    this.p.run(
      "UPDATE mesh_failures SET status='open' WHERE ns=? AND status='queued'",
      this.ns,
    );
  }
  // Dismissal hides a gap. Only explicit retries revisit it.
  gaps(level) {
    const codes = new Set(this.db.prepare(
      "SELECT code FROM mesh_failures WHERE ns=? AND reason='source_gap' AND level=? AND status!='resolved'"
    ).all(this.ns, level).map(row => row.code));
    for (const code of codes) {
      // Replication may already have filled a hole between discovery passes.
      if (!this.p.store.inventory.has_ready(code)) continue;
      this.p.run("UPDATE mesh_failures SET status='resolved',closed_at=? WHERE ns=? AND code=?",
        this.p.now(), this.ns, code);
      codes.delete(code);
    }
    return codes;
  }
  summary() {
    return this.db.prepare(
      "SELECT level,count(*) AS total FROM mesh_failures " +
      "WHERE ns=? AND reason='source_gap' AND status!='resolved' GROUP BY level ORDER BY level"
    ).all(this.ns);
  }
  knownSource(source, retryJob = null) {
    return !!this.db.prepare(
      "SELECT 1 FROM mesh_source_incidents i JOIN mesh_failures f USING(ns,code,job) " +
      "WHERE i.ns=? AND i.source=? AND f.reason='source_gap' AND f.status!='resolved' " +
      "AND (? IS NULL OR i.job=?) LIMIT 1"
    ).get(this.ns, source, retryJob, retryJob);
  }
  record(job, row, state, diagnostic, at = this.p.now(), incident) {
    if (
      state === "created" ||
      state === "reused" ||
      (state === "held" &&
        this.p.store.inventory.get(row.code)?.status === "ready")
    ) {
      this.p.run(
        "UPDATE mesh_failures SET status='resolved',closed_at=? WHERE ns=? AND code=? AND status!='resolved'",
        at,
        this.ns,
        row.code,
      );
      return;
    }
    if (incident)
      this.p.run("INSERT INTO mesh_source_incidents VALUES(?,?,?,?,?,?,?)",
        this.ns, row.code, job.id, incident.source_code, incident.client, diagnostic, at);
    if (incident?.block) this.p.run("INSERT INTO mesh_source_blocks VALUES(?,?,?,?)", this.ns, row.code, job.id, incident.block);
    this.p.run(
      `INSERT INTO mesh_failures VALUES(?,?,?,?,?,?,?,?,?,?,'open',NULL)
      ON CONFLICT(ns,code) DO UPDATE SET tile=excluded.tile,job=excluded.job,
      reason=excluded.reason, diagnostic=excluded.diagnostic,
      attempts=mesh_failures.attempts+excluded.attempts,last_at=excluded.last_at,
      status='open',closed_at=NULL`,
      this.ns,
      row.code,
      job.level,
      row.tile,
      job.id,
      incident ? "source_gap" :
      this.p.repairs && (state === "held" || job.plan?.repair)
        ? "repair_held"
        : state === "held"
          ? "legacy_review"
          : "attempts_exhausted",
      diagnostic || (this.p.repairs ? "repair_held" : "legacy_review"),
      row.attempts,
      at,
      at,
    );
  }
  list({ status = "open", page = "0" } = {}) {
    if (
      !["open", "dismissed", "resolved"].includes(status) ||
      typeof page !== "string" ||
      !/^\d{1,8}$/.test(page)
    )
      reject("Invalid failure filter", 400);
    const where =
      status === "open" ? "status IN ('open','queued')" : "status=?";
    const args = status === "open" ? [this.ns] : [this.ns, status];
    const total = this.db
      .prepare(
        "SELECT count(*) AS n FROM mesh_failures WHERE ns=? AND " + where,
      )
      .get(...args).n;
    const index = Math.min(
      Number(page),
      Math.max(0, Math.ceil(total / 25) - 1),
    );
    const rows = this.db
      .prepare(
        `SELECT code,level,job,reason,diagnostic,attempts,first_at,last_at,status,closed_at
      FROM mesh_failures WHERE ns=? AND ${where} ORDER BY last_at DESC,code LIMIT 25 OFFSET ?`,
      )
      .all(...args, index * 25);
    const incident = this.db.prepare(
      "SELECT source AS source_code,client,block FROM mesh_source_incidents LEFT JOIN mesh_source_blocks USING(ns,code,job) WHERE ns=? AND code=? AND job=?"
    );
    for (const r of rows) {
      if (r.reason === "source_gap") Object.assign(r, incident.get(this.ns, r.code, r.job));
      r.assigned = this.p.store.levelPolicy?.permits(r.level) ?? true;
      r.ready = this.p.store.inventory.get(r.code)?.status === "ready";
      r.retryable = r.assigned && (r.ready || this.p.eligible(r.code));
    }
    return {
      rows,
      total,
      page: index,
      retryableCount: this.retryableCount(),
      queued: this.db
        .prepare(
          "SELECT count(*) AS n FROM mesh_failures WHERE ns=? AND status='queued'",
        )
        .get(this.ns).n,
    };
  }
  // Apply exactly the same level selection to the button and the write.
  bulkSelection() {
    const levels = this.p.store.levelPolicy?.levels;
    return {
      filter:
        "ns=? AND status='open' AND reason IN ('attempts_exhausted','source_gap') AND (? IS NULL OR level IN (SELECT value FROM json_each(?)))",
      args: [this.ns, levels == null ? null : 1, JSON.stringify(levels ?? [])],
    };
  }
  retryableCount() {
    const { filter, args } = this.bulkSelection();
    return this.db
      .prepare("SELECT count(*) AS n FROM mesh_failures WHERE " + filter)
      .get(...args).n;
  }
  change({ action, code, job } = {}) {
    const p = this.p;
    if (action === "retry-all") {
      const { filter, args } = this.bulkSelection();
      const count = p.run(
        "UPDATE mesh_failures SET status='queued' WHERE " + filter,
        ...args,
      ).changes;
      this.dispatch();
      return { count };
    }
    if (
      !["dismiss", "retry", "retry-source", "reopen"].includes(action) ||
      typeof code !== "string" ||
      typeof job !== "string"
    )
      reject("Invalid failure action", 400);
    const row = this.db
      .prepare(
        "SELECT status,level FROM mesh_failures WHERE ns=? AND code=? AND job=?",
      )
      .get(this.ns, code, job);
    if (!row || row.status !== (action === "reopen" ? "dismissed" : "open"))
      reject("Failure changed");
    p.store.levelPolicy?.require(row.level);
    if (action === "retry-source") {
      const result = p.run(
        "UPDATE mesh_failures SET status='queued' WHERE ns=? AND level=? AND status='open' " +
        "AND reason='source_gap' AND (code,job) IN (SELECT code,job FROM mesh_source_incidents " +
        "WHERE ns=? AND source=(SELECT source FROM mesh_source_incidents WHERE ns=? AND code=? AND job=?))",
        this.ns, row.level, this.ns, this.ns, code, job);
      if (!result.changes) reject("Failure changed");
      this.dispatch();
      return {count:result.changes};
    }
    if (
      action === "retry" &&
      p.store.inventory.get(code)?.status !== "ready" &&
      !p.eligible(code)
    )
      reject("Legacy review required");
    const status = { dismiss: "dismissed", retry: "queued", reopen: "open" }[
      action
    ];
    p.run(
      "UPDATE mesh_failures SET status=?,closed_at=? WHERE ns=? AND code=?",
      status,
      action === "dismiss" ? p.now() : null,
      this.ns,
      code,
    );
    if (action === "retry") this.dispatch();
    return { count: 1 };
  }
  dispatch() {
    const p = this.p;
    if (p.active) return;
    const next = this.db
      .prepare(
        "SELECT level FROM mesh_failures WHERE ns=? AND status='queued' ORDER BY level LIMIT 1",
      )
      .get(this.ns);
    if (!next) return;
    try {
      if (
        p.sync.has_active_jobs() ||
        p.store.sync_owner ||
        p.store.journal.pending.size
      )
        reject("Mesh production busy");
      const tiles = this.db
        .prepare(
          "SELECT tile FROM mesh_failures WHERE ns=? AND status='queued' AND level=? ORDER BY code LIMIT 64",
        )
        .all(this.ns, next.level)
        .map((r) => JSON.parse(r.tile));
      const plan = p.targets.batch(
        {},
        { focal_point: { x: 0, y: 0 }, scope: 4, aspect_ratio: 1 },
        next.level,
        tiles,
      );
      p.enqueue({ ...plan, failure_retry: true });
    } catch (e) {
      this.reset();
      throw e;
    }
  }
}
