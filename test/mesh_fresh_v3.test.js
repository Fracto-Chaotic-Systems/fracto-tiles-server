import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { freshRequest, freshStore } from "../terrain/FreshStore.js";
import { probeV3, v3Budget } from "../terrain/FreshV3.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { ProductionMetrics } from "../terrain/ProductionMetrics.js";
import { Production } from "../terrain/Production.js";

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "fracto-g6-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const source = { source_generation: "test" },
    get = (n) => ({
      columns: [
        { left: -2, tiles: [{ short_code: "0".repeat(n), bottom: 0 }] },
      ],
    });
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

import { flightReplication } from "../terrain/FlightReplication.js";
import { MeshReplication } from "../terrain/Replication.js";
import {
  windowProof,
  ownerCoverage,
  probeLevel,
  admitLevel,
  verifyWindows,
  flightBatch,
  nextIndex,
} from "../terrain/FreshLevels.js";

async function paired(t, browserLimit = 8) {
  const { open, active, roster, receipt, tile, base } = await fixture(t);
  const a = await receipt(),
    b = await receipt("peer");
  await fs.writeFile(roster, JSON.stringify([a.row, b.row]));
  const group_id = "flight-" + a.row.release,
    membership_revision = "r";
  async function boot(name, peer) {
    const s = await open(active, name);
    t.after(async () => {
      if (s.journal.db.isOpen) await s.close();
    });
    const policy = s.levelPolicy;
    policy.apply({
      action: "configure",
      members: s.freshMembers,
      group_id,
      membership_revision,
      peer_revision: "p",
    });
    policy.apply({ action: "activate" });
    const sync = new MeshFileSync({
      inventory_store: s,
      read_tile: () => tile,
    });
    const p = new Production(sync, {
      browserLimit,
      localDelay: 0,
      getLevel: s.flight.getLevel,
    });
    clearInterval(p.repairs.timer);
    t.after(() => clearInterval(p.timer));
    const flight = flightReplication(s, {
      FRACTO_MESH_FLIGHT_MEMBER: policy.id,
      FRACTO_MESH_REPLICA_MAX_LEVEL: "3",
      FRACTO_MESH_LEVEL_PEERS: JSON.stringify([peer]),
      FRACTO_MESH_REPLICATION_PEERS: JSON.stringify([peer]),
      FRACTO_DATABASE_SYNC_PEERS: JSON.stringify({
        [peer]: { endpoint: peer, token: "t".repeat(32) },
      }),
    });
    const rep = new MeshReplication(
      sync,
      [peer],
      p,
      Date.now,
      flight.peers,
      flight,
    );
    s.flight.replicationStatus = () => rep.queue.settings.status(peer);
    return { s, p, policy, rep, peer };
  }
  const owner = await boot("meshes", "http://replica"),
    replica = await boot("peer", "http://owner");
  return { owner, replica, open, active, base, tile, membership_revision };
}
test("automatic v3 admission, production, validated replication and reopen through the SDK limit", async (t) => {
  const { owner, replica, open, active, base, tile, membership_revision } =
    await paired(t);
  const { p, policy, peer, rep } = owner;
  const get = replica.s.flight.getLevel;
  replica.s.flight.getLevel = (n) => (n < 6 ? get(n) : { columns: [] });
  const levels = [];
  for (let n = 3; n <= 34; n++) {
    if (n > 3) {
      if (n >= 6) {
        assert.throws(() => nextIndex(replica.p), /No indexed/);
        const footprint = ownerCoverage(p);
        if (n > 10) {
          assert.equal(footprint.shortcodes, "0".repeat(n));
          assert.equal(footprint.bitmap, undefined);
          const file = path.join(base, "coverage-" + n + ".json");
          await fs.writeFile(
            file,
            JSON.stringify({ ...footprint, shortcodes: "2".repeat(n) }),
          );
          assert.throws(
            () => nextIndex(replica.p),
            /Invalid v3 flight coverage/,
          );
        }
        const file = path.join(base, "coverage-" + n + ".json");
        await fs.writeFile(
          file,
          JSON.stringify({ ...footprint, run: randomUUID() }),
        );
        assert.throws(() => nextIndex(replica.p), /Changed owner/);
        await fs.writeFile(file, JSON.stringify(footprint));
        assert.deepEqual(nextIndex(replica.p), nextIndex(p));
      }
      if (n === 6) {
        // Level 6 is the first lab level spanning more than one probe page.
        const flight = p.store.flight,
          original = flight.getLevel;
        const tiles = Array.from({ length: 513 }, (_, i) => ({
          short_code: i.toString(4).padStart(n, "0"),
        }));
        let scans = 0;
        flight.getLevel = () => {
          scans++;
          return { columns: [{ tiles }] };
        };
        const originalRead = p.sync.read_tile;
        let reads = 0;
        p.sync.read_tile = () => {
          reads++;
          return tile;
        };
        assert.deepEqual(await probeLevel(p, n), {
          level: n,
          scanned: 512,
          count: 513,
        });
        assert.equal(flight.preview, null);
        await assert.rejects(admitLevel(p, n), /Probe the next level/);
        assert.match((await probeLevel(p, n)).windows, /^[a-f0-9]{64}$/);
        assert.equal(reads, 513);
        assert.equal(scans, 2); // First page and failed admission, never the second page.
        flight.getLevel = original;
        p.sync.read_tile = originalRead;
        const read = replica.p.sync.read_tile;
        replica.p.sync.read_tile = async () => null;
        await assert.rejects(probeLevel(replica.p, n), /invalid-source-000000/);
        assert.equal(replica.s.fresh.last, 5);
        replica.p.sync.read_tile = read;
      }
      const preview = await probeLevel(p, n);
      assert.deepEqual(await probeLevel(replica.p, n), preview);
      await assert.rejects(admitLevel(p, n));
      await fs.writeFile(
        path.join(base, "level-" + n + ".json"),
        JSON.stringify({ members: p.store.freshMembers, proof: preview }),
      );
      await admitLevel(replica.p, n);
      assert.equal(rep.flight.settings.maxLevel, n - 1);
      await admitLevel(p, n);
      await assert.rejects(verifyWindows(p, n), /mesh_level_not_assigned/);
      assert.equal(policy.permits(n), false);
    }
    levels.push(n);
    const {
      operation: { operation },
    } = policy.apply({
      action: "begin",
      levels: [...levels],
      expected_revision: policy.state.revision,
      request_id: "grant-" + n,
      membership_revision,
    });
    for (const member of [policy, replica.policy]) {
      member.apply({ action: "reserve", operation });
      policy.apply({ action: "grant", id: operation.id, member: member.id });
    }
    policy.apply({ action: "commit", id: operation.id });
    for (const member of [policy, replica.policy])
      member.apply({ action: "decision", operation, phase: "committed" });
    if (n > 3)
      assert.equal(
        (await verifyWindows(p, n)).windows,
        p.store.fresh.extensions.at(-1).windows,
      );
    const change = (action) =>
      p.targets.change({ revision: p.targets.config.revision, action });
    change("resume");
    const { job } = flightBatch(p, n);
    change("pause");
    for (let i = 0; i < 200 && p.active; i++)
      await new Promise((r) => setTimeout(r, 40));
    assert.equal(p.get(job.id).status, "completed");
    const batch = { ...rep.claim({ peer }), peer };
    assert.equal(batch.records.length, 1);
    assert.equal(batch.records[0].short_code, "0".repeat(n));
    const { files } = await rep.read(batch);
    const { results } = await replica.rep.receive(
      { identity: batch.identity, files },
      true,
    );
    rep.queue.finish({ peer, lease: batch.lease, results });
    assert.equal(
      replica.s.is_validated("0".repeat(n), batch.records[0].sha256),
      true,
    );
    assert.deepEqual(replica.policy.levels, []);
    assert.equal(replica.p.targets.config.paused, true);
    assert.equal(rep.flight.settings.maxLevel, n);
    const audit = await p.migration.flightCheck(n);
    assert.equal(audit.passed, true, JSON.stringify(audit.issues));
  }
  assert.throws(() => nextIndex(p));
  for (const [name, { s }] of [
    ["meshes", owner],
    ["peer", replica],
  ]) {
    await s.close();
    const reopened = await open(active, name);
    try {
      assert.equal(reopened.fresh.last, 34);
      assert.equal(reopened.inventory.summary().ready, 32);
      assert.ok(reopened.window_index.digest("0000000000"));
      reopened.journal.db.exec(
        "DELETE FROM inventory_values WHERE collection='flight-v3-sources' AND key='0000000000'",
      );
    } finally {
      await reopened.close();
    }
    await assert.rejects(open(active, name), /Missing admitted/);
  }
});

test("fast admission proofs reproduce SDK 5x5 windows with holes and distinct neighbours", async () => {
  const codes = ["000", "001", "002", "010", "011", "021", "031", "100"];
  const get = (n) => ({
    columns: [{ tiles: codes.map((c) => ({ short_code: c.padEnd(n, "0") })) }],
  });
  const read = (c) =>
    Array.from({ length: 256 }, () => Array(256).fill([0, parseInt(c, 4) + 1]));
  const { index, levels } = await probeV3("test", get, read);
  for (const row of levels) {
    const list = [...index.keys()].filter((code) => code.length === row.level);
    assert.equal(windowProof(list, index), row.windows);
  }
});

import { operatorPage } from "../terrain/OperatorLevels.js";

