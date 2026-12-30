import { decode_terrain_mesh_v3 } from "@fracto/sdk/terrain/MeshV3Node.js";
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
import {
  initialize_mesh_storage,
  mesh_relative_path,
} from "@fracto/sdk/terrain/Paths.js";
import {
  fixture_geometry,
  fixture_file,
} from "@fracto/sdk/terrain/V3Fixture.js";
import { TERRAIN_MESH_PROFILE } from "@fracto/sdk/terrain/Profile.js";
import {
  terrain_namespace,
  encode_window_mesh,
} from "@fracto/sdk/terrain/Cache.js";
import { create_window_reader_v3 } from "@fracto/sdk/terrain/Window.js";
import { Production } from "../terrain/Production.js";
import { MeshFileSync } from "../terrain/Sync.js";

const identity = { source_generation: "audit" };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const snapshotFor = (codes) =>
  new Map([...codes].map((code) => [code, sha(JSON.stringify(tile))]));
const tile = Array.from({ length: 256 }, () => Array(256).fill([0, 7]));
const sparse = tile.map((c) => c.slice());
sparse[0][0] = null;
sparse[12][24] = [-3, -10.5];
function isolatedFile(code, source = tile, change = () => {}) {
  const old = fixture_geometry(source, code);
  change(old);
  return fixture_file(old, {
    ...identity,
    short_code: code,
    namespace: terrain_namespace(identity),
  }).compressed;
}
async function seed(p, codes) {
  const read = create_window_reader_v3({
    ...identity,
    has: (c) => codes.has(c),
    read_tile: p.sync.read_tile,
  });
  for (const code of codes) {
    const w = await read(code);
    const { compressed } = encode_window_mesh(w);
    const { window_sha256, neighbor_mask } = w.metadata;
    await p.sync.write(code, {
      expected: null,
      data: compressed.toString("base64"),
      record: {
        short_code: code,
        status: "ready",
        sha256: sha(compressed),
        bytes: compressed.length,
        window_sha256,
        neighbor_mask,
      },
    });
  }
}
async function lab(
  t,
  codes,
  { layout = "shortcode", read = () => tile, pinned = tile } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fracto-c6-"));
  await initialize_mesh_storage({
    root,
    layout,
    namespace_v3: terrain_namespace(identity),
  });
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
      window_index: new Map(
        [...index].map((c) => [c, sha(JSON.stringify(pinned))]),
      ),
      source_identity: identity,
      backend: "sqlite",
    }).initialize();
    store.flight = true;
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

test("v3 accepts diagonal contacts and axis mirrors across restart", async (t) => {
  const f = await lab(t, ["00", "03"]);
  let p = await f.open();
  const migration = p.migration;
  assert.equal(p.recovery, undefined);
  assert.equal("recovery" in p.overview(), false);
  assert.ok(p.overview().repairs);
  await seed(p, f.index);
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
  p = await f.open();
  assert.equal((await p.migration.acceptance({ id: "restart" })).passed, true);
  assert.ok(p.repairs);
  assert.equal(p.store.is_validated("00"), true);
});

test("C8 counts missing contacts, reports raw mismatches, rejects missing receipts and conflicts", async (t) => {
  const f = await lab(t, ["02", "03"]);
  const p = await f.open();
  const audit = () => p.migration.acceptance({ id: "seams" });
  await seed(p, f.index);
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
  const read = create_window_reader_v3({
    ...identity,
    has: (c) => f.index.has(c),
    read_tile: (c) => (c === "03" ? altered : tile),
  });
  await f.put("03", encode_window_mesh(await read("03")).compressed);
  const issues = [];
  const mismatch = await p.migration.acceptance({
    id: "seams",
    on_issue: (i) => issues.push(i),
  });
  assert.equal(mismatch.passed, false);
  // A forged source window fails numerical validation before its seams are compared.
  assert.ok(issues.some((i) => i.code === "03" && i.reason === "unavailable"));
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
  await seed(p, f.index);
  const next = snapshotFor(f.index);
  next.set("03", "f".repeat(64));
  await p.store.activate_index(next);
  assert.equal(p.store.is_validated("02"), false);
  assert.equal(p.store.is_validated("03"), false);
  assert.equal((await p.migration.acceptance({ id: "pins" })).passed, false);
});

