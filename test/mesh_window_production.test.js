import {
  ProductionMetrics,
  monitorProduction,
} from "../terrain/ProductionMetrics.js";
import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { gzipSync, gunzipSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { build_browser_mesh } from "@fracto/sdk/terrain/BrowserMesh.js";
import { cache_terrain_plan } from "@fracto/sdk/terrain/Cache.js";
import { decode_terrain_gzip_v3 } from "@fracto/sdk/terrain/MeshV3.js";
import { window_layout, tone_layout_v3 } from "@fracto/sdk/terrain/Window.js";
import { TERRAIN_MESH_PROFILE_V3 } from "@fracto/sdk/terrain/Profile.js";
import { create_mesh_file_sync_router, MeshFileSync } from "../terrain/Sync.js";
import { MeshReplication } from "../terrain/Replication.js";
import { Production } from "../terrain/Production.js";
import { work_routes } from "../terrain/WorkRoutes.js";
import { create_mesh_job_queue } from "../terrain/Queue.js";
import { plan_runtime_terrain } from "@fracto/sdk/terrain/RuntimePlan.js";
import { create_mesh_handler } from "../terrain/Access.js";

const canonical = (raw) => {
  const bytes = gzipSync(raw, { level: 6 });
  bytes[9] = 255;
  return bytes;
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const snapshotFor = (codes) =>
  new Map(
    [...codes].map((code) => [code, sha(JSON.stringify(read_tile(code)))]),
  );
const source = Array.from({ length: 256 }, (_, x) =>
  Array.from({ length: 256 }, (_, y) =>
    (x + y) % 53 ? [x % 7, (x * 7 + y) % 509] : null,
  ),
);
const other = Array.from({ length: 256 }, () => Array(256).fill([0, 300]));
const read_tile = (code) => (code === "03" ? other : source);
const pair = new Set(["02", "03"]);
const plan = (...codes) => ({
  kind: "region",
  level: codes[0].length,
  region: { scope: 2 },
  missing_tiles: [],
  tiles: codes.map((short_code) => ({
    short_code,
    bounds: window_layout(short_code).bounds,
  })),
});
async function fixture(
  t,
  { index = pair, read = read_tile, options = {}, automatic = false } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fracto-c4-"));
  const store = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: { source_generation: "test" },
    backend: "sqlite",
    window_index: new Map(
      [...index].map((code) => [code, sha(JSON.stringify(read_tile(code)))]),
    ),
  }).initialize();
  store.operator = true;
  store.flight = true;
  const sync = new MeshFileSync({ inventory_store: store, read_tile: read });
  const production = new Production(sync, { localDelay: 0, ...options });
  if (!automatic) clearInterval(production.repairs.timer);
  const start = production.start.bind(production);
  production.start = () => {
    start();
    clearInterval(production.timer);
  };
  t.after(async () => {
    clearInterval(production.timer);
    if (store.journal.db.isOpen) await store.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    production,
    file: (code) => fs.readFile(path.join(root, code + ".gz")),
  };
}

async function http(t, production) {
  const app = express();
  app.use((req, res, next) => {
    res.locals.enabledUser = { id: "operator" };
    next();
  });
  app.use("/mesh-work", work_routes(production, new Set(["operator"])));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return (route, method = "POST", body, type = "application/octet-stream") =>
    fetch("http://127.0.0.1:" + server.address().port + "/mesh-work/" + route, {
      method,
      body,
      headers: body ? { "Content-Type": type } : {},
    });
}

test("work negotiation, unique sources, verified canonical publication and exact retries", async (t) => {
  const { production: p, store, file } = await fixture(t);
  const sender = new MeshReplication(p.sync, ["peer"], null, Date.now);
  const request = await http(t, p);
  p.enqueue(plan("02"));
  for (const route of ["claim", "automate?wait_ms=100&work_version=1"]) {
    assert.equal((await request(route)).status, 409);
    assert.equal(p.leases.size, 0);
  }
  const task = await (await request("claim?work_version=3")).json();
  assert.equal(task.work_version, 3);
  assert.deepEqual(task.profile, TERRAIN_MESH_PROFILE_V3);
  const text = await (await request(task.token + "/source", "GET")).text();
  assert.equal(task.source_bytes, Buffer.byteLength(text));
  const payload = JSON.parse(text);
  assert.deepEqual(Object.keys(payload.tiles), ["02", "03"]);
  assert.equal(payload.metadata.slots[17].mirror_y, true);
  const build = () =>
    build_browser_mesh(payload, task.metadata, {
      digest: (b) => createHash("sha256").update(b).digest(),
      preview: true,
    });
  const result = await build();
  assert.equal(result.geometry.positions.length, 257 * 257 * 3);
  assert.equal(
    p.get(task.job_id).boundary_policy,
    TERRAIN_MESH_PROFILE_V3.boundary_policy,
  );
  assert.equal(result.submitted_sha256, sha(Buffer.from(result.compressed)));
  assert.equal(result.window_sha256, task.window_sha256);
  payload.tiles["03"][120][120][1]++;
  await assert.rejects(build(), /mismatch/);
  payload.profile.palette = "other";
  await assert.rejects(build(), /Incompatible/);
  const raw = gunzipSync(result.compressed);
  const altered = Buffer.from(raw);
  altered[altered.length - 1] ^= 1;
  const upload = (bytes) => request(task.token + "/result", "PUT", bytes);
  assert.equal((await upload(gzipSync(altered))).status, 422);
  assert.equal(store.inventory.has("02"), false);
  const submitted = gzipSync(raw, { level: 1 });
  const receipt = await (await upload(submitted)).json();
  assert.equal(p.get(task.job_id).preview_sha256, receipt.sha256);
  assert.equal(p.get(task.job_id).namespace, store.inventory.namespace);
  const stored = await file("02");
  assert.deepEqual(stored, canonical(raw));
  assert.equal(receipt.submitted_sha256, sha(submitted));
  assert.equal(receipt.submitted_bytes, submitted.length);
  assert.equal(receipt.sha256, sha(stored));
  assert.equal(receipt.bytes, stored.length);
  const browser = p
    .overview()
    .performance.streams.find((x) => x.worker === "browser");
  assert.equal(browser.rejected, 1);
  assert.equal(browser.created, 1);
  assert.equal(browser.bytes, stored.length);
  assert.ok(browser.timings.validate_ms.n >= 2);
  const target = await fixture(t);
  const receiver = new MeshReplication(
    target.production.sync,
    ["peer"],
    null,
    Date.now,
  );
  const claim = sender.claim({ peer: "peer" });
  const { files } = await sender.read({ ...claim, peer: "peer" });
  const delivery = await receiver.receive(
    { identity: p.sync.identity(), files },
    true,
  );
  assert.equal(delivery.results[0].status, "stored");
  assert.deepEqual(await target.file("02"), stored);
  assert.notEqual(receipt.sha256, receipt.submitted_sha256);
  assert.equal(store.is_validated("02", receipt.sha256), true);
  assert.deepEqual(await (await upload(submitted)).json(), receipt);
  const filename = await p.sync.filename("02");
  await fs.writeFile(filename, submitted);
  assert.equal((await upload(submitted)).status, 409);
  await fs.writeFile(filename, stored);
  assert.equal((await upload(stored)).status, 409);
  assert.equal(p.active.created, 1);
  await p.tick();
  await store.activate_index(snapshotFor(new Set(["02"])));
  assert.equal((await upload(submitted)).status, 409);
});

test("expired browser attempts fall back locally with identical bytes to standalone SDK and managed worker", async (t) => {
  let now = 0;
  const {
    production: p,
    store,
    file,
    root,
  } = await fixture(t, { options: { now: () => now, leaseMs: 100 } });
  p.enqueue(plan("02"));
  const first = await p.claim("a");
  const browser = await build_browser_mesh(
    JSON.parse(p.check(first.token, "a").json),
    first.metadata,
  );
  now = 101;
  await assert.rejects(
    p.submit(first.token, "a", Buffer.from(browser.compressed)),
    /inactive/,
  );
  p.retry(p.leases.get(first.token));
  const second = await p.claim("a");
  p.release(second.token, "a");
  assert.equal(await p.claim("b"), null);
  await p.tick();
  const expected = canonical(gunzipSync(browser.compressed));
  assert.deepEqual(await file("02"), expected);
  await p.tick();
  const cache_root = path.join(root, "standalone");
  const cache = (index) =>
    cache_terrain_plan({
      plan: plan("02"),
      source_identity: store.source_identity,
      cache_root,
      mesh_layout: "shortcode",
      window_index: snapshotFor(index),
      read_tile,
    });
  assert.equal((await cache(pair)).created, 1);
  assert.deepEqual(await fs.readFile(path.join(cache_root, "02.gz")), expected);
  assert.equal((await cache(pair)).reused, 1);
  const corrupted = gunzipSync(expected);
  corrupted[corrupted.length - 1] ^= 1;
  await fs.writeFile(path.join(cache_root, "02.gz"), canonical(corrupted));
  assert.equal((await cache(pair)).created, 1);
  assert.deepEqual(await fs.readFile(path.join(cache_root, "02.gz")), expected);
  assert.equal((await cache(new Set(["02"]))).created, 1);
  assert.notDeepEqual(
    await fs.readFile(path.join(cache_root, "02.gz")),
    expected,
  );

  const workerFixture = await fixture(t);
  const dir = path.join(workerFixture.root, "numerical");
  await fs.mkdir(path.join(dir, "L02"), { recursive: true });
  for (const code of pair)
    await fs.writeFile(
      path.join(dir, "L02", code + ".gz"),
      gzipSync(JSON.stringify(read_tile(code))),
    );
  const queue = create_mesh_job_queue({
    inventory_store: workerFixture.store,
    create_worker: (workerData) =>
      new Worker(
        new URL(import.meta.resolve("@fracto/sdk/terrain/Worker.js")),
        {
          workerData,
          env: {
            ...process.env,
            FRACTO_TILE_SOURCE_MODE: "local",
            FRACTO_TILE_SOURCE_DIR: dir,
            FRACTO_TILE_SOURCE_GENERATION: "test",
          },
        },
      ),
  });
  async function run() {
    const { id } = queue.enqueue(plan("02"));
    for (let i = 0; i < 500 && queue.busy(); i++) await delay(20);
    const job = queue.get(id);
    assert.equal(job.status, "completed", JSON.stringify(job));
    assert.equal(job.preview_sha256, sha(expected));
    assert.equal(job.namespace, workerFixture.store.inventory.namespace);
    assert.equal(job.boundary_policy, TERRAIN_MESH_PROFILE_V3.boundary_policy);
    return job;
  }
  assert.equal((await run()).created, 1);
  assert.deepEqual(await workerFixture.file("02"), expected);
  assert.equal(workerFixture.store.is_validated("02", sha(expected)), true);
  assert.equal((await run()).reused, 1);
});

test("coverage changes before source delivery and during publication reject stale claims", async (t) => {
  const { production: p, store } = await fixture(t);
  p.enqueue(plan("02"));
  const first = await p.claim("a");
  await store.activate_index(snapshotFor(new Set(["02"])));
  assert.throws(() => p.check(first.token, "a"), /inactive attempt/);
  const second = await p.claim("b");
  const { compressed } = await build_browser_mesh(
    JSON.parse(p.check(second.token, "b").json),
    second.metadata,
  );
  const submission = p.submit(second.token, "b", Buffer.from(compressed));
  await store.activate_index(snapshotFor(pair));
  await assert.rejects(submission, /window_mismatch/);
  assert.equal(store.journal.pending.size, 0);
  assert.equal(store.inventory.has("02"), false);
  await p.tick();
  assert.equal(store.inventory.has_ready("02"), true);
});

test("indexed read failures are retried and never silently shrink a window", async (t) => {
  let missing = true;
  const {
    production: p,
    store,
    file,
  } = await fixture(t, {
    read: (c) => (missing && c === "03" ? null : read_tile(c)),
  });
  p.enqueue(plan("02"));
  const failure = await p.claim("a");
  assert.equal(failure.source_failure.source_code, "03");
  assert.equal(p.leases.size, 0);
  missing = false;
  await p.tick();
  p.enqueue(plan("02"));
  await p.tick();
  assert.equal(store.inventory.has_ready("02"), true);
  await p.tick();
  await store.activate_index(snapshotFor(new Set(["02"])));
  p.enqueue(plan("02"));
  await p.tick();
  assert.equal(
    (await decode_terrain_gzip_v3(await file("02"))).metadata.neighbor_mask,
    65536,
  );
});

test("eight disjoint full windows stay within the lease limit and timeout safely", async (t) => {
  const codes = Array.from({ length: 8 }, (_, i) =>
    [32, 16, 8, 4, 2, 1]
      .map(
        (bit) =>
          Number(Boolean((2 + i * 5) & bit)) + 2 * Number(Boolean(4 & bit)),
      )
      .join(""),
  );
  let reads = 0,
    now = 0;
  const { production: p } = await fixture(t, {
    index: new Set(
      codes.flatMap((code) => [
        code,
        ...tone_layout_v3(code)
          .slots.filter(Boolean)
          .map((s) => s.short_code),
      ]),
    ),
    read: () => {
      reads++;
      return source;
    },
    options: { now: () => now },
  });
  p.enqueue(plan(...codes));
  const before = process.memoryUsage().rss;
  const tasks = await Promise.all(codes.map((c) => p.claim(c)));
  const rss = process.memoryUsage().rss - before;
  assert.equal(reads, 200);
  assert.equal(p.leases.size, 8);
  assert.equal(await p.claim("ninth"), null);
  for (const task of tasks) {
    assert.equal(task.neighbor_mask, 0xffffff);
    assert.equal(
      task.source_bytes,
      Buffer.byteLength(p.leases.get(task.token).json),
    );
    assert.equal(task.expires, 60000);
  }
  t.diagnostic(
    JSON.stringify({
      node: process.version,
      zlib: process.versions.zlib,
      source_bytes: tasks.map((t) => t.source_bytes),
      prepare_ms: tasks.map((t) => Math.round(t.prepare_ms)),
      rss_delta: rss,
    }),
  );
  now = 60001;
  p.localAt = Infinity;
  await p.tick();
  assert.equal(p.leases.size, 0);
  assert.equal(p.active.retries, 8);
});

// C5 runs the same local production path with no browser connected.
async function finishLocal(p) {
  await p.tick();
  await p.tick();
  assert.equal(p.busy(), false);
}
const single = new Set(["02"]);
test("neighbour addition and removal repair outside targets, change the ETag, runtime digest and stored tones", async (t) => {
  const distant = Array.from({ length: 256 }, (_, x) =>
    Array(256).fill(x < 3 ? null : [0, 300]),
  );
  // Match the sparse boundary fallback at x=256. Both outer halo taps stay absent.
  distant[0] = source[255];
  const {
    store,
    production: p,
    root,
  } = await fixture(t, {
    index: single,
    read: (c) => (c === "03" ? distant : source),
  });
  p.targets.change({ revision: 0, action: "remove", id: "default" });
  p.enqueue(plan("02"));
  await finishLocal(p);
  const app = express();
  app.get(
    "/:short_code",
    create_mesh_handler({ inventory_store: store, root, layout: store.layout }),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port + "/02";
  async function view(previous) {
    const response = await fetch(url, {
      headers: previous ? { "If-None-Match": previous.etag } : {},
    });
    assert.equal(response.status, 200);
    const etag = response.headers.get("etag");
    const mesh = await decode_terrain_gzip_v3(
      Buffer.from(await response.arrayBuffer()),
    );
    const manifest = plan_runtime_terrain(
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
    const tile = manifest.tiles[0];
    assert.equal(etag, '"' + tile.sha256 + '"');
    return { etag, digest: tile.sha256, mesh };
  }
  const before = await view();
  await store.activate_index(
    new Map([
      ["02", sha(JSON.stringify(source))],
      ["03", sha(JSON.stringify(distant))],
    ]),
    ["03"],
  );
  await store.activate_index(
    new Map([
      ["02", sha(JSON.stringify(source))],
      ["03", sha(JSON.stringify(distant))],
    ]),
    ["03"],
  );
  assert.equal(p.overview().repairs.total, 1);
  assert.equal((await fetch(url)).status, 409);
  assert.equal(p.targets.config.targets.length, 0);
  assert.equal(p.repairs.run().total, 1);
  await finishLocal(p);
  const after = await view(before);
  assert.notEqual(before.etag, after.etag);
  assert.notEqual(before.digest, after.digest);
  assert.equal(
    before.mesh.metadata.source_sha256,
    after.mesh.metadata.source_sha256,
  );
  assert.deepEqual(before.mesh.validity, after.mesh.validity);
  assert.deepEqual(before.mesh.heights, after.mesh.heights);
  assert.notDeepEqual(before.mesh.tones, after.mesh.tones);
  await store.activate_index(snapshotFor(single), ["03"]);
  p.repairs.run();
  await finishLocal(p);
  assert.equal((await view(after)).etag, before.etag);
  assert.equal(p.repairs.view().total, 0);
  assert.equal(p.repairs.run(), undefined);
});

test("repair queue obeys assignment, pause, pending intents, removed centres and scan reset", async (t) => {
  const data = {
    columns: [{ left: -2, tiles: [{ short_code: "02", bottom: 0 }] }],
  };
  const { store, production: p } = await fixture(t, {
    index: single,
    options: { getLevel: (l) => (l === 2 ? data : null) },
  });
  p.enqueue(plan("02"));
  await finishLocal(p);
  await p.targets.prepare();
  assert.equal(p.targets.run.total, 0);
  await store.activate_index(snapshotFor(pair));
  assert.equal(p.targets.run, null);
  await p.targets.prepare();
  assert.equal(p.targets.run.total, 2);
  assert.deepEqual(
    [...p.targets.scan()]
      .filter(Boolean)
      .flatMap((r) => r.tiles.map((t) => t.short_code))
      .sort(),
    ["02", "03"],
  );
  store.levelPolicy = { permits: () => false };
  assert.equal(p.repairs.run(), undefined);
  assert.equal(p.repairs.view().levels[0].assigned, false);
  store.levelPolicy = null;
  p.targets.change({ action: "pause", revision: 0 });
  assert.equal(p.repairs.run(), undefined);
  p.targets.change({ action: "resume", revision: 1 });
  await store.journal.append({ type: "begin", short_code: "01" });
  assert.equal(p.repairs.run(), undefined);
  assert.equal(p.repairs.view().blocked, "pending_publication");
  await store.recover_pending();
  await store.activate_index(snapshotFor(new Set(["03"])));
  assert.equal(p.repairs.run(), undefined);
  assert.equal(p.repairs.view().deferred[0].reason, "centre_missing");
  await store.activate_index(snapshotFor(pair));
  await p.targets.discover();
  assert.equal(p.active.plan.repair, true);
  p.targets.change({ action: "pause", revision: 2 });
  assert.equal(await p.claim("local"), null);
  p.targets.change({ action: "resume", revision: 3 });
  await finishLocal(p);
  assert.equal(store.inventory.has_ready("02"), true);
});

test("blocked repair backs off durably, resumes a leased job and detects an external replacement", async (t) => {
  let now = 500,
    missing = true;
  const read = (code) => (missing && code === "03" ? null : read_tile(code));
  const options = { now: () => now, localDelay: 0 };
  const f = await fixture(t, { index: single, read, options });
  const { production: p, root } = f;
  f.store.operator = false;
  p.enqueue(plan("02"));
  await finishLocal(p);
  const original = await f.file("02");
  await f.store.activate_index(snapshotFor(pair));
  p.repairs.run();
  await finishLocal(p);
  assert.equal(p.repairs.view().deferred[0].reason, "source_missing");
  assert.equal(p.eligible("02"), false);
  await f.store.close();
  const reopen = async () => {
    const store = await new MeshInventoryStore({
      root,
      layout: "shortcode",
      source_identity: { source_generation: "test" },
      backend: "sqlite",
      window_index: snapshotFor(pair),
    }).initialize();
    const next = new Production(
      new MeshFileSync({ inventory_store: store, read_tile: read }),
      options,
    );
    clearInterval(next.timer);
    clearInterval(next.repairs.timer);
    return next;
  };
  const q = await reopen();
  assert.equal(q.repairs.run(), undefined);
  now += 30000;
  q.repairs.run();
  clearInterval(q.timer);
  await finishLocal(q);
  assert.equal(q.repairs.view().deferred[0].retry_at, now + 60000);
  now += 60000;
  missing = false;
  const job = q.repairs.run();
  clearInterval(q.timer);
  await q.claim("browser");
  await q.store.close();
  const r = await reopen();
  try {
    assert.equal(r.active.id, job.id);
    const changed = gzipSync(gunzipSync(original), { level: 1 });
    await fs.writeFile(path.join(root, "02.gz"), changed);
    await finishLocal(r);
    assert.deepEqual(await f.file("02"), changed);
    assert.equal(r.repairs.view().deferred[0].reason, "publish_failed");
    await fs.writeFile(path.join(root, "02.gz"), original);
    now += 120000;
    r.repairs.run();
    clearInterval(r.timer);
    await finishLocal(r);
    assert.equal(r.repairs.view().total, 0);
    assert.equal(r.store.inventory.has_ready("02"), true);
  } finally {
    await r.store.close();
  }
});

test("idle scheduler dispatches without browser attendance and keeps migration files out of automatic work", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { store, production: p } = await fixture(t, {
    index: single,
    automatic: true,
  });
  p.enqueue(plan("02"));
  await finishLocal(p);
  await store.activate_index(snapshotFor(pair));
  const original = store.inventory.get("02");
  const foreign = {
    ...original,
    status: "ready",
    short_code: "03",
    namespace: "a".repeat(32),
  };
  await store.journal.append({
    type: "observe",
    short_code: "03",
    record: foreign,
  });
  assert.equal(p.eligible("03"), false);
  assert.equal(p.repairs.view().total, 1);
  t.mock.timers.tick(5000);
  assert.equal(p.active.plan.repair, true);
  assert.equal(p.active.total, 1);
  await finishLocal(p);
  assert.equal(store.inventory.has_ready("02"), true);
  assert.equal(store.inventory.get("03").status, "stale");
  assert.equal(p.overview().repairs.total, 0);
  t.mock.timers.tick(5000);
  assert.equal(p.busy(), false);
});

test("an explicit migration pass resumes after the last verified file without claims", async (t) => {
  const { root, store, production: p } = await fixture(t);
  p.enqueue(plan("02", "03"));
  await p.tick();
  await finishLocal(p);
  const seen = [];
  const pass = {
    id: "pilot",
    level: 2,
    codes: (after) => ["02", "03"].filter((code) => code > after),
    audit: async (code, guard) => {
      guard();
      assert.ok(p.busy());
      assert.throws(() => p.enqueue(plan("02")), /busy/);
      seen.push(code);
      if (code === "03") throw Error("interrupted");
    },
  };
  await assert.rejects(p.migration.run(pass), /interrupted/);
  assert.deepEqual(seen, ["02", "03"]);
  assert.equal(p.busy(), false);
  await store.close();
  const resumed = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: { source_generation: "test" },
    backend: "sqlite",
    window_index: snapshotFor(pair),
  }).initialize();
  resumed.flight = true;
  const q = new Production(
    new MeshFileSync({ inventory_store: resumed, read_tile }),
  );
  try {
    q.targets.change({ revision: 0, action: "pause" });
    await assert.rejects(q.migration.run(pass), /paused/);
    q.targets.change({ revision: 1, action: "resume" });
    const audit = async (code) => seen.push(code);
    assert.deepEqual(await q.migration.run({ ...pass, audit }), {
      after: "03",
      processed: 2,
    });
    await q.migration.run({ ...pass, audit });
    assert.deepEqual(seen, ["02", "03", "03"]);
    await assert.rejects(
      q.migration.run({ ...pass, id: "missing", codes: () => ["01"], audit }),
      /validation missing/,
    );
    await assert.rejects(
      q.migration.run({
        ...pass,
        id: "unsorted",
        codes: () => ["03", "02"],
        audit,
      }),
      /invalid migration order/,
    );
  } finally {
    await resumed.close();
  }
});