test("a former receiver builds locally before the peer admits the level, then shares and reopens", async (t) => {
  const { owner, replica, open, active, membership_revision } = await paired(t);
  const { p, s, policy, rep, peer } = replica;
  const run = s.fresh.run;
  await operatorPage(p, { run, level: 0 });
  s.flight.receiving = { level: 9, last: Date.now() };
  const original = p.sync.read_tile;
  p.sync.read_tile = () => assert.fail("assignment read a numerical source");
  assert.deepEqual(await operatorPage(p, { run, level: 9, local: true }),
    { indexed: true, scanned: 1, count: 1 });
  assert.equal(s.window_index.digest("000000000"), undefined);
  p.sync.read_tile = original;
  assert.equal(s.flight.receiving, null);
  const {
    operation: { operation },
  } = policy.apply({
    action: "operator-save",
    request_id: "local-nine",
    levels: [9],
    expected_revision: policy.state.revision,
    membership_revision,
  });
  const task = await p.claim("browser", true);
  clearInterval(p.timer);
  const source = JSON.parse(p.check(task.token, "browser").json);
  const built = await build_browser_mesh(source, task.metadata, {
    preview: true,
  });
  await p.submit(task.token, "browser", Buffer.from(built.compressed));
  await p.tick();
  while (p.ticking) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p.get(task.job_id).status, "completed");
  assert.equal(owner.s.fresh.counts[9], undefined);
  assert.equal(rep.queue.settings.status(peer).stats.pending, 1);
  await operatorPage(owner.p, { run, level: 0 });
  const page = await operatorPage(p, { run, level: 9, publish: true });
  assert.equal(page.rows, undefined);
  assert.equal(page.indexed, true);
  await assert.rejects(operatorPage(owner.p, { run, level:9, ...page, count:2, receive:true }));
  await operatorPage(owner.p, { run, level: 9, ...page, receive: true });
  assert.equal(owner.s.window_index.digest("000000000"), undefined);
  owner.policy.apply({ action: "reserve", operation });
  owner.policy.apply({ action: "decision", operation, phase: "committed" });
  const batch = { ...rep.claim({ peer }), peer };
  const { files } = await rep.read(batch);
  const { results } = await owner.rep.receive(
    { identity: batch.identity, files },
    true,
  );
  rep.queue.finish({ peer, lease: batch.lease, results });
  assert.equal(rep.queue.settings.status(peer).stats.pending, 0);
  assert.ok(owner.s.is_validated("000000000", batch.records[0].sha256));
  clearInterval(owner.p.timer);
  await owner.s.close();
  await s.close();
  const reopened = await open(active, "peer");
  try {
    assert.deepEqual(reopened.levelPolicy.state.levels, [9]);
    const code = "000000000";
    const digest = reopened.window_index.digest(code);
    assert.equal(digest, task.metadata.source_sha256);
    assert.equal(reopened.window_index.observe(code, "f".repeat(64)), digest);
    assert.ok(reopened.window_index.matches(code, task.metadata));
    assert.equal(reopened.inventory.summary().ready, 1);
  } finally {
    await reopened.close();
  }
});
import { build_browser_mesh } from "@fracto/sdk/terrain/BrowserMesh.js";
test("operator assigns sparse levels to either host, builds in browser, replicates both ways and reopens", async (t) => {
  const { owner, replica, open, active, membership_revision } = await paired(t);
  const run = owner.s.fresh.run;
  await assert.rejects(operatorPage(owner.p, { run: "wrong", level: 0 }));
  for (const { p } of [owner, replica]) {
    await operatorPage(p, { run, level: 0 });
    assert.ok(p.browserLimit);
  }
  for (const [from, to, n] of [
    [replica, owner, 8],
    [owner, replica, 7],
  ]) {
    const { p, policy, rep, peer } = from;
    const page = await operatorPage(p, { run, level: n });
    await operatorPage(to.p, { run, level: n, ...page, receive: true });
    await assert.rejects(
      operatorPage(to.p, {
        run,
        level: n,
        ...page,
        rows: [["0".repeat(n), "a".repeat(64)]],
        receive: true,
      }),
    );
    const {
      operation: { operation },
    } = policy.apply({
      action: "begin",
      levels: [n],
      expected_revision: policy.state.revision,
      request_id: "grant-" + n,
      membership_revision,
    });
    for (const member of [policy, to.policy]) {
      member.apply({ action: "reserve", operation });
      policy.apply({ action: "grant", id: operation.id, member: member.id });
    }
    policy.apply({ action: "commit", id: operation.id });
    for (const member of [policy, to.policy])
      member.apply({ action: "decision", operation, phase: "committed" });
    const task = await p.claim("browser", true);
    // Drive the completion tick explicitly before closing the inventory.
    clearInterval(p.timer);
    assert.equal(task.work_version, 3);
    const source = JSON.parse(p.check(task.token, "browser").json);
    const built = await build_browser_mesh(source, task.metadata, {
      preview: true,
    });
    assert.ok(built.geometry.positions.length);
    const receipt = await p.submit(
      task.token,
      "browser",
      Buffer.from(built.compressed),
    );
    assert.equal(receipt.window_sha256, task.window_sha256);
    await p.tick();
    while(p.ticking) await new Promise(resolve=>setImmediate(resolve));
    assert.equal(p.get(task.job_id).status, "completed");
    const batch = { ...rep.claim({ peer }), peer };
    assert.equal(batch.records.length, 1);
    const { files } = await rep.read(batch);
    const { results } = await to.rep.receive(
      { identity: batch.identity, files },
      true,
    );
    rep.queue.finish({ peer, lease: batch.lease, results });
    assert.ok(to.s.is_validated("0".repeat(n), batch.records[0].sha256));
  }
  for (const [name, { s }] of [
    ["meshes", owner],
    ["peer", replica],
  ]) {
    await s.close();
    const reopened = await open(active, name);
    try {
      assert.equal(reopened.operator, true);
      assert.equal(reopened.inventory.summary().ready, 2);
    } finally {
      await reopened.close();
    }
  }
});

test("operator assignment and default counting visit no tile records at 20 million tiles", async t => {
  const {owner, replica} = await paired(t);
  const {p, s} = replica;
  const run = s.fresh.run;
  await operatorPage(p, {run, level:0});
  const tiles = new Proxy(new Array(10000), {
    get(target,key) {
      assert.equal(key, "length");
      return target.length;
    },
  });
  const columns = Array.from({length:2000}, (_,i) => ({left:-2+i*2**-14, tiles}));
  s.flight.getLevel = () => ({columns});
  const page = await operatorPage(p,{run,level:16,local:true});
  assert.deepEqual(page,{indexed:true,count:20000000,scanned:20000000});
  assert.equal((await operatorPage(p,{run,level:16,local:true})).count,page.count);
  const {default: MeshTargets} = await import("../terrain/MeshTargets.js");
  const queue = Object.create(MeshTargets.prototype);
  queue.p = {store:{operator:true, indexedLevels:s.indexedLevels, fresh:s.fresh,
    levelPolicy:{permits:n => n===16},
    inventory:{summary:()=>({levels:[{level:16,ready:3000}]})}}};
  queue.config = p.targets.config;
  assert.ok(queue.count().next().done);
  assert.equal(queue.run.total,19997000);
  assert.equal(queue.levels.get(16).columns.length,2000);
  for (const host of [replica,owner]) {
    clearInterval(host.p.timer);
    await host.s.close();
  }
});

test("indexed coverage groups split columns and only materializes the requested strip", async () => {
  const {indexedLevel} = await import("../terrain/IndexedLevels.js");
  const cold = new Proxy([{}],{get(a,k) {assert.equal(k,"length");return a.length;}});
  const data = indexedLevel({columns:[
    {left:-2,tiles:[{short_code:"000"}]},
    {left:-2,tiles:[{short_code:"002"}]},
    {left:-1.5,tiles:cold},
  ]},3);
  assert.equal(data.has("000"),true);
  assert.equal(data.has("002"),true);
  assert.equal(data.has("020"),false);
});

import { tone_layout_v3 } from "@fracto/sdk/terrain/Window.js";
for (const diagnostic of ["source_missing","source_malformed"]) {
  test("operator logs " + diagnostic + " once per client incident and heals all affected windows", async t => {
    const {owner,replica,tile,membership_revision} = await paired(t);
    const {p,s,policy} = replica;
    const run = s.fresh.run;
    const a = "000000000", bad = "000000001", good = "111111111";
    try {
      await operatorPage(p,{run,level:0});
      s.flight.getLevel = () => ({columns:[a,bad,good].map(short_code => {
        const {left,bottom} = tone_layout_v3(short_code).bounds;
        return {left,tiles:[{short_code,bottom}]};
      })});
      await operatorPage(p,{run,level:9,local:true});
      policy.apply({action:"operator-save", request_id:"gaps-nine", levels:[9],
        expected_revision:policy.state.revision, membership_revision});
      let fixed = false;
      p.sync.read_tile = async c => c === bad && !fixed
        ? diagnostic === "source_missing" ? null : [[1]] : tile;
      p.localDelay = 60000;
      const notice = await p.waitForClaim("tab-a",true,{waitMs:3000});
      clearInterval(p.timer);
      assert.deepEqual(notice,{source_failure:{code:a,source_code:bad,diagnostic}});
      const first = p.failures.list().rows[0];
      assert.equal(first.source_code,bad);
      assert.equal(first.client,"tab-a");
      assert.equal(first.reason,"source_gap");
      assert.equal(first.diagnostic,diagnostic);
      assert.equal(p.leases.size,0);
      assert.equal(await p.claim("tab-b",true),null);
      assert.equal(p.failures.list().total,2);
      const work = await p.claim("tab-b",true);
      assert.equal(work.metadata.short_code,good);
      async function publish(task) {
        const source = JSON.parse(p.check(task.token,"tab-b").json);
        const built = await build_browser_mesh(source,task.metadata,{preview:true});
        await p.submit(task.token,"tab-b",Buffer.from(built.compressed));
      }
      await publish(work);
      await p.tick();
      assert.equal(p.targets.config.paused,false);
      assert.equal(p.active,null);
      p.targets.reset();
      assert.equal(await p.claim("tab-b",true),null);
      assert.equal(p.targets.run.total,0);
      assert.equal(p.failures.list().retryableCount,2);
      const {default: Registry} = await import("../terrain/MeshFailures.js");
      p.failures = new Registry(p);
      assert.equal(p.failures.list().total,2);
      assert.equal(p.targets.view().source_gaps[0].total,2);
      fixed = true;
      assert.equal(p.failures.change({action:"retry-source",code:a,job:first.job}).count,2);
      clearInterval(p.timer);
      for (let n=0;n<2;n++) await publish(await p.claim("tab-b",true));
      await p.tick();
      assert.equal(p.failures.list().total,0);
      assert.equal(p.failures.list({status:"resolved"}).total,2);
      assert.equal(p.targets.view().source_gaps.length,0);
      assert.equal(s.inventory.summary().ready,3);
    } finally {
      for (const host of [owner,replica]) {
        clearInterval(host.p.timer);
        await host.s.close();
      }
    }
  });
}

test("an all-gap batch stays out of discovery after restart without pausing the queue", async t => {
  const {owner,replica,open,active,tile,membership_revision} = await paired(t);
  const {p,s,policy} = replica;
  const run = s.fresh.run;
  let reopened, next;
  try {
    await operatorPage(p,{run,level:0});
    await operatorPage(p,{run,level:9,local:true});
    policy.apply({action:"operator-save", request_id:"only-gap", levels:[9],
      expected_revision:policy.state.revision, membership_revision});
    p.sync.read_tile = () => { throw Object.assign(new Error("bad gzip"),{kind:"invalid_gzip"}); };
    const response = await p.claim("browser",true);
    clearInterval(p.timer);
    assert.equal(response.source_failure.diagnostic,"source_malformed");
    await p.tick();
    assert.equal(p.active,null);
    assert.equal(p.targets.config.paused,false);
    await s.close();
    reopened = await open(active,"peer");
    reopened.levelPolicy.apply({action:"configure",members:reopened.freshMembers,
      group_id:"flight-"+reopened.fresh.release,membership_revision,peer_revision:"p"});
    reopened.levelPolicy.apply({action:"activate"});
    const sync = new MeshFileSync({inventory_store:reopened,read_tile:()=>tile});
    next = new Production(sync,{getLevel:reopened.flight.getLevel,localDelay:60000});
    const [row] = next.failures.list().rows;
    assert.equal(row.source_code,"000000000");
    assert.equal(row.client,"browser");
    assert.equal(await next.claim("other",true),null);
    assert.equal(next.targets.config.paused,false);
    assert.equal(next.failures.change({action:"retry-all"}).count,1);
    clearInterval(next.timer);
    const task = await next.claim("other",true);
    assert.equal(task.metadata.short_code,row.code);
    const built = await build_browser_mesh(JSON.parse(next.check(task.token,"other").json),task.metadata);
    await next.submit(task.token,"other",Buffer.from(built.compressed));
    await next.tick();
    assert.equal(next.failures.list().total,0);
    assert.equal(reopened.inventory.summary().ready,1);
  } finally {
    clearInterval(next?.timer);
    if (reopened) await reopened.close();
    for (const host of [owner,replica]) {
      clearInterval(host.p.timer);
      if (host.s.journal.db.isOpen) await host.s.close();
    }
  }
});

import { spatial_blocks } from "../terrain/MeshTargets.js";
import { publish_group } from "../terrain/Publication.js";
import { create_window_reader_v3 } from "@fracto/sdk/terrain/Window.js";
import {
  cached_sources,
  window_source_json,
} from "@fracto/sdk/terrain/WindowWork.js";

