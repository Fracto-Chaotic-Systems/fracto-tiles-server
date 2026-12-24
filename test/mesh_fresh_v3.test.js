import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { freshRequest, freshStore } from "../terrain/FreshStore.js";
import { probeV3, v3Budget } from "../terrain/FreshV3.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { Production } from "../terrain/Production.js";

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "fracto-g6-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const source = { source_generation: "test" },
    get = (n) => ({ columns: [{ tiles: [{ short_code: "0".repeat(n) }] }] });
  const tile = Array.from({ length: 256 }, () => Array(256).fill([0, 9])),
    read = () => tile;
  const { proof } = await probeV3("test", get, read);
  const flag = ["a".repeat(64), randomUUID(), "b".repeat(64), proof, 3, 5].join(
    ":",
  );
  const init = freshRequest(["--init-mesh-v3=" + flag]);
  const roster = path.join(base, "roster.json");
  const active = freshRequest(["--mesh-v3=" + flag, "--mesh-roster=" + roster]);
  const open = (r = init, name = "meshes") =>
    freshStore(r, source, get, path.join(base, name), read);
  const receipt = async (name) => {
    const s = await open(init, name);
    try {
      assert.equal(s.inventory.profile.version, 3);
      assert.deepEqual(s.levelPolicy.levels, []);
      assert.deepEqual([...s.window_index.codes()], ["000"]);
      return {
        row: { ...s.fresh, server: s.levelPolicy.id, paused: true },
        epoch: s.inventory.epoch,
      };
    } finally {
      await s.close();
    }
  };
  return { base, init, active, roster, open, receipt, tile, flag };
}
test("G6 explicit v3 prepare is repeatable, activation requires matching pair and never grants production", async (t) => {
  const { base, init, active, roster, open, receipt, flag } = await fixture(t);
  const v2 = path.join(base, "meshes-v2");
  await fs.mkdir(v2);
  await fs.writeFile(path.join(v2, "baseline"), "paused");
  assert.equal(freshRequest([]), null);
  for (const args of [
    ["--mesh-v3=" + flag],
    ["--init-mesh-v3=" + flag.replace(/5$/, "6")],
    ["--init-mesh-v3=" + flag, "--init-mesh-v2=" + "a".repeat(64) + ":3:3"],
    ["--mesh-v4=anything"],
  ])
    assert.throws(() => freshRequest(args));
  await assert.rejects(open(active), /not-initialized/);
  const a = await receipt(),
    b = await receipt("peer");
  assert.deepEqual(await receipt(), a);
  assert.notEqual(a.epoch, b.epoch);
  await assert.rejects(open({ ...init, run: randomUUID() }), /conflicting/);
  await fs.writeFile(
    roster,
    JSON.stringify([a.row, { ...b.row, proof: "0".repeat(64) }]),
  );
  await assert.rejects(open(active), /receipt/);
  await fs.writeFile(roster, JSON.stringify([a.row, b.row]));
  for (let i = 0; i < 2; i++) {
    const s = await open(active);
    try {
      assert.equal(s.inventory.epoch, a.epoch);
      assert.equal(s.flight.owner, a.row.server);
      const p = new Production(new MeshFileSync({ inventory_store: s }), {
        localDelay: 0,
      });
      assert.equal(p.targets.config.paused, true);
      assert.equal(p.browserLimit, 0);
      assert.equal(p.busy(), false);
      assert.equal(s.levelPolicy.permits(3), false);
    } finally {
      await s.close();
    }
  }
  await assert.rejects(open(init), /already-activated/);
  await fs.writeFile(roster, JSON.stringify([b.row, a.row]));
  await assert.rejects(open(active), /roster/);
  assert.equal(await fs.readFile(path.join(v2, "baseline"), "utf8"), "paused");
});
test("G6 fails closed on unknown directories, edited sources and insufficient reserve", async (t) => {
  const { base, open, tile } = await fixture(t);
  const dir = path.join(base, "meshes-v3");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "unknown"), "keep");
  await assert.rejects(open());
  assert.deepEqual(await fs.readdir(dir), ["unknown"]);
  const prior = process.env.FRACTO_TILE_MIN_FREE_BYTES;
  try {
    process.env.FRACTO_TILE_MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER);
    await assert.rejects(open(undefined, "deny"), /Insufficient/);
  } finally {
    if (prior === undefined) delete process.env.FRACTO_TILE_MIN_FREE_BYTES;
    else process.env.FRACTO_TILE_MIN_FREE_BYTES = prior;
  }
  assert.throws(() => v3Budget(673));
  tile[0][0] = [0, 999];
  await assert.rejects(open(undefined, "edited"), /changed-v3-inputs/);
});