test("a pause during repair publication preserves the original and the repair queue", async (t) => {
  const { production: p, store, file } = await fixture(t, { index: single });
  p.enqueue(plan("02"));
  await finishLocal(p);
  const before = await file("02");
  await store.activate_index(snapshotFor(pair));
  p.repairs.run();
  const task = await p.claim("browser");
  const result = await build_browser_mesh(
    JSON.parse(p.check(task.token, "browser").json),
    task.metadata,
  );
  const append = store.journal.append.bind(store.journal);
  store.journal.append = async (event) => {
    await append(event);
    if (event.type === "begin")
      p.targets.change({
        action: "pause",
        revision: p.targets.config.revision,
      });
  };
  await assert.rejects(
    p.submit(task.token, "browser", Buffer.from(result.compressed)),
    /repair paused/,
  );
  assert.deepEqual(await file("02"), before);
  assert.equal(store.inventory.get("02").status, "stale");
  assert.equal(store.journal.pending.size, 0);
  assert.equal(p.repairs.view().total, 1);
});

test("a repair crossing another activation discards its stale lease and leaves the original intact", async (t) => {
  const { production: p, store, file } = await fixture(t, { index: single });
  p.enqueue(plan("02"));
  await finishLocal(p);
  const original = await file("02");
  await store.activate_index(snapshotFor(pair));
  p.repairs.run();
  const task = await p.claim("browser");
  const result = await build_browser_mesh(
    JSON.parse(p.check(task.token, "browser").json),
    task.metadata,
  );
  const submit = p.submit(
    task.token,
    "browser",
    Buffer.from(result.compressed),
  );
  await store.activate_index(snapshotFor(single));
  await assert.rejects(submit, /window_mismatch/);
  await finishLocal(p);
  assert.deepEqual(await file("02"), original);
  assert.equal(p.repairs.view().total, 0);
});

