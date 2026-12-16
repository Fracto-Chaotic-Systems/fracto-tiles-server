import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { LevelPolicy } from "../terrain/LevelPolicy.js";

function fixture(t, legacy) {
  const directory = mkdtempSync(path.join(tmpdir(), "mesh-level-policy-"));
  const filename = path.join(directory, "inventory.sqlite");
  let db, policy;
  const open = () => {
    db = new DatabaseSync(filename);
    db.exec(
      "CREATE TABLE IF NOT EXISTS inventory_values(collection TEXT,key TEXT,value TEXT,PRIMARY KEY(collection,key))",
    );
    policy = new LevelPolicy({
      inventory: { epoch: randomUUID() },
      journal: { db, pending: new Map() },
    });
    return policy;
  };
  if (legacy) {
    const seed = new DatabaseSync(filename);
    seed.exec(
      "CREATE TABLE inventory_values(collection TEXT,key TEXT,value TEXT,PRIMARY KEY(collection,key))",
    );
    seed
      .prepare(
        "INSERT INTO inventory_values VALUES('mesh-production-settings','division',?)",
      )
      .run(JSON.stringify(legacy));
    seed.close();
  }
  open();
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    get policy() {
      return policy;
    },
    reopen() {
      db.close();
      return open();
    },
  };
}
function configure(policy, others = []) {
  return policy.apply({
    action: "configure",
    group_id: "default",
    members: [policy.id, ...others],
    membership_revision: "group",
    peer_revision: "peers",
  });
}
function operation(requester, sequence, levels, additions = levels) {
  return {
    requester,
    sequence,
    id: randomUUID(),
    levels,
    additions,
    membership_revision: "group",
  };
}
function assign(policy, levels) {
  const {
    operation: { operation: op },
  } = policy.apply({
    action: "begin",
    request_id: randomUUID(),
    levels,
    expected_revision: policy.state.revision,
    membership_revision: "group",
  });
  if (op.additions.length) {
    policy.apply({ action: "reserve", operation: op });
    policy.apply({ action: "grant", id: op.id, member: policy.id });
  }
  policy.apply({ action: "commit", id: op.id });
  policy.apply({ action: "decision", operation: op, phase: "committed" });
  policy.apply({ action: "activate" });
  return op;
}

test("disk restart preserves settings, immutable legacy backup, identity and held startup", (t) => {
  const legacy = {
    levels: [12],
    partner: "other",
    pending: false,
    revision: "legacy",
  };
  const f = fixture(t, legacy);
  let policy = f.policy;
  assert.deepEqual(policy.levels, []);
  assert.deepEqual(policy.state.levels, [12]);
  configure(policy);
  assign(policy, [12]);
  const id = policy.id,
    revision = policy.state.revision;
  policy = f.reopen();
  assert.equal(policy.id, id);
  assert.equal(policy.state.revision, revision);
  assert.deepEqual(policy.state.levels, [12]);
  assert.deepEqual(policy.levels, []);
  assert.deepEqual(policy.db.get("division"), legacy);
  configure(policy);
  policy.apply({ action: "activate" });
  assert.deepEqual(policy.levels, [12]);
});

test("new, unrestricted and interrupted partner settings start paused", (t) => {
  for (const legacy of [
    undefined,
    { levels: null },
    { levels: [12], pending: true },
  ]) {
    const { policy } = fixture(t, legacy);
    assert.deepEqual(policy.state.levels, []);
    assert.deepEqual(policy.levels, []);
    assert.throws(
      () => policy.apply({ action: "prepare", levels: [12], partner: "old" }),
      /mesh_policy_upgrade_required/,
    );
  }
});

test("participant reservations survive disk restart and abort tombstones prevent resurrection", (t) => {
  const f = fixture(t);
  let p = f.policy;
  configure(p, ["A", "B"]);
  const a = operation("A", 1, [12]);
  p.apply({ action: "reserve", operation: a });
  p = f.reopen();
  assert.throws(
    () => p.apply({ action: "reserve", operation: operation("B", 1, [12]) }),
    /overlapping_mesh_levels/,
  );
  p.apply({ action: "decision", operation: a, phase: "aborted" });
  assert.throws(
    () => p.apply({ action: "reserve", operation: a }),
    /mesh_assignment_changed/,
  );
  const b = operation("B", 2, [12]);
  assert.equal(p.apply({ action: "reserve", operation: b }).granted, true);
});

