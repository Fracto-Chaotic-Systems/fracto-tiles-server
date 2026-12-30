import { isDeepStrictEqual as same } from "node:util";
import {
  MESH_BATCH_FILES,
  OPERATOR_REPLICATION_DEFAULTS,
  mesh_sync_error as fail,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import {
  mesh_level_peers,
  replication_peers,
} from "@fracto/sdk/utils/SyncPeers.js";

// A fresh store has no manual sharing surface. Only the paired flight
// launcher supplies these settings, independently of legacy preferences.
export function flightReplication(store, env) {
  const { flight, fresh, freshMembers, levelPolicy: policy } = store;
  const peers = replication_peers(env);
  const peer = peers.keys().next().value;
  const maxLevel = Number(env.FRACTO_MESH_REPLICA_MAX_LEVEL);
  if (!flight || !env.FRACTO_MESH_FLIGHT_MEMBER) return;
  const levels = mesh_level_peers(env);
  if (
    peers.size !== 1 ||
    levels.size !== 1 ||
    !levels.has(peer) ||
    freshMembers.length !== 2 ||
    env.FRACTO_MESH_FLIGHT_MEMBER !== policy.id ||
    policy.state.group_id !== "flight-" + fresh.release ||
    !Number.isInteger(maxLevel) ||
    maxLevel < 3 ||
    maxLevel > (store.v3 ? fresh.ceiling : 34)
  )
    throw Error("Invalid flight replication configuration");
  const send = policy.id === flight.owner;
  const binding = {
    release: fresh.release,
    ...(store.v3 && { run: fresh.run, profile: 3, binding: fresh.binding }),
    owner: flight.owner,
    replica: freshMembers.find((id) => id !== flight.owner),
  };
  // Automatic flights still use paired grants. Operator flights can copy
  // committed files even after production duty has moved elsewhere.
  const limit = () => (store.v3 ? store.fresh.last : maxLevel);
  const eligible = (code) =>
    code.length <= limit() &&
    !!store.fresh.counts[code.length] &&
    store.window_index.has(code);
  const check = (identity, records, outgoing) => {
    if (
      (!store.operator && send !== outgoing) ||
      !same(identity?.flight, binding) ||
      !policy.ready ||
      policy.hold ||
      policy.state.operation_id ||
      policy.membership.blocked ||
      !same(policy.state.members, freshMembers) ||
      (!store.operator && !send && policy.state.levels.length)
    )
      throw fail("mesh_flight_mismatch", 409);
    if (store.v3 && store.operator) {
      // Publication created the outgoing lease. Receipt depends only on
      // paired identity and the local numerical window, never a duty grant.
      if (!outgoing && records.some(r => !eligible(r.short_code)))
        throw fail("mesh_replica_coverage", 409);
      return;
    }
    const other = freshMembers.find(id => id !== policy.id);
    for (const {short_code: code} of records) {
      if (!eligible(code) || !(outgoing
        ? policy.permits(code.length)
        : policy.hasClaim(code.length, other)))
        throw fail("mesh_flight_mismatch", 409);
    }
  };
  return {
    peers,
    peer,
    binding,
    eligible: (code) =>
      eligible(code) &&
      (!store.operator || policy.state.levels.includes(code.length)),
    check,
    settings: {
      enabled: true,
      get direction() {
        return store.operator ? "both" : send ? "send" : "receive";
      },
      get maxLevel() {
        return limit();
      },
      get batch() {
        return store.v3 && store.operator
          ? OPERATOR_REPLICATION_DEFAULTS.batch
          : MESH_BATCH_FILES;
      },
      get parallel() {
        return store.v3 && store.operator ? OPERATOR_REPLICATION_DEFAULTS.parallel : 2;
      },
      retry: 60,
      revision: "flight",
    },
  };
}