// Paired activation, witness restart, level admission and replication are
// exercised against the v3 launch protocol in mesh_fresh_v3.test.js.
test("bounded metrics roll over, separate workers, and forecast only with evidence", () => {
  let now = 0;
  const m = new ProductionMetrics(() => now),
    l = m.stream(3, "local"),
    b = m.stream(3, "browser");
  m.resources = { free: 1000, reserve: 100 };
  l.count("created", 100);
  b.count("failed");
  for (let i = 1; i <= 300; i++) l.record("build_ms", i);
  now = 60000;
  let snapshot = m.snapshot([{ level: 3, ready: 1 }], { 3: 20 });
  assert.equal(snapshot.rate_1m, 0);
  assert.equal(snapshot.rate_15m, 1);
  assert.equal(snapshot.hours_to_reserve, 0.15);
  assert.equal(snapshot.coverage[0].minutes, 19);
  assert.deepEqual(snapshot.streams[0].timings.build_ms, {
    n: 256,
    median: 172,
    p95: 288,
    max: 300,
  });
  assert.equal(snapshot.streams[1].failed, 1);
  now = 900000;
  assert.deepEqual(m.snapshot().streams, []);
  assert.equal(m.snapshot().hours_to_reserve, null);
  b.count("created", 300);
  assert.equal(m.snapshot().rate_15m, 1 / 15);
});
test("capacity failure stops publication and persists discovery pause", async (t) => {
  const { production: p, store } = await fixture(t);
  monitorProduction(p, () => ({ requests: 0 }));
  p.sync.capacity = async () => {
    throw Object.assign(Error("full"), { code: "MESH_CAPACITY" });
  };
  p.enqueue(plan("02"));
  await p.tick();
  assert.equal(p.active, null);
  assert.equal(p.targets.state.get(p.ns).paused, true);
  assert.equal(store.journal.pending.size, 0);
  assert.equal(store.inventory.summary().ready, 0);
  for (let i = 0; !p.metrics.resources && i < 50; i++) await delay(10);
  assert.ok(p.overview().performance.resources.free >= 0);
});

