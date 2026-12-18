import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { mesh_relative_path } from "@fracto/sdk/terrain/Paths.js";
import {
  build_terrain_tile,
  TERRAIN_MESH_PROFILE,
} from "@fracto/sdk/terrain/Mesh.js";
import {
  encode_terrain_mesh,
  terrain_namespace,
  decode_terrain_mesh,
  encode_window_mesh,
} from "@fracto/sdk/terrain/Cache.js";
import { create_window_reader } from "@fracto/sdk/terrain/Window.js";
import { Production } from "../terrain/Production.js";
import { MeshFileSync } from "../terrain/Sync.js";

import { LegacyRecovery } from "../terrain/LegacyRecovery.js";
import { recovery_routes } from "../terrain/WorkRoutes.js";
import { validate_mesh_source } from "@fracto/sdk/terrain/Validation.js";
const identity = { source_generation: "audit" };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const tile = Array.from({ length: 256 }, () => Array(256).fill([0, 7]));
const sparse = tile.map((c) => c.slice());
sparse[0][0] = null;
sparse[12][24] = [-3, -10.5];
function legacy(code, source = tile, change = () => {}) {
  const old = build_terrain_tile(source);
  change(old);
  return encode_terrain_mesh(old, {
    ...identity,
    short_code: code,
    namespace: terrain_namespace(identity),
  }).compressed;
}
async function lab(t, codes, { layout = "shortcode", read = () => tile } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fracto-c6-"));
  const index = new Set(codes);
  const filename = (c) => path.join(root, mesh_relative_path(c, layout));
  const file = (c) => fs.readFile(filename(c));
  const put = async (c, b) => {
    await fs.mkdir(path.dirname(filename(c)), { recursive: true });
    await fs.writeFile(filename(c), b);
  };
  let p;
  const close = async () => {
    if (p) await p.store.close();
    p = null;
  };
  const open = async () => {
    await close();
    const store = await new MeshInventoryStore({
      root,
      layout,
      source_identity: identity,
      window_index: index,
      backend: "sqlite",
    }).initialize();
    p = new Production(
      new MeshFileSync({ inventory_store: store, read_tile: read }),
    );
    clearInterval(p.repairs.timer);
    return p;
  };
  t.after(async () => {
    await close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, index, filename, put, file, open, close };
}

test("C8 accepts diagonal-only contacts and axis mirrors, retires only on request and persists across restart", async (t) => {
  const f = await lab(t, ["00", "03"]);
  await f.put("00", legacy("00"));
  let p = await f.open();
  const migration = p.migration;
  assert.equal(p.recovery, undefined);
  assert.throws(() => new LegacyRecovery(p.sync), /requires v1/);
  assert.equal(recovery_routes(p).stack.length, 0);
  assert.equal("recovery" in p.overview(), false);
  assert.ok(p.overview().repairs);
  assert.throws(
    () =>
      validate_mesh_source(legacy("00"), "00", tile, p.store.source_identity, {
        allow_legacy: true,
      }),
    /profile_mismatch/,
  );
  await migration.correct({ id: "pilot", candidates: f.index });
  const audit = await migration.acceptance({ id: "pilot" });
  assert.equal(audit.passed, true, JSON.stringify(audit));
  assert.equal(audit.retired, false);
  assert.equal(p.store.migration_retired, false);
  const [level] = audit.levels;
  assert.deepEqual(level.edges, {
    expected: 1,
    compared: 1,
    missing: 0,
    mismatched: 0,
  });
  assert.deepEqual(level.corners, {
    expected: 2,
    compared: 2,
    missing: 0,
    mismatched: 0,
  });
  const backup =
    f.filename("00") +
    ".pre-portable-" +
    migration.checkpoint("pilot", "00").original_sha256;
  const original = await fs.readFile(backup);
  await fs.writeFile(backup, "bad");
  const commit = () => migration.acceptance({ id: "pilot", retire: true });
  assert.equal((await commit()).retired, false);
  await migration.correct({ id: "another" });
  assert.equal(
    (await migration.acceptance({ id: "another", retire: true })).retired,
    false,
  );
  await fs.writeFile(backup, original);
  assert.equal((await commit()).retired, true);
  assert.equal(p.migration, undefined);
  assert.throws(() => migration.reserve(), /retired/);
  await f.close();
  await assert.rejects(
    new MeshInventoryStore({
      root: f.root,
      source_identity: identity,
      backend: "sqlite",
      layout: "shortcode",
    }).initialize(),
    /requires the windowed profile/,
  );
  p = await f.open();
  assert.equal(p.store.migration_retired, true);
  assert.equal(p.migration, undefined);
  assert.ok(p.repairs);
  await f.put("00", original);
  await p.store.observe("00");
  assert.equal(p.store.inventory.get("00").status, "invalid");
  assert.equal(TERRAIN_MESH_PROFILE.version, 1);
});

test("C8 counts missing contacts, reports raw mismatches, rejects missing receipts and conflicts", async (t) => {
  const f = await lab(t, ["02", "03"]);
  const p = await f.open();
  const audit = () => p.migration.acceptance({ id: "seams", retire: true });
  await p.migration.correct({ id: "seams", candidates: f.index });
  const bytes = await f.file("03");
  await fs.unlink(f.filename("03"));
  const missing = await audit();
  assert.equal(missing.retired, false);
  assert.deepEqual(missing.levels[0].edges, {
    expected: 4,
    compared: 1,
    missing: 3,
    mismatched: 0,
  });
  assert.equal(missing.levels[0].corners.missing, 2);
  const altered = tile.map((c) => c.slice());
  altered[0][122] = null;
  altered[0][126] = [0, 500];
  const read = create_window_reader({
    ...identity,
    has: (c) => f.index.has(c),
    read_tile: (c) => (c === "03" ? altered : tile),
  });
  await f.put("03", encode_window_mesh(await read("03")).compressed);
  const issues = [];
  const mismatch = await p.migration.acceptance({
    id: "seams",
    retire: true,
    on_issue: (i) => issues.push(i),
  });
  assert.equal(mismatch.retired, false);
  assert.equal(
    mismatch.levels[0].edges.mismatched,
    2,
    JSON.stringify(mismatch),
  );
  const edge = issues.find(
    (i) => i.reason === "edge" && i.coordinate[1] === 378,
  );
  assert.deepEqual(edge.codes, ["02", "03"]);
  assert.deepEqual(edge.coordinate, [256, 378]);
  assert.deepEqual(edge.validity, [true, false]);
  assert.notEqual(edge.bits[0], edge.bits[1]);
  assert.ok(
    issues.some(
      (i) =>
        i.reason === "edge" &&
        i.validity.every(Boolean) &&
        i.bits[0] !== i.bits[1],
    ),
  );
  await f.put("03", bytes);
  const receipts = p.store.journal.validations,
    receipt = receipts.get("03");
  receipts.delete("03");
  assert.equal((await audit()).passed, false);
  receipts.set("03", receipt);
  p.db.exec("CREATE TABLE mesh_outbox(ns TEXT,state TEXT)");
  p.db.prepare("INSERT INTO mesh_outbox VALUES(?,'conflict')").run(p.ns);
  assert.equal((await audit()).retired, false);
  assert.equal(p.store.migration_retired, false);
});

test("C8 checks neighbour source evidence independently of seam equality", async (t) => {
  const f = await lab(t, ["02", "03"]);
  const p = await f.open();
  await p.migration.correct({ id: "pins", candidates: f.index });
  p.store.journal.sources.set(p.ns + "/03", "f".repeat(64));
  const result = await p.migration.acceptance({ id: "pins", retire: true });
  assert.equal(result.levels[0].edges.mismatched, 0);
  assert.equal(result.retired, false);
  assert.ok(
    result.issues.some(
      (i) =>
        i.reason === "source_identity" && i.code === "02" && i.source === "03",
    ),
  );
});

test("C8 refuses empty or non-enumerable coverage, absent checkpoints and open failures", async (t) => {
  const f = await lab(t, []);
  const p = await f.open();
  const audit = () => p.migration.acceptance({ id: "check", retire: true });
  assert.equal((await audit()).passed, false);
  await p.store.activate_index({ has: () => false });
  await assert.rejects(audit(), /enumerable coverage/);
  await p.store.activate_index(new Set(["00"]));
  await p.migration.correct({ id: "different", candidates: ["00"] });
  assert.equal((await audit()).passed, false);
  await p.migration.correct({ id: "check" });
  p.db
    .prepare("INSERT INTO mesh_failures(ns,code,status) VALUES(?,'00','open')")
    .run(p.ns);
  assert.equal((await audit()).retired, false);
  assert.equal(p.store.migration_retired, false);
});

test("audit includes stale, invalid, missing, unindexed and already current meshes, then performs zero rewrites", async (t) => {
  assert.equal(TERRAIN_MESH_PROFILE.version, 1);
  const codes = ["00", "01", "02", "03", "10", "11", "12", "13"];
  const f = await lab(t, codes, { read: () => sparse, layout: "level" });
  const p = await f.open();
  const originals = {
    "00": legacy("00", sparse),
    "01": legacy("01", sparse, (m) => (m.patterns[0] = 0)),
    "02": legacy("02", sparse, (m) => (m.iterations[0] = 0)),
    "03": legacy("03", sparse, (m) => (m.iterations[24 * 256 + 12] = 10.5)),
    10: Buffer.from("corrupt"),
    11: legacy("11", sparse, (m) => (m.source_sha256 = "a".repeat(64))),
    12: legacy("12", sparse),
    13: gzipSync(Buffer.alloc(5 * 1024 * 1024)),
  };
  for (const code of codes) {
    await f.put(code, originals[code]);
    if (code !== "00") await p.store.observe(code);
  }
  await fs.unlink(f.filename("12"));
  assert.equal(p.store.inventory.has("00"), false);
  assert.equal(p.store.inventory.get("10").status, "invalid");
  assert.equal(p.store.inventory.get("01").status, "stale");
  const run = () => p.migration.correct({ id: "mixed" });
  const result = await run();
  assert.deepEqual(result.levels, [
    {
      level: 2,
      total: 8,
      corrected: 1,
      regenerated: 7,
      verified: 0,
      held: 0,
      failed: 0,
    },
  ]);
  const reader = create_window_reader({
    ...identity,
    has: (c) => f.index.has(c),
    read_tile: () => sparse,
  });
  for (const code of codes) {
    const row = p.migration.checkpoint("mixed", code);
    const bytes = await f.file(code);
    const expected = encode_window_mesh(await reader(code));
    assert.equal(sha(bytes), sha(expected.compressed));
    assert.equal(
      row.original_sha256,
      code === "12" ? null : sha(originals[code]),
    );
    assert.equal(row.published_sha256, sha(bytes));
    assert.equal(row.namespace, p.ns);
    assert.equal(row.window_sha256, expected.window_sha256);
    assert.equal(row.neighbor_mask, expected.neighbor_mask);
    assert.equal(p.store.is_validated(code, sha(bytes)), true);
    if (code !== "12")
      assert.deepEqual(
        await fs.readFile(
          f.filename(code) + ".pre-portable-" + row.original_sha256,
        ),
        originals[code],
      );
    assert.throws(() => decode_terrain_mesh(bytes), { code: "MESH_STALE" });
  }
  for (const code of ["01", "02", "03"])
    assert.equal(
      p.migration.checkpoint("mixed", code).comparison,
      "sample_mismatch",
    );
  assert.equal(
    p.migration.checkpoint("mixed", "11").comparison,
    "source_digest_mismatch",
  );
  assert.equal(p.migration.checkpoint("mixed", "13").comparison, "unreadable");
  p.sync.capacity = () => {
    throw Error("unexpected rewrite");
  };
  const revision = p.store.inventory.revision;
  assert.equal((await run()).levels[0].verified, 8);
  assert.equal(
    (await p.migration.correct({ id: "second" })).levels[0].verified,
    8,
  );
  assert.equal(p.store.inventory.revision, revision);
});

test("unavailable windows preserve originals, retries recheck dependencies and reject changed files", async (t) => {
  let available = false;
  const f = await lab(t, ["02", "03"], {
    read: (code) => (code === "03" && !available ? null : tile),
  });
  const old = legacy("02");
  await f.put("02", old);
  const p = await f.open();
  const run = () => p.migration.correct({ id: "retry" });
  assert.equal((await run()).levels[0].held, 1);
  assert.equal(
    p.migration.checkpoint("retry", "02").reason,
    "window_unavailable",
  );
  assert.deepEqual(await f.file("02"), old);
  available = true;
  assert.equal((await run()).levels[0].corrected, 1);
  const a = await f.file("02");
  await p.store.activate_index(new Set(["02"]));
  assert.equal((await run()).levels[0].corrected, 1);
  const b = await f.file("02");
  assert.notEqual(sha(a), sha(b));
  await f.put("02", Buffer.from("third party"));
  assert.equal((await run()).levels[0].held, 1);
  assert.equal(
    p.migration.checkpoint("retry", "02").reason,
    "original_changed",
  );
  assert.equal((await f.file("02")).toString(), "third party");
  assert.equal(p.store.is_validated("02"), false);
});

test("capacity and conflicting originals stop publication, including changes during the intent", async (t) => {
  const f = await lab(t, ["02"]);
  const original = legacy("02");
  await f.put("02", original);
  const p = await f.open();
  const run = () => p.migration.correct({ id: "race" });
  p.sync.capacity = () => {
    throw Object.assign(Error("disk full"), { code: "MESH_CAPACITY" });
  };
  await assert.rejects(
    run(),
    (error) =>
      error.code === "MESH_CAPACITY" && error.report.levels[0].failed === 1,
  );
  assert.equal(p.migration.checkpoint("race", "02").outcome, "failed");
  assert.equal(p.store.journal.pending.size, 0);
  assert.deepEqual(await f.file("02"), original);
  p.sync.capacity = async () => {};
  const journal = p.store.journal;
  const append = journal.append.bind(journal);
  journal.append = async (event) => {
    await append(event);
    if (event.type === "begin") {
      const tmp = f.filename("02") + ".other";
      await fs.writeFile(tmp, "external");
      await fs.rename(tmp, f.filename("02"));
    }
  };
  assert.equal((await run()).levels[0].held, 1);
  assert.equal((await f.file("02")).toString(), "external");
  assert.deepEqual(
    await fs.readFile(f.filename("02") + ".pre-portable-" + sha(original)),
    original,
  );
  assert.equal(journal.pending.size, 0);
  assert.equal(p.store.is_validated("02"), false);
});

test("reject a damaged backup and quarantine an unexpected but decodable read-back", async (t) => {
  const f = await lab(t, ["02"]);
  const original = legacy("02");
  await f.put("02", original);
  const p = await f.open();
  const backup = f.filename("02") + ".pre-portable-" + sha(original);
  await fs.writeFile(backup, "wrong backup");
  const run = () => p.migration.correct({ id: "integrity" });
  assert.equal((await run()).levels[0].failed, 1);
  assert.equal(
    p.migration.checkpoint("integrity", "02").reason,
    "mesh_snapshot_changed",
  );
  assert.deepEqual(await f.file("02"), original);
  await fs.writeFile(backup, original);
  const observe = p.store.observation_event.bind(p.store);
  p.store.observation_event = async (code, complete, force) => {
    if (complete) {
      const canonical = await f.file(code);
      // Change only the gzip OS field. Same raw mesh, different stored digest.
      canonical[9] = 3;
      await f.put(code, canonical);
    }
    return observe(code, complete, force);
  };
  assert.equal((await run()).levels[0].failed, 1);
  assert.equal(
    p.migration.checkpoint("integrity", "02").reason,
    "readback_failed",
  );
  assert.equal(p.store.inventory.has_ready("02"), false);
  assert.equal(p.store.journal.pending.size, 0);
  assert.equal(p.store.is_validated("02"), false);
  assert.deepEqual(await fs.readFile(backup), original);
});

test("source conflicts across passes quarantine all overlapping meshes across restarts even when boundary heights agree", async (t) => {
  let current = tile;
  const f = await lab(t, ["02", "03"], {
    read: (c) => (c === "03" ? current : tile),
  });
  let p = await f.open();
  await p.migration.correct({ id: "first", candidates: f.index });
  const original = await f.file("02");
  p = await f.open();
  current = tile.map((col) => col.slice());
  current[120][120] = [0, 555];
  const result = await p.migration.correct({ id: "second" });
  assert.equal(result.levels[0].held, 2);
  assert.equal(p.store.inventory.summary().invalid, 2);
  assert.equal(p.store.is_validated("03"), false);
  assert.deepEqual(await f.file("02"), original);
  current = tile;
  p = await f.open();
  await p.store.reconcile({ force: true });
  assert.equal(p.store.inventory.summary().invalid, 2);
  assert.equal((await p.migration.correct({ id: "third" })).levels[0].held, 2);
  assert.equal(
    (await p.migration.acceptance({ id: "first", retire: true })).retired,
    false,
  );
});

test("a changed numerical digest in the same generation blocks a resumed correction", async (t) => {
  let neighbour = tile;
  const f = await lab(t, ["02", "03"], {
    read: (code) => (code === "03" ? neighbour : tile),
  });
  await f.put("02", legacy("02"));
  const p = await f.open();
  const run = () => p.migration.correct({ id: "generation" });
  assert.equal((await run()).levels[0].corrected, 1);
  const bytes = await f.file("02");
  neighbour = sparse;
  assert.equal((await run()).levels[0].held, 1);
  assert.equal(
    p.migration.checkpoint("generation", "02").reason,
    "source_changed",
  );
  assert.equal(p.store.is_validated("02"), false);
  assert.deepEqual(await f.file("02"), bytes);
});

for (const phase of ["before", "after"])
  test("resume after abrupt exit " + phase + " rename", async (t) => {
    const f = await lab(t, ["02"]);
    const original = legacy("02");
    await f.put("02", original);
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL("./fixtures/mesh_migration_crash.mjs", import.meta.url),
        ),
        f.root,
        phase,
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(result.status, phase === "before" ? 77 : 78, result.stderr);
    assert.equal(sha(await f.file("02")) === sha(original), phase === "before");
    const p = await f.open();
    assert.equal(p.store.journal.pending.size, 0);
    assert.equal(p.migration.checkpoint("crash", "02").outcome, "publishing");
    if (phase === "after")
      p.sync.capacity = () => {
        throw Error("second write");
      };
    const report = await p.migration.correct({ id: "crash" });
    assert.equal(report.levels[0].corrected, 1);
    assert.equal(p.store.is_validated("02", sha(await f.file("02"))), true);
    assert.deepEqual(
      await fs.readFile(f.filename("02") + ".pre-portable-" + sha(original)),
      original,
    );
    assert.equal(
      (await p.migration.correct({ id: "crash" })).levels[0].verified,
      1,
    );
  });

test("route the union to unique assigned owners and preserve non-owner originals", async (t) => {
  const a = await lab(t, ["02"]),
    b = await lab(t, ["003"]);
  const p = await a.open(),
    q = await b.open();
  const old = legacy("003");
  await a.put("003", old);
  await a.put("02", legacy("02"));
  const correct = () =>
    p.migration.correct({
      id: "route",
      owners: [p, q],
      candidates: ["003", "003"],
    });
  await assert.rejects(correct(), /exactly one owner/);
  const policy = (n) => ({
    permits: (l) => l === n,
    require: (l) => assert.equal(l, n),
  });
  p.store.levelPolicy = policy(2);
  q.store.levelPolicy = policy(4);
  await assert.rejects(correct(), /exactly one owner/);
  assert.equal(p.store.inventory.has("02"), false);
  q.store.levelPolicy = policy(3);
  const { levels } = await correct();
  assert.deepEqual(
    levels.map((r) => [r.level, r.total, r.corrected, r.regenerated]),
    [
      [2, 1, 1, 0],
      [3, 1, 0, 1],
    ],
  );
  assert.deepEqual(await a.file("003"), old);
  assert.equal(q.store.is_validated("003"), true);
  assert.equal(p.store.is_validated("02"), true);
});