import { numericalProof } from "../terrain/PrepareV3.js";
test("G6 checks every possible level 3–5 code and rejects incomplete or contradictory numerical data", async () => {
  const source_id = JSON.stringify({ source_generation: "fixture" });
  let count = 0;
  const tile_data = Array.from({ length: 256 }, () => Array(256).fill([0, 9]));
  const request = async (route) => {
    if (route.startsWith("tile?"))
      return { source_id, short_code: route.split("=")[1], tile_data };
    const batch = route.split("=")[1].split(",");
    count += batch.length;
    return {
      source_id,
      availability: Object.fromEntries(
        batch.map((c) => [c, parseInt(c, 4) < [20, 64, 206][c.length - 3]]),
      ),
    };
  };
  const result = await numericalProof("fixture", request);
  assert.equal(count, 672);
  assert.deepEqual(
    result.windows.map((r) => r.count),
    [20, 64, 206],
  );
  assert.deepEqual(
    result.coverage,
    result.windows.map((r) => r.coverage),
  );
  await assert.rejects(
    numericalProof("changed", request),
    /index-source-changed/,
  );
  await assert.rejects(
    numericalProof("fixture", async () => ({ source_id, availability: {} })),
    /unknown-coverage/,
  );
  await assert.rejects(
    numericalProof("fixture", async (route) =>
      route.startsWith("tile?") ? {} : request(route),
    ),
    /source-changed/,
  );
});
test("G6 confirmation cannot recreate a missing sibling or adopt old validation receipts", async (t) => {
  const { open, init } = await fixture(t);
  assert.equal(await open({ ...init, inspectOnly: true }), null);
  await assert.rejects(open({ ...init, existing: true }), /missing-v3-sibling/);
  const s = await open();
  try {
    s.journal.db
      .prepare("INSERT INTO inventory_values VALUES('validations','000','{}')")
      .run();
  } finally {
    await s.close();
  }
  await assert.rejects(open(), /invalid-v3-inventory/);
});

test("activated v3 reopens the owner grant, revised paused queue and completed level-3 output", async (t) => {
  const { open, active, roster, receipt, tile, base } = await fixture(t);
  const a = await receipt(),
    b = await receipt("peer");
  await fs.writeFile(roster, JSON.stringify([a.row, b.row]));
  let s = await open(active);
  try {
    const policy = s.levelPolicy;
    policy.transaction(() => {
      policy.state.members = s.freshMembers;
      policy.state.levels = [3];
      policy.hold = null;
      policy.ready = true;
    });
    const p = new Production(
      new MeshFileSync({ inventory_store: s, read_tile: () => tile }),
      { localDelay: 0 },
    );
    p.targets.change({ action: "resume", revision: 0 });
    const { tone_layout_v3 } = await import("@fracto/sdk/terrain/Window.js");
    const job = p.enqueue({
      kind: "region",
      level: 3,
      region: { scope: 4 },
      missing_tiles: [],
      tiles: [{ short_code: "000", bounds: tone_layout_v3("000").bounds }],
    });
    p.targets.change({ action: "pause", revision: 1 });
    for (let n = 0; n < 200 && p.active; n++)
      await new Promise((r) => setTimeout(r, 50));
    assert.equal(p.get(job.id).status, "completed");
    assert.equal(s.inventory.summary().ready, 1);
  } finally {
    await s.close();
  }
  s = await open(active);
  try {
    assert.equal(s.inventory.summary().ready, 1);
    assert.deepEqual(s.levelPolicy.state.levels, [3]);
    const p = new Production(
      new MeshFileSync({ inventory_store: s, read_tile: () => tile }),
    );
    assert.equal(p.targets.config.revision, 2);
    assert.equal(p.targets.config.paused, true);
    assert.equal(p.busy(), false);
  } finally {
    await s.close();
  }
  await fs.writeFile(path.join(base, "meshes-v3", "001.gz"), "foreign");
  await assert.rejects(open(active), /unexpected-v3-content/);
});

test("activated v3 reopens validated replica files without granting work", async (t) => {
  const { open, active, roster, receipt, tile } = await fixture(t);
  const a = await receipt(),
    b = await receipt("peer");
  await fs.writeFile(roster, JSON.stringify([b.row, a.row]));
  const { create_window_reader_v3 } =
    await import("@fracto/sdk/terrain/Window.js");
  const { encode_window_mesh } = await import("@fracto/sdk/terrain/Cache.js");
  const { createHash } = await import("node:crypto");
  const read = create_window_reader_v3({
    source_generation: "test",
    has: (c) => c === "000",
    read_tile: () => tile,
  });
  const window = await read("000");
  const { compressed } = encode_window_mesh(window);
  const { window_sha256, neighbor_mask } = window.metadata;
  const sha256 = createHash("sha256").update(compressed).digest("hex");
  let s = await open(active);
  try {
    const sync = new MeshFileSync({
      inventory_store: s,
      read_tile: () => tile,
    });
    await sync.write("000", {
      expected: null,
      data: compressed.toString("base64"),
      record: {
        short_code: "000",
        bytes: compressed.length,
        status: "ready",
        sha256,
        window_sha256,
        neighbor_mask,
      },
    });
  } finally {
    await s.close();
  }
  s = await open(active);
  try {
    assert.equal(s.inventory.summary().ready, 1);
    assert.ok(s.is_validated("000", sha256));
    assert.deepEqual(s.levelPolicy.state.levels, []);
    s.levelPolicy.transaction(() => {
      s.levelPolicy.state.levels = [3];
    });
  } finally {
    await s.close();
  }
  await assert.rejects(open(active), /invalid-v3-inventory/);
});