test("delayed release cannot erase a later reservation from the same owner", (t) => {
  const { policy: p } = fixture(t);
  configure(p, ["A", "B"]);
  const first = operation("A", 1, [12]);
  p.apply({ action: "reserve", operation: first });
  p.apply({ action: "decision", operation: first, phase: "committed" });
  const release = operation("A", 2, [], []),
    reacquire = operation("A", 3, [12]);
  p.apply({ action: "reserve", operation: reacquire });
  p.apply({ action: "decision", operation: release, phase: "committed" });
  assert.throws(
    () => p.apply({ action: "reserve", operation: operation("B", 1, [12]) }),
    /overlapping_mesh_levels/,
  );
  p.apply({ action: "decision", operation: reacquire, phase: "committed" });
  p.apply({ action: "decision", operation: release, phase: "committed" });
  assert.throws(
    () => p.apply({ action: "reserve", operation: operation("B", 2, [12]) }),
    /overlapping_mesh_levels/,
  );
});

test("local intent blocks work and cannot commit without every durable grant", (t) => {
  const f = fixture(t),
    p = f.policy;
  configure(p, ["B"]);
  p.apply({ action: "activate" });
  const body = {
    action: "begin",
    levels: [12],
    expected_revision: p.state.revision,
    membership_revision: "group",
    request_id: randomUUID(),
  };
  const {
    operation: { operation: op },
  } = p.apply(body);
  assert.throws(() => p.require(12), /mesh_level_not_assigned/);
  assert.throws(
    () => p.apply({ action: "commit", id: op.id }),
    /mesh_assignment_changed/,
  );
  p.apply({ action: "reserve", operation: op });
  p.apply({ action: "grant", id: op.id, member: p.id });
  assert.throws(
    () => p.apply({ action: "commit", id: op.id }),
    /mesh_assignment_changed/,
  );
  const reopened = f.reopen();
  assert.equal(reopened.state.operation_id, op.id);
  reopened.apply({ action: "grant", id: op.id, member: "B" });
  reopened.apply({ action: "commit", id: op.id });
  assert.equal(reopened.operation(op.id).phase, "committed");
  assert.throws(
    () => reopened.apply({ action: "abort", id: op.id }),
    /mesh_assignment_changed/,
  );
  reopened.apply({ action: "activate" });
  reopened.require(12);
  assert.throws(
    () => reopened.apply({ ...body, request_id: randomUUID() }),
    /mesh_assignment_changed/,
  );
});

test("a forged commit without a reservation cannot release or acquire claims", (t) => {
  const { policy: p } = fixture(t);
  configure(p, ["A", "B"]);
  const a = operation("A", 1, [12]);
  p.apply({ action: "reserve", operation: a });
  assert.throws(
    () =>
      p.apply({
        action: "decision",
        operation: operation("B", 1, [12]),
        phase: "committed",
      }),
    /mesh_assignment_changed/,
  );
  assert.throws(
    () => p.apply({ action: "reserve", operation: operation("B", 2, [12]) }),
    /overlapping_mesh_levels/,
  );
});

