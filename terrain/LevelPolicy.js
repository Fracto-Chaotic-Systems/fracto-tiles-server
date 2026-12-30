import { operatorPage } from "./OperatorLevels.js";
import { takeOver, acceptTakeover, saveOperator } from "./OperatorTakeover.js";
import { MeshMembership } from "./Membership.js";
import { randomUUID } from "node:crypto";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import {
  LEVEL_POLICY_PROTOCOL,
  normalize_levels,
  policy_error as fail,
  policy_members,
  policy_operation,
  policy_id,
} from "@fracto/sdk/terrain/LevelAssignment.js";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Settings and durable participant grants belong to the inventory owner. */
export class LevelPolicy {
  constructor(
    store,
    { group = process.env.FRACTO_MESH_GROUP_ID || "default" } = {},
  ) {
    this.store = store;
    this.sql = store.journal.db;
    this.db = new SqliteCollection(this.sql, "mesh-production-settings");
    this.operations = new SqliteCollection(this.sql, "mesh-level-operations");
    this.participants = new SqliteCollection(
      this.sql,
      "mesh-level-participants",
    );
    this.boot = randomUUID();
    this.ready = false;
    this.hold = "mesh_policy_starting";
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mesh_level_claims(
      level INTEGER PRIMARY KEY, owner TEXT NOT NULL, operation TEXT NOT NULL, sequence INTEGER NOT NULL)`);
    this.state = this.db.get("policy-v1");
    if (!this.state) {
      const legacy = this.db.get("division");
      this.state = {
        schema_version: 1,
        server_id: randomUUID(),
        group_id: policy_id(group),
        revision: randomUUID(),
        levels:
          legacy && !legacy.pending && legacy.levels !== null
            ? normalize_levels(legacy.levels)
            : [],
        migration: legacy
          ? legacy.pending || legacy.levels === null
            ? "paused"
            : "candidate"
          : "new",
        sequence: 0,
        membership_revision: null,
        members: null,
        peer_revision: null,
        operation_id: null,
      };
      this.db.set("policy-v1", this.state);
    }
    this.id = this.state.server_id;
    this.membership = new MeshMembership(this);
    if (this.state.resume_blocked) this.hold = this.state.resume_blocked;
    if (!this.state.managed_membership && this.state.group_id !== group)
      this.hold = "mesh_membership_changed";
  }
  transaction(fn) {
    const previous = structuredClone(this.state),
      ready = this.ready,
      hold = this.hold;
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.set("policy-v1", this.state);
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      this.state = previous;
      this.ready = ready;
      this.hold = hold;
      throw error;
    }
  }
  get levels() {
    return (!this.store.freshMembers ||
      same(this.store.freshMembers, this.state.members)) &&
      this.ready &&
      !this.hold &&
      !this.state.operation_id &&
      !this.membership.blocked
      ? this.state.levels
      : [];
  }
  hasClaim(level, owner) {
    const row = this.sql
      .prepare(
        "SELECT operation FROM mesh_level_claims WHERE level=? AND owner=?",
      )
      .get(level, owner);
    return (
      !!row &&
      this.participants.get(owner + ":" + row.operation)?.phase === "committed"
    );
  }
  permits(level) {
    return (
      this.levels.includes(level) &&
      (!this.store.fresh || !!this.store.fresh.counts[level])
    );
  }
  require(level) {
    if (!this.permits(level)) throw fail("mesh_level_not_assigned");
  }
  busy(busy = () => false) {
    return !!(
      busy() ||
      this.store.sync_owner ||
      this.store.journal.pending.size ||
      (this.ready &&
        this.sql
          .prepare(
            "SELECT 1 FROM inventory_values WHERE collection='production-jobs' AND json_extract(value,'$.status')='running' LIMIT 1",
          )
          .get())
    );
  }
  status(busy) {
    return {
      ...this.state,
      ...(this.store.v3 &&
        this.store.flight && {
          operator_v3: {
            local: true,
            replica_index: true,
            enabled: !!this.store.operator,
            run: this.store.fresh.run,
            counts: this.store.fresh.counts,
            digests: Object.fromEntries(
              Object.keys(this.store.fresh.counts).map((level) => [
                level,
                this.store.journal.meta.get("operator-level-" + level) ??
                  this.store.fresh.extensions?.find(
                    (x) => x.level === Number(level),
                  )?.windows ??
                  this.store.fresh.proof,
              ]),
            ),
          },
        }),
      membership_protocol: 1,
      membership_pending: this.membership.blocked,
      membership: this.membership.summary(),
      id: this.id,
      protocol: LEVEL_POLICY_PROTOCOL,
      boot_id: this.boot,
      effective_levels: this.levels,
      hold: this.hold,
      pending: !!this.state.operation_id,
      busy: this.busy(busy),
    };
  }
  operation(id) {
    return this.operations.get(policy_id(id)) ?? null;
  }
  apply(body, busy = () => false) {
    if (!body || typeof body.action !== "string")
      throw fail("invalid_mesh_request", 400);
    if (body.action === "status") return this.status(busy);
    if (body.action === "operation")
      return { operation: this.operation(body.id) };
    if (body.action === "outstanding")
      return {
        operations: this.sql
          .prepare(
            "SELECT value FROM inventory_values WHERE collection='mesh-level-operations' AND json_extract(value,'$.delivered')=0 ORDER BY json_extract(value,'$.operation.sequence') LIMIT 8",
          )
          .all()
          .map((row) => JSON.parse(row.value)),
      };
    if (body.action === "hold") {
      return this.transaction(() => {
        this.hold = body.reason || "mesh_policy_starting";
        // A known conflict must not disappear merely because this process restarts.
        if (this.hold !== "mesh_policy_starting")
          this.state.resume_blocked = this.hold;
        return this.status(busy);
      });
    }
    if (body.action.startsWith("membership-")) {
      if (
        [
          "membership-config",
          "membership-status",
          "membership-join-private",
          "membership-request-private",
          "membership-record",
          "membership-outstanding",
          "membership-check-invite",
          "membership-verify",
          "membership-request-token",
        ].includes(body.action)
      )
        return this.membership.apply(body.action, body, busy);
      return this.transaction(() =>
        this.membership.apply(body.action, body, busy),
      );
    }
    if (
      this.membership.blocked &&
      [
        "configure",
        "activate",
        "resume",
        "begin",
        "grant",
        "commit",
        "reserve",
        "takeover",
        "operator-save",
        "accept-takeover",
      ].includes(body.action)
    )
      throw fail("mesh_membership_pending", 409);
    const result = this.transaction(() => this.change(body, busy));
    return result ?? this.status(busy);
  }
  change(body, busy) {
    const state = this.state;
    switch (body.action) {
      case "operator-save":
        return saveOperator(this, body, busy);
      case "takeover":
        return takeOver(this, body, busy);
      case "accept-takeover":
        return acceptTakeover(this, body);
      case "configure": {
        const members = policy_members(body.members);
        if (
          (this.store.freshMembers && !same(this.store.freshMembers, members)) ||
          !members.includes(this.id) ||
          state.group_id !== body.group_id ||
          (state.members &&
            (!same(state.members, members) ||
              state.peer_revision !== body.peer_revision)) ||
          (state.membership_revision &&
            state.membership_revision !== body.membership_revision)
        )
          throw fail("mesh_membership_changed", 503);
        Object.assign(state, {
          members,
          membership_revision: policy_id(body.membership_revision),
          peer_revision: body.peer_revision,
        });
        break;
      }
      case "resume":
        // Availability recovery restores only this installation's durable ownership.
        // New claims and unfinished transitions still need their coordination barriers.
        if (
          state.migration !== "complete" ||
          !state.members?.includes(this.id) ||
          state.operation_id ||
          state.resume_blocked ||
          (this.hold && this.hold !== "mesh_policy_starting") ||
          state.group_id !== body.group_id ||
          !state.membership_revision ||
          state.membership_revision !== body.membership_revision ||
          !state.peer_revision ||
          state.peer_revision !== body.peer_revision
        )
          return { resumed: false };
        this.ready = true;
        this.hold = null;
        return { resumed: true };
      case "activate":
        if (!state.members || state.operation_id || state.migration === "candidate")
          throw fail("mesh_policy_starting", 503);
        this.ready = true;
        this.hold = null;
        state.resume_blocked = null;
        break;
      case "begin": {
        const id = policy_id(body.request_id),
          levels = normalize_levels(body.levels);
        if (
          this.store.fresh &&
          levels.some((level) => !this.store.fresh.counts[level])
        )
          throw fail("mesh_level_not_assigned");
        const existing = this.operations.get(id);
        if (existing) {
          if (!same(existing.operation.levels, levels))
            throw fail("mesh_assignment_changed");
          return { operation: existing };
        }
        if (state.revision !== body.expected_revision || state.operation_id)
          throw fail("mesh_assignment_changed");
        for (const [n, handoff] of Object.entries(state.takeovers ?? {}))
          if (!levels.includes(Number(n)) && !this.operation(handoff.id)?.delivered)
            throw fail("mesh_takeover_pending");
        if (this.busy(busy)) throw fail("mesh_jobs_active");
        const additions = levels.filter(
          (level) =>
            state.migration === "candidate" || !state.levels.includes(level),
        );
        if (
          additions.length &&
          (!state.members || body.membership_revision !== state.membership_revision)
        )
          throw fail("mesh_membership_changed", 503);
        const operation = {
          id,
          requester: this.id,
          sequence: ++state.sequence,
          membership_revision: state.membership_revision || "unconfigured",
          levels,
          additions,
        };
        const record = {
          operation,
          phase: "preparing",
          grants: [],
          delivered: false,
        };
        state.operation_id = id;
        this.operations.set(id, record);
        return { operation: record };
      }
      case "grant": {
        const record = this.operation(body.id);
        if (
          !record ||
          record.phase !== "preparing" ||
          !state.members.includes(body.member)
        )
          throw fail("mesh_assignment_changed");
        if (!record.grants.includes(body.member)) record.grants.push(body.member);
        this.operations.set(body.id, record);
        return { operation: record };
      }
      case "commit":
      case "abort": {
        const record = this.operation(body.id);
        if (!record) throw fail("mesh_assignment_changed");
        const phase = body.action === "commit" ? "committed" : "aborted";
        if (record.phase !== "preparing") {
          if (record.phase !== phase) throw fail("mesh_assignment_changed");
          return { operation: record };
        }
        if (state.operation_id !== body.id) throw fail("mesh_assignment_changed");
        if (phase === "committed") {
          if (
            record.operation.additions.length &&
            state.members.some((id) => !record.grants.includes(id))
          )
            throw fail("mesh_assignment_changed");
          if (this.busy(busy)) throw fail("mesh_jobs_active");
          if (
            this.store.operator &&
            this.sql
              .prepare("SELECT 1 FROM sqlite_master WHERE name='mesh_outbox'")
              .get()
          ) {
            for (const n of state.levels)
              if (
                !record.operation.levels.includes(n) &&
                this.sql
                  .prepare(
                    "SELECT 1 FROM mesh_outbox WHERE state='pending' AND length(code)=? LIMIT 1",
                  )
                  .get(n)
              )
                throw fail("mesh_jobs_active");
          }
          state.levels = record.operation.levels;
          for (const level of Object.keys(state.takeovers ?? {}))
            if (!state.levels.includes(Number(level))) delete state.takeovers[level];
          state.revision = randomUUID();
          state.migration = "complete";
        }
        record.phase = phase;
        state.operation_id = null;
        this.operations.set(body.id, record);
        return { operation: record };
      }
      case "delivered": {
        const record = this.operation(body.id);
        if (!record || record.phase === "preparing")
          throw fail("mesh_assignment_changed");
        record.delivered = true;
        this.operations.set(body.id, record);
        break;
      }
      case "reserve":
      case "decision":
        return this.participate(body);
      default:
        throw fail("mesh_policy_upgrade_required", 409);
    }
  }
  participate(body) {
    const op = policy_operation(body.operation),
      state = this.state;
    if (
      !state.members?.includes(op.requester) ||
      op.membership_revision !== state.membership_revision
    )
      throw fail("mesh_membership_changed", 503);
    const key = `${op.requester}:${op.id}`,
      prior = this.participants.get(key);
    if (prior && !same(prior.operation, op))
      throw fail("mesh_assignment_changed");
    const last = this.db.get(`sequence:${op.requester}`) || 0;
    if (body.action === "reserve") {
      if (prior?.phase === "reserved" || (this.store.operator && prior?.phase === "committed" && op.sequence === last))
        return { granted: true, member: this.id };
      if (prior || op.sequence <= last) throw fail("mesh_assignment_changed");
      const conflicts = op.additions.filter(
        (level) =>
          (op.requester !== this.id && state.levels.includes(level)) ||
          this.sql
            .prepare(
              "SELECT 1 FROM mesh_level_claims WHERE level=? AND owner<>?",
            )
            .get(level, op.requester),
      );
      if (
        op.additions.some((level) =>
          this.sql
            .prepare(
              "SELECT 1 FROM mesh_level_claims WHERE level=? AND owner=? AND sequence>?",
            )
            .get(level, op.requester, op.sequence),
        )
      )
        throw fail("mesh_assignment_changed");
      if (conflicts.length)
        throw fail("overlapping_mesh_levels", 409, {
          member: this.id,
          levels: conflicts,
        });
      for (const level of op.additions)
        this.sql
          .prepare(
            "INSERT INTO mesh_level_claims VALUES(?,?,?,?) ON CONFLICT(level) DO UPDATE SET operation=excluded.operation,sequence=excluded.sequence",
          )
          .run(level, op.requester, op.id, op.sequence);
      this.participants.set(key, { operation: op, phase: "reserved" });
      return { granted: true, member: this.id };
    }
    if (!["committed", "aborted"].includes(body.phase))
      throw fail("invalid_mesh_request", 400);
    if (prior?.phase === body.phase || op.sequence < last)
      return { acknowledged: true };
    if (prior && prior.phase !== "reserved")
      throw fail("mesh_assignment_changed");
    if (body.phase === "committed") {
      if (op.additions.length && !prior) throw fail("mesh_assignment_changed");
      for (const row of this.sql
        .prepare(
          "SELECT level FROM mesh_level_claims WHERE owner=? AND sequence<=?",
        )
        .all(op.requester, op.sequence))
        if (!op.levels.includes(row.level))
          this.sql
            .prepare("DELETE FROM mesh_level_claims WHERE level=? AND owner=?")
            .run(row.level, op.requester);
    } else
      this.sql
        .prepare("DELETE FROM mesh_level_claims WHERE owner=? AND operation=?")
        .run(op.requester, op.id);
    this.participants.set(key, { operation: op, phase: body.phase });
    this.db.set(`sequence:${op.requester}`, Math.max(last, op.sequence));
    return { acknowledged: true };
  }
}
export function level_handler(policy, busy, production) {
  return async (req, res) => {
    try {
      if (req.body?.action === "operator-page")
        return res
          .set("Cache-Control", "no-store")
          .json(await operatorPage(production, req.body));
      const run = () => policy.apply(req.body, busy);
      const result = policy.store.enqueue
        ? await policy.store.enqueue(run)
        : run();
      if (["commit", "activate", "resume", "hold", "takeover", "accept-takeover", "operator-save"].includes(req.body.action))
        production?.targets.reset();
      if (
        req.body.action === "accept-takeover" &&
        production?.active &&
        result.removed.includes(production.active.level)
      )
        await production.cancel(production.active.id);
      if (["activate", "resume"].includes(req.body.action))
        production?.resumePolicy?.();
      res.set("Cache-Control", "no-store").json(result);
    } catch (error) {
      res.status(error.status || 503).json({
        error: error.status ? error.code : "mesh_assignment_failed",
        ...(error.details && { details: error.details }),
      });
    }
  };
}