function gridCode(x, y) {
  let code = "";
  for (let i = 8; i >= 0; i--) code += ((x >> i) & 1) + 2 * ((y >> i) & 1);
  return code;
}
function splitColumns(codes) {
  return {
    columns: codes.map((short_code) => {
      const { left, bottom } = tone_layout_v3(short_code).bounds;
      return { left, tiles: [{ short_code, bottom }] };
    }),
  };
}

test("25x25 blocks snake through six-wide strips and skip sparse gaps and duplicates", () => {
  const codes = Array.from({ length: 625 }, (_, i) =>
    gridCode(i % 25, Math.floor(i / 25)),
  );
  const data = splitColumns([
    ...codes.reverse(),
    gridCode(0, 0),
    gridCode(25, 12),
    gridCode(10, 25),
  ]);
  const blocks = [
    ...spatial_blocks(
      9,
      data,
      { bounds: { left: -2, right: 2, bottom: 0, top: 2 } },
      (code) => code !== gridCode(25, 12),
    ),
  ].filter(Boolean);
  assert.deepEqual(
    blocks.map((b) => b.length),
    [625, 1],
  );
  const actual = blocks[0].map((t) => t.short_code);
  assert.deepEqual(new Set(actual), new Set(codes));
  assert.deepEqual(
    actual.slice(0, 12),
    [0, 1, 2, 3, 4, 5, 5, 4, 3, 2, 1, 0].map((x, i) =>
      gridCode(x, Number(i >= 6)),
    ),
  );
  assert.equal(actual[150], gridCode(6, 24));
  assert.equal(blocks[1][0].short_code, gridCode(10, 25));
});

test("worker verifies five new inputs on a step, preserves mesh bytes and rejects missing or stale samples", async () => {
  const cache = new Map();
  const tile = Array.from({ length: 256 }, () => Array(256).fill([0, 5]));
  const read = create_window_reader_v3({
    source_generation: "test",
    has: () => true,
    retain_json: true,
    read_tile: () => tile,
  });
  const first = await read(gridCode(10, 10)),
    next = await read(gridCode(11, 10));
  await build_browser_mesh(
    JSON.parse(window_source_json(first)),
    first.metadata,
    { workCache: cache },
  );
  assert.equal(cache.size, 25);
  for (let i = 0; i < 50; i++) cache.set("unused" + i, {});

  const m = next.metadata;
  const matches = cached_sources(m, cache);
  assert.equal(matches.size, 20);
  assert.equal(
    cached_sources({ ...m, source_generation: "other" }, cache).size,
    0,
  );
  assert.equal(cached_sources({ ...m, namespace: "other" }, cache).size, 0);
  const partial = JSON.parse(window_source_json(next, matches));
  assert.equal(Object.keys(partial.tiles).length, 5);
  assert.ok(!partial.tiles[m.short_code]);
  await assert.rejects(
    build_browser_mesh(partial, m, { workCache: new Map() }),
  );
  const stale = new Map(cache);
  stale.set(m.short_code, {
    ...cache.get(m.short_code),
    source_sha256: "a".repeat(64),
  });
  await assert.rejects(build_browser_mesh(partial, m, { workCache: stale }));
  const delta = await build_browser_mesh(partial, m, {
    workCache: cache,
    preview: true,
  });
  assert.equal(cache.size, 64);
  assert.ok(cache.has(m.short_code));
  const full = await build_browser_mesh(
    JSON.parse(window_source_json(next)),
    m,
  );
  assert.deepEqual(delta.compressed, full.compressed);
  assert.ok(delta.geometry.tones.length);
  Object.values(partial.tiles)[0][0][0] = [0, 9];
  await assert.rejects(
    build_browser_mesh(partial, m, { workCache: cache }),
    /mismatch/,
  );
});

test("catch-up pace follows recent production and expires after idle", () => {
  let now = 0;
  const metrics = new ProductionMetrics(() => now);
  const browser = metrics.stream(10, "browser");
  const local = metrics.stream(10, "local");
  const replica = metrics.stream(10, "replica");
  for (let i = 0; i < 30; i++) {
    now += 1000;
    (i % 2 ? browser : local).count("created");
  }
  replica.record("commit_wait_ms", 5000);
  assert.equal(metrics.catchupInterval(16), 0);
  browser.record("commit_wait_ms", 100);
  assert.equal(metrics.catchupInterval(16), 0);
  local.record("commit_wait_ms", 1500);
  const medium = metrics.catchupInterval(16);
  assert.ok(medium > 0);
  browser.record("commit_wait_ms", 5000);
  assert.ok(metrics.catchupInterval(16) > medium);
  assert.ok(metrics.catchupInterval(16) < 16000);
  now += 16000;
  assert.equal(metrics.catchupInterval(16), 0);
});

test("operator browsers join mid-batch and share leased tiles in arrival order", async (t) => {
  const { owner, replica: { p, s, policy }, membership_revision } = await paired(t, 2);
  try {
    const run = s.fresh.run;
    await operatorPage(p, { run, level: 0 });
    s.flight.getLevel = () =>
      splitColumns(Array.from({ length: 12 }, (_, x) => gridCode(x, 0)));
    await operatorPage(p, { run, level: 9, local: true });
    policy.apply({
      action: "operator-save",
      request_id: "dynamic-nine",
      levels: [9],
      expected_revision: policy.state.revision,
      membership_revision,
    });
    p.localDelay = 60000;
    const take = (user) => p.waitForClaim(user, true, { pipeline: true, waitMs: 5000 });
    const first = await take("a");
    clearInterval(p.timer);
    const second = await take("b");
    const third = await take("c");
    assert.ok(third.token);
    assert.equal(p.overview().workers.active, 3);
    assert.equal(p.overview().workers.capacity, null);
    assert.equal(p.overview().rollout.browserLimit, null);
    const rest = await Promise.all(["d", "e", "f", "g", "h"].map(take));
    assert.equal(new Set([first, second, third, ...rest].map(
      (task) => task.metadata.short_code,
    )).size, 8);
    const ninth = take("i");
    const cancelled = new AbortController();
    const leave = p.waitForClaim("j", true, { pipeline: true, signal: cancelled.signal });
    const tenth = take("k");
    cancelled.abort();
    assert.equal(await leave, null);
    assert.equal(p.overview().workers.waiting, 2);
    p.release(first.token, "a");
    const next = await ninth;
    assert.ok(next.token);
    assert.equal(p.overview().workers.waiting, 1);
    p.release(second.token, "b");
    assert.ok((await tenth).token);
    assert.equal(p.leases.size, 8);
    await p.drainBrowsers();
    assert.equal(p.leases.size, 0);
    assert.equal(p.overview().workers.capacity, 0);
    assert.equal(await p.claim("a", true), null);
  } finally {
    await owner.s.close();
    await s.close();
  }
});