test("tiles entry point rejects obsolete initialization without opening a mesh tree", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fresh-cli-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    FRACTO_TILE_INDEX_DIR: root,
    FRACTO_TILE_DATA_DIR: root,
    FRACTO_TILE_SOURCE_MODE: "remote-cache",
    FRACTO_TILE_SOURCE_GENERATION: "fresh-test",
    FRACTO_TELEMETRY_ENABLED: "false",
  };
  delete env.FRACTO_TILE_INDEX_GENERATION_DIR;
  const directory = path.join(root, "manifest", "indexed");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "packet_manifest.json"),
    JSON.stringify({ packet_files: ["level3.json"], tile_count: 1 }),
  );
  await fs.writeFile(
    path.join(directory, "level3.json"),
    JSON.stringify({
      level: 3,
      columns: [{ left: -1, tiles: [{ short_code: "030", bottom: 0.5 }] }],
    }),
  );
  const run = (...args) =>
    spawnSync(process.execPath, args, {
      env,
      encoding: "utf8",
      cwd: path.resolve(import.meta.dirname, ".."),
      timeout: 20000,
    });
  const build = run(
    "--input-type=module",
    "-e",
    "import {build_tile_index_cache} from '@fracto/sdk/FractoTileIndexCache.js';build_tile_index_cache()",
  );
  assert.equal(build.status, 0, build.stderr);
  const init = () =>
    run("index.js", "--init-mesh-v2=" + "b".repeat(64) + ":3:3");
  const result = init();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /invalid-v3-launch/);
  await assert.rejects(fs.access(path.join(root, "meshes-v3")), {
    code: "ENOENT",
  });
  await assert.rejects(fs.access(path.join(root, "meshes")), {
    code: "ENOENT",
  });
});

