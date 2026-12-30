import { createHook } from "node:async_hooks";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { MAX_MESH_BYTES } from "../terrain/Sync.js";
import { audit_acceptance } from "../terrain/MeshAcceptance.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { gzipSync, gunzipSync } from "node:zlib";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import {
  TERRAIN_MESH_PROFILE_V3 as profile,
} from "@fracto/sdk/terrain/Profile.js";
import {
  create_window_reader_v3,
  tone_layout_v3,
} from "@fracto/sdk/terrain/Window.js";
import {
  cache_terrain_plan,
  encode_window_mesh,
} from "@fracto/sdk/terrain/Cache.js";
import { window_source_json } from "@fracto/sdk/terrain/WindowWork.js";
import { build_browser_mesh } from "@fracto/sdk/terrain/BrowserMesh.js";
import {
  check_mesh_record,
  compatible_meshes,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import { mesh_validation_receipt } from "@fracto/sdk/terrain/PeerValidation.js";
import { read_mesh_file } from "@fracto/sdk/terrain/Storage.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { PagedMeshSessions } from "../terrain/PagedSync.js";
import { MeshReplication } from "../terrain/Replication.js";
import { Production } from "../terrain/Production.js";

const hash = (b) => createHash("sha256").update(b).digest("hex");
const tile = (n) => Array.from({ length: 256 }, () => Array(256).fill([0, n]));
const data = () =>
  new Map([
    ["000", tile(7)],
    ["030", tile(9)],
    ["022", tile(8)],
  ]);
const index = (tiles) =>
  new Map([...tiles].map(([c, t]) => [c, hash(JSON.stringify(t))]));
const identity = { source_generation: "test", terrain_profile: profile };
const reader = (tiles) =>
  create_window_reader_v3({
    source_generation: "test",
    retain_json: true,
    has: (c) => tiles.has(c),
    read_tile: (c) => tiles.get(c),
  });
const plan = (code) => ({
  kind: "region",
  level: code.length,
  region: { scope: 2 },
  missing_tiles: [],
  tiles: [{ short_code: code, bounds: tone_layout_v3(code).bounds }],
});
async function lab(t, tiles = data(), backend = "sqlite") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fracto-g3-"));
  const options = {
    root,
    backend,
    layout: "shortcode",
    source_identity: identity,
  };
  const open = async () =>
    new MeshInventoryStore({
      ...options,
      window_index: index(tiles),
    }).initialize();
  const ctx = { root, tiles, options };
  ctx.restart = async () => {
    await ctx.store?.close();
    ctx.store = await open();
    ctx.sync = new MeshFileSync({
      inventory_store: ctx.store,
      read_tile: (c) => tiles.get(c),
    });
  };
  t.after(async () => {
    await ctx.store?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await ctx.restart();
  return ctx;
}
async function transfer(tiles, code = "000") {
  const window = await reader(tiles)(code),
    { compressed } = encode_window_mesh(window);
  const { window_sha256, neighbor_mask } = window.metadata;
  return {
    data: compressed.toString("base64"),
    expected: null,
    record: {
      short_code: code,
      bytes: compressed.length,
      sha256: hash(compressed),
      status: "ready",
      window_sha256,
      neighbor_mask,
    },
  };
}
for (const backend of ["journal", "sqlite"])
  test(
    backend +
      " replays bit 23, outer edits, mirror aliases and immutable source snapshots",
    async (t) => {
      const ctx = await lab(t, data(), backend),
        { tiles, store, sync } = ctx;
      for (const c of tiles.keys())
        await sync.write(c, await transfer(tiles, c));
      assert.equal(store.inventory.get("000").neighbor_mask, 1 << 23);
      assert.equal(store.journal.validations.get("000").version, 3);
      assert.ok(store.is_validated("022"));
      tiles.set("030", tile(11));
      const next = index(tiles);
      const pending = store.activate_index(next, []);
      next.clear();
      assert.deepEqual((await pending).sort(), ["000", "022", "030"]);
      for (const c of tiles.keys()) {
        assert.equal(store.inventory.get(c).status, "stale");
        assert.equal(store.is_validated(c), false);
      }
      await assert.rejects(
        read_mesh_file("000", {
          root: ctx.root,
          layout: "shortcode",
          inventory: store.inventory,
        }),
        /identity/,
      );
      await ctx.restart();
      assert.equal(ctx.store.inventory.has_ready("000"), false);
      tiles.set("030", tile(9));
      await ctx.store.activate_index(index(tiles));
      assert.equal(ctx.store.inventory.has_ready("000"), true);
      tiles.delete("030");
      await ctx.store.activate_index(index(tiles));
      assert.equal(ctx.store.inventory.has_ready("000"), false);
      tiles.set("030", tile(10));
      await ctx.restart();
      assert.equal(ctx.store.inventory.has_ready("000"), false);
      assert.throws(
        () => new MeshInventoryStore({
          ...ctx.options,
          source_identity: { ...identity, terrain_profile: { version: 2 } },
          window_index: new Set(tiles.keys()),
        }),
        /Unsupported terrain profile/,
      );
      await assert.rejects(
        new MeshInventoryStore({
          ...ctx.options,
          source_identity: { ...identity, source_generation: "different" },
          window_index: index(tiles),
        }).initialize(),
        /metadata/,
      );
    },
  );
test("full, paged and batch transfers bind v3 to the numerical snapshot and reject corrupt tones", async (t) => {
  const { sync, tiles, store } = await lab(t),
    a = await transfer(tiles),
    b = await transfer(tiles, "030");
  assert.equal(sync.identity().version, 5);
  const other = { ...sync.identity(), version: 4, profile: { version: 2 } };
  assert.throws(() => compatible_meshes(sync.identity(), other));
  assert.throws(() => compatible_meshes(other, sync.identity()));
  assert.throws(() => check_mesh_record(a.record, 4));
  const raw = gunzipSync(Buffer.from(a.data, "base64"));
  raw[raw.length - 1] ^= 1;
  const dirty = gzipSync(raw),
    record = { ...a.record, sha256: hash(dirty), bytes: dirty.length };
  await assert.rejects(
    sync.write("000", {
      data: dirty.toString("base64"),
      expected: null,
      record,
      validation: mesh_validation_receipt("000", record, sync.identity()),
    }),
    /mesh_content_mismatch/,
  );
  assert.equal(store.inventory.has("000"), false);
  await sync.write_batch([b, a]);
  const catalog = await sync.catalog();
  assert.equal(catalog.version, 5);
  assert.deepEqual(catalog.records, [a.record, b.record]);
  const sessions = new PagedMeshSessions(sync);
  const { id, snapshot } = await sessions.open({ mode: "metadata-v1" });
  sessions.start_page(id, { snapshot });
  await sessions.get(id).task;
  assert.deepEqual(sessions.status(id).page.records, catalog.records);
  sessions.close(id);
  const target = await lab(t);
  target.tiles.set("030", tile(500));
  await target.store.activate_index(index(target.tiles));
  await assert.rejects(target.sync.write("000", a), /mesh_window_mismatch/);
  assert.equal(target.store.inventory.has("000"), false);
});
test("local owner rejects a stale claim, publishes worker bytes and replicates through lost acknowledgements", async (t) => {
  const left = await lab(t),
    right = await lab(t);
  let now = 1;
  const sender = new MeshReplication(left.sync, ["peer"], null, () => now);
  const receiver = new MeshReplication(right.sync, ["peer"], null, () => now);
  const p = new Production(left.sync, { localDelay: 0 });
  clearInterval(p.repairs.timer);
  p.enqueue(plan("000"));
  clearInterval(p.timer);
  assert.equal(await p.claim("operator"), null);
  const task = await p.claim("local");
  assert.equal(task.work_version, 3);
  const before = await transfer(left.tiles);
  for (const ctx of [left, right]) {
    ctx.tiles.set("030", tile(123));
    await ctx.store.activate_index(index(ctx.tiles));
  }
  await assert.rejects(
    p.submit(task.token, "local", Buffer.from(before.data, "base64")),
    /inactive|mismatch/,
  );
  await p.tick();
  assert.ok(left.store.is_validated("000"));
  const claim = () => sender.claim({ peer: "peer" });
  const send = async (batch) => {
    const { files } = await sender.read({ ...batch, peer: "peer" });
    const result = await receiver.receive(
      { identity: batch.identity, files },
      true,
    );
    return result.results;
  };
  const first = claim();
  assert.equal(first.records.length, 1);
  assert.equal((await send(first))[0].status, "stored");
  now += 300001;
  const again = claim(),
    results = await send(again);
  assert.equal(results[0].status, "duplicate");
  sender.queue.finish({ peer: "peer", lease: again.lease, results });
  assert.equal(claim().records.length, 0);
  assert.equal(
    right.store.inventory.get("000").sha256,
    left.store.inventory.get("000").sha256,
  );
});
test("restart recovers a verified local rename before receipt and outbox commit", async (t) => {
  const ctx = await lab(t),
    file = await transfer(ctx.tiles);
  await ctx.store.journal.append(ctx.store.intent("000", file.record, true));
  await fs.writeFile(
    path.join(ctx.root, "000.gz"),
    Buffer.from(file.data, "base64"),
  );
  for (let n = 0; n < 2; n++) {
    await ctx.restart();
    assert.ok(ctx.store.is_validated("000"));
    const replica = new MeshReplication(ctx.sync, ["peer"], null, Date.now);
    const batch = replica.claim({ peer: "peer" });
    assert.equal(batch.records.length, n ? 0 : 1);
    if (!n)
      replica.queue.finish({
        peer: "peer",
        lease: batch.lease,
        results: [
          { code: "000", sha256: file.record.sha256, status: "stored" },
        ],
      });
  }
});
test("25 distinct tiles share canonical owner, browser and standalone cache bytes", async (t) => {
  const code = "0030",
    tiles = new Map(
      [code, ...tone_layout_v3(code).slots.map((s) => s.short_code)].map(
        (c, i) => [
          c,
          Array.from({ length: 256 }, (_, x) =>
            Array.from({ length: 256 }, (_, y) => [
              1 + i,
              100000 + i * 257 + x + y,
            ]),
          ),
        ],
      ),
    );
  const ctx = await lab(t, tiles),
    w = await reader(tiles)(code);
  const producer = new Production(ctx.sync, { localDelay: 0 });
  clearInterval(producer.repairs.timer);
  producer.enqueue(plan(code));
  clearInterval(producer.timer);
  await producer.tick();
  assert.ok(ctx.store.is_validated(code));
  const text = window_source_json(w),
    source = JSON.parse(text);
  assert.equal(Object.keys(source.tiles).length, 25);
  assert.equal(source.work_version, 3);
  await assert.rejects(
    build_browser_mesh({ ...source, work_version: 2 }, w.metadata),
  );
  const browser = await build_browser_mesh(source, w.metadata);
  const owner = encode_window_mesh(w, Buffer.from(browser.compressed));
  assert.equal(browser.work_version, 3);
  assert.equal(ctx.store.inventory.get(code).sha256, hash(owner.compressed));
  assert.ok(browser.compressed.byteLength < MAX_MESH_BYTES);
  const worker = new Worker(new URL("../terrain/Compute.js", import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  try {
    const response = once(worker, "message");
    worker.postMessage({ operation: "build", window: w });
    const [built] = await response;
    assert.equal(built.error, undefined);
    assert.equal(hash(built.result.compressed), hash(owner.compressed));
  } finally {
    await worker.terminate();
  }

  const cache_root = path.join(ctx.root, "cli");
  const run = () =>
    cache_terrain_plan({
      cache_root,
      mesh_layout: "shortcode",
      source_identity: identity,
      plan: plan(code),
      window_index: index(tiles),
      read_tile: (c) => tiles.get(c),
    });
  assert.equal((await run()).created, 1);
  assert.equal((await run()).reused, 1);
  assert.equal(
    hash(await fs.readFile(path.join(cache_root, code, code + ".gz"))),
    hash(owner.compressed),
  );
  const work = path.join(ctx.root, "work.json"),
    output = path.join(ctx.root, "offline.gz");
  await fs.writeFile(work, text);
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../../../scripts/build_mesh_v3.mjs", import.meta.url),
      ),
      work,
      output,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(hash(await fs.readFile(output)), hash(owner.compressed));
  t.diagnostic(
    JSON.stringify({
      cliPeakKiB: JSON.parse(result.stdout).maxRSSKiB,
      source: Buffer.byteLength(text),
      upload: browser.compressed.byteLength,
      stored: owner.compressed.length,
      testPeakKiB: process.resourceUsage().maxRSS,
    }),
  );
});
test("reordered deliveries, stale replacements, invalidated leases and v3 acceptance", async (t) => {
  const left = await lab(t),
    right = await lab(t);
  const sender = new MeshReplication(left.sync, ["peer"], null, Date.now);
  const receiver = new MeshReplication(right.sync, ["peer"], null, Date.now);
  const p = new Production(right.sync, { localDelay: 0 });
  clearInterval(p.repairs.timer);
  for (const code of left.tiles.keys())
    await left.sync.write(code, await transfer(left.tiles, code));
  const batch = sender.claim({ peer: "peer" });
  assert.equal(batch.records.length, 3);
  const { files } = await sender.read({ ...batch, peer: "peer" });
  const receive = (files) =>
    receiver.receive({ identity: batch.identity, files }, true);
  assert.equal((await receive(files.slice(0, 1))).results[0].status, "stored");
  const sent = await receive([...files].reverse());
  assert.deepEqual(
    sent.results.map((x) => x.status),
    ["stored", "stored", "duplicate"],
  );
  const audit = await audit_acceptance(p, "v3");
  assert.ok(audit.passed, JSON.stringify(audit.issues));
  for (const ctx of [left, right]) {
    ctx.tiles.set("030", tile(15));
    await ctx.store.activate_index(index(ctx.tiles));
  }
  assert.equal(
    sender.queue.finish({
      peer: "peer",
      lease: batch.lease,
      results: sent.results,
    }).count,
    0,
  );
  assert.equal(sender.claim({ peer: "peer" }).records.length, 0);
  assert.equal(
    (await receive(files)).results.every((x) => x.status === "retry"),
    true,
  );
  for (const code of left.tiles.keys()) {
    const file = await transfer(left.tiles, code);
    await left.sync.write(code, {
      ...file,
      expected: left.store.inventory.get(code).sha256,
    });
  }
  const next = sender.claim({ peer: "peer" });
  const replacement = await sender.read({ ...next, peer: "peer" });
  assert.equal(replacement.files.length, 3);
  assert.deepEqual(
    (await receive(replacement.files)).results.map((x) => x.status),
    ["stored", "stored", "stored"],
  );
  assert.equal((await audit_acceptance(p, "repaired")).passed, true);
  assert.equal(
    sender.queue.db.prepare("SELECT count(*) n FROM mesh_outbox").get().n,
    3,
  );
});

test("outer edits enqueue one repair, removed centres stay unavailable, and tombstoned leases cannot acknowledge", async (t) => {
  const { store, sync, tiles } = await lab(t);
  const p = new Production(sync, { localDelay: 0 });
  clearInterval(p.repairs.timer);
  p.targets.change({ revision: 0, action: "remove", id: "default" });
  const r = new MeshReplication(sync, ["peer"], null, Date.now);
  const file = await transfer(tiles);
  await sync.write("000", file);
  const claim = r.claim({ peer: "peer" });
  tiles.set("030", tile(900));
  await store.activate_index(index(tiles));
  await store.activate_index(index(tiles));
  assert.equal(p.repairs.view().total, 1);
  assert.equal(
    r.queue.db.prepare("SELECT state FROM mesh_outbox").get().state,
    "superseded",
  );
  assert.equal(p.repairs.run().total, 1);
  clearInterval(p.timer);
  for (let i = 0; p.active && i < 5; i++) await p.tick();
  assert.equal(p.repairs.view().total, 0);
  assert.ok(store.is_validated("000"));
  assert.notEqual(store.inventory.get("000").sha256, file.record.sha256);
  assert.equal(
    r.queue.finish({
      ...claim,
      peer: "peer",
      results: [{ code: "000", sha256: file.record.sha256, status: "stored" }],
    }).count,
    0,
  );
  tiles.delete("000");
  await store.activate_index(index(tiles));
  assert.equal(store.inventory.has_ready("000"), false);
  assert.equal(r.claim({ peer: "peer" }).records.length, 0);
});

test("untrusted file replacement with a valid header cannot regain readiness through a rescan", async (t) => {
  const { store, sync, root, tiles } = await lab(t);
  const file = await transfer(tiles);
  await sync.write("000", file);
  const raw = gunzipSync(Buffer.from(file.data, "base64"));
  raw[raw.length - 1] ^= 1;
  await fs.writeFile(path.join(root, "000.gz"), gzipSync(raw));
  await store.observe("000", { force: true });
  assert.equal(store.inventory.has_ready("000"), false);
  assert.equal(store.is_validated("000"), false);
  await store.reconcile({ force: true });
  assert.equal(store.inventory.has_ready("000"), false);
});

import { create_mesh_handler } from "../terrain/Access.js";
test("v3 file requests bind the complete inventory generation and namespace", async (t) => {
  const { store, sync, tiles, options } = await lab(t);
  await sync.write("000", await transfer(tiles));
  const inv = store.inventory,
    summary = inv.summary();
  assert.equal(summary.profile.version, 3);
  const serve = create_mesh_handler({ ...options, inventory_store: store });
  const query = {
    namespace: summary.namespace,
    profile: "3",
    epoch: summary.inventory_epoch,
    revision: String(summary.revision),
  };
  const headers = {},
    res = {
      setHeader: (k, v) => (headers[k] = v),
      status: (n) => ({ json: () => n }),
      send: () => 200,
    };
  const get = (q) => serve({ params: { short_code: "000" }, query: q }, res);
  for (const key of Object.keys(query))
    assert.equal(await get({ ...query, [key]: "bad" }), 409);
  assert.equal(await get(query), 200);
  assert.equal(headers["X-Mesh-Profile"], "3");
});

test("validated GET returns exact gzip without inflation and rejects changed bytes", async (t) => {
  const { store, sync, tiles, options, root } = await lab(t);
  const file = await transfer(tiles);
  await sync.write("000", file);
  const serve = create_mesh_handler({ ...options, inventory_store: store });
  const headers = {};
  const get = () =>
    serve(
      { params: { short_code: "000" } },
      {
        setHeader: (key, value) => (headers[key] = value),
        status: (code) => ({ json: () => code }),
        send: (bytes) => bytes,
      },
    );
  let inflations = 0;
  const hook = createHook({
    init(_id, type) {
      if (type === "ZLIB") inflations++;
    },
  });
  const original = Buffer.from(file.data, "base64");
  hook.enable();
  try {
    assert.deepEqual(await get(), original);
    assert.equal(inflations, 0);
    assert.equal(headers.ETag, '"' + hash(original) + '"');
    assert.equal(headers["Content-Type"], "application/gzip");
    assert.equal(headers["Content-Encoding"], undefined);
    const valid = store.is_validated.bind(store);
    let checks = 0;
    const proof = t.mock.method(
      store,
      "is_validated",
      (...args) => ++checks === 1 && valid(...args),
    );
    assert.equal(await get(), 409);
    assert.equal(inflations, 0);
    // Without a receipt the normal decoding path still checks the file.
    assert.equal(await get(), 409);
    assert.ok(inflations > 0);
    proof.mock.restore();
  } finally {
    hook.disable();
  }
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  await fs.writeFile(path.join(root, "000.gz"), changed);
  assert.equal(await get(), 409);
  assert.equal(store.is_validated("000"), false);
});

test("online validation reuses only matching v3 snapshot sources and keeps audits independent", async (t) => {
  const { store, sync, tiles } = await lab(t);
  const { validate_window_mesh } =
    await import("@fracto/sdk/terrain/Validation.js");
  let reads = 0;
  sync.read_tile = (c) => {
    reads++;
    return tiles.get(c);
  };
  const verify = async (file) =>
    sync.validate("000", Buffer.from(file.data, "base64"), file.record);
  const file = await transfer(tiles);
  await verify(file);
  const count = reads;
  assert.ok(count > 0);
  await verify(file);
  assert.equal(reads, count);
  await validate_window_mesh(Buffer.from(file.data, "base64"), "000", store, {
    read_tile: sync.read_tile,
  });
  assert.equal(reads, count * 2);
  tiles.set("030", tile(101));
  await store.activate_index(index(tiles));
  await assert.rejects(verify(file), /mesh_window_mismatch/);
  await verify(await transfer(tiles));
  assert.equal(reads, count * 3);
});

test("online v3 source cache retains 125 numerical tiles and evicts beyond 128", async (t) => {
  const tileData = tile(19);
  const center = (x) =>
    Array.from(
      { length: 9 },
      (_, i) => ((x >> (8 - i)) & 1) + 2 * ((32 >> (8 - i)) & 1),
    ).join("");
  const centers = [8, 16, 24, 32, 40, 48].map(center);
  const tiles = new Map();
  for (const c of centers) {
    tiles.set(c, tileData);
    for (const slot of tone_layout_v3(c).slots)
      tiles.set(slot.short_code, tileData);
  }
  const { sync } = await lab(t, tiles);
  let reads = 0;
  sync.read_tile = (c) => {
    reads++;
    return tiles.get(c);
  };
  const verify = async (c) => {
    const f = await transfer(tiles, c);
    await sync.validate(c, Buffer.from(f.data, "base64"), f.record);
  };
  for (const c of centers.slice(0, 5)) await verify(c);
  assert.equal(reads, 125);
  await verify(centers[0]);
  assert.equal(reads, 125);
  await verify(centers[5]);
  assert.equal(reads, 150);
  await verify(centers[1]);
  assert.ok(reads > 150);
});