test("v3 refuses empty coverage, unpinned inputs and unresolved failures", async (t) => {
  const f = await lab(t, []);
  const p = await f.open();
  const audit = () => p.migration.acceptance({ id: "check" });
  assert.equal((await audit()).passed, false);
  assert.throws(() => p.store.activate_index({ has: () => false }), /snapshot/);
  await p.store.activate_index(snapshotFor(["00"]));
  assert.equal((await audit()).passed, false);
  await seed(p, new Set(["00"]));
  assert.equal((await audit()).passed, true);
  p.db
    .prepare("INSERT INTO mesh_failures(ns,code,status) VALUES(?,'00','open')")
    .run(p.ns);
  assert.equal((await audit()).passed, false);
  assert.equal(p.store.migration_retired, false);
});

test("audit includes stale, invalid, missing, unindexed and already current meshes, then performs zero rewrites", async (t) => {
  assert.equal(TERRAIN_MESH_PROFILE.version, 3);
  const codes = ["00", "01", "02", "03", "10", "11", "12", "13"];
  const f = await lab(t, codes, {
    read: () => sparse,
    pinned: sparse,
    layout: "level",
  });
  const p = await f.open();
  const originals = {
    "00": isolatedFile("00", sparse),
    "01": isolatedFile("01", sparse, (m) => (m.patterns[1] = 2)),
    "02": isolatedFile("02", sparse, (m) => (m.iterations[1] = 0)),
    "03": isolatedFile(
      "03",
      sparse,
      (m) => (m.iterations[24 * 256 + 12] = -10.25),
    ),
    10: Buffer.from("corrupt"),
    11: isolatedFile("11", sparse, (m) => (m.source_sha256 = "a".repeat(64))),
    12: isolatedFile("12", sparse),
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
  const reader = create_window_reader_v3({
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
    assert.equal(
      (await decode_terrain_mesh_v3(bytes)).metadata.profile.version,
      3,
    );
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
  const old = isolatedFile("02");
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
  await p.store.activate_index(snapshotFor(new Set(["02"])));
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
  const original = isolatedFile("02");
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
  const original = isolatedFile("02");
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

test("source drift holds correction without overriding the pinned v3 snapshot", async (t) => {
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
  assert.equal(p.store.window_index.digest("03"), sha(JSON.stringify(tile)));
  assert.deepEqual(await f.file("02"), original);
  current = tile;
  p = await f.open();
  await p.store.reconcile({ force: true });
  assert.equal(
    (await p.migration.correct({ id: "third" })).levels[0].verified,
    2,
  );
});

test("a changed numerical digest in the same generation blocks a resumed correction", async (t) => {
  let neighbour = tile;
  const f = await lab(t, ["02", "03"], {
    read: (code) => (code === "03" ? neighbour : tile),
  });
  await f.put("02", isolatedFile("02"));
  const p = await f.open();
  const run = () => p.migration.correct({ id: "generation" });
  assert.equal((await run()).levels[0].corrected, 1);
  const bytes = await f.file("02");
  neighbour = sparse;
  assert.equal((await run()).levels[0].held, 1);
  assert.equal(
    p.migration.checkpoint("generation", "02").reason,
    "window_unavailable",
  );
  assert.equal(p.store.window_index.digest("03"), sha(JSON.stringify(tile)));
  assert.deepEqual(await f.file("02"), bytes);
});

for (const phase of ["before", "after"])
  test("resume after abrupt exit " + phase + " rename", async (t) => {
    const f = await lab(t, ["02"]);
    const original = isolatedFile("02");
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
  const old = isolatedFile("003");
  await a.put("003", old);
  await a.put("02", isolatedFile("02"));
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
