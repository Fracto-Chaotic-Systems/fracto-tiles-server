// The inventory owns the durable queue. Production owns the running batch,
// lease recovery and compare-before-replace publication. Never dequeue on claim.
export default class MeshRepairs {
  constructor(p) {
    this.p = p;
    this.due = p.db.prepare(`SELECT code FROM mesh_repairs
      WHERE ns=? AND level=? AND retry_at<=? ORDER BY retry_at,code LIMIT 32`);
    this.lookup = p.db.prepare(
      "SELECT retry_at FROM mesh_repairs WHERE ns=? AND code=?",
    );
    const refresh = () => {
      p.targets.reset();
      // An index activation or restart may restore a removed centre.
      p.run(
        "UPDATE mesh_repairs SET retry_at=0,reason=NULL WHERE ns=? AND reason='centre_missing'",
        p.ns,
      );
    };
    refresh();
    p.store.on("coverage", refresh);
    this.timer = setInterval(() => {
      try {
        this.run();
        this.error = null;
      } catch {
        this.error = "repair_dispatch_failed";
      }
    }, 5000);
    this.timer.unref();
    p.store.once("closing", () => {
      clearInterval(this.timer);
      p.store.off("coverage", refresh);
    });
  }
  eligible(code) {
    const { store, ns } = this.p;
    if (
      store.journal.pending.has(code) ||
      store.window_index.has(code) !== true
    )
      return false;
    const row = store.inventory.get(code);
    if (!row) return true;
    if (row.namespace !== ns || row.status !== "stale" || !row.window_sha256)
      return false;
    return (
      !this.p.targets.config.paused &&
      this.lookup.get(ns, code)?.retry_at <= this.p.now()
    );
  }
  defer(code, reason) {
    const p = this.p;
    // Bound the exponential delay even for indefinitely missing sources.
    return p.run(
      `UPDATE mesh_repairs SET reason=?,retry_at=?+min(3600000,30000*(1<<min(attempts,7))),
      attempts=attempts+1 WHERE ns=? AND code=?`,
      reason,
      p.now(),
      p.ns,
      code,
    ).changes;
  }
  blocked(ownIntent, allowPaused = false) {
    const { store, targets } = this.p;
    if (targets.config.paused && !allowPaused) return "paused";
    if (store.journal.failure) return "inventory_failed";
    const pending = store.journal.pending;
    if (
      pending.size &&
      !(ownIntent && pending.size === 1 && pending.has(ownIntent))
    )
      return "pending_publication";
    if (store.sync_owner || store.paged_sync_owner) return "sync_active";
    return null;
  }
  view() {
    const { db, ns, store } = this.p;
    const levels = db
      .prepare(
        `SELECT level,count(*) AS total,min(retry_at) AS retry_at
      FROM mesh_repairs WHERE ns=? GROUP BY level`,
      )
      .all(ns);
    for (const row of levels)
      row.assigned = store.levelPolicy?.permits(row.level) ?? true;
    return {
      total: levels.reduce((sum, row) => sum + row.total, 0),
      levels,
      blocked: this.error || this.blocked(),
      deferred: db
        .prepare(
          `SELECT code,reason,attempts,retry_at FROM mesh_repairs
        WHERE ns=? AND reason IS NOT NULL ORDER BY retry_at,code LIMIT 25`,
        )
        .all(ns),
    };
  }
  run() {
    const p = this.p;
    if (p.busy() || this.blocked() || p.sync.has_active_jobs()) return;
    for (let level = 2; level <= 34; level++) {
      if (p.store.levelPolicy && !p.store.levelPolicy.permits(level)) continue;
      const tiles = [];
      const due = this.due.all(p.ns, level, p.now());
      if (!due.length) continue;
      const gaps = p.store.operator ? p.failures.gaps(level) : null;
      for (const { code } of due) {
        if (p.store.window_index.has(code) !== true) {
          this.defer(code, "centre_missing");
          continue;
        }
        if (!this.eligible(code) || gaps?.has(code)) continue;
        const { bounds, sha256 } = p.store.inventory.get(code);
        tiles.push({
          short_code: code,
          expected_sha256: sha256,
          bounds,
          instances: [{ bounds, mirror_y: false }],
        });
      }
      if (tiles.length) {
        const region = {
          focal_point: { x: 0, y: 0 },
          scope: 4,
          aspect_ratio: 1,
        };
        return p.enqueue({
          ...p.targets.batch({}, region, level, tiles),
          repair: true,
        });
      }
    }
  }
}
