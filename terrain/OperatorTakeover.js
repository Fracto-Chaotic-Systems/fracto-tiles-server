import { randomUUID } from "node:crypto";
import {
  normalize_levels,
  policy_error as fail,
  policy_id,
  policy_operation,
} from "@fracto/sdk/terrain/LevelAssignment.js";

// Called inside LevelPolicy.transaction. A takeover follows the exact previous
// grant, never a clock comparison between disconnected machines.
function paired(policy, body) {
  const { state, store, id } = policy;
  if (
    !store.v3 ||
    !store.operator ||
    !store.flight ||
    state.members?.length !== 2 ||
    !state.members.includes(id) ||
    state.migration !== "complete" ||
    state.operation_id ||
    body.expected_revision !== state.revision ||
    !state.membership_revision ||
    body.membership_revision !== state.membership_revision
  )
    throw fail("mesh_assignment_changed");
  return state.members.find((member) => member !== id);
}

function replace(policy, owner, operation, previous) {
  const { sql, participants } = policy;
  for (const level of operation.additions) {
    if (!policy.store.fresh.counts[level] || !policy.hasClaim(level, owner))
      throw fail("mesh_level_not_assigned");
    const changed = sql
      .prepare(
        "UPDATE mesh_level_claims SET owner=?,operation=?,sequence=? WHERE level=? AND owner=? AND operation=?",
      )
      .run(
        operation.requester,
        operation.id,
        operation.sequence,
        level,
        owner,
        previous[level],
      );
    if (!changed.changes) throw fail("mesh_assignment_changed");
  }
  participants.set(operation.requester + ":" + operation.id, {
    operation,
    phase: "committed",
  });
  policy.db.set("sequence:" + operation.requester, operation.sequence);
}

export function takeOver(policy, body, busy) {
  const peer = paired(policy, body);
  const { state, id, sql } = policy;
  const levels = normalize_levels(body.levels);
  const additions = levels.filter((n) => !state.levels.includes(n));
  if (!policy.ready || policy.hold || policy.busy(busy))
    throw fail("mesh_jobs_active");
  if (
    !additions.length ||
    state.levels.some((n) => !levels.includes(n)) ||
    policy.operation(body.request_id)
  )
    throw fail("mesh_assignment_changed");
  const previous = {};
  for (const n of additions) {
    const prior = sql
      .prepare("SELECT operation FROM mesh_level_claims WHERE level=? AND owner=?")
      .get(n, peer);
    if (!prior || !policy.hasClaim(n, peer))
      throw fail("mesh_peer_unavailable", 503);
    previous[n] = prior.operation;
  }
  const operation = {
    id: policy_id(body.request_id),
    requester: id,
    sequence: ++state.sequence,
    membership_revision: state.membership_revision,
    levels,
    additions,
  };
  replace(policy, peer, operation, previous);
  state.takeovers ??= {};
  for (const n of additions)
    state.takeovers[n] = { from: peer, previous: previous[n], id: operation.id };
  state.levels = levels;
  state.revision = randomUUID();
  const record = {
    operation,
    previous,
    phase: "committed",
    delivered: false,
    grants: [id],
  };
  policy.operations.set(operation.id, record);
  return { operation: record };
}

export function acceptTakeover(policy, body) {
  const peer = paired(policy, body);
  const { state, store, id, sql } = policy;
  const operation = policy_operation(body.operation);
  if (
    operation.requester !== peer ||
    operation.membership_revision !== state.membership_revision ||
    operation.sequence <= (policy.db.get("sequence:" + peer) || 0) ||
    !operation.additions.length ||
    body.run !== store.fresh.run
  )
    throw fail("mesh_assignment_changed");
  const local = policy.status().operator_v3;
  for (const n of operation.additions) {
    if (
      !state.levels.includes(n) ||
      !local.digests[n] ||
      local.digests[n] !== body.digests[n] ||
      local.counts[n] !== body.counts[n]
    )
      throw fail("mesh_operator_mismatch");
  }
  replace(policy, id, operation, body.previous);
  state.levels = state.levels.filter((n) => !operation.additions.includes(n));
  state.revision = randomUUID();
  for (const n of operation.additions) {
    if (state.takeovers) delete state.takeovers[n];
    // The incoming owner will publish these codes. Keep the local files.
    if (
      sql
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mesh_outbox'",
        )
        .get()
    )
      sql
        .prepare(
          "UPDATE mesh_outbox SET state='superseded',lease=NULL,due=0 WHERE state='pending' AND ns=? AND length(code)=?",
        )
        .run(store.inventory.namespace, n);
  }
  return { removed: operation.additions };
}

// One local SQLite transaction. Keep a takeover separate from new coverage
// so returning peers can match just the grants that were actually displaced.
export function saveOperator(policy, body, busy) {
  const { state, store, id, sql } = policy;
  const levels = normalize_levels(body.levels);
  const request = policy_id(body.request_id);
  const prior = policy.operation(request);
  if (prior) {
    if (
      !prior.local ||
      JSON.stringify(prior.operation.levels) !== JSON.stringify(levels)
    )
      throw fail("mesh_assignment_changed");
    return { operation: prior };
  }
  if (
    !store.operator ||
    !store.flight ||
    !store.v3 ||
    !policy.ready ||
    policy.hold ||
    !["new", "complete"].includes(state.migration) ||
    state.operation_id ||
    !state.members?.includes(id) ||
    state.members.length !== 2 ||
    !state.membership_revision ||
    body.membership_revision !== state.membership_revision ||
    body.expected_revision !== state.revision
  )
    throw fail("mesh_assignment_changed");
  if (levels.some((n) => n < 3 || !store.fresh.counts[n]))
    throw fail("mesh_level_not_assigned");
  const removed = state.levels.filter((n) => !levels.includes(n));
  if (removed.length && policy.busy(busy)) throw fail("mesh_jobs_active");
  if (
    removed.length &&
    sql.prepare("SELECT 1 FROM sqlite_master WHERE name='mesh_outbox'").get()
  ) {
    const pending = sql.prepare(
      "SELECT 1 FROM mesh_outbox WHERE state='pending' AND length(code)=? LIMIT 1",
    );
    if (removed.some((n) => pending.get(n))) throw fail("mesh_jobs_active");
  }
  const peer = state.members.find((member) => member !== id);
  const displaced = levels.filter(
    (n) => !state.levels.includes(n) && policy.hasClaim(n, peer),
  );
  if (displaced.length) {
    if (state.migration === "new" && !state.levels.length)
      state.migration = "complete";
    takeOver(
      policy,
      {
        ...body,
        request_id: randomUUID(),
        levels: [...state.levels, ...displaced],
      },
      busy,
    );
  }
  const operation = {
    id: request,
    requester: id,
    sequence: ++state.sequence,
    membership_revision: state.membership_revision,
    levels,
    additions: levels.filter((n) => !state.levels.includes(n)),
  };
  if (operation.additions.length)
    policy.participate({ action: "reserve", operation });
  policy.participate({ action: "decision", operation, phase: "committed" });
  for (const n of removed) {
    if (state.takeovers) delete state.takeovers[n];
  }
  state.levels = levels;
  state.migration = "complete";
  state.revision = randomUUID();
  const record = {
    operation,
    local: true,
    phase: "committed",
    delivered: false,
    grants: [id],
  };
  policy.operations.set(request, record);
  return { operation: record };
}