test("operator pipeline sticks to a block, shares abandoned work and groups real SQLite publications", async (t) => {
  const {
    owner,
    replica: { p, s, policy },
    membership_revision,
  } = await paired(t);
  try {
    const run = s.fresh.run;
    await operatorPage(p, { run, level: 0 });
    s.flight.getLevel = () =>
      splitColumns([0, 1, 2, 25, 26].map((x) => gridCode(x, 0)));
    await operatorPage(p, { run, level: 9, local: true });
    policy.apply({
      action: "operator-save",
      request_id: "fast-nine",
      levels: [9],
      expected_revision: policy.state.revision,
      membership_revision,
    });
    p.localDelay = 60000;
    const claim = (user) => p.claim(user, true, false, true);
    const a = await claim("a");
    clearInterval(p.timer);
    const b = await claim("b");
    assert.ok(a.pipeline);
    assert.equal(a.metadata.short_code, gridCode(0, 0));
    assert.equal(b.metadata.short_code, gridCode(25, 0));
    assert.equal(await claim("a"), null);
    p.release(b.token, "b");
    const c = await claim("c");
    assert.equal(c.metadata.short_code, b.metadata.short_code);
    const build = async (task, user) =>
      Buffer.from(
        (
          await build_browser_mesh(
            JSON.parse(window_source_json(p.check(task.token, user).window)),
            task.metadata,
          )
        ).compressed,
      );
    const [one, two] = await Promise.all([build(a, "a"), build(c, "c")]);
    const batches = [];
    const append = s.journal.append_many.bind(s.journal);
    s.journal.append_many = (events) => {
      batches.push(events.length);
      return append(events);
    };
    let unlock;
    const gate = new Promise((resolve) => {
      unlock = resolve;
    });
    const destinations = await Promise.all(
      [a, c].map((task) => p.sync.filename(task.metadata.short_code, true)),
    );
    const readFile = fs.readFile;
    const reads = t.mock.method(fs, "readFile", async (filename, ...args) => {
      if (destinations.includes(filename))
        throw Error("unexpected producer readback");
      return readFile(filename, ...args);
    });
    s.enqueue(() => gate);
    const results = Promise.all([
      p.submit(a.token, "a", one, "15,23,7,105"),
      p.submit(c.token, "c", two, "bad,0,1,2"),
    ]);
    try {
      const next = await claim("a");
      assert.equal(next.metadata.short_code, gridCode(1, 0));
      assert.equal(await claim("a"), null);
      const other = await claim("d");
      assert.equal(other.metadata.short_code, gridCode(2, 0));
      for (let i = 0; i < 500 && p.publications?.actions.length !== 2; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(p.publications?.actions.length, 2);
      assert.equal(s.staging.size, 2);
      assert.equal(s.journal.pending.size, 0);
      for (const name of destinations) {
        await assert.rejects(fs.stat(name), { code: "ENOENT" });
        const files = await fs.readdir(path.dirname(name));
        assert.ok(
          files.some(
            (f) =>
              f.startsWith(path.basename(name) + ".") && f.endsWith(".tmp"),
          ),
        );
      }
    } finally {
      unlock();
    }
    assert.equal((await results).length, 2);
    reads.mock.restore();
    assert.equal(s.staging.size, 0);
    const { timings } = p.metrics
      .snapshot()
      .streams.find((r) => r.worker === "browser");
    for (const name of [
      "stage_ms",
      "publication_ms",
      "capacity_ms",
      "intent_ms",
      "commit_wait_ms",
      "publish_ms",
      "observation_ms",
      "commit_ms",
    ])
      assert.equal(timings[name].n, 2, name);
    for (const [name, value] of Object.entries({
      browser_source_ms: 15,
      browser_build_ms: 23,
      browser_previous_wait_ms: 7,
      browser_result_ack_ms: 105,
    })) {
      assert.equal(timings[name].n, 1);
      assert.equal(timings[name].median, value);
    }
    assert.deepEqual(batches, [2, 4]);
    assert.equal(s.inventory.summary().ready, 2);
    assert.equal(s.journal.pending.size, 0);
    assert.equal(p.active.created, 2);
  } finally {
    await owner.s.close();
    await s.close();
  }
});

test("staged files are discarded on cancellation and never overwrite an unexpected destination", async (t) => {
  const { owner, replica, membership_revision } = await paired(t);
  const { p, s, policy } = owner;
  try {
    const run = s.fresh.run;
    await operatorPage(p, { run, level: 0 });
    s.flight.getLevel = () => splitColumns([gridCode(0, 0), gridCode(1, 0)]);
    await operatorPage(p, { run, level: 9, local: true });
    policy.apply({
      action: "operator-save",
      request_id: "staged-nine",
      levels: [9],
      expected_revision: policy.state.revision,
      membership_revision,
    });
    p.localDelay = 60000;
    const submit = async (cancel) => {
      const task = await p.claim("tab", true);
      clearInterval(p.timer);
      const bytes = Buffer.from(
        (
          await build_browser_mesh(
            JSON.parse(p.check(task.token, "tab").json),
            task.metadata,
          )
        ).compressed,
      );
      const filename = await p.sync.filename(task.metadata.short_code, true);
      const queue = p.queuePublication.bind(p);
      const mock = t.mock.method(p, "queuePublication", async (...args) => {
        assert.equal(s.staging.size, 1);
        if (cancel) await p.cancel(p.active.id);
        else await fs.writeFile(filename, "unexpected");
        return queue(...args);
      });
      await assert.rejects(
        p.submit(task.token, "tab", bytes),
        cancel ? /inactive attempt/ : /unindexed mesh exists/,
      );
      mock.mock.restore();
      assert.equal(s.staging.size, 0);
      assert.equal(s.inventory.summary().ready, 0);
      assert.equal(s.journal.pending.size, 0);
      assert.ok(
        !(await fs.readdir(path.dirname(filename))).some((f) =>
          f.endsWith(".tmp"),
        ),
      );
      if (cancel) await assert.rejects(fs.stat(filename), { code: "ENOENT" });
      else {
        assert.equal(await fs.readFile(filename, "utf8"), "unexpected");
        await fs.unlink(filename);
      }
    };
    await submit(false);
    await submit(true);
  } finally {
    await replica.s.close();
    await s.close();
  }
});

test("a writer failing before intent or rename cannot strand another publication", async () => {
  const batches = [];
  const results = await publish_group(
    { append_many: async (events) => batches.push(events) },
    [
      async () => {
        throw Error("preflight");
      },
      async (write) => {
        await write([1]);
        throw Error("rename");
      },
      async (write) => {
        await write([2]);
        await write([3, 4]);
        return "done";
      },
    ],
  );
  assert.deepEqual(batches, [
    [1, 2],
    [3, 4],
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["rejected", "rejected", "fulfilled"],
  );
  const failed = await publish_group(
    {
      append_many: async () => {
        throw Error("disk");
      },
    },
    [1, 2].map((i) => async (write) => write([i])),
  );
  assert.ok(failed.every((r) => r.reason.message === "disk"));
});

async function prepareDelivery(t, codes, blocks = false) {
  const { owner, replica, membership_revision } = await paired(t);
  const { s, p, rep, policy, peer } = owner;
  const run = s.fresh.run;
  t.after(() => clearInterval(p.timer));
  assert.equal(rep.queue.settings.get(peer).batch, 8);
  assert.throws(() => rep.queue.settings.tune({batch:32,parallel:4,revision:"flight"}), /mesh_settings_managed/);
  for (const host of [owner, replica]) {
    await operatorPage(host.p, { run, level: 0 });
    host.s.flight.getLevel = () => splitColumns(codes);
    await operatorPage(host.p, { run, level: 9, local: true });
  }
  const {
    operation: { operation },
  } = policy.apply({
    action: "begin",
    levels: [9],
    expected_revision: policy.state.revision,
    request_id: "grant-batches",
    membership_revision,
  });
  for (const member of [policy, replica.policy]) {
    member.apply({ action: "reserve", operation });
    policy.apply({ action: "grant", id: operation.id, member: member.id });
  }
  policy.apply({ action: "commit", id: operation.id });
  for (const member of [policy, replica.policy])
    member.apply({ action: "decision", operation, phase: "committed" });
  assert.equal(rep.queue.settings.get(peer).batch, 32);
  assert.equal(rep.queue.settings.get(peer).parallel, 4);
  p.localDelay = 60000;
  if(blocks)return {owner,replica};
  for (const code of codes) {
    // The fixture disables the timer. Finish a full production job before
    // claiming the next one to build a larger replication backlog.
    if (p.active && p.active.processed === p.active.total) await p.tick();
    const task = await p.claim("browser", true);
    clearInterval(p.timer);
    assert.ok(task?.token, code);
    const built = await build_browser_mesh(
      JSON.parse(p.check(task.token, "browser").json),
      task.metadata,
    );
    await p.submit(task.token, "browser", Buffer.from(built.compressed));
  }
  return { owner, replica };
}

async function deliveryFixture(t, spacing = 1) {
  // Cleanup callbacks run in registration order on Windows.
  let pair;
  t.after(async () => {
    if (pair) for (const host of Object.values(pair)) await host.s.close();
  });
  pair = await prepareDelivery(
    t,
    Array.from({ length: 8 }, (_, i) => gridCode(i * spacing, 0)),
  );
  const { owner, replica } = pair;
  const batch = owner.rep.claim({ peer: owner.peer });
  const { files } = await owner.rep.read({ ...batch, peer: owner.peer });
  return { replica, batch, files };
}

test("v3 operator leases two disjoint 16-mesh batches and acknowledges them out of order", async (t) => {
  const codes = Array.from({ length: 32 }, (_, x) => gridCode(x * 4, 0));
  const { owner, replica } = await prepareDelivery(t, codes);
  const { p, rep, peer } = owner;
  try {
    rep.queue.settings.tune({batch:16,parallel:2,revision:"flight"});
    const lane = p.metrics.stream(9, "browser");
    for (let i = 0; i < 10; i++) lane.record("commit_wait_ms", 2000);
    assert.ok(p.active);
    const first = rep.claim({ peer }),
      second = rep.claim({ peer });
    assert.ok(first.pace_ms > 0 && first.pace_ms <= 10000);
    assert.equal(second.pace_ms, undefined);
    assert.equal(first.more, true);
    assert.ok(!second.more);
    assert.equal(first.records.length, 16);
    assert.equal(second.records.length, 16);
    assert.notEqual(first.lease, second.lease);
    assert.deepEqual(
      new Set([...first.records, ...second.records].map((r) => r.short_code)),
      new Set(codes),
    );
    assert.equal(rep.claim({ peer }).records.length, 0);
    assert.equal(rep.queue.settings.status(peer).stats.active, 32);
    const oversized = Array(65).fill(first.records[0]);
    await assert.rejects(
      rep.read({ ...first, peer, records: oversized }),
      /mesh_transfer_limit/,
    );
    await assert.rejects(
      rep.read({
        ...first,
        peer,
        records: first.records.map((r) => ({ ...r, bytes: 1200000 })),
      }),
      /mesh_transfer_limit/,
    );
    for (const batch of [second, first]) {
      const { identity, records, lease } = batch;
      const offer = await replica.rep.receive({ identity, records }, false);
      assert.ok(offer.results.every((r) => r.status === "missing"));
      const { files } = await rep.read({ peer, lease, records });
      const results = [];
      for (let i = 0; i < files.length; i += 8) {
        const answer = await replica.rep.receive(
          { identity, files: files.slice(i, i + 8) },
          true,
        );
        results.push(...answer.results);
      }
      assert.ok(results.every((r) => r.status === "stored"));
      assert.equal(rep.queue.finish({ peer, lease, results }).count, 16);
      assert.equal(rep.queue.finish({ peer, lease, results }).count, 0);
    }
    assert.equal(rep.queue.settings.status(peer).stats.pending, 0);
    assert.equal(replica.s.inventory.summary().ready, 32);
    assert.equal(
      replica.rep.queue.settings.status(replica.peer).stats.pending,
      0,
    );
  } finally {
    clearInterval(p.timer);
    await owner.s.close();
    await replica.s.close();
  }
});

test("live v3 tuning persists independently and leaves a full binary lease valid after a reduction", async (t) => {
  const { ReplicationSettings } =
    await import("../terrain/ReplicationSettings.js");
  const { encodeReplica, decodeReplica } =
    await import("@fracto/sdk/terrain/ReplicaFrames.js");
  const { owner, replica } = await prepareDelivery(
    t,
    Array.from({ length: 64 }, (_, i) => gridCode(i * 4, 0)),
  );
  const { rep, peer } = owner;
  try {
    const settings = rep.queue.settings;
    assert.deepEqual(settings.status(peer).limits, { batch: 64, parallel: 8 });
    const valid = { batch: 64, parallel: 8, revision: "flight" };
    for (const patch of [
      { batch: 0 },
      { batch: 65 },
      { parallel: 9 },
      { parallel: 1.2 },
      { parallel: 0 },
      { batch: "32" },
      { peer },
      { direction: "receive" },
      { enabled: false },
    ])
      assert.throws(
        () => settings.tune({ ...valid, ...patch }),
        /invalid_mesh_request/,
      );
    const saved = settings.tune(valid);
    assert.throws(() => settings.tune(valid), /mesh_settings_changed/);
    assert.equal(replica.rep.queue.settings.get(replica.peer).parallel, 4);
    assert.deepEqual(new ReplicationSettings(rep.queue).get(peer), saved);
    const batch = rep.claim({ peer });
    assert.equal(batch.records.length, 64);
    assert.equal(batch.lanes, 8);
    settings.tune({ batch: 1, parallel: 1, revision: saved.revision });
    assert.equal(settings.get(peer).batch, 1);
    const offer = await replica.rep.receive(batch, false);
    assert.equal(offer.receiveLimit, 32);
    const files = decodeReplica(
      encodeReplica(await rep.read({ ...batch, peer, binary: true })),
    ).files;
    const results = [];
    for (let i = 0; i < files.length; i += offer.receiveLimit) {
      const packet = decodeReplica(
        encodeReplica({
          identity: batch.identity,
          files: files.slice(i, i + offer.receiveLimit),
        }),
      );
      results.push(...(await replica.rep.receive(packet, true)).results);
    }
    assert.ok(results.every((r) => r.status === "stored"));
    assert.equal(
      rep.queue.finish({ peer, lease: batch.lease, results }).count,
      64,
    );
    assert.equal(settings.status(peer).stats.pending, 0);
    assert.equal(
      replica.rep.queue.settings.status(replica.peer).stats.pending,
      0,
    );
  } finally {
    clearInterval(owner.p.timer);
    await owner.s.close();
    await replica.s.close();
  }
});

// The receiver as it was before ADR-0038: decode every mesh, read its sources.
function distrustPeer(t) {
  process.env.FRACTO_MESH_TRUST_PEER = "false";
  t.after(() => delete process.env.FRACTO_MESH_TRUST_PEER);
}

test("a mesh from the trusted peer is stored on its checksum and window, without reading a tile", async (t) => {
  const { replica, batch, files } = await deliveryFixture(t);
  const { s, rep, p } = replica;
  rep.sync.read_tile = async () => {
    throw Error("unexpected source read");
  };
  const deliver = (files) =>
    rep.receive({ identity: batch.identity, files }, true);
  const damaged = Buffer.from(files[0].data, "base64");
  damaged[damaged.length >> 1] ^= 1;
  await assert.rejects(
    deliver([{ ...files[0], data: damaged.toString("base64") }]),
    /mesh_checksum_mismatch/,
  );
  const { results } = await deliver(files);
  assert.ok(results.every((r) => r.status === "stored"));
  for (const { record: r } of files) {
    assert.ok(s.is_validated(r.short_code, r.sha256));
    assert.match(s.window_index.digest(r.short_code), /^[a-f0-9]{64}$/);
    assert.equal(
      (await rep.sync.read_bytes(await rep.sync.filename(r.short_code))).length,
      r.bytes,
    );
  }
  const lane = p.metrics
    .snapshot()
    .streams.find((s) => s.worker === "replica");
  assert.equal(lane.received, 8);
});

test("a fingerprint that differs from the one recorded here is refused, also from the trusted peer", async (t) => {
  const { replica, batch, files } = await deliveryFixture(t, 4);
  const { s, rep } = replica;
  const [first, second] = files.map((f) => f.record.short_code);
  await s.window_index.bulk(first, "e".repeat(64));
  const { results } = await rep.receive(
    { identity: batch.identity, files: files.slice(0, 2) },
    true,
  );
  assert.deepEqual(results.map((r) => r.status), ["retry", "stored"]);
  assert.equal(s.inventory.has(first), false);
  assert.equal(s.window_index.digest(first), "e".repeat(64));
  assert.ok(s.inventory.has(second));
});

test("flight receiver groups fresh publications, learns only missing sources and reports stage timings", async (t) => {
  distrustPeer(t);
  const { replica, batch, files } = await deliveryFixture(t);
  const { s, rep, p } = replica;
  const { sync } = rep;
  const calls = [];
  const read = sync.read_tile;
  sync.read_tile = async (code) => {
    calls.push(code);
    return read(code);
  };
  const deliver = (files) =>
    rep.receive({ identity: batch.identity, files }, true);
  const append = s.journal.append_many.bind(s.journal);
  const commits = [];
  s.journal.append_many = async (events) => {
    commits.push(events.map((e) => e.type));
    return append(events);
  };
  const targets = new Set();
  const original = sync.publish_file;
  let parallel = 0,
    peak = 0,
    stamped = 0;
  sync.publish_file = async (...args) => {
    targets.add(args[0]);
    peak = Math.max(peak, ++parallel);
    try {
      const stat = await original(...args);
      if (stat?.ino) stamped++;
      return stat;
    } finally {
      parallel--;
    }
  };
  const oldRead = sync.read_bytes;
  sync.read_bytes = async () => {
    throw Error("fresh delivery should not read back files");
  };
  const sizes = [];
  const capacity = sync.capacity;
  sync.capacity = (root, bytes) => {
    sizes.push(bytes);
    return capacity(root, bytes);
  };
  const readFile = fs.readFile;
  const disk = t.mock.method(fs, "readFile", async (filename, ...args) => {
    if (targets.has(filename)) throw Error("unexpected inventory readback");
    return readFile(filename, ...args);
  });
  const result = await deliver(files);
  disk.mock.restore();
  assert.deepEqual(
    result.results.map((r) => r.status),
    Array(8).fill("stored"),
  );
  sync.read_bytes = oldRead;
  assert.equal(peak, 8);
  assert.equal(stamped, 8);
  assert.deepEqual(sizes, [files.reduce((n, f) => n + f.record.bytes, 0)]);
  assert.deepEqual(
    commits.map((c) => c.length),
    [8, 16],
  );
  assert.ok(commits[0].every((k) => k === "begin"));
  assert.equal(commits[1].filter((k) => k === "validated").length, 8);
  assert.equal(s.replicaCodes, undefined);
  assert.equal(rep.queue.settings.status(replica.peer).stats.pending, 0);
  assert.equal(new Set(calls).size, 8);
  assert.equal(calls.length, 8);
  const metrics = p.metrics
    .snapshot()
    .streams.find((s) => s.worker === "replica");
  assert.equal(metrics.received, 8);
  assert.equal(metrics.created, 0);
  for (const key of [
    "validation_ms",
    "queue_ms",
    "preconditions_ms",
    "capacity_ms",
    "intent_ms",
    "receipt_ms",
    "publication_ms",
    "total_ms",
  ])
    assert.equal(metrics.timings[key].n, 1, key);
  assert.equal(metrics.timings.publish_ms.n, 8);
  assert.equal(metrics.timings.observation_ms.n, 8);
  const code = files[0].record.short_code;
  await fs.unlink(await sync.filename(code));
  // An already pinned window can be restored while the tile source is offline.
  sync.read_tile = async () => {
    throw Error("unexpected source read");
  };
  assert.equal((await deliver([files[0]])).results[0].status, "stored");
  assert.ok(
    (await deliver(files)).results.every((r) => r.status === "duplicate"),
  );
  assert.equal(rep.queue.settings.status(replica.peer).stats.pending, 0);
  assert.ok(s.is_validated(code));
});

test("flight receiver isolates bad members, interrupted writes and conflicting replacements", async (t) => {
  distrustPeer(t);
  const { replica, batch, files } = await deliveryFixture(t, 4);
  const { s, rep } = replica,
    { sync } = rep;
  const deliver = (files) =>
    rep.receive({ identity: batch.identity, files }, true);
  const codes = files.map((f) => f.record.short_code);
  const wrong = {
    ...files[0],
    validation: { ...files[0].validation, namespace: "wrong" },
  };
  await assert.rejects(deliver([wrong]), /invalid_mesh_file/);
  await assert.rejects(
    deliver([{ ...files[0], validation: undefined }]),
    /invalid_mesh_file/,
  );
  await assert.rejects(
    rep.receive({ identity: { ...batch.identity, flight: {} }, files }, true),
    /mesh_flight_mismatch/,
  );
  const bad = Buffer.from(files[1].data, "base64");
  bad[0] ^= 1;
  await assert.rejects(
    deliver([{ ...files[1], data: bad.toString("base64") }]),
    /mesh_checksum_mismatch/,
  );
  const forged = { ...files[1], data: bad.toString("base64") };
  const { createHash } = await import("node:crypto");
  const sha256 = createHash("sha256").update(bad).digest("hex");
  forged.record = { ...forged.record, sha256 };
  forged.validation = { ...forged.validation, sha256 };
  await assert.rejects(deliver([forged]), /invalid_mesh_file/);
  const read = sync.read_tile;
  sync.read_tile = async (c) => (c === codes[2] ? null : read(c));
  const original = sync.publish_file;
  const names = await Promise.all(codes.map((c) => sync.filename(c, true)));
  sync.publish_file = async (...args) => {
    if (args[0] === names[3]) throw Error("failed before rename");
    const stat = await original(...args);
    if (args[0] === names[4]) throw Error("lost after rename");
    if (args[0] === names[5]) await fs.writeFile(args[0], "conflict");
    return stat;
  };
  const { results } = await deliver([wrong, forged, ...files.slice(2)]);
  assert.deepEqual(
    results.map((r) => r.status),
    [...Array(6).fill("retry"), "stored", "stored"],
  );
  assert.equal(s.journal.pending.size, 0);
  assert.equal(s.replicaCodes, undefined);
  for (const c of codes.slice(0, 6)) assert.equal(s.is_validated(c), false);
  sync.read_tile = read;
  sync.publish_file = original;
  const retry = await deliver(files);
  assert.deepEqual(
    retry.results.map((r) => r.status),
    [
      "stored",
      "stored",
      "stored",
      "stored",
      "duplicate",
      "conflict",
      "duplicate",
      "duplicate",
    ],
  );
  assert.equal(await fs.readFile(names[5], "utf8"), "conflict");
  assert.equal(rep.queue.settings.status(replica.peer).stats.pending, 0);
});

test("receiver leaves a recoverable intent if a group loses its receipt transaction", async (t) => {
  const { replica, batch, files } = await deliveryFixture(t);
  const { s, rep } = replica;
  const deliver = () => rep.receive({ identity: batch.identity, files }, true);
  const append = s.journal.append_many.bind(s.journal);
  s.journal.append_many = async (events) => {
    if (events.some((e) => e.type === "validated"))
      throw Error("commit interrupted");
    return append(events);
  };
  assert.ok((await deliver()).results.every((r) => r.status === "retry"));
  assert.equal(s.journal.pending.size, 8);
  assert.equal(s.replicaCodes, undefined);
  s.journal.append_many = append;
  await s.recover_pending();
  assert.equal(s.journal.pending.size, 0);
  assert.ok((await deliver()).results.every((r) => r.status === "duplicate"));
  for (const f of files)
    assert.ok(s.is_validated(f.record.short_code, f.record.sha256));
  assert.equal(rep.queue.settings.status(replica.peer).stats.pending, 0);
});

test("receiver checks local numerical identity and ownership through publication", async (t) => {
  distrustPeer(t);
  const { replica, batch, files } = await deliveryFixture(t, 4);
  const { s, rep } = replica,
    { sync } = rep;
  const deliver = (f) =>
    rep.receive({ identity: batch.identity, files: [f] }, true);
  const code = files[0].record.short_code;
  const read = sync.read_tile;
  sync.read_tile = (c) =>
    c === code
      ? Array.from({ length: 256 }, () => Array(256).fill([0, 300]))
      : read(c);
  assert.equal((await deliver(files[0])).results[0].status, "retry");
  assert.equal(s.inventory.has(code), false);
  assert.equal(s.journal.pending.size, 0);
  sync.read_tile = read;
  const publish = sync.publish_file;
  sync.publish_file = async (...args) => {
    s.sync_owner = "changed";
    try {
      return await publish(...args);
    } finally {
      delete s.sync_owner;
    }
  };
  assert.equal((await deliver(files[1])).results[0].status, "retry");
  assert.equal(s.is_validated(files[1].record.short_code), false);
  assert.equal(s.journal.pending.size, 0);
  sync.publish_file = publish;
  const capacity = sync.capacity;
  sync.capacity = async () => {
    throw Error("low space");
  };
  assert.equal((await deliver(files[1])).results[0].status, "retry");
  assert.equal(s.journal.pending.size, 0);
  sync.capacity = capacity;
  assert.equal((await deliver(files[1])).results[0].status, "stored");
});

import {
  BlockSources,
  frame as groupFrame,
  unframe as readGroup,
  expand as pageMetadata,
} from "@fracto/sdk/terrain/BlockFrames.js";
import expressBlocks from "express";
import { work_routes as blockRoutes } from "../terrain/WorkRoutes.js";

async function square(t, count = 10) {
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn();
  });
  const {
    replica: { p, s, policy },
    membership_revision,
  } = await paired({ after: (fn) => cleanup.push(fn) });
  const run = s.fresh.run;
  await operatorPage(p, { run, level: 0 });
  s.flight.getLevel = () =>
    splitColumns(
      Array.from({ length: count }, (_, x) =>
        gridCode(x % 25, Math.floor(x / 25)),
      ),
    );
  await operatorPage(p, { run, level: 9, local: true });
  policy.apply({
    action: "operator-save",
    request_id: "square-nine",
    levels: [9],
    expected_revision: policy.state.revision,
    membership_revision,
  });
  p.localDelay = 60000;
  return p;
}

