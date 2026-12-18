import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { create_window_reader } from "@fracto/sdk/terrain/Window.js";
import { pack_terrain_mesh_v2 } from "@fracto/sdk/terrain/MeshV2.js";
import {
  index_from_levels,
  window_fields,
} from "@fracto/sdk/terrain/Dependencies.js";
import { plan_runtime_terrain } from "@fracto/sdk/terrain/RuntimePlan.js";
import {
  check_mesh_record,
  compatible_meshes,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import { mesh_validation_receipt } from "@fracto/sdk/terrain/PeerValidation.js";
import { watch_mesh_revision } from "@fracto/sdk/terrain/Revision.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { PagedMeshSessions } from "../terrain/PagedSync.js";
import { Production } from "../terrain/Production.js";
import { MeshReplication } from "../terrain/Replication.js";
import { create_mesh_handler } from "../terrain/Access.js";
import { build_terrain_tile } from "@fracto/sdk/terrain/Mesh.js";
import {
  encode_terrain_mesh,
  terrain_namespace,
} from "@fracto/sdk/terrain/Cache.js";

const identity = { source_generation: "c3" };
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const tile = Array.from({ length: 256 }, () => Array(256).fill([0, 7]));
const center = new Set(["02"]),
  pair = new Set(["02", "03"]);
const read_tile = () => tile;

test("a scan cannot clear failed source validation for unchanged bytes", async (t) => {
  const { root, store } = await lab(t);
  const file = await make();
  const altered = file.raw.slice();
  altered[altered.length - 1] ^= 1;
  await fs.writeFile(path.join(root, "02.gz"), gzipSync(altered));
  const catalog = await syncFor(store).catalog();
  assert.equal(catalog.records[0].status, "invalid");
  await store.reconcile({ force: true });
  assert.equal(store.inventory.get("02").status, "invalid");
  assert.equal((await get(store)).code, 409);
  await fs.writeFile(path.join(root, "02.gz"), file.bytes);
  await store.reconcile({ force: true });
  assert.equal(store.inventory.get("02").status, "ready");
});

async function make(index = center, short_code = "02") {
  const window = await create_window_reader({
    ...identity,
    has: (c) => index.has(c),
    read_tile,
  })(short_code);
  const raw = pack_terrain_mesh_v2(window),
    bytes = gzipSync(raw);
  const record = {
    short_code,
    bytes: bytes.length,
    sha256: sha(bytes),
    status: "ready",
    ...window_fields(window.metadata),
  };
  return { raw, bytes, record, data: bytes.toString("base64"), expected: null };
}
async function lab(t, backend = "journal", index = center) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-c3-"));
  let store;
  async function open(window_index, kind = backend) {
    await store?.close();
    store = await new MeshInventoryStore({
      root,
      backend: kind,
      source_identity: identity,
      layout: "shortcode",
      window_index,
    }).initialize();
    return store;
  }
  t.after(async () => {
    await store?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, store: await open(index), open };
}
const syncFor = (store, reader = read_tile) =>
  new MeshFileSync({
    inventory_store: store,
    read_tile: reader,
    capacity: async () => {},
  });
async function get(store, short_code = "02") {
  const response = {
    headers: {},
    code: 200,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(s) {
      this.code = s;
      return this;
    },
    send(body) {
      this.body = body;
    },
    json(body) {
      this.body = body;
    },
  };
  await create_mesh_handler({
    inventory_store: store,
    root: store.root,
    layout: store.layout,
  })({ params: { short_code } }, response);
  return response;
}
const plan = (store) =>
  plan_runtime_terrain(
    store.inventory,
    {
      focal_point_x: -1.5,
      focal_point_y: 0.5,
      scope: 0.5,
      aspect_ratio: 1,
      minimum_resolution: 1000,
    },
    () => 1,
  );

for (const backend of ["journal", "sqlite"]) {
  test(
    backend +
      " gates coverage, observations, spatial queries, runtime plans and receipts across restart",
    async (t) => {
      const f = await lab(t, backend),
        file = await make();
      let store = f.store;
      await syncFor(store).write("02", file);
      assert.equal(
        store.inventory.namespace,
        terrain_namespace(store.source_identity),
      );
      assert.equal(store.inventory.get("02").neighbor_mask, 64);
      assert.equal(store.journal.validations.get("02").version, 2);
      assert.deepEqual(
        window_fields(store.journal.validations.get("02")),
        window_fields(file.record),
      );
      assert.equal(store.is_validated("02"), true);
      assert.equal(plan(store).tiles.length, 1);
      assert.equal(
        (await get(store)).headers.ETag,
        '"' + file.record.sha256 + '"',
      );
      const revision = store.inventory.revision;
      await assert.rejects(
        store.activate_index({ has: () => undefined }),
        /coverage/,
      );
      assert.equal(store.inventory.revision, revision);
      assert.deepEqual(await store.activate_index(pair, ["03"]), ["02"]);
      assert.ok(store.inventory.revision > revision);
      assert.equal(store.inventory.summary().stale, 1);
      assert.equal(store.inventory.has_ready("02"), false);
      assert.equal(store.is_validated("02"), false);
      assert.equal(store.journal.validations.has("02"), false);
      assert.equal(plan(store).tiles.length, 0);
      assert.equal(
        store.inventory.tiles_in_scope(2, { x: -1.5, y: 0.5 }, 1).length,
        0,
      );
      assert.equal((await get(store)).code, 409);
      await store.observe("02", { force: true });
      assert.equal(store.inventory.get("02").status, "stale");
      await assert.rejects(store.begin("02", file.record), /window_mismatch/);
      store = await f.open(pair);
      assert.equal(store.inventory.get("02").dependency_current, false);
      assert.equal(
        store.inventory.snapshot().records[0].window_sha256,
        file.record.window_sha256,
      );
      const updated = await make(pair);
      await syncFor(store).write("02", {
        ...updated,
        expected: file.record.sha256,
      });
      assert.equal(
        (await get(store)).headers.ETag,
        '"' + updated.record.sha256 + '"',
      );
      store = await f.open(center);
      assert.equal(store.inventory.summary().stale, 1);
      assert.equal(store.is_validated("02"), false);
      await store.activate_index(pair, ["03"]);
      assert.equal(store.inventory.has_ready("02"), true);
      assert.equal(store.is_validated("02"), false);
      await store.activate_index(new Set(["03"]), ["02"]);
      assert.equal(store.inventory.has_ready("02"), false);
    },
  );

  test(
    backend + " pending intent replay rechecks changed coverage before serving",
    async (t) => {
      const f = await lab(t, backend),
        file = await make();
      await f.store.begin("02", file.record);
      assert.deepEqual(f.store.journal.intents.get("02"), {
        ...window_fields(file.record),
        target_sha256: file.record.sha256,
      });
      await fs.writeFile(path.join(f.root, "02.gz"), file.bytes);
      await f.store.journal.checkpoint();
      const store = await f.open(pair);
      assert.equal(store.journal.pending.size, 0);
      assert.equal(store.journal.intents.size, 0);
      assert.equal(store.inventory.get("02").status, "stale");
      assert.equal(store.is_validated("02"), false);
    },
  );
}

test("coverage sets and deltas remain stable while waiting behind the inventory owner", async (t) => {
  const { store } = await lab(t);
  await syncFor(store).write("02", await make());
  const next = new Set(pair),
    delta = ["03"];
  const activation = store.activate_index(next, delta);
  next.delete("03");
  delta.length = 0;
  assert.deepEqual(await activation, ["02"]);
  assert.equal(store.window_index.has("03"), true);
  assert.equal(store.inventory.get("02").status, "stale");
});

test("compiled index activation merges split columns and gates stale discovery", async (t) => {
  const level = (columns) =>
    index_from_levels((n) => ({ columns: n === 2 ? columns : [] }));
  const columns = [
    { left: -2, tiles: [{ short_code: "00" }] },
    { left: -2, tiles: [{ short_code: "02" }] },
  ];
  const snapshot = level(columns);
  assert.deepEqual([...snapshot.codes()], ["00", "02"]);
  assert.equal(snapshot.has("02"), true);
  assert.equal(snapshot.has("00"), true);
  assert.throws(() => index_from_levels(() => undefined), /Incomplete/);
  const { store } = await lab(t, "sqlite");
  const sync = syncFor(store),
    discovery = new Production(sync);
  clearInterval(discovery.repairs.timer);
  await sync.write("02", await make());
  assert.equal(discovery.eligible("02"), false);
  await store.activate_index(snapshot);
  assert.equal(discovery.eligible("02"), true);
  await store.activate_index(level([]));
  assert.equal(discovery.eligible("02"), false);
});

test("journal to SQLite migration retains v2 digests, validations and pending windows", async (t) => {
  const f = await lab(t, "journal", pair),
    file = await make(pair),
    right = await make(pair, "03");
  await syncFor(f.store).write("02", file);
  await f.store.begin("03", right.record);
  await fs.writeFile(path.join(f.root, "03.gz"), right.bytes);
  await f.store.journal.checkpoint();
  const store = await f.open(pair, "sqlite");
  assert.equal(store.journal.migration_error, undefined);
  assert.equal(
    store.journal.sources.get(store.inventory.namespace + "/03"),
    sha(JSON.stringify(tile)),
  );
  assert.equal(store.is_validated("02"), true);
  assert.equal(store.inventory.summary().ready, 2);
  assert.equal(store.journal.meta.get("schema"), 2);
  assert.equal(
    store.inventory.get("03").window_sha256,
    right.record.window_sha256,
  );
});

test("SQLite upgrades only at explicit v2 opt-in and retains old observations as stale", async (t) => {
  const f = await lab(t, "sqlite", null);
  const v1 = await f.open(undefined);
  assert.equal(v1.journal.meta.get("schema"), 1);
  const bytes = encode_terrain_mesh(build_terrain_tile(tile), {
    ...identity,
    short_code: "02",
    namespace: v1.inventory.namespace,
  }).compressed;
  await fs.writeFile(path.join(f.root, "02.gz"), bytes);
  await v1.observe("02", { validated_sha256: sha(bytes) });
  assert.equal(v1.journal.validations.get("02").version, 1);
  const legacy = syncFor(v1).identity();
  const store = await f.open(center);
  assert.equal(store.journal.meta.get("schema"), 2);
  assert.equal(store.inventory.summary().stale, 1);
  await store.reconcile({ force: true });
  assert.equal(store.inventory.summary().stale, 1);
  assert.equal(store.is_validated("02"), false);
  assert.throws(() => compatible_meshes(syncFor(store).identity(), legacy));
});

test("both catalogs and replication carry v2 claims and reject incompatible coverage", async (t) => {
  const { store } = await lab(t, "sqlite"),
    sync = syncFor(store),
    file = await make();
  await sync.write("02", file);
  const catalog = await sync.catalog();
  assert.equal(catalog.version, 4);
  assert.deepEqual(catalog.records, [file.record]);
  assert.throws(() => check_mesh_record(file.record, 3));
  const sessions = new PagedMeshSessions(sync);
  const { id, snapshot } = await sessions.open({ mode: "metadata-v1" });
  sessions.start_page(id, { snapshot });
  await sessions.get(id).task;
  assert.deepEqual(sessions.status(id).page.records, [file.record]);
  await assert.rejects(store.activate_index(pair), /owns/);
  sessions.close(id);
  const receive = (await lab(t, "sqlite")).store;
  const target = syncFor(receive, () => {
    throw Error("trusted payload should not fetch");
  });
  const replication = new MeshReplication(target, ["peer"], null, Date.now);
  const validation = mesh_validation_receipt(
    "02",
    file.record,
    sync.identity(),
  );
  const request = {
    identity: sync.identity(),
    files: [{ ...file, validation }],
  };
  const deliver = async () =>
    (await replication.receive(request, true)).results[0].status;
  assert.equal(await deliver(), "stored");
  assert.equal(await deliver(), "duplicate");
  await receive.activate_index(pair);
  assert.equal(await deliver(), "retry");
  assert.equal(receive.inventory.has_ready("02"), false);
});

test("bad peer claims require full reconstruction, and activation fences queued batch writes", async (t) => {
  const { store } = await lab(t),
    file = await make();
  let reads = 0;
  const sync = syncFor(store, () => {
    reads++;
    return tile;
  });
  const validation = mesh_validation_receipt(
    "02",
    file.record,
    sync.identity(),
  );
  const wrong = { ...file.record, window_sha256: "a".repeat(64) };
  await assert.rejects(
    sync.validate(
      "02",
      file.bytes,
      wrong,
      mesh_validation_receipt("02", wrong, sync.identity()),
    ),
    /source_mismatch/,
  );
  await sync.validate("02", file.bytes, file.record, {
    ...validation,
    version: 1,
  });
  assert.equal(reads, 1);
  const raw = file.raw.slice();
  raw[raw.length - 1] ^= 1;
  const bad = gzipSync(raw);
  await assert.rejects(
    sync.validate(
      "02",
      bad,
      { ...file.record, bytes: bad.length, sha256: sha(bad) },
      validation,
    ),
    /content_mismatch/,
  );
  const verify = sync.validate.bind(sync);
  sync.validate = async (...args) => {
    await verify(...args);
    await store.activate_index(pair);
  };
  await assert.rejects(
    sync.write_batch([{ ...file, validation }]),
    /window_mismatch/,
  );
  assert.equal(store.inventory.has("02"), false);
  assert.equal(store.journal.pending.size, 0);
});

test("outbox records carry the exact window and are fenced after a neighbour removal", async (t) => {
  const { store } = await lab(t, "sqlite", pair);
  const sync = syncFor(store),
    replica = new MeshReplication(sync, ["peer"], null, Date.now);
  const file = await make(pair);
  await sync.write_batch([file]);
  const claim = replica.claim({ peer: "peer" });
  assert.deepEqual(claim.records, [file.record]);
  const request = { ...claim, peer: "peer" };
  const { files } = await replica.read(request);
  assert.deepEqual(
    window_fields(files[0].validation),
    window_fields(file.record),
  );
  await store.activate_index(center, ["03"]);
  assert.deepEqual((await replica.read(request)).files, []);
});

test("direct reads recheck the actual observed digest and pending windows stay unavailable", async (t) => {
  const f = await lab(t),
    store = f.store,
    file = await make();
  await syncFor(store).write("02", file);
  await store.begin("02", file.record);
  await store.observe("02", { force: true });
  assert.equal(store.inventory.has_ready("02"), false);
  assert.equal((await get(store)).code, 409);
  await assert.rejects(
    store.begin("02", { ...file.record, window_sha256: "b".repeat(64) }),
    /Conflicting/,
  );
  const old = await f.open(undefined);
  const bytes = encode_terrain_mesh(build_terrain_tile(tile), {
    ...identity,
    short_code: "02",
    namespace: old.inventory.namespace,
  }).compressed;
  await fs.writeFile(path.join(f.root, "02.gz"), bytes);
  const observe = old.observe.bind(old);
  old.observe = async (code) => {
    await fs.writeFile(path.join(f.root, "02.gz"), gzipSync(file.raw));
    await observe(code, { force: true });
  };
  assert.equal((await get(old)).code, 409);
});

for (const backend of ["journal", "sqlite"])
  test(
    backend +
      " intent recovery restores interrupted repairs and rejects unexpected gzip bytes",
    async (t) => {
      const f = await lab(t, backend);
      const old = await make(),
        next = await make(pair);
      await syncFor(f.store).write("02", old);
      await f.store.activate_index(pair);
      await f.store.begin("02", next.record);
      await f.store.journal.checkpoint();
      const reopened = await f.open(pair);
      assert.equal(reopened.inventory.get("02").status, "stale");
      if (backend === "sqlite")
        assert.equal(
          reopened.journal.db
            .prepare("SELECT count(*) n FROM mesh_repairs")
            .get().n,
          1,
        );
      await reopened.begin("02", next.record);
      const bad = gzipSync(next.raw, { level: 1 });
      await assert.rejects(
        reopened.begin("02", { ...next.record, sha256: sha(bad) }),
        /Conflicting/,
      );
      await fs.writeFile(path.join(f.root, "02.gz"), bad);
      const recovered = await f.open(pair);
      assert.equal(recovered.inventory.get("02").status, "invalid");
      assert.equal((await get(recovered)).code, 409);
    },
  );

test("single and grouped sync cannot replace a different ready v2 digest or complete another writer's intent", async (t) => {
  const f = await lab(t, "sqlite"),
    file = await make(),
    sync = syncFor(f.store);
  await sync.write("02", file);
  const bytes = gzipSync(file.raw, { level: 1 });
  const other = {
    expected: file.record.sha256,
    data: bytes.toString("base64"),
    record: { ...file.record, bytes: bytes.length, sha256: sha(bytes) },
  };
  for (const send of [(x) => sync.write("02", x), (x) => sync.write_batch([x])])
    await assert.rejects(send(other), /snapshot_changed/);
  assert.equal(f.store.is_validated("02", file.record.sha256), true);
  await f.store.begin("02", file.record);
  for (const send of [(x) => sync.write("02", x), (x) => sync.write_batch([x])])
    await assert.rejects(send(file), /snapshot_changed/);
  assert.ok(f.store.journal.pending.has("02"));
});

test("stationary views refresh once and cancelled polls drop late responses", async () => {
  const plan = { inventory_epoch: "a", namespace: "ns", inventory_revision: 1 };
  const summary = { ...plan, revision: 2 };
  let calls = 0;
  await new Promise((resolve) =>
    watch_mesh_revision(
      plan,
      async () => ({ ...summary, revision: ++calls }),
      resolve,
      1,
    ),
  );
  assert.equal(calls, 2);
  const late = Promise.withResolvers(),
    started = Promise.withResolvers();
  const stop = watch_mesh_revision(
    plan,
    () => {
      started.resolve();
      return late.promise;
    },
    () => calls++,
    1,
  );
  await started.promise;
  stop();
  late.resolve(summary);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
});
