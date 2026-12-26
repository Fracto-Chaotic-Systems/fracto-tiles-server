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

async function paired(t) {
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
  await operatorPage(p, { run, level: 9, local: true });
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
  await operatorPage(owner.p, { run, level: 9, ...page, receive: true });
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