test("block route deduplicates sources and publishes accepted siblings after disconnect", async (t) => {
  const p = await square(t),
    s = p.store,
    app = expressBlocks();
  const origin = "http://localhost:3106";
  app.use(
    "/mesh-work",
    blockRoutes(p, new Set(), {
      FRACTO_MESH_LAB_BYPASS: "true",
      FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
      FRACTO_AUTH_MODE: "none",
      FRACTO_AUTH_REQUIRED: "false",
      FRACTO_UI_ORIGIN: origin,
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const send = (action, body, auth = true) =>
    fetch(
      "http://127.0.0.1:" +
        server.address().port +
        "/mesh-work/blocks/v1/" +
        action,
      {
        method: action === "results" ? "PUT" : "POST",
        headers: {
          "content-type":
            action === "results"
              ? "application/octet-stream"
              : "application/json",
          origin,
          "X-Fracto-Mesh-Client": auth
            ? "00000000-0000-4000-8000-000000000007"
            : "bad",
        },
        body: action === "results" ? body : JSON.stringify(body),
      },
    );
  assert.equal((await send("claim", {}, false)).status, 403);
  const offer = await (await send("claim", { request_id: "a" })).json();
  clearInterval(p.timer);
  assert.equal(offer.codes?.length, 10, JSON.stringify(offer));
  assert.deepEqual(
    await (await send("claim", { request_id: "a" })).json(),
    offer,
  );
  assert.equal(p.leases.size, 0);
  const ref = { id: offer.id, generation: offer.generation };
  const response = await send("sources", { ...ref, cursor: 0 });
  assert.equal(response.status, 200);
  const { header, parts } = readGroup(await response.arrayBuffer());
  const rows = pageMetadata(header);
  assert.equal(rows.length, 6);
  assert.equal(parts.length, 8);
  const cache = new Map(),
    results = [],
    data = [];
  for (const m of rows) {
    const codes = new Set(
      [m, ...m.slots].filter(Boolean).map((s) => s.short_code),
    );
    const block = header.sources.flatMap(([code], i) =>
      codes.has(code) && !cache.has(code) ? [[code, parts[i]]] : [],
    );
    const result = await build_browser_mesh({ work_version: 3, block }, m, {
      workCache: cache,
    });
    data.push(result.compressed);
    results.push({
      code: m.short_code,
      window: m.window_sha256,
      sha: result.submitted_sha256,
      timings: "100,50,0",
    });
  }
  const second = readGroup(
    await (
      await send("sources", { ...ref, cursor: 1, cache: header.sources })
    ).arrayBuffer(),
  );
  assert.equal(second.parts.filter((b) => b.length).length, 2);
  assert.equal(second.header.done, true);
  results[2].sha = "0".repeat(64);
  const payload = () => groupFrame({ ...ref, sequence: 0, results }, data);
  let unlock;
  const gate = new Promise((r) => {
    unlock = r;
  });
  s.enqueue(() => gate);
  try {
    const pressure = t.mock.method(p.blocks.publisher, "credits", () => 0);
    const busy = await send("results", payload());
    assert.equal(busy.status, 429);
    assert.equal(busy.headers.get("retry-after"), "1");
    pressure.mock.restore();
    const put = await send("results", payload());
    assert.equal(put.status, 202);
    const ack = await put.json();
    assert.equal(ack.accepted, "110111");
    assert.deepEqual(await (await send("results", payload())).json(), ack);
    results[2].sha = "1".repeat(64);
    assert.equal((await send("results", payload())).status, 409);
    assert.equal(s.inventory.summary().ready, 0);
    const progress = await (
      await send("progress", { ...ref, release: true })
    ).json();
    assert.equal(progress.pending, 5);
  } finally {
    unlock();
  }
  for (let i = 0; i < 500 && p.blocks.status().bytes; i++)
    await new Promise((r) => setTimeout(r, 10));
  const q = await (await send("progress", ref)).json();
  assert.equal(
    q.events.filter((e) => e.status === "ready").length,
    5,
    JSON.stringify(q),
  );
  assert.equal(s.inventory.summary().ready, 5);
  assert.equal(p.active.created, 5);
  assert.equal(s.journal.pending.size, 0);
  assert.equal(p.leases.size, 0);
  const metrics = p.metrics
    .snapshot()
    .streams.find((s) => s.worker === "browser");
  assert.equal(metrics.block_verified, 1);
  assert.equal(metrics.block_accepted, 5);
  for (const k of [
    "block_claim_ms",
    "block_source_ms",
    "block_accept_ms",
    "block_validate_ms",
    "block_ready_ms",
    "block_wait_ms",
    "block_body_ms",
  ])
    assert.ok(metrics.timings[k]?.n, k);
  const rest = await p.blocks.claim("next", { request_id: "b" });
  assert.equal(rest.codes.length, 5);
  assert.ok(rest.codes.includes(rows[2].short_code));
});

test("block lease splitting, local dispatch, expiry and stale generation never overlap", async (t) => {
  const p = await square(t, 12);
  const a = await p.blocks.claim("a", { request_id: "a" });
  clearInterval(p.timer);
  const b = await p.blocks.claim("b", { request_id: "b" });
  assert.equal(b.codes.length, 6);
  const local = await p.claim("local");
  assert.ok(local.token);
  const A = p.blocks.blocks.get(a.id),
    B = p.blocks.blocks.get(b.id);
  assert.equal(
    new Set(
      [...A.todo, ...B.todo]
        .map((r) => r.code)
        .concat(local.metadata.short_code),
    ).size,
    12,
  );
  assert.throws(() => p.blocks.progress("a", { id: a.id, generation: "bad" }));
  assert.throws(() => p.blocks.progress("b", a));
  const page = readGroup(await p.blocks.sources("a", { ...a, cursor: 0 }));
  assert.ok(page.header.centres.every((m) => !b.codes.includes(m.short_code)));
  A.until = 0;
  B.until = 0;
  p.blocks.sweep();
  assert.equal(p.leases.size, 1);
  assert.throws(() => p.blocks.get(a.id, "a", a.generation));
  const c = await p.blocks.claim("c", { request_id: "c" });
  assert.equal(c.codes.length, 11);
});

async function blockPayload(p, offer, user = "tab") {
  const { header, parts } = readGroup(
    await p.blocks.sources(user, { ...offer, cursor: 0 }),
  );
  const data = [],
    results = [],
    cache = new Map();
  for (const m of pageMetadata(header)) {
    const codes = new Set(
      [m, ...m.slots].filter(Boolean).map((s) => s.short_code),
    );
    const block = header.sources.flatMap(([code], i) =>
      codes.has(code) && !cache.has(code) ? [[code, parts[i]]] : [],
    );
    const built = await build_browser_mesh({ block, work_version: 3 }, m, {
      workCache: cache,
    });
    results.push({
      code: m.short_code,
      window: m.window_sha256,
      sha: built.submitted_sha256,
    });
    data.push(built.compressed);
  }
  return {
    data,
    results,
    wire: () =>
      Buffer.from(
        groupFrame(
          { id: offer.id, generation: offer.generation, sequence: 0, results },
          data,
        ),
      ),
  };
}

async function drainBlocks(p) {
  for (let i = 0; i < 600 && p.blocks.status().bytes; i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(p.blocks.status().bytes, 0);
}

test("block publication preserves independent v3 files and replicates the fast path after an offline interval", async (t) => {
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn();
  });
  const codes = Array.from({ length: 5 }, (_, i) => gridCode(i, 0));
  const { owner, replica } = await prepareDelivery(
    { after: (fn) => cleanup.push(fn) },
    codes,
    true,
  );
  const { p, rep, peer } = owner;
  const offer = await p.blocks.claim("tab", { request_id: "rep" });
  clearInterval(p.timer);
  const result = await blockPayload(p, offer);
  const ack = p.blocks.results("tab", result.wire());
  assert.equal(ack.accepted, "11111");
  await drainBlocks(p);
  assert.equal(p.active.created, 5);
  assert.equal(p.blocks.progress("tab", offer).events.length, 5);
  const batch = rep.claim({ peer });
  assert.equal(batch.records.length, 5);
  const { files } = await rep.read({ ...batch, peer });
  const { results } = await replica.rep.receive(
    { identity: batch.identity, files },
    true,
  );
  assert.ok(
    results.every((r) => r.status === "stored"),
    JSON.stringify(results),
  );
  rep.queue.finish({ peer, lease: batch.lease, results });
  for (const record of batch.records)
    assert.ok(replica.s.is_validated(record.short_code, record.sha256));
});

test("block preparation journals a source gap before stopping just its tab", async (t) => {
  const p = await square(t, 12),
    bad = gridCode(0, 0);
  const read = p.sync.read_tile;
  p.sync.read_tile = (c) => (c === bad ? null : read(c));
  const offer = await p.blocks.claim("tab", { request_id: "gap" });
  clearInterval(p.timer);
  const { header } = readGroup(
    await p.blocks.sources("tab", { ...offer, cursor: 0 }),
  );
  assert.equal(header.gap.source_code, bad);
  assert.equal(
    p.db
      .prepare("SELECT block FROM mesh_source_blocks WHERE code=?")
      .get(header.gap.code).block,
    offer.id,
  );
  assert.ok(p.failures.knownSource(bad));
  const b = await p.blocks.claim("other", { request_id: "continues" });
  assert.ok(b.codes.length);
  const more = readGroup(await p.blocks.sources("other", { ...b, cursor: 0 }));
  assert.ok(more.header.centres.length);
  assert.equal(more.header.gap, undefined);
});

test("block lost before publication reopens pending, durable siblings survive the restart", async (t) => {
  const p = await square(t, 8);
  const offer = await p.blocks.claim("tab", { request_id: "old" });
  clearInterval(p.timer);
  const { wire } = await blockPayload(p, offer);
  const pump = p.blocks.publisher.pump;
  p.blocks.publisher.pump = () => {};
  p.blocks.results("tab", wire());
  assert.equal(p.active.processed, 0);
  // Simulate process loss before any file has reached the journal.
  const restarted = new Production(p.sync, {
    getLevel: p.store.flight.getLevel,
    localDelay: 60000,
  });
  clearInterval(restarted.timer);
  clearInterval(restarted.repairs.timer);
  t.after(() => clearInterval(restarted.timer));
  const next = await restarted.blocks.claim("new", { request_id: "again" });
  assert.deepEqual(next.codes, offer.codes);
  assert.throws(
    () => restarted.blocks.results("tab", wire()),
    /inactive block/,
  );
  p.blocks.publisher.pump = pump;
  p.active = null;
  p.leases.clear();
  p.blocks.publisher.pump();
  await drainBlocks(p);
  restarted.blocks.release(restarted.blocks.blocks.get(next.id));
});

test("block strict mode accepts out-of-order groups before either commits", async (t) => {
  const p = await square(t, 3);
  const offer = await p.blocks.claim("tab", {
    request_id: "strict",
    strict: true,
  });
  clearInterval(p.timer);
  const { data, results } = await blockPayload(p, offer);
  const send = (sequence, start, end) =>
    p.blocks.results(
      "tab",
      Buffer.from(
        groupFrame(
          {
            id: offer.id,
            generation: offer.generation,
            sequence,
            results: results.slice(start, end),
          },
          data.slice(start, end),
        ),
      ),
    );
  assert.equal(send(1, 1, 3).accepted, "11");
  assert.equal(send(0, 0, 1).accepted, "1");
  assert.equal(p.blocks.progress("tab", offer).pending, 3);
  assert.equal(p.active.created, 0);
  await drainBlocks(p);
  assert.equal(p.active.created, 3);
  const metrics = p.metrics
    .snapshot()
    .streams.find((s) => s.worker === "browser");
  assert.equal(metrics.block_verified, 3);
  assert.equal(metrics.block_groups, 2);
  assert.equal(metrics.block_submitted, 3);
  assert.ok(
    metrics.block_result_bytes >= data.reduce((n, b) => n + b.byteLength, 0),
  );
  assert.ok(metrics.timings.block_completion_ms.n);
});

test("block mismatched reference quarantines this client and logs the exact cohort", async (t) => {
  const p = await square(t, 3);
  const offer = await p.blocks.claim("tab", { request_id: "wrong" });
  clearInterval(p.timer);
  const { wire, data, results } = await blockPayload(p, offer);
  data[0] = data[1];
  results[0].sha = results[1].sha;
  const ack = p.blocks.results("tab", wire());
  assert.equal(ack.accepted, "111");
  await drainBlocks(p);
  assert.equal(p.active.created, 2);
  assert.ok(p.blocks.publisher.strict.has("tab"));
  assert.equal(
    p.store.journal.meta.get("block-mismatch-" + offer.id).code,
    offer.codes[0],
  );
  assert.equal(
    p.blocks.progress("tab", offer).events.filter((e) => e.status === "failed")
      .length,
    1,
  );
});

test("block dense square reserves 625 centres without loading numerical windows", async (t) => {
  const p = await square(t, 625);
  const started = performance.now();
  const offer = await p.blocks.claim("dense", { request_id: "initial" });
  clearInterval(p.timer);
  assert.equal(offer.codes.length, 625);
  assert.equal(offer.mask, "1".repeat(625));
  assert.equal(p.leases.size, 0);
  assert.equal(p.readWindow, null);
  if (!process.env.FRACTO_BLOCK_BENCH) return;
  const cache = new Map();
  const retained = new BlockSources();
  let index = 0;
  let cursor = 0,
    seq = 0,
    data = [],
    results = [],
    sourceBytes = 0;
  async function flush() {
    if (!data.length) return;
    const packet = Buffer.from(
      groupFrame(
        {
          id: offer.id,
          generation: offer.generation,
          sequence: seq++,
          results,
        },
        data,
      ),
    );
    while (p.blocks.publisher.credits() < packet.length)
      await new Promise((r) => setTimeout(r, 50));
    const ack = p.blocks.results("dense", packet);
    assert.ok(ack.states.every((x) => x === "accepted"));
    data = [];
    results = [];
  }
  for (;;) {
    const { header, parts } = readGroup(
      await p.blocks.sources("dense", {
        ...offer,
        cursor,
        cache: retained.hints(
          offer.codes.slice(index, index + 6),
          [...cache].map(([c, s]) => [c, s.source_sha256]),
        ),
      }),
    );
    const frames = new Map(
      header.sources.flatMap(([code], i) =>
        parts[i].length ? [[code, parts[i]]] : [],
      ),
    );
    retained.remember(header, frames);
    index += header.centres.length;
    sourceBytes += parts.reduce((sum, x) => sum + x.length, 0);
    for (const m of pageMetadata(header)) {
      const need = new Set(
        [m, ...m.slots].filter(Boolean).map((s) => s.short_code),
      );
      const block = header.sources.flatMap(([code]) =>
        need.has(code) && !cache.has(code) ? [[code, frames.get(code)]] : [],
      );
      const built = await build_browser_mesh({ block, work_version: 3 }, m, {
        workCache: cache,
      });
      data.push(built.compressed);
      results.push({
        code: m.short_code,
        window: m.window_sha256,
        sha: built.submitted_sha256,
      });
      if (data.length === 16) await flush();
    }
    cursor = header.next;
    if (header.done) break;
  }
  await flush();
  await drainBlocks(p);
  const stats = p.metrics
    .snapshot()
    .streams.find((r) => r.worker === "browser");
  assert.equal(p.active.created, 625);
  assert.equal(p.store.inventory.summary().ready, 625);
  assert.equal(seq, 40);
  assert.equal(stats.block_repeat_sources, 0);
  t.diagnostic(
    JSON.stringify({
      ms: performance.now() - started,
      groups: seq,
      sourceBytes,
      pages: cursor,
      distinct: stats.block_sources,
      repeated: stats.block_repeat_sources,
      checked: stats.block_verified,
    }),
  );
});


import { BULK_BUILD } from "@fracto/sdk/terrain/BlockFrames.js";
import { encodeReplica, decodeReplica } from "@fracto/sdk/terrain/ReplicaFrames.js";
import { RecentMeshes } from "../terrain/ReplicationQueue.js";

test("T1-T4 lab strips reuse inputs, trust worker counts, group writes and replicate hot and cold bytes", async t => {
  const codes = Array.from({length: 12}, (_,i) => gridCode(i,0));
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn();
  });
  const {owner, replica} = await prepareDelivery({after:fn=>cleanup.push(fn)}, codes, true);
  const {p, rep, peer, s} = owner;
  const user = "lab:operator";
  const offer = await p.blocks.claim(user, {request_id:"bulk",build:BULK_BUILD});
  clearInterval(p.timer);
  assert.equal(offer.bulk, true);
  const payload = await blockPayload(p, offer, user);
  assert.equal(payload.data.length, codes.length);
  for (const r of payload.results) r.triangles = 131072;
  payload.results[0].sourceWait = 42;
  const ack = p.blocks.results(user, payload.wire());
  assert.equal(ack.accepted,"1".repeat(codes.length));
  await drainBlocks(p);
  assert.equal(p.active.created,codes.length);
  assert.equal(p.db.prepare("SELECT SUM(attempts) AS n FROM production_tiles WHERE job=?").get(p.active.id).n,codes.length);
  assert.equal(s.journal.pending.size,0);
  const metrics = p.metrics.snapshot().streams.find(x => x.worker==="browser");
  assert.equal(metrics.bulk_dependencies, codes.length);
  assert.equal(metrics.bulk_centres, codes.length);
  assert.equal(metrics.trusted_results,codes.length);
  assert.equal(metrics.block_verified,0);
  assert.equal(metrics.publish_files,codes.length);
  assert.ok(metrics.publish_groups < codes.length);
  assert.equal(metrics.timings.browser_page_idle_ms.median,42);
  for(const name of ["bulk_prefetch_ms","bulk_pack_ms","destination_ms","group_commit_ms","group_directory_ms"])
    assert.ok(metrics.timings[name]?.n, name);
  const batch = rep.claim({peer});
  assert.equal(batch.binaryAvailable,true);
  assert.equal(batch.records.length,codes.length);
  assert.equal(s.recentMeshes.entries.size, codes.length);
  s.recentMeshes.drop(batch.records[0].short_code);
  const reads = t.mock.method(rep.sync, "read_bytes");
  const body = await rep.read({...batch,peer,binary:true});
  assert.equal(reads.mock.callCount(),1);
  const wire = encodeReplica(body);
  assert.throws(()=>decodeReplica(wire.subarray(0,-1)));
  const {files} = decodeReplica(wire);
  assert.ok(files.every(f=>Buffer.isBuffer(f.data)));
  const results = [];
  for (let i=0;i<files.length;i+=8) {
    const packet = decodeReplica(encodeReplica({identity:batch.identity,files:files.slice(i,i+8)}));
    results.push(...(await replica.rep.receive(packet,true)).results);
  }
  assert.ok(results.every(r=>r.status==="stored"));
  rep.queue.finish({peer,lease:batch.lease,results,timings:{replica_offer_ms:3,replica_transfer_ms:15,replica_batch_ms:20}});
  assert.equal(s.recentMeshes.size,0);
  for (const r of results) assert.ok(replica.s.is_validated(r.code,r.sha256));
  const lane = p.metrics.snapshot().streams.find(x=>x.worker==="replica");
  assert.equal(lane.replica_hot,11);
  assert.equal(lane.replica_disk,1);
  assert.equal(lane.replica_binary,12);
  assert.equal(lane.timings.replica_transfer_ms.median,15);
  assert.equal(lane.timings.replica_finish_ms.n,1);
});

