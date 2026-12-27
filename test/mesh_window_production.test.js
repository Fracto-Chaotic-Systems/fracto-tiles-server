import {
  ProductionMetrics,
  monitorProduction,
} from "../terrain/ProductionMetrics.js";
import { freshRequest, freshStore } from "../terrain/FreshStore.js";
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
import { decode_terrain_gzip_v2 } from "@fracto/sdk/terrain/MeshV2.js";
import { window_layout } from "@fracto/sdk/terrain/Window.js";
import { TERRAIN_MESH_PROFILE_V2 } from "@fracto/sdk/terrain/Profile.js";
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
    window_index: index,
  }).initialize();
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
  const task = await (await request("claim?work_version=2")).json();
  assert.equal(task.work_version, 2);
  assert.deepEqual(task.profile, TERRAIN_MESH_PROFILE_V2);
  const text = await (await request(task.token + "/source", "GET")).text();
  assert.equal(task.source_bytes, Buffer.byteLength(text));
  const payload = JSON.parse(text);
  assert.deepEqual(Object.keys(payload.tiles), ["02", "03"]);
  assert.equal(payload.metadata.slots[7].mirror_y, true);
  const build = () =>
    build_browser_mesh(payload, task.metadata, {
      digest: (b) => createHash("sha256").update(b).digest(),
      preview: true,
    });
  const result = await build();
  assert.equal(result.geometry.positions.length, 257 * 257 * 3);
  assert.equal(
    p.get(task.job_id).boundary_policy,
    TERRAIN_MESH_PROFILE_V2.boundary_policy,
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
  await store.activate_index(new Set(["02"]));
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
      window_index: index,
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
    assert.equal(job.boundary_policy, TERRAIN_MESH_PROFILE_V2.boundary_policy);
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
  await store.activate_index(new Set(["02"]));
  assert.throws(() => p.check(first.token, "a"), /window_mismatch/);
  const second = await p.claim("b");
  const { compressed } = await build_browser_mesh(
    JSON.parse(p.check(second.token, "b").json),
    second.metadata,
  );
  const submission = p.submit(second.token, "b", Buffer.from(compressed));
  await store.activate_index(pair);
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
  await assert.rejects(p.claim("a"), /unavailable/);
  assert.equal(p.leases.size, 0);
  missing = false;
  await p.tick();
  assert.equal(store.inventory.has_ready("02"), true);
  await p.tick();
  await store.activate_index(new Set(["02"]));
  p.enqueue(plan("02"));
  await p.tick();
  assert.equal(
    (await decode_terrain_gzip_v2(await file("02"))).metadata.neighbor_mask,
    64,
  );
});

