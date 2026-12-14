import { diagnostic_path } from "@fracto/sdk/utils/DiagnosticLogs.js";
// Run from the repository root with a copied shortcode fixture, never a live store.
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { gunzipSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import express from "express";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { mesh_relative_path } from "@fracto/sdk/terrain/Paths.js";
import { validate_mesh_source } from "@fracto/sdk/terrain/Validation.js";
import FractoUtil from "@fracto/sdk/FractoUtil.js";
import { Production } from "../terrain/Production.js";
import { create_mesh_job_queue } from "../terrain/Queue.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { work_routes } from "../terrain/WorkRoutes.js";
import { create_mesh_handler } from "../terrain/Access.js";

const [dir, selection, repeats = "2"] = process.argv.slice(2);
const data = path.resolve(dir);
const rows = JSON.parse(await fs.readFile(selection));
const [reference, ...tiles] = rows.map((r) => r.code);
assert(tiles.length && new Set([reference, ...tiles]).size === rows.length);
assert(
  Number.isSafeInteger(Number(repeats)) &&
    Number(repeats) > 0 &&
    Number(repeats) <= 10,
);
const identity = { source_generation: "remote-default" };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const rel = (c) => mesh_relative_path(c, "shortcode");
const original = (c) => fs.readFile(path.join(data, "meshes", rel(c)));
const read_tile = async (c) =>
  JSON.parse(gunzipSync(await fs.readFile(path.join(data, rel(c)))));
for (const row of rows) {
  const bytes = await original(row.code);
  assert.equal(sha(bytes), row.sha256);
  validate_mesh_source(bytes, row.code, await read_tile(row.code), identity);
}
const plan = {
  kind: "region",
  level: reference.length,
  region: { focal_point: { x: 0, y: 0 }, scope: 4, aspect_ratio: 1 },
  missing_tiles: [],
  tiles: tiles.map((short_code) => ({
    short_code,
    bounds: FractoUtil.bounds_from_short_code(short_code),
  })),
};
await fs.mkdir(path.resolve("tmp"), { recursive: true });
const out = await fs.mkdtemp(path.resolve("tmp/mesh-perf-"));
const report_path = diagnostic_path("mesh", path.join("logs", "mesh", path.basename(out), "results.json"));
console.log("Report directory", path.dirname(report_path));
const app = express();
const report = { codes: tiles, reference, node: process.version, results: [] };
const canary = process.argv.includes("--canary");
const prefix = tiles[0].slice(0, 4);
if (canary)
  assert(
    tiles.some((c) => !c.startsWith(prefix)) &&
      tiles.filter((c) => c.startsWith(prefix)).length >= 8,
  );
const schedule = canary
  ? [1]
  : Array.from({ length: Number(repeats) }, (_, i) =>
      i % 2 ? [8, 4, 1, 0] : [0, 1, 4, 8],
    ).flat();
const percentile = (a, p) =>
  a.slice().sort((a, b) => a - b)[Math.max(0, Math.ceil(a.length * p) - 1)];
const ms = () => performance.now();
let current,
  chrome,
  closed = false;
const save = () =>
  fs.writeFile(report_path, JSON.stringify(report, null, 2));
function finish(success) {
  if (closed) return;
  closed = true;
  chrome?.kill();
  server.close();
  server.closeAllConnections();
  process.exit(success ? 0 : 1);
}
const safe = (fn) => async (req, res) => {
  try {
    res.json((await fn(req.body)) || {});
  } catch (e) {
    console.error(String(e), e.stack?.slice(-600));
    finish(false);
  }
};
app.use(express.json({ limit: "2mb" }));
for (const [base, files] of [
  ["scripts/mesh_benchmark", ["client.js", "scene.js"]],
  ["servers/fracto-ui/src/pages/tiles", ["MeshGenerator.js"]],
  [
    "servers/fracto-ui/node_modules/three/build",
    ["three.module.js", "three.core.js"],
  ],
  [
    "servers/fracto-ui/src/pages/assets",
    [
      "SimulatorMeshScene.js",
      "SimulatorTerrainData.js",
      "SimulatorTerrainSurface.js",
      "SimulatorTerrainWelding.js",
      "SimulatorTerrainEdges.js",
      "SimulatorTerrainTransitions.js",
    ],
  ],
  [
    path.dirname(
      fileURLToPath(import.meta.resolve("@fracto/sdk/terrain/BrowserMesh.js")),
    ),
    [
      "BrowserMesh.worker.js",
      "BrowserMesh.js",
      "Pack.js",
      "Profile.js",
      "Geometry.js",
      "Identity.js",
      "Decode.js",
    ],
  ],
])
  for (const file of files)
    app.get("/" + file, (_, res) => res.sendFile(path.resolve(base, file)));
app.get("/", (_, res) =>
  res.send(
    '<script type="importmap">{"imports":{"three":"/three.module.js"}}</script><script type="module" src="/scene.js"></script>',
  ),
);
app.get("/reference", async (_, res) => res.send(await original(reference)));
app.get("/read", (req, res) => {
  const ctx = current,
    t = ms();
  res.once("finish", () => ctx.serverReads.push(ms() - t));
  req.params.short_code = reference;
  current.read(req, res);
});
app.use("/work", (req, res, next) => {
  const ctx = current;
  if (req.get("x-run") !== ctx?.run || !ctx.router) return res.sendStatus(409);
  res.locals.enabledUser = { id: req.get("x-test-user") };
  if (req.method === "PUT")
    ctx.upload += Number(req.get("content-length") || 0);
  if (req.method === "GET")
    res.once(
      "finish",
      () => (ctx.download += Number(res.getHeader("content-length") || 0)),
    );
  ctx.router(req, res, next);
});
app.post(
  "/error",
  safe((body) => {
    throw Error(JSON.stringify(body));
  }),
);
app.post(
  "/prepare",
  safe(async (info) => {
    Object.assign(report, info);
    if (!schedule.length) {
      await save();
      console.log("Verified all runs");
      setTimeout(() => finish(true), 200);
      return { done: true };
    }
    const clients = schedule.shift(),
      root = path.join(out, "case-" + report.results.length);
    const ctx = (current = {
      serverReads: [],
      root,
      clients,
      run: randomUUID(),
      upload: 0,
      download: 0,
      commit: [],
      local: 0,
    });
    await fs.mkdir(path.dirname(path.join(root, rel(reference))), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(root, rel(reference)),
      await original(reference),
    );
    const store = (ctx.store = await new MeshInventoryStore({
      root,
      layout: "shortcode",
      backend: "sqlite",
      source_identity: identity,
    }).initialize());
    ctx.read = create_mesh_handler({
      root,
      layout: "shortcode",
      source_identity: identity,
      inventory_store: store,
    });
    const starts = new Map(),
      append = store.journal.append.bind(store.journal),
      confirm = store.confirm_validation_file.bind(store);
    store.journal.append = async (event) => {
      if (event.type === "begin") starts.set(event.short_code, ms());
      return append(event);
    };
    store.confirm_validation_file = async (code, hash) => {
      await confirm(code, hash);
      ctx.commit.push(ms() - starts.get(code));
    };
    if (!clients) {
      ctx.queue = create_mesh_job_queue({
        source_identity: identity,
        cache_root: root,
        inventory_store: store,
        create_worker: (workerData) =>
          new Worker(
            new URL(import.meta.resolve("@fracto/sdk/terrain/Worker.js")),
            {
              workerData: { ...workerData, mesh_layout: "shortcode" },
              env: {
                ...process.env,
                FRACTO_TILE_DATA_DIR: data,
                FRACTO_TILE_SOURCE_MODE: "remote-cache",
                FRACTO_TILE_CACHE_READ_ONLY: "true",
                FRACTO_TILE_REMOTE_BASE_URL: "",
              },
              stdout: true,
            },
          ),
      });
    } else {
      ctx.queue = new Production(
        new MeshFileSync({ inventory_store: store, read_tile }),
        {
          localDelay: canary ? 1500 : 120000,
          browserLimit: clients,
          browserPrefix: canary ? prefix : "",
        },
      );
      ctx.router = work_routes(
        ctx.queue,
        new Set(Array.from({ length: clients }, (_, i) => String(i + 1))),
      );
    }
    return { clients, run: ctx.run };
  }),
);
app.post(
  "/start",
  safe(() => {
    const c = current;
    c.cpu = process.cpuUsage();
    c.time = ms();
    c.id = c.queue.enqueue(plan).id;
  }),
);
app.post(
  "/finish",
  safe(async () => {
    const c = current;
    while (c.queue.busy()) {
      if (
        canary &&
        !c.drained &&
        c.store.journal.db
          .prepare(
            "SELECT count(*) n FROM production_tiles WHERE state='created' AND principal LIKE 'user:%'",
          )
          .get().n >= 3
      ) {
        await c.queue.drainBrowsers();
        c.drained = true;
        c.atDrain = c.queue.get(c.id).created;
        assert.equal(await c.queue.claim("user:1", true), null);
      }
      if (ms() - c.time > 110000) throw Error("Run timed out");
      await delay(20);
    }
    c.elapsed = ms() - c.time;
    c.usage = process.cpuUsage(c.cpu);
  }),
);
app.post(
  "/record",
  safe(async ({ frames, reads, stats, triangles }) => {
    const c = current,
      job = c.queue.get(c.id),
      n = tiles.length;
    assert.equal(job.status, "completed");
    assert.equal(job.created, n);
    assert.equal(c.commit.length, n);
    assert.equal(c.store.inventory.summary().ready, n + 1);
    assert.equal(c.store.journal.pending.size, 0);
    assert.equal(
      sha(await fs.readFile(path.join(c.root, rel(reference)))),
      rows[0].sha256,
    );
    const manifest = JSON.parse(
      await fs.readFile(path.join(c.root, job.result.manifest)),
    );
    assert.deepEqual(
      manifest.tiles.map((t) => t.short_code),
      tiles,
    );
    for (const t of manifest.tiles) {
      const bytes = await fs.readFile(path.join(c.root, rel(t.short_code)));
      assert.equal(sha(bytes), t.sha256);
      assert(c.store.is_validated(t.short_code, t.sha256));
      assert(
        gunzipSync(bytes).equals(gunzipSync(await original(t.short_code))),
        "geometry or metadata mismatch: " + t.short_code,
      );
    }
    if (canary) {
      assert(c.drained);
      const assigned = c.store.journal.db
        .prepare(
          "SELECT code,principal FROM production_tiles WHERE state='created'",
        )
        .all();
      const remote = assigned.filter((r) => r.principal.startsWith("user:"));
      assert(
        remote.length >= 3 && remote.every((r) => r.code.startsWith(prefix)),
      );
      assert(assigned.some((r) => r.principal === "local"));
      assert(c.atDrain < n);
      report.canary = {
        prefix,
        browser: remote.length,
        local: n - remote.length,
        commits_at_drain: c.atDrain,
        finished_after_drain: n - c.atDrain,
      };
      console.log(report.canary);
    }
    const result = {
      clients: c.clients,
      server_read_p95: percentile(c.serverReads, 0.95),
      n,
      seconds: c.elapsed / 1000,
      per_min: (n * 60000) / c.elapsed,
      cpu_ms_per_tile: (c.usage.user + c.usage.system) / 1000 / n,
      download: c.download,
      upload: c.upload,
      stored: manifest.summary.compressed_bytes,
      retries: job.retries || 0,
      client_errors: stats.reduce((n, v) => n + (v?.failed || 0), 0),
      workers: stats.filter((v) => v?.completed).length,
      commit_p95: percentile(c.commit, 0.95),
      read_p95: percentile(reads, 0.95),
      reads: reads.length,
      frame_p50: percentile(frames, 0.5),
      frame_p95: percentile(frames, 0.95),
      frames: frames.length,
      triangles,
    };
    console.log(JSON.stringify(result));
    report.results.push(result);
    await c.store.close();
    await save();
  }),
);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
chrome = spawn(
  process.env.CHROME_BIN ||
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
  [
    "--headless",
    "--no-first-run",
    "--disable-background-networking",
    "--user-data-dir=" + path.join(out, "profile"),
    "http://127.0.0.1:" + server.address().port,
  ],
  { windowsHide: true, stdio: "ignore" },
);
chrome.on("exit", () => finish(false));
setTimeout(() => finish(false), 300000 * Number(repeats));
