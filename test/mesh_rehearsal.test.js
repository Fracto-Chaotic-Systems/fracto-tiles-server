import test from "node:test";
import assert from "node:assert/strict";
import {
  exercise,
  synthetic,
  verify,
  recover,
  transition,
  request,
  checkTone,
} from "../scripts/mesh_rehearsal.mjs";
import { gzipSync, gunzipSync } from "node:zlib";

test("G5 negative evidence cannot pass on matching bad copies", async (t) => {
  const lab = await synthetic(t, false);
  await exercise(lab);
  const code = lab.codes[0];
  const { run, history } = lab.state;
  await request(lab, { run, phase: "paused", level: 3 });
  assert.equal(lab.state.history.length, history.length);
  await assert.rejects(
    request(lab, { run: "different", phase: "status" }),
    /identity/,
  );
  await assert.rejects(
    request(lab, { run, phase: "stopAfter", level: 6 }),
    /ceiling/,
  );
  await request(lab, { run, phase: "pause" });
  await assert.rejects(
    request(lab, { run, phase: "grant", level: 3 }),
    /paused/,
  );
  await request(lab, { run, phase: "resume" });
  assert.equal(
    (await fetch(lab.hosts[0].url + "/public/000", { method: "POST" })).status,
    404,
  );
  assert.notEqual(lab.hosts[0].url, lab.hosts[1].url);
  const reject = async (replace, reason) =>
    assert.rejects(verify(lab, 3, replace), reason);
  await reject({ records: (r) => r.slice(1) }, /coverage/);
  await reject({ receipt: (r) => ({ ...r, version: 2 }) }, /receipt/);
  await reject({ queue: (q) => [...q, { state: "failed" }] }, /outbox/);
  await reject(
    { records: (r) => r.map((x) => ({ ...x, window_sha256: "0".repeat(64) })) },
    /window/,
  );
  await reject({ profile: (p) => ({ ...p, version: 2 }) }, /profile/);
  const corrupt = (b) => {
    const raw = gunzipSync(b);
    raw[raw.length - 1] ^= 1;
    return gzipSync(raw);
  };
  await reject({ bytes: corrupt }, /tone|canonical/);
  assert.throws(
    () => checkTone(code, Uint8Array.of(1), Uint8Array.of(2)),
    /tone/,
  );
});
test("G5 dense, restart after each phase and mid-batch, bounded grants and rollback", async (t) => {
  const lab = await synthetic(t, true);
  await recover(lab);
  assert.equal(lab.state.phase, "restored");
  assert.throws(() => transition(lab.state, "start", 6));
  assert.deepEqual(lab.state.grants, []);
  assert.equal(lab.state.history.filter((x) => x.phase === "grant").length, 2);
  for (const row of lab.state.history) {
    assert.ok(row.grants.length <= 1);
    assert.equal(row.accepted, Math.min(...row.published));
    if (row.active[0] !== row.active[1]) assert.ok(row.held);
  }
});
test("G5 interrupted publication retains the prior ceiling and stale inputs block retry", async (t) => {
  const lab = await synthetic(t, false),
    run = lab.state.run;
  const send = (phase) => request(lab, { run, phase, level: 3 }, true);
  for (const phase of [
    "prepare",
    "activateReplica",
    "activateOwner",
    "admitReplica",
    "admitOwner",
    "grant",
    "build",
    "audit",
    "publishReplica",
  ])
    await send(phase);
  assert.equal(lab.state.accepted, 0);
  const read = lab.read;
  lab.read = () => {
    throw Error("changed source");
  };
  await assert.rejects(send("publishOwner"), /changed source/);
  assert.equal(lab.state.accepted, 0);
  assert.equal(lab.state.paused, true);
  lab.read = read;
  for (const phase of [
    "rollback",
    "restoreReplica",
    "restoreOwner",
    "restored",
  ])
    await send(phase);
  assert.deepEqual(lab.state.active, [2, 2]);
});

import fs from "node:fs/promises";
import path from "node:path";

test("G5 real outer dependency edits, unindexed files and failed deliveries invalidate acceptance", async (t) => {
  const lab = await synthetic(t, false);
  await exercise(lab);
  const h = lab.hosts[0];
  // 030 is two columns and two rows away from 000. No height tap sees it.
  const src = path.join(lab.input, "030.json");
  const before = await fs.readFile(src);
  const tile = JSON.parse(before);
  tile[0][0] = [1, 501];
  await fs.writeFile(src, JSON.stringify(tile));
  await assert.rejects(verify(lab, 3), /030 source/);
  await fs.writeFile(src, before);
  const extra = path.join(h.root, "001.gz");
  await fs.copyFile(await h.sync.filename("000"), extra);
  await assert.rejects(verify(lab, 3), /physical coverage/);
  await fs.unlink(extra);
  const db = h.store.journal.db;
  db.prepare("UPDATE mesh_outbox SET state='conflict' WHERE code='000'").run();
  await assert.rejects(verify(lab, 3), /owner 000 outbox/);
});

test("G5 coordinator serializes grants and denies a second owner or conflicting initialization", async (t) => {
  const lab = await synthetic(t, false),
    run = lab.state.run;
  const send = (phase) => request(lab, { run, phase, level: 3 });
  const first = send("prepare");
  await assert.rejects(send("prepare"), /busy/);
  await first;
  const id = lab.state.namespace;
  await send("prepare");
  assert.equal(lab.state.namespace, id);
  for (const phase of [
    "activateReplica",
    "activateOwner",
    "admitReplica",
    "admitOwner",
  ])
    await send(phase);
  lab.state.owner = "replica";
  await assert.rejects(send("grant"), /owner/);
  assert.deepEqual(lab.state.grants, []);
  assert.equal(lab.state.paused, true);
});