test("membership commits roll back both identity state and private connections on SQLite failure", async (t) => {
  const { createHash } = await import("node:crypto");
  const f = fixture(t);
  let p = f.policy;
  configure(p);
  const assigned = assign(p, [11]);
  p.apply({ action: "delivered", id: assigned.id });
  const candidate = "candidate",
    ids = [p.id, candidate].sort();
  const proposal = {
    id: "membership-atomic",
    coordinator: p.id,
    candidate,
    group_id: "default",
    old_revision: "group",
    old_members: [p.id],
    members: [
      { id: p.id, url: "http://current.lab:3000" },
      { id: candidate, url: "http://new.lab:3000" },
    ],
    snapshots: [
      {
        id: p.id,
        revision: p.state.revision,
        membership_revision: "group",
        levels: [11],
      },
      { id: candidate, revision: "new", membership_revision: null, levels: [] },
    ],
    revision: createHash("sha256")
      .update(JSON.stringify(["default", ids]))
      .digest("hex"),
  };
  p.apply({
    action: "membership-prepare",
    proposal,
    connections: [
      {
        id: candidate,
        url: "http://new.lab:3000",
        endpoint: "http://new.lab:3000/api/admin",
        token: "a".repeat(64),
      },
    ],
  });
  p.sql.exec(
    "CREATE TRIGGER fail_membership_config BEFORE INSERT ON inventory_values WHEN NEW.collection='mesh-membership' AND NEW.key='configuration' BEGIN SELECT RAISE(ABORT,'test failure'); END",
  );
  assert.throws(
    () =>
      p.apply({
        action: "membership-apply",
        proposal,
        phase: "committed",
        grants: ids,
      }),
    /test failure/,
  );
  assert.deepEqual(p.state.members, [p.id]);
  assert.equal(p.membership.config, undefined);
  assert.equal(p.membership.stage.phase, "prepared");
  p.sql.exec("DROP TRIGGER fail_membership_config");
  p.apply({
    action: "membership-apply",
    proposal,
    phase: "committed",
    grants: ids,
  });
  assert.equal(p.state.managed_membership, true);
  assert.deepEqual(p.levels, []);
  assert.throws(
    () => p.apply({ action: "membership-finish", proposal, acks: [] }),
    /mesh_membership_changed/,
  );
  p.apply({ action: "membership-finish", proposal, acks: ids });
  p = f.reopen();
  assert.deepEqual(p.state.levels, [11]);
  assert.deepEqual(p.levels, []);
  assert.equal(p.membership.config.connections[0].token, "a".repeat(64));
  assert.equal(p.state.members.length, 2);
});

const resume = (policy) =>
  policy.apply({
    action: "resume",
    group_id: "default",
    membership_revision: "group",
    peer_revision: "peers",
  });

test("offline restart restores only committed ownership with unchanged local configuration", (t) => {
  const f = fixture(t);
  configure(f.policy);
  assign(f.policy, [13]);
  let p = f.reopen();
  for (const mismatch of [
    { group_id: "another" },
    { membership_revision: "changed" },
    { peer_revision: "changed" },
  ]) {
    assert.equal(
      p.apply({
        action: "resume",
        group_id: "default",
        membership_revision: "group",
        peer_revision: "peers",
        ...mismatch,
      }).resumed,
      false,
    );
    assert.deepEqual(p.levels, []);
  }
  assert.equal(resume(p).resumed, true);
  p.require(13);
  assert.throws(() => p.require(12), /mesh_level_not_assigned/);
  p.apply({
    action: "begin",
    request_id: randomUUID(),
    levels: [13, 14],
    expected_revision: p.state.revision,
    membership_revision: "group",
  });
  p = f.reopen();
  assert.equal(resume(p).resumed, false);
  assert.deepEqual(p.levels, []);
});

test("new and legacy candidates cannot resume offline; known safety holds remain durable", (t) => {
  for (const legacy of [undefined, { levels: [13], pending: false }]) {
    const f = fixture(t, legacy);
    configure(f.policy);
    assert.equal(resume(f.policy).resumed, false);
  }
  const f = fixture(t);
  configure(f.policy);
  assign(f.policy, [13]);
  for (const reason of [
    "overlapping_mesh_levels",
    "mesh_duplicate_server_id",
    "mesh_membership_changed",
  ]) {
    f.policy.apply({ action: "hold", reason });
    let p = f.reopen();
    assert.equal(p.hold, reason);
    assert.equal(resume(p).resumed, false);
    assert.deepEqual(p.levels, []);
    p.apply({ action: "activate" });
    p = f.reopen();
    assert.equal(resume(p).resumed, true);
  }
  f.policy.membership.db.set("stage", { proposal: { id: randomUUID() } });
  assert.throws(() => resume(f.policy), /mesh_membership_pending/);
});
