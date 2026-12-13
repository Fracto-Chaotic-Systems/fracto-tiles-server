import { randomUUID } from "node:crypto";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { check_division } from "@fracto/sdk/terrain/LevelAssignment.js";

const conflict = (code = "mesh_assignment_changed") => {
  throw Object.assign(Error(code), { code, status: 409 });
};
export class LevelPolicy {
  constructor(store) {
    this.store = store;
    this.id = store.inventory.epoch;
    this.db = new SqliteCollection(
      store.journal.db,
      "mesh-production-settings",
    );
    this.state = this.db.get("division") ?? {
      revision: this.id,
      levels: null,
      partner: null,
      pending: false,
    };
  }
  get levels() {
    return this.state.pending ? [] : this.state.levels;
  }
  permits(level) {
    return this.levels === null || this.levels.includes(level);
  }
  require(level) {
    if (!this.permits(level)) conflict("mesh_level_not_assigned");
  }
  apply(body, busy) {
    const current = this.state;
    const status = () => ({
      id: this.id,
      ...this.state,
      busy: !!(
        busy() ||
        this.store.sync_owner ||
        this.store.journal.pending.size ||
        this.store.journal.db
          .prepare(
            "SELECT 1 FROM inventory_values WHERE collection='production-jobs' AND json_extract(value,'$.status')='running' LIMIT 1",
          )
          .get()
      ),
    });
    if (body?.action === "status") return status();
    if (status().busy) conflict("mesh_jobs_active");
    if (!body || body.id !== this.id || body.revision !== current.revision)
      conflict();
    let next;
    if (body.action === "release") {
      if (!current.partner || current.partner !== body.partner ||
          current.pending || current.levels?.length !== 0)
        conflict("mesh_assignment_changed");
      // An unpaired host must remain paused until a new division commits.
      next = { partner: null, levels: [], pending: false };
    } else if (body.action === "prepare") {
      if (
        typeof body.partner !== "string" ||
        !body.partner ||
        body.partner === this.id ||
        (current.partner && current.partner !== body.partner)
      )
        conflict("mesh_partner_mismatch");
      const [levels] = check_division(body.levels, body.other);
      next = { partner: body.partner, levels, pending: true };
    } else if (
      body.action === "commit" &&
      current.pending &&
      body.partner === current.partner
    ) {
      next = { ...current, pending: false };
    } else conflict();
    next.revision = randomUUID();
    this.db.set("division", next);
    this.state = next;
    return status();
  }
}

export function level_handler(policy, busy, production) {
  return (req, res) => {
    try {
      const result = policy.apply(req.body, busy);
      if (req.body.action !== "status") production?.targets.reset();
      res.json(result);
    } catch (error) {
      res
        .status(error.status || 503)
        .json({ error: error.status ? error.code : "mesh_assignment_failed" });
    }
  };
}
