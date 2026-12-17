import { BrowserClaims } from "../terrain/BrowserClaims.js";
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from "node:timers/promises";
import { MeshReplication } from "../terrain/Replication.js";
import { create_service_cors } from "@fracto/sdk/utils/Cors.js";
import { create_terrain_cache_handlers } from "../terrain/Jobs.js";
import { LevelPolicy, level_handler } from "../terrain/LevelPolicy.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import express from "express";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { build_browser_mesh } from "@fracto/sdk/terrain/BrowserMesh.js";
import FractoUtil from "@fracto/sdk/FractoUtil.js";
import { plan_mesh_transform } from "@fracto/sdk/terrain/TransformPlan.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { Production } from "../terrain/Production.js";
import {
  mesh_lab_origins,
  mesh_principal,
  work_routes,
} from "../terrain/WorkRoutes.js";
import { lifecycle_fixture, source } from "./mesh_lifecycle_helpers.js";

function assign(policy, levels) {
  const apply = (body) => policy.apply(body);
  apply({
    action: "configure",
    members: [policy.id],
    membership_revision: "test",
    peer_revision: "test",
    group_id: "default",
  });
  const {
    operation: { operation },
  } = apply({
    action: "begin",
    request_id: randomUUID(),
    levels,
    expected_revision: policy.state.revision,
    membership_revision: "test",
  });
  apply({ action: "reserve", operation });
  apply({ action: "grant", id: operation.id, member: policy.id });
  apply({ action: "commit", id: operation.id });
  apply({ action: "decision", operation, phase: "committed" });
  apply({ action: "activate" });
}
const plan = (...codes) => ({
  kind: "region",
  region: {},
  level: 2,
  missing_tiles: [],
  tiles: codes.map((short_code) => ({
    short_code,
    bounds: FractoUtil.bounds_from_short_code(short_code),
  })),
});
function fixture(fn, withPolicy = false) {
  return lifecycle_fixture(
    "shortcode",
    async ({ options, write, filename }) => {
      await write("00");
      const config = {
        ...options,
        backend: "sqlite",
        source_identity: { source_generation: "active" },
      };
      let p,
        store,
        now = 0;
      async function open() {
        if (p) {
          clearInterval(p.timer);
          await store.close();
        }
        store = await new MeshInventoryStore(config).initialize();
        if (withPolicy) store.levelPolicy = new LevelPolicy(store);
        p = new Production(
          new MeshFileSync({
            inventory_store: store,
            read_tile: async () => source,
            has_active_jobs: () => p.busy(),
          }),
          { now: () => now, leaseMs: 100, localDelay: 1000 },
        );
        const start = p.start.bind(p);
        p.start = () => {
          start();
          clearInterval(p.timer);
        };
        clearInterval(p.timer);
        return p;
      }
      try {
        await fn(await open(), filename, open, (n) => (now = n));
      } finally {
        clearInterval(p.timer);
        await store.close();
      }
    },
  );
}
test("legacy assessment, protected original, restart, repeat and rollback", () =>
  fixture(async (p, file, open) => {
    const before = await fs.readFile(file("00"));
    const run = async (action) =>
      (await p.recovery.batch({ codes: ["00"], action }))[0].state;
    assert.equal(p.recovery.eligible("00"), false);
    await assert.rejects(run("apply"), /inspect/);
    assert.equal(await run("inspect"), "recoverable");
    assert.deepEqual(await fs.readFile(file("00")), before);
    assert.equal(await run("apply"), "recovered");
    assert.equal(p.store.is_validated("00"), true);
    p = await open();
    assert.equal(await run("apply"), "current");
    assert.equal(await run("rollback"), "rolled_back");
    assert.deepEqual(await fs.readFile(file("00")), before);
    assert.equal(p.store.inventory.get("00").status, "stale");
    assert.equal(await run("rollback"), "rolled_back");
  }));
test("unavailable sources held, numerical mismatches eligible only while source is unchanged", () =>
  fixture(async (p) => {
    const request = { codes: ["00"] };
    p.sync.read_tile = async () => null;
    assert.equal((await p.recovery.batch(request))[0].state, "held");
    p.sync.read_tile = async () => Array(256).fill(Array(256).fill([9, 99]));
    assert.equal((await p.recovery.batch(request))[0].state, "regenerate");
    assert.ok(p.recovery.eligible("00"));
    p.sync.read_tile = async () => source;
    const { id } = p.enqueue(plan("00"));
    assert.equal(await p.claim("a"), null);
    assert.equal(p.get(id).held, 1);
  }));
test("lease expiry, restart, cancellation, stale token fencing and local fallback", () =>
  fixture(async (p, file, open, time) => {
    const { id } = p.enqueue(plan("00", "01", "02"));
    assert.equal(p.get(id).held, 1);
    const a = await p.claim("a"),
      b = await p.claim("b");
    assert.notEqual(a.metadata.short_code, b.metadata.short_code);
    await assert.rejects(p.recovery.batch({ codes: ["00"] }), /busy/);
    time(101);
    await p.tick();
    assert.throws(() => p.check(a.token, "a"), /inactive/);
    const c = await p.claim("a");
    p = await open();
    assert.throws(() => p.check(c.token, "a"), /inactive/);
    time(2000);
    await p.tick();
    await p.tick();
    await p.tick();
    assert.equal(p.get(id).created, 2);
    assert.equal(p.get(id).status, "partial");
    const manifest = JSON.parse(
      await fs.readFile(path.join(p.store.root, p.get(id).result.manifest)),
    );
    assert.deepEqual(
      manifest.tiles.map((t) => t.short_code),
      ["01", "02"],
    );
    const j = p.enqueue(plan("03"));
    const task = await p.claim("a");
    await p.cancel(j.id);
    assert.throws(() => p.check(task.token, "a"), /inactive/);
    assert.equal(p.get(j.id).status, "cancelled");
  }));
