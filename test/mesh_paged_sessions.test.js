import test from "node:test";
import assert from "node:assert/strict";
import { MeshInventory } from "@fracto/sdk/terrain/Inventory.js";
import { PagedMeshSessions } from "../terrain/PagedSync.js";
function fixture() {
  const inventory = new MeshInventory({
    source_generation: "paged-owner-test",
  });
  for (const code of ["00", "01", "02", "03"])
    inventory.upsert({
      short_code: code,
      namespace: inventory.namespace,
      compressed_bytes: 100,
      sha256: "a".repeat(64),
    });
  const observations = [];
  const store = {
    inventory,
    journal: { pending: new Set() },
    enqueue: (fn) => Promise.resolve().then(fn),
    is_validated: () => true,
    observe_file: async (...args) => observations.push(args),
  };
  const sessions = new PagedMeshSessions({
    store,
    ttl_ms: 300000,
    has_active_jobs: () => false,
    identity: () => ({ version: 3 }),
  });
  return { store, sessions, observations };
}
test("paged reservations validate cursors and revisions, use only cheap observations, and replay pages idempotently", async () => {
  const { store, sessions, observations } = fixture(),
    opened = await sessions.open();
  try {
    await assert.rejects(sessions.open(), /mesh_jobs_active/);
    assert.throws(
      () =>
        sessions.start_page(opened.id, {
          snapshot: opened.snapshot,
          limit: 1025,
        }),
      /invalid_mesh_request/,
    );
    sessions.start_page(opened.id, { snapshot: opened.snapshot, limit: 2 });
    await sessions.sessions.get(opened.id).task;
    const first = sessions.status(opened.id).page;
    assert.deepEqual(
      first.records.map((r) => r.short_code),
      ["00", "01"],
    );
    assert.equal(first.next_cursor, "01");
    sessions.start_page(opened.id, { snapshot: opened.snapshot, limit: 2 });
    assert.deepEqual(sessions.status(opened.id).page, first);
    assert.equal(observations.length, 2);
    assert.ok(
      observations.every((args) => args[1] === false && args[2] === false),
      "trusted checks must not force gzip rereads",
    );
    assert.throws(
      () =>
        sessions.start_page(opened.id, {
          snapshot: opened.snapshot,
          after: "02",
          limit: 2,
        }),
      /mesh_snapshot_changed/,
    );
    sessions.start_page(opened.id, {
      snapshot: opened.snapshot,
      after: "01",
      limit: 2,
    });
    await sessions.sessions.get(opened.id).task;
    assert.equal(sessions.status(opened.id).page.next_cursor, null);
    assert.equal(sessions.status(opened.id).trusted, 4);
    store.inventory.remove("03");
    assert.throws(() => sessions.reset(opened.id), /mesh_snapshot_changed/);
  } finally {
    sessions.close(opened.id);
  }
  assert.equal(store.sync_owner, null);
});
test("metadata mode reads only indexed rows and leaves filesystem and source validation for prepare", async () => {
  const { store, sessions, observations } = fixture();
  store.is_validated = () => false;
  const opened = await sessions.open({ mode: "metadata-v1" });
  try {
    sessions.start_page(opened.id, { snapshot: opened.snapshot, limit: 4 });
    await sessions.sessions.get(opened.id).task;
    const status = sessions.status(opened.id);
    assert.equal(status.unverified, 4);
    assert.equal(status.verified, 0);
    assert.equal(observations.length, 0);
    store.is_validated = () => true;
    const record = status.page.records[0];
    const first = await sessions.prepare(opened.id, record.short_code, record);
    assert.equal(first.trusted, true);
    const repeated = await sessions.prepare(
      opened.id,
      record.short_code,
      record,
    );
    assert.deepEqual(first, repeated);
    assert.equal(
      observations.length,
      2,
      "prepare checks file signatures, including retry",
    );
  } finally {
    sessions.close(opened.id);
  }
});

test("closing an in-flight page holds its reservation until the outstanding check ends", async () => {
  const { store, sessions } = fixture();
  let release;
  const gate = new Promise((r) => (release = r));
  store.observe_file = () => gate;
  const opened = await sessions.open();
  sessions.start_page(opened.id, { snapshot: opened.snapshot, limit: 2 });
  const task = sessions.sessions.get(opened.id).task;
  sessions.close(opened.id);
  assert.ok(store.sync_owner);
  release();
  await task;
  assert.equal(store.sync_owner, null);
  assert.equal(sessions.sessions.size, 0);
});