test("T1 prefetch handles a source gap and strict mode declines the lab shortcut", async t => {
  const p = await square(t,12);
  const user="lab:scope";
  const strict = await p.blocks.claim(user,{request_id:"strict",strict:true,build:BULK_BUILD});
  clearInterval(p.timer);
  assert.equal(strict.bulk,undefined);
  p.blocks.release(p.blocks.blocks.get(strict.id));
  const bad=gridCode(0,0), read=p.sync.read_tile;
  p.sync.read_tile=c=>c===bad?null:read(c);
  const offer=await p.blocks.claim(user,{request_id:"fast",build:BULK_BUILD});
  const {header}=readGroup(await p.blocks.sources(user,{...offer,cursor:0}));
  assert.equal(header.gap.source_code,bad);
});

test("T4 recently committed bytes are bounded and keyed to exact file content",()=>{
  const cache=new RecentMeshes(4);
  cache.put("a","aa",Buffer.alloc(3));
  cache.put("b","bb",Buffer.alloc(2));
  assert.equal(cache.get("a","aa"),undefined);
  assert.equal(cache.get("b","wrong"),undefined);
  assert.equal(cache.size,2);
  cache.put("b","new",Buffer.alloc(6));
  assert.equal(cache.size,0);
});


test("T1 dense strips share the 5x5 halo and replay both prefetched cursors", async t => {
  const p = await square(t, 625);
  const user = "lab:dense";
  const offer = await p.blocks.claim(user, {request_id:"dense", build:BULK_BUILD});
  clearInterval(p.timer);
  const pages = [];
  for (let cursor=0; cursor<3; cursor++) {
    const {header} = readGroup(await p.blocks.sources(user,{...offer,cursor}));
    assert.equal(header.centres.length,24);
    assert.ok(header.sources.length <= 120);
    assert.equal(new Set(header.sources.map(([code]) => code)).size,header.sources.length);
    pages.push(header);
  }
  const {header,parts} = readGroup(await p.blocks.sources(user,{...offer,cursor:0, cache:pages[0].sources}));
  assert.equal(p.db.prepare("SELECT SUM(attempts) AS n FROM production_tiles WHERE job=?").get(p.active.id).n,0);
  assert.deepEqual(header.centres,pages[0].centres);
  assert.ok(parts.every(part=>!part.length));
  p.blocks.release(p.blocks.blocks.get(offer.id));
});