test("configured LAN lab alias admits independent tabs only at the assigned level", () =>
  fixture(async (p) => {
    const origin = "http://10.0.0.182:3000";
    const env = {
      FRACTO_UI_ORIGIN: "http://localhost:3000",
      FRACTO_LAB_SYNC_ORIGIN: origin,
      FRACTO_MESH_LAB_BYPASS: "true",
      FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
      FRACTO_AUTH_MODE: "none",
      FRACTO_AUTH_REQUIRED: "false",
    };
    p.browserLimit = 4;
    const policy = (p.store.levelPolicy = new LevelPolicy(p.store));
    assign(policy, [3]);
    p.targets.getLevel = indexed("01", "010", "011", "012", "013", "020");
    const app = express();
    app.use(
      create_service_cors({
        env,
        additional_origins: () => mesh_lab_origins(env),
        allow_headers: ["Content-Type", "X-Fracto-Mesh-Client"],
      }),
    );
    app.use("/mesh-work", work_routes(p, new Set(), env));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const clients = Array.from({ length: 5 }, () => randomUUID());
    const request = (client, endpoint = "automate", from = origin) =>
      fetch(
        "http://127.0.0.1:" + server.address().port + "/mesh-work/" + endpoint,
        {
          method: endpoint.endsWith("/source") ? "GET" : "POST",
          headers: { origin: from, "X-Fracto-Mesh-Client": client },
        },
      );
    try {
      for (const [key, value] of [
        ["FRACTO_MESH_LAB_BYPASS", "false"],
        ["FRACTO_ADMIN_SYNC_LAB_BYPASS", "false"],
        ["FRACTO_AUTH_MODE", "oidc"],
        ["FRACTO_AUTH_REQUIRED", "true"],
      ]) {
        const original = env[key];
        env[key] = value;
        assert.equal((await request(clients[0])).status, 403);
        env[key] = original;
      }
      const preflight = await fetch(
        "http://127.0.0.1:" + server.address().port + "/mesh-work/automate",
        {
          method: "OPTIONS",
          headers: {
            Origin: origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "X-Fracto-Mesh-Client",
          },
        },
      );
      assert.equal(preflight.status, 204);
      assert.equal(
        preflight.headers.get("access-control-allow-origin"),
        origin,
      );
      assert.equal(
        preflight.headers.get("access-control-allow-credentials"),
        "true",
      );
      assert.equal((await request("local")).status, 403);
      assert.equal(
        (await request(clients[0], "automate", "https://other.example")).status,
        403,
      );
      assert.equal(p.active, undefined);
      const response = await request(
        clients[0],
        "automate",
        env.FRACTO_UI_ORIGIN,
      );
      assert.equal(response.status, 200);
      const first = await response.json();
      assert.equal((await request(clients[0])).status, 429);
      const others = await Promise.all(
        clients.slice(1, 4).map(async (id) => (await request(id)).json()),
      );
      const codes = [first, ...others].map((t) => t.metadata.short_code);
      assert.equal(new Set(codes).size, 4);
      assert.ok(codes.every((code) => code.length === 3));
      assert.equal((await request(clients[4])).status, 204);
      assert.equal(
        (await request(clients[1], first.token + "/source")).status,
        409,
      );
      assert.equal(
        (await request(clients[0], first.token + "/source")).status,
        200,
      );
      assert.equal(
        (await request(clients[0], first.token + "/release")).status,
        204,
      );
      assert.equal((await request(clients[4])).status, 200);
    } finally {
      server.close();
    }
  }));
