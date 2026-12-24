import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { digest, reject } from "./Publication.js";

// Explicit maintenance passes only. C6 supplies a frozen, sorted code stream
// and the idempotent per-file audit. A cursor records scheduling progress,
// never proof of file validity. A crash may repeat the last audit.
export default class MeshMigration {
  constructor(production) {
    this.p = production;
    this.passes = new SqliteCollection(
      production.db,
      "mesh-migration-" + production.ns,
    );
  }
  async correct({ id, owners = [this.p], candidates = [] }) {
    const { correct_meshes } = await import("./MeshAudit.js");
    return correct_meshes({ id, owners, candidates });
  }
  checkpoint(id, code) {
    return new SqliteCollection(
      this.p.db,
      "mesh-audit-" + this.p.ns + "-" + id,
    ).get(code);
  }
  async acceptance({ id, retire = false, on_issue } = {}) {
    if (
      typeof id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
      typeof retire !== "boolean"
    )
      reject("invalid acceptance pass", 400);
    const { audit_acceptance } = await import("./MeshAcceptance.js");
    const check = this.reserve();
    const { store } = this.p;
    try {
      return await store.enqueue(async () => {
        check();
        const report = await audit_acceptance(this.p, id, on_issue);
        check();
        if (retire && report.passed) {
          store.journal.meta.set("mesh_retirement", {
            id,
            namespace: this.p.ns,
            sequence: store.journal.sequence,
          });
          delete this.p.migration;
          report.retired = true;
        }
        return report;
      });
    } finally {
      this.running = false;
    }
  }
  // Every publication has already been validated against the numerical
  // snapshot. Check those receipts here. The paired comparison separately
  // hashes every served file on both machines before advancing.
  async flightCheck(level) {
    const { store, targets, ns } = this.p;
    if (!store.v3 || !store.flight || level !== store.fresh.last || level < 6)
      reject("Invalid v3 flight level", 400);
    const guard = this.reserve(true);
    try {
      return await store.enqueue(async () => {
        const revision = store.inventory.revision;
        const check = () => {
          guard(level);
          if (!targets.config.paused || store.inventory.revision !== revision)
            reject("Flight changed during verification");
        };
        check();
        store.journal.meta.delete("flight-audit");
        const expected = store.fresh.counts[level];
        let indexed = 0;
        for (const code of store.window_index.codes()) {
          if (code.length !== level) continue;
          if (!store.is_validated(code))
            reject("Invalid flight receipt " + code);
          store.assert_window(code, store.inventory.get(code));
          if (++indexed % 256 === 0) {
            await new Promise((resolve) => setImmediate(resolve));
            check();
          }
        }
        check();
        const row = store.inventory
          .summary()
          .levels.find((r) => r.level === level);
        if (
          indexed !== expected ||
          row?.ready !== expected ||
          row.total !== expected
        )
          reject("Incomplete v3 flight");
        store.journal.meta.set("flight-audit", {
          level,
          revision,
          coverage: store.fresh.coverage,
        });
        return {
          namespace: ns,
          level,
          passed: true,
          levels: [{ level, indexed }],
        };
      });
    } finally {
      this.running = false;
    }
  }
  async freshAcceptance(level, on_issue) {
    const { store, targets } = this.p;
    if (!store.fresh || !Number.isInteger(level) || !store.fresh.counts[level])
      reject("Invalid fresh level", 400);
    const { audit_acceptance } = await import("./MeshAcceptance.js");
    const guard = this.reserve(true);
    const check = () => {
      guard();
      if (!targets.config.paused) reject("Pause discovery for fresh audit");
    };
    try {
      return await store.enqueue(async () => {
        check();
        if (store.flight && level === store.fresh.last) {
          store.flight.preview = null;
          store.journal.meta.delete("flight-audit");
        }
        const report = await audit_acceptance(
          this.p,
          "fresh-" + level,
          on_issue,
          level,
        );
        check();
        if (report.passed && store.flight && level === store.fresh.last) {
          store.journal.meta.set("flight-audit", {
            level,
            revision: store.inventory.revision,
            coverage: store.fresh.coverage,
          });
        }
        return report;
      });
    } finally {
      this.running = false;
    }
  }
  reserve(allowPaused = false) {
    const p = this.p,
      { store } = p;
    if (store.migration_retired) reject("mesh migration retired");
    if (p.busy() || p.sync.has_active_jobs()) reject("mesh production busy");
    const policy = store.levelPolicy?.state?.revision;
    const index = store.window_index;
    const guard = (level, ownIntent) => {
      const blocked = p.repairs.blocked(ownIntent, allowPaused);
      if (blocked) reject(blocked);
      if (level != null) store.levelPolicy?.require(level);
      if (
        store.window_index !== index ||
        policy !== store.levelPolicy?.state?.revision
      )
        reject("migration inputs changed");
    };
    guard();
    this.running = true;
    return guard;
  }
  async run({ id, level, codes, audit }) {
    const p = this.p,
      { store } = p;
    if (
      typeof id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
      !Number.isInteger(level) ||
      level < 2 ||
      level > 34 ||
      typeof codes !== "function" ||
      typeof audit !== "function"
    )
      reject("invalid migration pass", 400);
    const key = id + "/" + level;
    const state = this.passes.get(key) ?? { after: "", processed: 0 };
    const check = this.reserve();
    const guard = () => check(level);
    try {
      guard();
      for await (const code of codes(state.after)) {
        if (
          typeof code !== "string" ||
          code.length !== level ||
          !/^[01][0-3]+$/.test(code) ||
          code <= state.after
        )
          reject("invalid migration order", 400);
        await store.enqueue(async () => {
          guard();
          // audit already owns the inventory queue. Pass guard to publish.
          await audit(code, guard);
          guard();
          const record = store.inventory.get(code);
          if (!record || !store.is_validated(code, record.sha256))
            reject("migration validation missing");
          store.assert_window(code, record);
          const bytes = await p.sync.read_bytes(await p.sync.filename(code));
          guard();
          if (digest(bytes) !== record.sha256) reject("migration file changed");
          state.after = code;
          state.processed++;
          this.passes.set(key, state);
        });
      }
      return state;
    } finally {
      this.running = false;
    }
  }
}