import { gunzipSync, gzipSync } from "node:zlib";
import { StoredSources } from "../terrain/StoredSources.js";

// Files as another program might have written them: same numbers, other text.
function storeFiles(p, change = (code, data) => data) {
  const read = p.sync.read_tile, reads = [];
  p.stored = new StoredSources(async code => {
    reads.push(code);
    const tile = await read(code);
    return tile && change(code, gzipSync(JSON.stringify(tile, null, 1)));
  });
  return reads;
}
const stream = p => p.metrics.snapshot().streams.find(x => x.worker === "browser");

test("stored sources reach the browser untouched, with the same metadata and meshes as repacked ones", async t => {
  const p = await square(t, 12), user = "lab:stored";
  const offer = await p.blocks.claim(user, {request_id:"stored", build:BULK_BUILD});
  clearInterval(p.timer);
  const before = readGroup(await p.blocks.sources(user, {...offer, cursor:0}));
  const reference = await blockPayload(p, offer, user);
  p.blocks.release(p.blocks.blocks.get(offer.id));

  storeFiles(p);
  const next = await p.blocks.claim(user, {request_id:"stored-2", build:BULK_BUILD});
  let parsed = 0;
  const read = p.sync.read_tile;
  p.sync.read_tile = code => { parsed++; return read(code); };
  p.readerIndex = null;
  const after = readGroup(await p.blocks.sources(user, {...next, cursor:0}));
  assert.equal(parsed, 0, "pinned sources are not unpacked on the server");
  assert.deepEqual(after.header.sources, before.header.sources);
  assert.deepEqual(pageMetadata(after.header), pageMetadata(before.header));
  assert.ok(after.parts.every(part => gunzipSync(part).includes("\n")), "the stored text itself");
  assert.equal(stream(p).stored_sources, after.header.sources.length);
  const payload = await blockPayload(p, next, user);
  assert.deepEqual(payload.results, reference.results);
  assert.deepEqual(payload.data, reference.data);
  assert.equal(p.blocks.results(user, payload.wire()).accepted, "1".repeat(12));
  await drainBlocks(p);
  assert.equal(p.active.created, 12);
});