test("authenticated HTTP work loop, exact validation and idempotent durable receipt", () =>
  fixture(async (p) => {
    const app = express();
    app.use((req, res, next) => {
      res.locals.enabledUser = { id: req.get("test-user") };
      next();
    });
    app.use("/mesh-work", work_routes(p, new Set(["1", "2"])));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const request = (endpoint, method = "POST", user = "1", body) =>
      fetch(
        "http://127.0.0.1:" + server.address().port + "/mesh-work/" + endpoint,
        {
          method,
          headers: {
            "test-user": user,
            "Content-Type": "application/octet-stream",
          },
          body,
        },
      );
    try {
      const job = p.enqueue(plan("01"));
      assert.equal((await request("claim", "POST", "3")).status, 403);
      const task = await (await request("claim")).json(),
        key = task.token + "/";
      assert.equal((await request("claim")).status, 429);
      assert.equal((await request(key + "source", "GET", "2")).status, 409);
      assert.equal((await request(key + "renew")).status, 200);
      const tile = await (await request(key + "source", "GET")).json();
      const put = (data) => request(key + "result", "PUT", "1", data);
      assert.equal((await put(Buffer.from("bad"))).status, 422);
      const wrong = await build_browser_mesh(tile, {
        ...task.metadata,
        short_code: "02",
      });
      assert.equal((await put(wrong.compressed)).status, 422);
      const { compressed } = await build_browser_mesh(tile, task.metadata);
      const first = await put(compressed);
      assert.equal(first.status, 200);
      assert.deepEqual(
        await (await put(compressed)).json(),
        await first.json(),
      );
      assert.equal((await put(wrong.compressed)).status, 409);
      await p.tick();
      assert.ok(p.store.is_validated("01"));
      assert.equal(p.get(job.id).status, "completed");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }));
test("recovery CLI checks baseline, resumes and rolls back through the owner", () =>
  fixture(async (p) => {
    const { recovery_routes } = await import("../terrain/WorkRoutes.js");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const app = express();
    app.use("/internal/mesh-recovery", recovery_routes(p));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const f = path.join(p.store.root, "audit.json");
      const inv = p.store.inventory;
      const row = inv.get("00");
      await fs.writeFile(
        f,
        JSON.stringify({
          summary: {
            identity: p.store.source_identity,
            namespace: inv.namespace,
            total: 1,
            meta: { epoch: inv.epoch, revision: inv.revision },
          },
          records: [{ ...row, code: "00", source_present: true }],
        }),
      );
      const run = async (action) =>
        JSON.parse(
          (
            await promisify(execFile)(
              process.execPath,
              [
                "scripts/recover_mesh_inventory.mjs",
                f,
                action,
                f + "." + action,
              ],
              {
                env: {
                  ...process.env,
                  FRACTO_TILES_PORT: String(server.address().port),
                  FRACTO_INTERNAL_SERVICE_TOKEN: "fixture",
                },
              },
            )
          ).stdout,
        );
      assert.equal((await run("inspect")).levels["2"].recoverable, 1);
      assert.equal((await run("apply")).levels["2"].recovered, 1);
      assert.equal((await run("apply")).remaining, 0);
      assert.equal((await run("rollback")).levels["2"].rolled_back, 1);
      assert.equal(inv.get("00").sha256, row.sha256);
      await assert.rejects(
        p.recovery.batch({ codes: ["00"], epoch: "other" }),
        /identity/,
      );
      await assert.rejects(
        p.recovery.batch({ codes: ["00"], checksums: { "00": "bad" } }),
        /baseline/,
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }));
test("capacity failure leaves inventory and originals intact", () =>
  fixture(async (p, file) => {
    const bytes = await fs.readFile(file("00"));
    const insufficient = async () => {
      throw Object.assign(Error("capacity"), { code: "MESH_CAPACITY" });
    };
    p.sync.capacity = insufficient;
    await p.recovery.batch({ codes: ["00"] });
    await assert.rejects(
      p.recovery.batch({ codes: ["00"], action: "apply" }),
      /capacity/,
    );
    assert.deepEqual(await fs.readFile(file("00")), bytes);
    assert.equal(p.store.journal.pending.size, 0);
    const job = p.enqueue(plan("01"));
    const task = await p.claim("a");
    const result = await build_browser_mesh(source, task.metadata);
    await assert.rejects(
      p.submit(task.token, "a", Buffer.from(result.compressed)),
      /capacity/,
    );
    assert.equal(p.get(job.id).status, "failed");
    assert.equal(p.store.inventory.has("01"), false);
  }));
test("restart between inventory commit and acknowledgement restores one durable receipt", () =>
  fixture(async (p, file, open) => {
    const job = p.enqueue(plan("01"));
    const task = await p.claim("browser");
    const bytes = Buffer.from(
      (await build_browser_mesh(source, task.metadata)).compressed,
    );
    // Simulate process loss just before the counters and receipt are committed.
    p.complete = () => {
      throw Error("interrupted");
    };
    p.retry = () => {};
    await assert.rejects(p.submit(task.token, "browser", bytes), /interrupted/);
    const before = p.store.inventory.revision;
    p = await open();
    const saved = await p.submit(task.token, "browser", bytes);
    assert.equal(saved.sha256, p.store.inventory.get("01").sha256);
    assert.equal(p.store.inventory.revision, before);
    assert.equal(p.get(job.id).created, 1);
    assert.equal(await p.claim("browser"), null);
    await p.tick();
    assert.equal(p.get(job.id).status, "completed");
  }));
test("released leases fall back to local, stale attempts cannot publish", () =>
  fixture(async (p, file, open, time) => {
    const { id } = p.enqueue(plan("01"));
    for (let i = 0; i < 2; i++) {
      const { token } = await p.claim("browser");
      p.release(token, "browser");
      await assert.rejects(
        p.submit(token, "browser", Buffer.alloc(1)),
        /inactive/,
      );
    }
    assert.equal(await p.claim("browser"), null);
    time(2000);
    await p.tick();
    await p.tick();
    assert.equal(p.get(id).status, "completed");
  }));
test("production overview separates recovery, leases and paused work across restart", () =>
  fixture(async (p, file, open, time) => {
    await p.recovery.batch({ codes: ["00"] });
    const job = p.enqueue(plan("00", "01", "02"));
    const task = await p.claim("browser");
    p.pause(job.id, true);
    assert.equal(await p.claim("other"), null);
    const { job: status, recovery } = p.overview();
    assert.equal(recovery.recoverable, 1);
    assert.equal(status.clients, 1);
    assert.equal(status.held, 1);
    assert.equal(status.queued, 1);
    assert.equal(status.leased, 1);
    const { compressed } = await build_browser_mesh(source, task.metadata);
    await p.submit(task.token, "browser", Buffer.from(compressed));
    assert.equal(p.overview().job.bytes, compressed.byteLength);
    p = await open();
    time(3000);
    await p.tick();
    assert.equal(p.overview().job.paused, true);
    assert.equal(p.overview().job.created, 1);
    assert.throws(() => p.pause("wrong", false), /active/);
    p.pause(job.id, false);
    await p.tick();
    await p.tick();
    assert.equal(p.get(job.id).status, "partial");
    assert.equal(p.overview().job, null);
  }));
function indexed(...codes) {
  return (level) => ({
    columns: codes
      .filter((c) => c.length === level)
      .map((short_code) => {
        const { left, bottom } = FractoUtil.bounds_from_short_code(short_code);
        return { left, tiles: [{ bottom, short_code }] };
      }),
  });
}

test("automatic spatial order matches manual regions across batches without mutating the index", () =>
  fixture(async (p) => {
    const codes = Array.from({ length: 128 }, (_, n) =>
      n.toString(4).padStart(4, "0"),
    );
    // Deliberately interleave x coordinates and split each column into packets.
    const data = indexed(...codes.reverse())(4);
    for (const column of data.columns) {
      Object.freeze(column.tiles[0]);
      Object.freeze(column.tiles);
      Object.freeze(column);
    }
    Object.freeze(data.columns);
    p.targets.getLevel = (level) => (level === 4 ? data : null);
    const region = { focal_point: { x: 0, y: 0 }, scope: 4 };
    const expected = plan_mesh_transform(
      { level: 4, count: codes.length, region },
      data,
      p.store.inventory,
    ).tiles.map((tile) => tile.short_code);
    const actual = [];
    const sizes = [];
    for (let n = 0; n < codes.length; n++) {
      const task = await p.claim("browser", true);
      assert.ok(task?.token);
      if (n % 64 === 0) sizes.push(p.active.total);
      actual.push(task.metadata.short_code);
      p.complete(p.check(task.token, "browser"), "reused", {});
      if (p.active.processed === p.active.total) p.stop("completed");
    }
    assert.deepEqual(sizes, [64, 64]);
    assert.deepEqual(actual, expected);
    assert.equal(new Set(actual).size, codes.length);
  }));

test("a shared automation run keeps its total and progress across the 64 tile boundary", () =>
  fixture(async (p) => {
    const codes = Array.from({ length: 70 }, (_, i) =>
      i.toString(4).padStart(4, "0"),
    );
    p.targets.getLevel = indexed("00", ...codes);
    const claim = () => p.claim("browser", true);
    let task = await claim();
    assert.equal(p.active.total, 64);
    assert.deepEqual(p.overview().queue.run, {
      total: 70,
      processed: 0,
      levels: [4],
      finished: false,
    });
    for (let i = 0; i < 64; i++) {
      if (i) task = await claim();
      p.complete(p.check(task.token, "browser"), "reused", {});
    }
    p.stop("completed");
    assert.equal(p.overview().queue.run.processed, 64);
    await claim();
    assert.equal(p.active.total, 6);
    assert.deepEqual(p.overview().queue.run, {
      total: 70,
      processed: 64,
      levels: [4],
      finished: false,
    });
    p.targets.change({ action: "pause", revision: 0 });
    p.targets.change({ action: "resume", revision: 1 });
    assert.equal(p.overview().queue.run.total, 70);
  }));
test("run totals count overlapping priorities once, exclude legacy holds and reset on edits", () =>
  fixture(async (p) => {
    p.targets.getLevel = indexed("00", "01", "010");
    const add = { action: "add", priority: "last", first: 2, last: 3 };
    for (const [revision, scope] of [4, 5].entries()) {
      p.targets.change({
        ...add,
        revision,
        region: { focal_point: { x: 0, y: 0 }, scope, aspect_ratio: 1 },
      });
    }
    await p.claim("browser", true);
    assert.deepEqual(p.overview().queue.run, {
      total: 2,
      processed: 0,
      levels: [2, 3],
      finished: false,
    });
    p.targets.change({
      revision: 2,
      action: "remove",
      id: p.targets.view().targets[0].id,
    });
    assert.equal(p.overview().queue.run, null);
  }));
test("concurrent automation claims share one count and discard it on reassignment", () =>
  fixture(async (p) => {
    const data = indexed(
      ...Array.from({ length: 2050 }, (_, i) => i.toString(4).padStart(6, "0")),
    )(6);
    p.targets.getLevel = (level) => (level === 6 ? data : null);
    const pending = p.claim("first", true);
    assert.equal(p.targets.view().counting, true);
    assert.equal(await p.claim("second", true), null);
    p.targets.reset();
    assert.equal(await pending, null);
    assert.equal(p.targets.view().run, null);
    assert.equal(p.targets.view().counting, false);
  }));
test("automation discovers new work, skips unresolved legacy codes and honors cancellation", () =>
  fixture(async (p) => {
    p.targets.getLevel = indexed("00", "01", "02", "010");
    assert.equal(await p.claim("manual"), null);
    const first = await p.claim("auto", true);
    assert.equal(first.metadata.short_code, "02");
    assert.equal(p.active.total, 2);
    assert.equal((await p.claim("other", true)).metadata.short_code, "01");
    await p.cancel(first.job_id);
    assert.ok(p.targets.view().paused);
    assert.equal(await p.claim("auto", true), null);
  }));
test("manager priorities and mirrored region persist, changing a target does not replace active work", () =>
  fixture(async (p, file, open) => {
    const add = {
      action: "add",
      priority: "last",
      first: 2,
      last: 2,
      region: null,
    };
    p.targets.change({ ...add, revision: 0 });
    const region = {
      focal_point: { x: -0.75, y: -1.75 },
      scope: 0.4,
      aspect_ratio: 1,
    };
    let q = p.targets.change({
      ...add,
      first: 3,
      last: 4,
      revision: 1,
      region,
    });
    assert.equal(q.targets.length, 2);
    assert.throws(() => p.targets.change({ ...add, revision: 1 }), /changed/);
    assert.throws(
      () => p.targets.change({ ...add, first: 3, revision: 2 }),
      /range/,
    );
    q = p.targets.change({ action: "up", revision: 2, id: q.targets[1].id });
    p = await open();
    assert.equal(p.targets.view().targets[0].first, 3);
    p.targets.getLevel = indexed("00", "01", "010", "011");
    const task = await p.claim("auto", true);
    assert.equal(task.metadata.short_code, "010");
    assert.equal(p.active.total, 1);
    assert.equal(p.active.target_id, q.targets[0].id);
    const row = p.db
      .prepare("select tile from production_tiles where job=?")
      .get(task.job_id);
    assert.equal(JSON.parse(row.tile).instances[0].mirror_y, true);
    p.targets.change({
      action: "remove",
      id: q.targets[0].id,
      revision: q.revision,
    });
    const result = await build_browser_mesh(source, task.metadata);
    await p.submit(task.token, "auto", Buffer.from(result.compressed));
    await p.tick();
    assert.equal((await p.claim("auto", true)).metadata.short_code, "01");
  }));
test("empty priority queue stays empty, paused discovery allows submitted work", () =>
  fixture(async (p) => {
    p.targets.getLevel = indexed("01");
    p.targets.change({ revision: 0, action: "remove", id: "default" });
    assert.equal(await p.claim("a", true), null);
    p.targets.change({
      revision: 1,
      action: "add",
      first: 2,
      last: 2,
      region: null,
      priority: "first",
    });
    p.targets.change({ revision: 2, action: "pause" });
    assert.equal(await p.claim("a", true), null);
    const job = p.enqueue(plan("03"));
    assert.equal((await p.claim("a", true)).job_id, job.id);
  }));
test("canary limits, mixed local publication and an emergency drain preserve completed work", () =>
  fixture(async (p, file, open, time) => {
    p.browserPrefix = "01";
    p.browserLimit = 1;
    p.targets.getLevel = indexed("01", "02");
    assert.equal(await p.claim("a", true), null);
    const job = p.enqueue(plan("02", "01", "03"));
    const first = await p.claim("a");
    assert.equal(first.metadata.short_code, "01");
    assert.equal(await p.claim("b"), null);
    time(50);
    p.localAt = 0;
    await p.tick();
    assert.equal(p.store.inventory.has_ready("02"), true);
    await p.drainBrowsers();
    assert.equal(await p.claim("b"), null);
    assert.throws(() => p.check(first.token, "a"), /inactive/);
    await assert.rejects(
      p.submit(first.token, "a", Buffer.alloc(1)),
      /inactive/,
    );
    await p.tick();
    await p.tick();
    await p.tick();
    assert.equal(p.get(job.id).status, "completed");
    assert.equal(p.get(job.id).created, 3);
    for (const code of ["01", "02", "03"])
      assert.ok(p.store.is_validated(code));
  }));
test("a validated ready read bypasses unrelated writes, changed files still trigger observation", () =>
  fixture(async (p, file) => {
    const { create_mesh_handler } = await import("../terrain/Access.js");
    await p.recovery.batch({ codes: ["00"] });
    await p.recovery.batch({ codes: ["00"], action: "apply" });
    let observations = 0;
    const observe = p.store.observe.bind(p.store);
    p.store.observe = (...args) => {
      observations++;
      return observe(...args);
    };
    const read = create_mesh_handler({
      root: p.store.root,
      layout: p.store.layout,
      source_identity: p.store.source_identity,
      inventory_store: p.store,
    });
    const res = {
      setHeader() {},
      send() {},
      status(code) {
        this.code = code;
        return this;
      },
      json() {},
    };
    await read({ params: { short_code: "00" } }, res);
    assert.equal(observations, 0);
    await fs.writeFile(file("00"), Buffer.from("damaged"));
    await read({ params: { short_code: "00" } }, res);
    assert.equal(observations, 1);
    assert.equal(res.code, 503);
    assert.equal(p.store.inventory.get("00").status, "invalid");
  }));

test("level policy limits manual jobs, priorities and automated claims before scanning", () =>
  fixture(async (p) => {
    const policy = (p.store.levelPolicy = new LevelPolicy(p.store));
    assign(policy, [3]);
    assert.throws(() => p.enqueue(plan("01")), /mesh_level_not_assigned/);
    assert.throws(
      () =>
        p.targets.change({
          action: "add",
          revision: 0,
          first: 2,
          last: 2,
          priority: "last",
          region: null,
        }),
      /No assigned/,
    );
    const handlers = create_terrain_cache_handlers({
      inventory_store: { levelPolicy: policy },
    });
    const res = {
      status(n) {
        assert.equal(n, 409);
        return this;
      },
      json(value) {
        return value.error;
      },
    };
    assert.equal(
      handlers.start_region({ body: { level: 2 } }, res),
      "mesh_level_not_assigned",
    );
    const scanned = [];
    p.targets.getLevel = (n) => {
      scanned.push(n);
      return indexed("01", "010")(n);
    };
    assert.equal((await p.claim("auto", true)).metadata.short_code, "010");
    assert.deepEqual(scanned, [3]);
    assert.throws(
      () =>
        policy.apply(
          {
            action: "begin",
            request_id: randomUUID(),
            levels: [2],
            expected_revision: policy.state.revision,
            membership_revision: "test",
          },
          () => p.busy(),
        ),
      /mesh_jobs_active/,
    );
  }));

test("registry survives receipt eviction and restart, then resolves through normal publication", () =>
  fixture(async (p, file, open, time) => {
    p.sync.read_tile = async () => null;
    const job = p.enqueue(plan("01"));
    for (const user of ["a", "b"])
      await assert.rejects(p.claim(user), /source unavailable/);
    assert.equal(p.failures.list().total, 0);
    time(1200);
    await p.tick();
    await p.tick();
    const [row] = p.failures.list().rows;
    assert.equal(row.job, job.id);
    assert.equal(row.attempts, 3);
    assert.equal(row.diagnostic, "source_missing");
    assert.equal(row.first_at, 1200);
    for (let i = 0; i < 50; i++) {
      time(1300 + i);
      await p.cancel(p.enqueue(plan("02")).id);
    }
    assert.equal(p.get(job.id), null);
    p = await open();
    assert.equal(p.failures.list().total, 1);
    p.failures.change({ ...row, action: "dismiss" });
    assert.equal(p.failures.list().total, 0);
    assert.equal(p.failures.list({ status: "dismissed" }).total, 1);
    p.failures.change({ ...row, action: "reopen" });
    assert.throws(
      () => p.failures.change({ ...row, job: "stale", action: "retry" }),
      /changed/,
    );
    p.failures.change({ ...row, action: "retry" });
    assert.equal(p.failures.list().queued, 1);
    time(3000);
    await p.tick();
    await p.tick();
    assert.equal(p.failures.list().total, 0);
    assert.equal(p.failures.list({ status: "resolved" }).rows[0].code, "01");
    assert.equal(p.store.inventory.get("01").status, "ready");
  }));
test("retry all respects assignments, excludes legacy holds, and does not recycle failing rows", () =>
  fixture(async (p, file, open, time) => {
    p.enqueue(plan("00", "01", "02"));
    p.sync.read_tile = async () => null;
    time(2000);
    for (let i = 0; i < 7; i++) await p.tick();
    assert.equal(p.failures.list().total, 3);
    const held = p.failures.list().rows.find((r) => r.code === "00");
    assert.equal(held.retryable, false);
    assert.throws(
      () => p.failures.change({ ...held, action: "retry" }),
      /Legacy/,
    );
    p.store.levelPolicy = {
      levels: [3],
      permits: (l) => l === 3,
      require: () => {
        throw Error("unassigned");
      },
    };
    assert.equal(p.failures.change({ action: "retry-all" }).count, 0);
    assert.throws(
      () =>
        p.failures.change({ ...p.failures.list().rows[1], action: "retry" }),
      /unassigned/,
    );
    p.store.levelPolicy = null;
    assert.equal(p.failures.change({ action: "retry-all" }).count, 2);
    assert.equal(p.failures.change({ action: "retry-all" }).count, 0);
    time(4000);
    for (let i = 0; i < 7; i++) await p.tick();
    assert.equal(p.busy(), false);
    assert.equal(p.failures.list().rows[0].attempts, 6);
    assert.equal(p.failures.list().rows[0].last_at, 4000);
  }));
test("failure endpoints use mesh operator authorization and validate requests", () =>
  fixture(async (p) => {
    p.enqueue(plan("00"));
    const app = express();
    app.use((req, res, next) => {
      res.locals.enabledUser = { id: req.get("user") };
      next();
    });
    app.use("/mesh-work", work_routes(p, new Set(["1"])));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url =
        "http://127.0.0.1:" + server.address().port + "/mesh-work/failures";
      const headers = { user: "1", "Content-Type": "application/json" };
      assert.equal((await fetch(url)).status, 403);
      assert.equal((await fetch(url, { method: "POST" })).status, 403);
      assert.equal((await fetch(url + "?status=bad", { headers })).status, 400);
      const { rows } = await (await fetch(url, { headers })).json();
      assert.equal(rows[0].reason, "legacy_review");
      const post = (body) =>
        fetch(url, { headers, method: "POST", body: JSON.stringify(body) });
      assert.equal((await post({ action: "unknown" })).status, 400);
      assert.equal((await post({ ...rows[0], action: "dismiss" })).status, 200);
      assert.equal((await post({ ...rows[0], action: "dismiss" })).status, 409);
    } finally {
      server.close();
    }
  }));

test("migration imports retained failures only once and keeps dismissals", () =>
  fixture(async (p, file, open, time) => {
    time(500);
    p.enqueue(plan("00", "01"));
    p.sync.read_tile = async () => null;
    time(2000);
    for (let i = 0; i < 4; i++) await p.tick();
    p.run("DELETE FROM mesh_failures");
    p.run("DELETE FROM mesh_failure_import");
    p = await open();
    const { rows, total, retryableCount } = p.failures.list();
    assert.equal(total, 2);
    assert.equal(retryableCount, 1);
    assert.ok(
      rows.every((r) => r.first_at === 500 && r.diagnostic === "historical"),
    );
    p.failures.change({ ...rows[0], action: "dismiss" });
    p = await open();
    assert.equal(p.failures.list({ status: "dismissed" }).total, 1);
    assert.equal(p.failures.list().total, 1);
  }));
test("bulk selection waits for current work, paginates and advances by level in bounded batches", () =>
  fixture(async (p, file, open, time) => {
    for (let n = 0; n < 66; n++) {
      const code = n.toString(4).padStart(n === 65 ? 5 : 4, "0");
      p.failures.record(
        { id: "history", level: code.length },
        { code, tile: JSON.stringify(plan(code).tiles[0]), attempts: 3 },
        "failed",
        "source_missing",
      );
    }
    assert.equal(p.failures.list().rows.length, 25);
    assert.equal(p.failures.list({ page: "2" }).rows.length, 16);
    const current = p.enqueue(plan("00"));
    assert.equal(p.failures.change({ action: "retry-all" }).count, 66);
    assert.equal(p.active.id, current.id);
    await p.tick();
    assert.equal(p.active.total, 64);
    assert.equal(p.active.level, 4);
    time(2000);
    p.sync.read_tile = async () => null;
    for (let i = 0; i < 64 * 3 + 1; i++) await p.tick();
    assert.equal(p.active.total, 1);
    assert.equal(p.active.level, 4);
    time(4000);
    for (let i = 0; i < 4; i++) await p.tick();
    assert.equal(p.active.level, 5);
    await p.cancel(p.active.id);
    assert.equal(p.failures.list().queued, 0);
    assert.equal(p.failures.list().retryableCount, 66);
  }));

test("persisted production waits for policy activation before resuming", () =>
  fixture(async (p) => {
    const policy = (p.store.levelPolicy = new LevelPolicy(p.store));
    assign(policy, [2]);
    const job = p.enqueue(plan("01"));
    clearInterval(p.timer);
    p.store.levelPolicy = new LevelPolicy(p.store);
    const restarted = new Production(p.sync);
    restarted.start = () => {};
    assert.equal(restarted.active, undefined);
    assert.equal(restarted.get(job.id).status, "running");
    assert.equal(await restarted.claim("browser"), null);
    p.store.levelPolicy.apply({ action: "activate" });
    restarted.resumePolicy();
    assert.equal(restarted.active.id, job.id);
    await restarted.cancel(job.id);
  }));

test("lab worker aliases are exact, account-independent and never active outside explicit lab mode", () => {
  const origin = "http://10.0.0.182:3000",
    client = randomUUID();
  const env = {
    FRACTO_UI_ORIGIN: "http://localhost:3000",
    FRACTO_LAB_SYNC_ORIGIN: origin,
    FRACTO_MESH_LAB_BYPASS: "true",
    FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
    FRACTO_AUTH_MODE: "none",
    FRACTO_AUTH_REQUIRED: "false",
  };
  const req = { method: "POST", headers: { origin }, get: () => client };
  assert.equal(mesh_principal(req, null, new Set(), env), "lab:" + client);
  const referer = {
    ...req,
    method: "GET",
    headers: { referer: origin + "/tiles" },
  };
  assert.equal(mesh_principal(referer, null, new Set(), env), "lab:" + client);
  assert.equal(
    mesh_principal({ ...referer, method: "POST" }, null, new Set(), env),
    null,
  );
  for (const bad of [
    "http://10.0.0.98:3000",
    "http://10.0.0.182:3001",
    origin + "/",
    origin + "/tiles",
    "null",
    origin + ", http://other",
  ])
    assert.equal(
      mesh_principal(
        { ...req, headers: { origin: bad } },
        null,
        new Set(),
        env,
      ),
      null,
    );
  for (const alias of [
    "*",
    "http://user:secret@10.0.0.182:3000",
    origin + "/tiles",
    origin + "?x=1",
  ])
    assert.equal(
      mesh_principal(req, null, new Set(), {
        ...env,
        FRACTO_LAB_SYNC_ORIGIN: alias,
      }),
      null,
    );
  assert.equal(mesh_principal(req, { id: "unapproved" }, new Set(), env), null);
  assert.equal(
    mesh_principal(req, { id: "approved" }, new Set(["approved"]), {
      ...env,
      FRACTO_AUTH_MODE: "oidc",
    }),
    "user:approved",
  );
});

test("offline ownership activation resumes a persisted level 13 job and publishes meshes locally", () =>
  fixture(async (p, file, open, time) => {
    const code = "0100000000000",
      nextCode = "0100000000001";
    assign(p.store.levelPolicy, [13]);
    const job = p.enqueue({ ...plan(code, nextCode), level: 13 });
    p = await open();
    const replication = new MeshReplication(p.sync, ["offline-peer"], p, p.now);
    assert.equal(p.active, undefined);
    assert.deepEqual(p.store.levelPolicy.levels, []);
    let reply;
    await level_handler(
      p.store.levelPolicy,
      () => false,
      p,
    )(
      {
        body: {
          action: "resume",
          group_id: "default",
          membership_revision: "test",
          peer_revision: "test",
        },
      },
      {
        set() {
          return this;
        },
        json(value) {
          reply = value;
        },
        status(status) {
          throw Error("unexpected HTTP " + status);
        },
      },
    );
    assert.equal(reply.resumed, true);
    assert.equal(p.active.id, job.id);
    time(2000);
    await p.tick();
    const first = replication.claim({ peer: "offline-peer" });
    assert.equal(first.records.length, 1);
    replication.queue.finish({
      peer: "offline-peer",
      lease: first.lease,
      results: first.records.map((row) => ({
        code: row.short_code,
        sha256: row.sha256,
        status: "retry",
      })),
    });
    await p.tick();
    await p.tick();
    assert.equal(p.get(job.id).created, 2);
    assert.equal(p.get(job.id).level, 13);
    assert.ok((await fs.stat(file(code))).isFile());
    assert.ok((await fs.stat(file(nextCode))).isFile());
    time(62000);
    const catchup = replication.claim({ peer: "offline-peer" });
    assert.deepEqual(
      new Set(catchup.records.map((row) => row.short_code)),
      new Set([code, nextCode]),
    );
    replication.queue.finish({
      peer: "offline-peer",
      lease: catchup.lease,
      results: catchup.records.map((row) => ({
        code: row.short_code,
        sha256: row.sha256,
        status: "stored",
      })),
    });
    assert.equal(replication.claim({ peer: "offline-peer" }).records.length, 0);
  }, true));

test("more browsers than work capacity get FIFO turns without duplicate tiles or polling gaps", () =>
  fixture(async (p) => {
    p.browserLimit = 1;
    p.enqueue(plan("01", "02", "03"));
    const first = await p.claim("first");
    const abort = new AbortController();
    const second = p.waitForClaim("second", false, { signal: abort.signal });
    const third = p.waitForClaim("third", false, { signal: abort.signal });
    await nextTurn();
    assert.equal(p.overview().workers.waiting, 2);
    p.complete(p.check(first.token, "first"), "reused", {});
    const next = await second;
    const returning = p.waitForClaim("first", false, { signal: abort.signal });
    assert.equal(await p.claim("impatient"), null);
    p.complete(p.check(next.token, "second"), "reused", {});
    const last = await third;
    assert.equal(
      new Set([first, next, last].map((t) => t.metadata.short_code)).size,
      3,
    );
    abort.abort();
    assert.equal(await returning, null);
    assert.equal(p.browserClaims.entries.size, 0);
  }));

test("claim preparation does not block another browser and cancellation releases abandoned work", async () => {
  let capacity = 2,
    releaseFirst;
  const queue = new BrowserClaims(() => capacity);
  const abort = new AbortController(),
    abandoned = [];
  const first = queue.wait(
    "first",
    () => {
      capacity--;
      return new Promise((r) => {
        releaseFirst = r;
      });
    },
    { signal: abort.signal, abandon: (task) => abandoned.push(task.token) },
  );
  const second = queue.wait("second", () => {
    capacity--;
    return { token: "second" };
  });
  assert.equal((await second).token, "second");
  abort.abort();
  assert.equal(await first, null);
  releaseFirst({ token: "first" });
  await nextTurn();
  assert.deepEqual(abandoned, ["first"]);
  assert.equal(queue.entries.size, 0);
});

test("waiting requests are bounded, cancel cleanly and do not bypass live worker authorization", () =>
  fixture(async (p) => {
    p.browserLimit = 0;
    const abort = new AbortController();
    const pending = p.waitForClaim("waiting", false, { signal: abort.signal });
    await assert.rejects(p.waitForClaim("waiting", false), /already waiting/);
    abort.abort();
    assert.equal(await pending, null);
    assert.equal(p.browserClaims.entries.size, 0);
    p.browserLimit = 1;
    p.enqueue(plan("01"));
    await assert.rejects(
      p.waitForClaim("denied", false, { allowed: () => false }),
      (e) => e.status === 403,
    );
    assert.equal(p.leases.size, 0);
    const q = new BrowserClaims(() => 0, { backlog: 1 });
    const stop = new AbortController();
    const queued = q.wait("a", () => null, { signal: stop.signal });
    await assert.rejects(
      q.wait("b", () => null),
      (e) => e.status === 429,
    );
    stop.abort();
    await queued;
  }));

test("HTTP long-poll claim cancellation leaves no leases, while legacy requests stay immediate", () =>
  fixture(async (p) => {
    p.browserLimit = 1;
    p.enqueue(plan("01", "02"));
    const env = {
      FRACTO_UI_ORIGIN: "http://lab.example",
      FRACTO_AUTH_MODE: "none",
      FRACTO_AUTH_REQUIRED: "false",
      FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
      FRACTO_MESH_LAB_BYPASS: "true",
    };
    const app = express();
    app.use("/mesh-work", work_routes(p, new Set(), env));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url =
      "http://127.0.0.1:" + server.address().port + "/mesh-work/claim";
    const headers = {
      Origin: env.FRACTO_UI_ORIGIN,
      "X-Fracto-Mesh-Client": randomUUID(),
    };
    const abort = new AbortController();
    try {
      assert.equal(
        (await fetch(url + "?wait_ms=99999", { method: "POST", headers }))
          .status,
        400,
      );
      const first = await (
        await fetch(url, { method: "POST", headers })
      ).json();
      const nextHeaders = { ...headers, "X-Fracto-Mesh-Client": randomUUID() };
      const waiting = fetch(url + "?wait_ms=20000", {
        method: "POST",
        headers: nextHeaders,
        signal: abort.signal,
      });
      const ended = waiting.catch(() => null);
      for (let n = 0; n < 500 && !p.browserClaims.entries.size; n++)
        await delay(10);
      assert.equal(p.browserClaims.entries.size, 1);
      abort.abort();
      await ended;
      for (let n = 0; n < 500 && p.browserClaims.entries.size; n++)
        await delay(10);
      assert.equal(p.browserClaims.entries.size, 0);
      assert.equal(p.leases.size, 1);
      p.release(first.token, "lab:" + headers["X-Fracto-Mesh-Client"]);
    } finally {
      abort.abort();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }));

test("twenty automatic clients share two lanes with unique spatially ordered assigned-level tiles", () =>
  fixture(async (p) => {
    p.browserLimit = 2;
    const policy = (p.store.levelPolicy = new LevelPolicy(p.store));
    assign(policy, [5]);
    const codes = Array.from(
      { length: 20 },
      (_, n) => "00" + n.toString(4).padStart(3, "0"),
    );
    p.targets.getLevel = indexed(...codes.slice().reverse());
    await p.targets.discover();
    const expected = plan_mesh_transform(
      {
        level: 5,
        count: codes.length,
        region: { focal_point: { x: 0, y: 0 }, scope: 4 },
      },
      p.targets.getLevel(5),
      p.store.inventory,
    ).tiles.map((tile) => tile.short_code);
    let peak = 0;
    p.sync.read_tile = async () => {
      peak = Math.max(peak, p.leases.size);
      return source;
    };
    const seen = [];
    await Promise.all(
      codes.map(async (_, n) => {
        const user = "browser-" + n;
        const task = await p.waitForClaim(user, false);
        assert.ok(task?.token);
        seen.push(task.metadata.short_code);
        p.complete(p.check(task.token, user), "reused", {});
      }),
    );
    assert.equal(new Set(seen).size, 20);
    assert.deepEqual(seen, expected);
    assert.ok(seen.every((code) => code.length === 5));
    assert.ok(peak <= 2);
    assert.equal(p.browserClaims.entries.size, 0);
  }));

test("bounded HTTP waits preserve FIFO priority across reconnect without reserving work for absent clients", async () => {
  let slots = 0;
  const q = new BrowserClaims(() => slots);
  const first = q.wait("first", () => ({ token: "first" }), { waitMs: 10 });
  await delay(25);
  assert.equal((await first).queued, true);
  assert.equal(q.entries.get("first").state, "parked");
  const abort = new AbortController();
  const second = q.wait(
    "second",
    () => {
      slots--;
      return { token: "second" };
    },
    { signal: abort.signal },
  );
  const reconnected = q.wait("first", () => {
    slots--;
    return { token: "first" };
  });
  slots = 1;
  q.wake(true);
  assert.equal((await reconnected).token, "first");
  assert.equal(q.waiting, 1);
  slots = 1;
  q.wake(true);
  assert.equal((await second).token, "second");
  assert.equal(q.entries.size, 0);
});

test(
  "idle operator waiters cannot block an automation request that can discover new work",
  { timeout: 10000 },
  async () => {
    const q = new BrowserClaims(() => 8);
    const abort = new AbortController();
    const waiting = Array.from({ length: 8 }, (_, n) =>
      q.wait("operator-" + n, () => null, { signal: abort.signal }),
    );
    try {
      assert.equal(
        (await q.wait("automatic", () => ({ token: "new-batch" }))).token,
        "new-batch",
      );
    } finally {
      abort.abort();
      await Promise.all(waiting);
    }
    assert.equal(q.entries.size, 0);
  },
);

test("legacy automation can start a batch for queued operators without taking their turn", () =>
  fixture(async (p) => {
    p.browserLimit = 1;
    p.targets.getLevel = indexed("01", "02");
    const abort = new AbortController();
    const waiting = p.waitForClaim("operator", false, { signal: abort.signal });
    try {
      await nextTurn();
      assert.equal(await p.claim("legacy-controller", true), null);
      const task = await waiting;
      assert.ok(task?.token);
      assert.equal(p.leases.size, 1);
      p.release(task.token, "operator");
    } finally {
      abort.abort();
      await waiting;
    }
  }));