test("v3 source deltas require negotiation and stay inside the leased window", async (t) => {
  const { create_window_reader_v3 } =
    await import("@fracto/sdk/terrain/Window.js");
  const read = create_window_reader_v3({
    source_generation: "test",
    has: (code) => ["000", "001"].includes(code),
    retain_json: true,
    read_tile: () => Array.from({ length: 256 }, () => Array(256).fill([1, 2])),
  });
  const window = await read("000");
  let pipeline = false;
  const request = await http(t, {
    store: { operator: true, v3: true, inventory: { windowed: true } },
    claim(user, auto, scheduled, enabled) {
      assert.equal(user, "user:operator");
      pipeline = enabled;
      return { token: "attempt", pipeline };
    },
    check(token, user) {
      assert.equal(user, "user:operator");
      assert.equal(token, "attempt");
      return { pipeline, window, json: '{"legacy":true}' };
    },
  });
  await request("claim?work_version=3");
  assert.deepEqual(await (await request("attempt/source", "GET")).json(), {
    legacy: true,
  });
  assert.ok(
    (await (await request("claim?work_version=3&pipeline=1")).json()).pipeline,
  );
  const delta = await (await request("attempt/source?omit=000", "GET")).json();
  assert.deepEqual(Object.keys(delta.tiles), ["001"]);
  assert.deepEqual(delta.metadata, window.metadata);
  assert.equal((await request("attempt/source?omit=111", "GET")).status, 400);
  assert.equal(
    (await request("attempt/source?omit=000&omit=001", "GET")).status,
    400,
  );
  assert.equal(
    Object.keys((await (await request("attempt/source", "GET")).json()).tiles)
      .length,
    2,
  );
});