test("eight disjoint full windows stay within the lease limit and timeout safely", async (t) => {
  const codes = Array.from({ length: 8 }, (_, i) =>
    [16, 8, 4, 2, 1]
      .map(
        (bit) =>
          Number(Boolean((1 + i * 3) & bit)) + 2 * Number(Boolean(4 & bit)),
      )
      .join(""),
  );
  let reads = 0,
    now = 0;
  const { production: p } = await fixture(t, {
    index: { has: () => true },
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
  assert.equal(reads, 72);
  assert.equal(p.leases.size, 8);
  assert.equal(await p.claim("ninth"), null);
  for (const task of tasks) {
    assert.equal(task.neighbor_mask, 255);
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
    const mesh = await decode_terrain_gzip_v2(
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
  await store.activate_index(pair, ["03"]);
  await store.activate_index(pair, ["03"]);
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
  await store.activate_index(single, ["03"]);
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
  await store.activate_index(pair);
  assert.equal(p.targets.run, null);
  await p.targets.prepare();
  assert.equal(p.targets.run.total, 1);
  assert.equal(
    [...p.targets.scan()].filter(Boolean)[0].tiles[0].short_code,
    "02",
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
  await store.activate_index(new Set(["03"]));
  assert.equal(p.repairs.run(), undefined);
  assert.equal(p.repairs.view().deferred[0].reason, "centre_missing");
  await store.activate_index(pair);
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
  p.enqueue(plan("02"));
  await finishLocal(p);
  const original = await f.file("02");
  await f.store.activate_index(pair);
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
      window_index: pair,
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
  await store.activate_index(pair);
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
    window_index: pair,
  }).initialize();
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
  await store.activate_index(pair);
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
  await store.activate_index(pair);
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
  await store.activate_index(single);
  await assert.rejects(submit, /window_mismatch/);
  await finishLocal(p);
  assert.deepEqual(await file("02"), original);
  assert.equal(p.repairs.view().total, 0);
});

test("fresh release isolates legacy data, requires enrollment, and audits just the completed level", (t) =>
  exerciseFresh(t, false));
test("M3 adds one audited level atomically and preserves earlier meshes across restart", (t) =>
  exerciseFresh(t, true));
async function exerciseFresh(t, staged) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fresh-test-"));
  const legacy = path.join(dir, "meshes"),
    source = { source_generation: "test" };
  const openLegacy = () =>
    new MeshInventoryStore({
      root: legacy,
      backend: "sqlite",
      source_identity: source,
    }).initialize();
  const previous = await openLegacy();
  const oldSummary = previous.inventory.summary();
  previous.journal.meta.set("rollback-test", "v1");
  await previous.close();
  const original = sha(
    await fs.readFile(path.join(legacy, "inventory.sqlite")),
  );
  const getLevel = (n) => ({
    columns: [
      {
        left: 0,
        tiles: (n === 3 ? ["030", "031"] : ["0300"]).map((short_code) => ({
          short_code,
          bottom: 0,
        })),
      },
    ],
  });
  const flag = "mesh-v2=" + "a".repeat(64) + (staged ? ":3:3" : ":3:4");
  assert.equal(freshRequest([]), null);
  assert.throws(() => freshRequest(["--" + flag, "--init-" + flag]));
  assert.throws(() => freshRequest(["--" + flag.replace(":3:", ":2:")]));
  const roster = path.join(dir, "members.json");
  assert.throws(() => freshRequest(["--" + flag]), /roster/);
  const init = freshRequest(["--init-" + flag]),
    open = freshRequest(["--" + flag, "--mesh-roster=" + roster]);
  const launch = (request, identity = source, data = getLevel) =>
    freshStore(request, identity, data, legacy);
  let store;
  t.after(async () => {
    if (store?.journal.db.isOpen) await store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await assert.rejects(launch(open));
  store = await launch(init);
  const id = store.levelPolicy.id;
  const receipt = { ...store.fresh, server: id, paused: true };
  assert.deepEqual(store.levelPolicy.levels, []);
  assert.equal(store.inventory.summary().total, 0);
  await store.close();
  await assert.rejects(launch(init), { code: "EEXIST" });
  await assert.rejects(launch({ ...open, release: "b".repeat(64) }), /changed/);
  await assert.rejects(launch(open, { source_generation: "other" }), /changed/);
  await assert.rejects(
    launch(open, source, () => ({ columns: [] })),
    /No indexed/,
  );
  const list = (entries) => fs.writeFile(roster, JSON.stringify(entries));
  await list([receipt, { ...receipt, server: "other", source: "changed" }]);
  await assert.rejects(launch(open), /roster/);
  await list([receipt, receipt]);
  await assert.rejects(launch(open), /membership/);
  await list([{ ...receipt, server: "other" }]);
  await assert.rejects(launch(open), /excludes/);
  await list([receipt]);
  store = await launch(open);
  assert.equal(store.levelPolicy.id, id);
  let changed = false;
  const p = new Production(
    new MeshFileSync({
      inventory_store: store,
      read_tile: () => (changed ? other : read_tile("02")),
    }),
    { localDelay: 0 },
  );
  const policy = store.levelPolicy;
  assert.equal(p.targets.config.paused, true);
  assert.deepEqual(
    p.targets.config.targets.map((t) => [t.first, t.last]),
    [[3, 3]],
  );
  assert.throws(() => p.enqueue(plan("030")), /assigned/);
  // Simulate a grant from the existing membership controller.
  const group_id = policy.state.group_id;
  const membership_revision = "r1";
  assert.throws(
    () =>
      policy.apply({
        action: "configure",
        group_id,
        members: [id, "other"],
        membership_revision,
        peer_revision: "p1",
      }),
    /membership/,
  );
  policy.apply({
    action: "configure",
    group_id,
    members: [id],
    membership_revision,
    peer_revision: "p1",
  });
  policy.apply({ action: "activate" });
  const begin = {
    action: "begin",
    expected_revision: policy.state.revision,
    request_id: "fresh-start",
    membership_revision,
  };
  assert.throws(() => policy.apply({ ...begin, levels: [5] }), /assigned/);
  if (staged) {
    assert.deepEqual(store.fresh.counts, { 3: 2 });
    assert.throws(() => policy.apply({ ...begin, levels: [4] }), /assigned/);
  }
  policy.apply({ ...begin, levels: staged ? [3] : [3, 4] });
  policy.apply({ action: "grant", id: begin.request_id, member: id });
  policy.apply({ action: "commit", id: begin.request_id });
  assert.equal(policy.permits(5), false);
  assert.throws(() => p.enqueue(plan("030")), /paused/);
  assert.throws(
    () =>
      p.targets.change({
        revision: 0,
        action: "add",
        first: 3,
        last: 5,
        priority: "first",
        region: null,
      }),
    /range/,
  );
  assert.equal((await p.migration.freshAcceptance(3)).passed, false);
  p.targets.change({ revision: 0, action: "resume" });
  await assert.rejects(p.migration.freshAcceptance(3), /Pause/);
  p.enqueue(plan("030", "031"));
  clearInterval(p.timer);
  // M3 closes discovery immediately after submitting a single manual job.
  p.targets.change({ revision: 1, action: "pause" });
  const post = await http(t, p);
  assert.equal((await post("audit-level-3")).status, 409);
  for (let i = 0; p.active && i < 6; i++) await p.tick();
  assert.equal(p.active, null);
  assert.equal(p.targets.config.paused, true);
  const { streams, coverage } = p.overview().performance;
  const local = streams.find((s) => s.worker === "local");
  assert.equal(local.created, 2);
  for (const k of [
    "compute_wait_ms",
    "build_ms",
    "gzip_ms",
    "window_ms",
    "commit_ms",
    "publish_ms",
  ])
    assert.equal(local.timings[k].n, 2);
  assert.equal(coverage[0].minutes, 0);
  if (staged) assert.equal(coverage.length, 1);
  else assert.equal(coverage[1].minutes, null);
  const request = (route, level) =>
    post(route, "POST", JSON.stringify({ level }), "application/json");
  if (staged) {
    assert.equal((await request("probe", 4)).status, 409);
    assert.equal((await request("audit", 4)).status, 400);
  }
  const response = await post("audit-level-3");
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.level, 3);
  assert.equal(report.passed, true, JSON.stringify(report.issues));
  assert.ok(report.levels[0].edges.compared);
  assert.equal(report.retired, false);
  if (staged) {
    const prior = store.inventory.get("030").sha256;
    assert.equal((await request("probe", 5)).status, 400);
    const index = await (await post("next-index", "GET")).json();
    assert.equal(index.level, 4);
    const proof = await (await request("probe", 4)).json();
    assert.equal(proof.coverage, index.coverage);
    const file = path.join(dir, "level-4.json");
    await fs.writeFile(
      file,
      JSON.stringify({ members: [id], proof: { ...proof, windows: "bad" } }),
    );
    assert.equal((await request("admit", 4)).status, 409);
    assert.equal(store.fresh.last, 3);
    await fs.writeFile(file, JSON.stringify({ members: [id], proof }));
    // Interrupt the second write: the point-in-time scope and queue must roll back together.
    const set = p.targets.state.set;
    p.targets.state.set = () => {
      throw Error("injected target write failure");
    };
    try {
      assert.equal((await request("admit", 4)).status, 503);
      assert.equal(store.journal.meta.has("flight-levels"), false);
      assert.equal(store.window_index.has("0300"), false);
      assert.equal(p.targets.config.targets[0].first, 3);
    } finally {
      p.targets.state.set = set;
    }
    assert.equal((await request("admit", 4)).status, 200);
    assert.equal(store.fresh.last, 4);
    assert.equal(p.targets.config.paused, true);
    assert.equal(p.targets.config.targets[0].first, 4);
    assert.equal(policy.permits(4), false);
    assert.equal(store.inventory.get("030").sha256, prior);
    assert.equal((await request("admit", 4)).status, 400);
    const next = {
      ...begin,
      expected_revision: policy.state.revision,
      request_id: "grant4",
      levels: [3, 4],
    };
    policy.apply(next);
    policy.apply({ action: "grant", id: next.request_id, member: id });
    policy.apply({ action: "commit", id: next.request_id });
    assert.equal((await request("verify-windows", 4)).status, 200);
    changed = true;
    assert.equal((await request("verify-windows", 4)).status, 409);
    changed = false;
    p.targets.change({ revision: 3, action: "resume" });
    assert.equal((await request("flight-batch", 4)).status, 200);
    clearInterval(p.timer);
    p.targets.change({ revision: 4, action: "pause" });
    for (let i = 0; p.active && i < 6; i++) await p.tick();
    const audit = await (await request("audit", 4)).json();
    assert.equal(audit.passed, true, JSON.stringify(audit));
    assert.equal(store.inventory.get("030").sha256, prior);
  } else assert.equal((await p.migration.freshAcceptance(4)).passed, false);
  changed = true;
  assert.equal((await p.migration.freshAcceptance(3)).passed, false);
  await store.close();
  await list([receipt, { ...receipt, server: "added" }]);
  await assert.rejects(launch(open), /changed/);
  await list([receipt]);
  if (staged)
    await assert.rejects(
      launch(open, source, (n) =>
        n === 4
          ? { columns: [{ tiles: [{ short_code: "0301" }] }] }
          : getLevel(n),
      ),
      /coverage changed/,
    );
  store = await launch(open);
  assert.equal(store.inventory.summary().ready, staged ? 3 : 2);
  assert.equal(store.fresh.last, 4);
  assert.equal(store.levelPolicy.id, id);
  assert.equal(store.journal.meta.has("rollback-test"), false);
  await store.close();
  assert.equal(
    sha(await fs.readFile(path.join(legacy, "inventory.sqlite"))),
    original,
  );
  store = await openLegacy();
  assert.equal(store.journal.meta.get("rollback-test"), "v1");
  assert.deepEqual(store.inventory.summary(), oldSummary);
  assert.equal(store.inventory.windowed, false);
}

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

test("tiles entry point initializes once without opening the legacy mesh tree or serving", async (t) => {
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
  assert.equal(result.status, 0, result.stderr);
  const evidence = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.equal(evidence.paused, true);
  assert.match(evidence.namespace, /^[0-9a-f]{32}$/);
  assert.equal(evidence.missing_roots.length, 31);
  assert.ok(!evidence.missing_roots.includes("030"));
  assert.deepEqual(evidence.counts, { 3: 1 });
  assert.match(init().stderr, /EEXIST/);
  await assert.rejects(fs.access(path.join(root, "meshes")), {
    code: "ENOENT",
  });
});

test("unassigned M3 witness admits matching levels with no output and checks every admission on restart", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flight-witness-"));
  const legacy = path.join(dir, "meshes"),
    roster = path.join(dir, "roster.json");
  const base = { first: 3, last: 3, release: "a".repeat(64) };
  let store;
  t.after(async () => {
    if (store?.journal.db.isOpen) await store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const index = { 3: ["031", "030"], 4: ["0300", "0301"], 5: ["03000"] };
  const launch = (init) =>
    freshStore(
      { ...base, init, roster },
      { source_generation: "test" },
      (n) => {
        assert.ok(index[n], "unadmitted higher levels are never read");
        return {
          columns: [{ tiles: index[n].map((short_code) => ({ short_code })) }],
        };
      },
      legacy,
    );
  store = await launch(true);
  const id = store.levelPolicy.id,
    members = [id, "owner"].sort();
  const entry = { ...store.fresh, paused: true };
  await fs.writeFile(
    roster,
    JSON.stringify([
      { ...entry, server: "owner" },
      { ...entry, server: id },
    ]),
  );
  await store.close();
  index[3].reverse();
  store = await launch(false);
  const p = new Production(
    new MeshFileSync({ inventory_store: store, read_tile: () => source }),
  );
  const policy = store.levelPolicy;
  policy.apply({
    action: "configure",
    group_id: policy.state.group_id,
    members,
    membership_revision: "r",
    peer_revision: "p",
  });
  policy.apply({ action: "activate" });
  const request = await http(t, p);
  for (const level of [4, 5]) {
    const body = JSON.stringify({ level });
    const proof = await (
      await request("probe", "POST", body, "application/json")
    ).json();
    assert.equal(proof.count, index[level].length);
    await fs.writeFile(
      path.join(dir, "level-" + level + ".json"),
      JSON.stringify({ proof, members }),
    );
    const result = await request("admit", "POST", body, "application/json");
    assert.equal(result.status, 200);
    assert.deepEqual(policy.levels, []);
    assert.equal(store.inventory.summary().total, 0);
    assert.equal(p.targets.config.paused, true);
  }
  await store.close();
  index[4].reverse();
  store = await launch(false);
  assert.deepEqual(store.fresh.counts, { 3: 2, 4: 2, 5: 1 });
  await store.close();
  index[4][0] = "0310";
  await assert.rejects(launch(false), /coverage changed/);
});

test("paired flight backfills validated roots, resumes lost acknowledgements and streams new commits while the witness stays paused", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flight-replication-"));
  const roster = path.join(dir, "roster.json");
  const release = "a".repeat(64),
    group_id = "flight-" + release;
  const stores = [];
  t.after(async () => {
    for (const s of stores) if (s.journal.db.isOpen) await s.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const open = async (name, init = false) => {
    const s = await freshStore(
      { init, release, first: 3, last: 3, roster },
      { source_generation: "test" },
      () => ({
        columns: [
          { tiles: ["030", "031"].map((short_code) => ({ short_code })) },
        ],
      }),
      path.join(dir, name),
    );
    stores.push(s);
    return s;
  };
  const receipts = [];
  const prior = process.env.FRACTO_MESH_GROUP_ID;
  try {
    process.env.FRACTO_MESH_GROUP_ID = group_id;
    for (const name of ["owner", "witness"]) {
      const s = await open(name, true);
      receipts.push({ ...s.fresh, paused: true, server: s.levelPolicy.id });
      await s.close();
    }
  } finally {
    if (prior === undefined) delete process.env.FRACTO_MESH_GROUP_ID;
    else process.env.FRACTO_MESH_GROUP_ID = prior;
  }
  await fs.writeFile(roster, JSON.stringify(receipts));
  const members = receipts.map((r) => r.server).sort();
  const membership_revision = "r";
  async function boot(name) {
    const store = await open(name);
    const policy = store.levelPolicy;
    policy.apply({
      action: "configure",
      members,
      group_id,
      membership_revision,
      peer_revision: "p",
    });
    policy.apply({ action: "activate" });
    const p = new Production(
      new MeshFileSync({ inventory_store: store, read_tile }),
      { localDelay: 0 },
    );
    clearInterval(p.repairs.timer);
    t.after(() => clearInterval(p.timer));
    return { store, policy, p };
  }
  let a = await boot("owner");
  const b = await boot("witness");
  const {
    operation: { operation },
  } = a.policy.apply({
    action: "begin",
    levels: [3],
    expected_revision: a.policy.state.revision,
    request_id: "flight-test",
    membership_revision,
  });
  for (const { policy } of [a, b]) {
    policy.apply({ action: "reserve", operation });
    a.policy.apply({ action: "grant", id: operation.id, member: policy.id });
  }
  a.policy.apply({ action: "commit", id: operation.id });
  for (const { policy } of [a, b])
    policy.apply({ action: "decision", operation, phase: "committed" });
  async function produce(code) {
    const { p } = a;
    const change = (action) =>
      p.targets.change({ revision: p.targets.config.revision, action });
    change("resume");
    p.enqueue(plan(code));
    clearInterval(p.timer);
    change("pause");
    for (let i = 0; p.active && i < 6; i++) await p.tick();
    assert.equal(a.store.is_validated(code), true);
  }
  const owner = "http://owner",
    replica = "http://replica";
  async function mount({ store, policy, p }, peer) {
    const app = express();
    const env = {
      FRACTO_MESH_FLIGHT_MEMBER: policy.id,
      FRACTO_MESH_REPLICA_MAX_LEVEL: "3",
      FRACTO_MESH_LEVEL_PEERS: JSON.stringify([peer]),
      FRACTO_MESH_REPLICATION_PEERS: JSON.stringify([peer]),
      FRACTO_DATABASE_SYNC_PEERS: JSON.stringify({
        [peer]: { endpoint: peer, token: "t".repeat(32) },
      }),
    };
    app.use(
      create_mesh_file_sync_router({
        inventory_store: store,
        production: p,
        read_tile,
        env,
      }),
    );
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    return async (route, body = {}, expected = 200) => {
      const res = await fetch(
        "http://127.0.0.1:" +
          server.address().port +
          "/" +
          (route.startsWith("/") ? route.slice(1) : "replication/" + route),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ peer, ...body }),
        },
      );
      const text = await res.text();
      assert.equal(res.status, expected, text.slice(0, 200));
      if (expected === 200) return JSON.parse(text);
    };
  }
  await produce("030");
  const receive = await mount(b, owner);
  let send = await mount(a, replica);
  await send("/sessions/start", {}, 404);
  await send("save", {}, 403);
  await receive("status", { peer: "http://outsider" }, 403);
  const first = await send("claim");
  assert.deepEqual(
    first.records.map((r) => r.short_code),
    ["030"],
  );
  const { identity } = first;
  await receive(
    "offer",
    {
      ...first,
      identity: { ...identity, flight: { ...identity.flight, owner: "wrong" } },
    },
    409,
  );
  await receive(
    "offer",
    { ...first, records: [{ ...first.records[0], short_code: "0300" }] },
    409,
  );
  await send("offer", first, 403);
  await receive("offer", { ...first, peer: "http://outsider" }, 403);
  b.policy.apply({ action: "hold" });
  await receive("offer", first, 409);
  b.policy.apply({ action: "activate" });
  const offer = await receive("offer", first);
  assert.equal(offer.results[0].status, "missing");
  const { files } = await send("read", first);
  await receive(
    "receive",
    {
      identity,
      files: [{ ...files[0], data: "AAAA" + files[0].data.slice(4) }],
    },
    422,
  );
  assert.equal(b.store.inventory.summary().total, 0);
  await receive(
    "receive",
    { identity, files: [{ ...files[0], validation: null }] },
    422,
  );
  const stored = await receive("receive", { identity, files });
  assert.equal(stored.results[0].status, "stored");
  assert.ok(b.store.is_validated("030", files[0].record.sha256));
  assert.equal((await receive("claim")).records.length, 0);
  // Simulate interrupted delivery before finish and expiry of the lease.
  await a.store.close();
  a = await boot("owner");
  send = await mount(a, replica);
  assert.deepEqual((await send("claim")).records, []);
  a.store.journal.db.exec("UPDATE mesh_outbox SET due=0");
  const retry = await send("claim");
  const duplicate = await receive("offer", retry);
  assert.equal(duplicate.results[0].status, "duplicate");
  await send("finish", { lease: retry.lease, ...duplicate });
  await produce("031");
  const next = await send("claim");
  assert.deepEqual(
    next.records.map((r) => r.short_code),
    ["031"],
  );
  const receipt = await receive("receive", {
    identity,
    ...(await send("read", next)),
  });
  assert.equal(receipt.results[0].status, "stored");
  await send("finish", { lease: next.lease, ...receipt });
  assert.deepEqual(b.policy.levels, []);
  assert.equal(b.p.targets.config.paused, true);
  assert.equal(b.store.inventory.summary().ready, 2);
  assert.ok((await b.p.migration.freshAcceptance(3)).passed);
  assert.equal(
    b.store.journal.db.prepare("SELECT COUNT(*) n FROM mesh_outbox").get().n,
    0,
  );
  await a.store.close();
  a = await boot("owner");
  send = await mount(a, replica);
  assert.deepEqual((await send("claim")).records, []);
  const { stats, settings } = await send("status");
  assert.equal(settings.direction, "send");
  assert.equal(stats.stored, 1);
  assert.equal(stats.duplicates, 1);
  assert.equal(stats.pending, 0);
  assert.ok(stats.bytes > 0);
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