test("a stored source that does not match is refused by the browser and repacked from checked numbers", async t => {
  const p = await square(t, 12), user = "lab:doubt", bad = gridCode(1, 0);
  const first = await p.blocks.claim(user, {request_id:"pin", build:BULK_BUILD});
  clearInterval(p.timer);
  await p.blocks.sources(user, {...first, cursor:0});
  p.blocks.release(p.blocks.blocks.get(first.id));
  storeFiles(p, (code, data) => code === bad
    ? gzipSync(JSON.stringify(Array.from({length:256}, () => Array(256).fill([3, 7])))) : data);
  const second = await p.blocks.claim(user, {request_id:"wrong", build:BULK_BUILD});
  await assert.rejects(blockPayload(p, second, user), /source mismatch/i);
  p.blocks.release(p.blocks.blocks.get(second.id));
  assert.equal(p.stored.trusts(bad), false);
  const third = await p.blocks.claim(user, {request_id:"again", build:BULK_BUILD});
  const payload = await blockPayload(p, third, user);
  assert.equal(payload.data.length, 12);
  assert.ok(stream(p).repacked_sources > 0);
});

test("a pinned stored source whose file is gone takes the full path and is recorded as a gap", async t => {
  const p = await square(t, 12), user = "lab:gone", bad = gridCode(0, 0);
  const first = await p.blocks.claim(user, {request_id:"pin", build:BULK_BUILD});
  clearInterval(p.timer);
  await p.blocks.sources(user, {...first, cursor:0});
  p.blocks.release(p.blocks.blocks.get(first.id));
  const read = p.sync.read_tile;
  p.sync.read_tile = code => code === bad ? null : read(code);
  p.readerIndex = null;
  storeFiles(p);
  const offer = await p.blocks.claim(user, {request_id:"gone", build:BULK_BUILD});
  const {header} = readGroup(await p.blocks.sources(user, {...offer, cursor:0}));
  assert.equal(header.gap.source_code, bad);
});

test("stored sources are bounded, shared while loading and read again after a doubt", async () => {
  let reads = 0, active = 0, peak = 0;
  const stored = new StoredSources(async code => {
    reads++;
    peak = Math.max(peak, ++active);
    await new Promise(r => setTimeout(r, 5));
    active--;
    if (code === "gone") return null;
    if (code === "broken") throw Object.assign(Error("disk"), {code:"EIO"});
    if (code === "busy") throw Error("network");
    return Buffer.alloc(4);
  }, {limit: 12, concurrency: 2});
  const [a, b] = await Promise.all([stored.load("a"), stored.load("a")]);
  assert.equal(a, b);
  assert.equal(reads, 1);
  await Promise.all(["b", "c", "d", "e"].map(code => stored.load(code)));
  assert.equal(peak, 2);
  assert.equal(stored.active, 0);
  assert.equal(stored.bytes, 12);
  assert.equal(stored.entries.has("a"), false);
  assert.equal(await stored.load("gone"), null);
  assert.equal(await stored.load("busy"), null);
  await assert.rejects(stored.load("broken"), /disk/);
  stored.doubt(["e"]);
  assert.equal(stored.trusts("e"), false);
  assert.equal(stored.bytes, 8);
});

test("without stored files to pass on every pinned source is repacked as before", async t => {
  const p = await square(t, 12), user = "lab:local";
  p.stored = new StoredSources(async () => null);
  for (const request_id of ["first", "second"]) {
    const offer = await p.blocks.claim(user, {request_id, build:BULK_BUILD});
    clearInterval(p.timer);
    const payload = await blockPayload(p, offer, user);
    assert.equal(payload.data.length, 12);
    p.stored.doubted.clear();
    p.blocks.release(p.blocks.blocks.get(offer.id));
    p.stored.doubted.clear();
  }
  assert.equal(stream(p).stored_sources, 0);
});

import { digest_block_sources } from "@fracto/sdk/terrain/BrowserMesh.js";

test("the browser takes the first look at a source and the server records its digest", async t => {
  const p = await square(t, 12), user = "lab:look";
  const pin = await p.blocks.claim(user, {request_id:"reference", build:BULK_BUILD});
  clearInterval(p.timer);
  const reference = readGroup(await p.blocks.sources(user, {...pin, cursor:0}));
  p.blocks.release(p.blocks.blocks.get(pin.id));

  const q = await square(t, 12);
  storeFiles(q);
  q.sync.read_tile = () => { throw Error("the server read a tile"); };
  const offer = await q.blocks.claim(user, {request_id:"look", build:BULK_BUILD});
  clearInterval(q.timer);
  const ask = async body => readGroup(await q.blocks.sources(user, {...offer, cursor:0, ...body}));
  await assert.rejects(ask({digests:[[gridCode(0,0), "a".repeat(64)]]}), /unexpected source digest/);
  const first = await ask({digests:[]});
  assert.equal(first.header.learn, true);
  assert.equal(first.header.sources.length, reference.header.sources.length);
  assert.equal(readGroup(await q.blocks.sources(user, {...offer, cursor:0, digests:[]})).header.learn, true, "a lost reply can be asked for again");
  const digests = await digest_block_sources(
    first.header.sources.map((code, i) => [code, first.parts[i]]), offer.source_generation);
  await assert.rejects(ask({digests:[[digests[0][0], "short"]]}), /invalid source digest/);
  const page = await ask({digests, cache:digests});
  assert.equal(page.header.learn, undefined);
  assert.deepEqual(page.header.sources.toSorted(), reference.header.sources.toSorted());
  assert.deepEqual(pageMetadata(page.header), pageMetadata(reference.header));
  assert.ok(page.parts.every(part => !part.length), "nothing is sent twice");
  assert.equal(stream(q).learned_sources, digests.length);
  const payload = await blockPayload(q, offer, user);
  for (const r of payload.results) r.triangles = 131072;
  assert.equal(q.blocks.results(user, payload.wire()).accepted, "1".repeat(12));
  await drainBlocks(q);
  assert.equal(q.active.created, 12);
});

test("a source the browser cannot read is read by the server, which records the gap", async t => {
  const p = await square(t, 12), user = "lab:look", bad = gridCode(0, 0);
  const read = p.sync.read_tile;
  storeFiles(p, (code, data) => code === bad ? gzipSync("[1, 2") : data);
  p.sync.read_tile = code => { if (code === bad) JSON.parse("[1, 2"); return read(code); };
  const offer = await p.blocks.claim(user, {request_id:"bad", build:BULK_BUILD});
  clearInterval(p.timer);
  const first = readGroup(await p.blocks.sources(user, {...offer, cursor:0, digests:[]}));
  const digests = await digest_block_sources(
    first.header.sources.map((code, i) => [code, first.parts[i]]), offer.source_generation);
  assert.deepEqual(digests.filter(([, sha]) => !sha), [[bad, null]]);
  const {header} = readGroup(await p.blocks.sources(user, {...offer, cursor:0, digests}));
  assert.equal(header.gap.source_code, bad);
  assert.equal(header.gap.diagnostic, "source_malformed");
});

test("operator peers receive unassigned levels in both directions, drain old retries and reopen", async t => {
  const {owner, replica, membership_revision, open, active} = await paired(t);
  const run = owner.s.fresh.run;
  try {
    for (const [host,level] of [[owner,13],[replica,12]]) {
      const {s,p,policy} = host;
      await operatorPage(p, {run,level:0});
      await operatorPage(p, {run,level,local:true});
      policy.apply({action:"operator-save", request_id:"local-level-"+level, levels:[level],
        expected_revision:policy.state.revision,membership_revision});
      p.localDelay = 60000;
      const task = await p.claim("browser",true);
      clearInterval(p.timer);
      assert.ok(task?.token);
      const built = await build_browser_mesh(JSON.parse(p.check(task.token,"browser").json), task.metadata);
      await p.submit(task.token,"browser",Buffer.from(built.compressed));
    }
    // Simulate an old operator outbox reopened after a failed offer.
    const code = "0".repeat(13);
    const old = owner.rep.claim({peer:owner.peer});
    assert.equal(old.records.length,1);
    owner.rep.queue.finish({peer:owner.peer,lease:old.lease,results:[{
      code,sha256:old.records[0].sha256,status:"retry",issue:"mesh_replica_index",
    }]});
    assert.equal(owner.rep.queue.settings.status(owner.peer).stats.lastIssue.level,13);
    assert.equal(owner.rep.claim({peer:owner.peer}).records.length,0);
    await owner.s.close();
    owner.s = await open(active);
    const s = owner.s;
    s.levelPolicy.apply({action:"activate"});
    const flight = flightReplication(s, {
      FRACTO_MESH_FLIGHT_MEMBER: s.levelPolicy.id,
      FRACTO_MESH_REPLICA_MAX_LEVEL: "3",
      FRACTO_MESH_LEVEL_PEERS: JSON.stringify([owner.peer]),
      FRACTO_MESH_REPLICATION_PEERS: JSON.stringify([owner.peer]),
      FRACTO_DATABASE_SYNC_PEERS: JSON.stringify({
        [owner.peer]: { endpoint: owner.peer, token: "t".repeat(32) },
      }),
    });
    const sync = new MeshFileSync({inventory_store:s});
    owner.rep = new MeshReplication(sync,[owner.peer],{store:s,db:s.journal.db},Date.now,flight.peers,flight);
    for (const [a,b,level] of [[owner,replica,13],[replica,owner,12]]) {
      const batch = a.rep.claim({peer:a.peer});
      const file = "0".repeat(level);
      assert.deepEqual(batch.records.map(r=>r.short_code),[file]);
      assert.equal(b.s.fresh.counts[level],undefined);
      const incoming = { identity:batch.identity, records:batch.records };
      await assert.rejects(b.rep.receive({...incoming,identity:{...batch.identity,flight:{}}},false),/mesh_flight_mismatch/);
      assert.equal(b.s.fresh.counts[level],undefined);
      const {results} = await b.rep.receive(incoming,false);
      assert.equal(results[0].status,"missing");
      assert.equal(b.s.levelPolicy.permits(level),false);
      const {files} = await a.rep.read({...batch,peer:a.peer});
      const received = await b.rep.receive({identity:batch.identity,files},true);
      assert.equal(received.results[0].status,"stored");
      a.rep.queue.finish({peer:a.peer,lease:batch.lease,results:received.results});
      assert.equal(a.rep.queue.settings.status(a.peer).stats.pending,0);
      assert.equal(b.s.is_validated(file),true);
    }
    for (const [host,name] of [[owner,"meshes"],[replica,"peer"]]) {
      assert.equal(host.rep.queue.settings.status(host.peer).stats.pending,0);
      await host.s.close();
      host.s = await open(active,name);
      for(const level of [12,13]) assert.ok(host.s.is_validated("0".repeat(level)));
    }
  } finally {
    for (const host of [owner,replica]) {
      clearInterval(host.p.timer);
      if (host.s.journal.db.isOpen) await host.s.close();
    }
  }
});

test("an unavailable operator index or tile cannot reject the other files in an offer", async t => {
  const {replica, batch, files} = await deliveryFixture(t);
  const good = files[0].record;
  const mismatch = {...good,short_code:gridCode(50,0)};
  const other = {...good,short_code:"0".repeat(13)};
  replica.s.flight.getLevel = () => ({columns:[]});
  const offered = await replica.rep.receive({identity:batch.identity,records:[other,good,mismatch]},false);
  assert.deepEqual(offered.results.map(r=>r.status),["retry","missing","retry"]);
  assert.equal(offered.results[0].issue,"mesh_replica_index");
  assert.equal(offered.results[2].issue,"mesh_replica_coverage");
  const written = await replica.rep.receive({identity:batch.identity,files:[
    {...files[0],record:other}, files[0],
  ]},true);
  assert.deepEqual(written.results.map(r=>r.status),["retry","stored"]);
});
