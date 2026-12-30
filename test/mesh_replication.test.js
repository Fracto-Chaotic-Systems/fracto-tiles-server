import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { v3Files } from "./v3_files.js";
import { encode_window_mesh } from "@fracto/sdk/terrain/Cache.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { MeshReplication } from "../terrain/Replication.js";
import { digest } from "../terrain/Publication.js";
import { source } from "./mesh_lifecycle_helpers.js";

const identity = { source_generation: "replication-tests" };
async function lab(t, defaults) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-outbox-"));
  const files = await v3Files(root, "shortcode", identity, source, [
    ...Array.from({ length: 8 }, (_, i) => i.toString(4).padStart(2, "0")),
    "000",
    "001",
    ...Array.from({ length: 65 }, (_, i) => i.toString(4).padStart(4, "0")),
  ]);
  let now = 100,
    store,
    replication;
  async function open() {
    await store?.close();
    store = await new MeshInventoryStore({
      root,
      layout: "shortcode",
      ...files.options,
      backend: "sqlite",
    }).initialize();
    replication = new MeshReplication(
      new MeshFileSync({
        inventory_store: store,
        read_tile: async () => source,
        capacity: async () => {},
      }),
      ["a", "b"],
      null,
      () => now,
      defaults,
    );
    return replication;
  }
  t.after(async () => {
    await store.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const write = async (code, variant = "initial", validated = true) => {
    const window = await files.read(code);
    const { compressed: bytes } = encode_window_mesh(window);
    bytes.writeUInt32LE(
      parseInt(digest(Buffer.from(variant)).slice(0, 8), 16),
      4,
    );
    await store.begin(code, { ...window.metadata, sha256: digest(bytes) });
    await fs.writeFile(await replication.sync.filename(code, true), bytes);
    await store.observe(code, {
      complete: true,
      validated_sha256: validated ? digest(bytes) : null,
    });
    return digest(bytes);
  };
  return { r: await open(), open, write, advance: (n) => (now += n) };
}
const result = (record, status) => ({
  code: record.short_code,
  sha256: record.sha256,
  status,
});
test("local outbox survives restart, retries failed deliveries and fences expired and replaced leases", async (t) => {
  const { r, open, write, advance } = await lab(t);
  await write("00", "initial", false);
  assert.equal(r.claim({ peer: "a" }).records.length, 0);
  await write("01");
  assert.throws(() => r.claim({ peer: "c" }), /invalid_mesh_request/);
  const first = r.claim({ peer: "a" });
  assert.equal(first.records.length, 1);
  const next = await open();
  assert.equal(next.claim({ peer: "a" }).records.length, 0);
  assert.equal(next.claim({ peer: "b" }).records.length, 1);
  advance(300001);
  const second = next.claim({ peer: "a" });
  const finish = (batch, status) =>
    next.queue.finish({
      peer: "a",
      lease: batch.lease,
      results: batch.records.map((row) => result(row, status)),
    }).count;
  assert.equal(finish(first, "stored"), 0);
  assert.equal(finish(second, "retry"), 1);
  assert.equal(next.claim({ peer: "a" }).records.length, 0);
  advance(60000);
  const third = next.claim({ peer: "a" });
  const sha = await write("01", "new");
  assert.equal(finish(third, "stored"), 0);
  const current = next.claim({ peer: "a" });
  assert.equal(current.records[0].sha256, sha);
  assert.equal(finish(current, "stored"), 1);
  assert.equal(finish(current, "stored"), 0);
  assert.equal((await open()).claim({ peer: "a" }).records.length, 0);
});
test("incremental import checks identity, limits, receipts, checksum and conflicts including a lost acknowledgement", async (t) => {
  const a = await lab(t),
    b = await lab(t);
  await a.write("01");
  const batch = a.r.claim({ peer: "b" }),
    { identity, records } = batch;
  const { files } = await a.r.read({ ...batch, peer: "b" });
  const receive = (items = files) =>
    b.r.receive({ identity, files: items }, true);
  const offer = async () =>
    (await b.r.receive({ identity, records }, false)).results[0].status;
  await assert.rejects(
    b.r.receive(
      { identity: { ...identity, source_generation: "wrong" }, records },
      false,
    ),
    /mesh_source_mismatch/,
  );
  await assert.rejects(
    b.r.receive({ identity, records: Array(9).fill(records[0]) }, false),
    /mesh_transfer_limit/,
  );
  await assert.rejects(
    receive([{ ...files[0], validation: null }]),
    /mesh_source_mismatch/,
  );
  await assert.rejects(
    receive([{ ...files[0], data: "AAAA" + files[0].data.slice(4) }]),
    /mesh_checksum_mismatch/,
  );
  b.r.store.sync_owner = "manual";
  assert.equal(await offer(), "retry");
  b.r.store.sync_owner = null;
  assert.equal(await offer(), "missing");
  assert.equal((await receive()).results[0].status, "stored");
  assert.equal(await offer(), "duplicate");
  assert.equal((await receive()).results[0].status, "duplicate");
  assert.equal(b.r.claim({ peer: "a" }).records.length, 0);
  const newer = await b.write("01", "local");
  assert.equal(await offer(), "conflict");
  assert.equal((await receive()).results[0].status, "conflict");
  assert.equal(b.r.store.inventory.get("01").sha256, newer);
});
test("a claim is bounded and manual sync validations stay local", async (t) => {
  const { r, write } = await lab(t);
  r.store.sync_owner = "manual";
  await write("00");
  r.store.sync_owner = null;
  for (let i = 1; i <= 9; i++)
    await write(i < 8 ? i.toString(4).padStart(2, "0") : ["000", "001"][i - 8]);
  assert.equal(r.claim({ peer: "a" }).records.length, 8);
  assert.equal(r.claim({ peer: "a" }).records.length, 1);
});
test("same-code work defers receipt and unrelated codes remain available", async (t) => {
  const a = await lab(t),
    b = await lab(t);
  await a.write("01");
  await a.write("02");
  const batch = a.r.claim({ peer: "b" });
  b.r.store.journal.db.exec(
    "CREATE TABLE production_tiles(job,code,state); INSERT INTO production_tiles VALUES('j','01','leased')",
  );
  b.r.production = { active: { id: "j" } };
  const response = await b.r.receive(batch, false);
  assert.deepEqual(
    response.results.map((r) => r.status),
    ["retry", "missing"],
  );
  const files = await a.r.read({ ...batch, peer: "b" });
  const received = await b.r.receive(
    { ...files, identity: batch.identity },
    true,
  );
  assert.deepEqual(
    received.results.map((r) => r.status),
    ["retry", "stored"],
  );
  assert.equal(b.r.store.inventory.has("01"), false);
  assert.ok(b.r.store.is_validated("02"));
});

test("per-peer policies apply immediately, persist, and count accepted outcomes once", async (t) => {
  const { r, write, open, advance } = await lab(t, new Map());
  const policy = r.queue.settings;
  const peer = "a";
  const initial = policy.get(peer);
  assert.equal(initial.enabled, false);
  await write("00");
  assert.equal(policy.status(peer).stats.pending, 0);
  assert.throws(() => policy.checkReceive(peer), /disabled/);
  for (const bad of [
    { direction: "bad" },
    { batch: 9 },
    { parallel: 3 },
    { retry: 0 },
    { retry: 5.5 },
  ])
    assert.throws(
      () => policy.save({ peer, settings: { ...initial, ...bad } }),
      /invalid_mesh_request/,
    );
  const save = (changes) =>
    policy.save({ peer, settings: { ...policy.get(peer), ...changes } });
  save({ enabled: true, direction: "send", parallel: 1, batch: 1, retry: 7 });
  assert.throws(() => policy.checkReceive(peer), /disabled/);
  assert.throws(
    () => policy.save({ peer, settings: initial }),
    /mesh_settings_changed/,
  );
  await write("01");
  await write("02");
  assert.equal(policy.status("b").stats.pending, 0);
  const first = r.claim({ peer });
  assert.equal(first.records.length, 1);
  assert.equal(first.parallel, 1);
  assert.equal(policy.status(peer).stats.active, 1);
  const finish = (batch, status) =>
    r.queue.finish({
      peer,
      lease: batch.lease,
      results: batch.records.map((row) => result(row, status)),
    });
  finish(first, "retry");
  assert.equal(policy.status(peer).stats.retrying, 1);
  const second = r.claim({ peer });
  finish(second, "stored");
  finish(second, "stored");
  const stats = policy.status(peer).stats;
  assert.equal(stats.stored, 1);
  assert.equal(stats.failures, 1);
  assert.equal(stats.bytes, second.records[0].bytes);
  assert.equal(stats.rate, stats.bytes / 60);
  assert.equal(stats.lastSync, 100);
  advance(6999);
  assert.equal(r.claim({ peer }).records.length, 0);
  advance(1);
  save({ direction: "receive" });
  policy.checkReceive(peer);
  await write("03");
  assert.equal(policy.status(peer).stats.pending, 1);
  assert.equal(r.claim({ peer }).records.length, 0);
  const restarted = await open();
  const saved = restarted.queue.settings.status(peer);
  assert.equal(saved.settings.direction, "receive");
  assert.equal(saved.stats.stored, 1);
  assert.equal(saved.stats.pending, 1);
  restarted.queue.settings.save({
    peer,
    settings: { ...saved.settings, direction: "both" },
  });
  const resumed = restarted.claim({ peer });
  assert.equal(resumed.records[0].short_code, "01");
  restarted.queue.finish({
    peer,
    lease: resumed.lease,
    results: [result(resumed.records[0], "conflict")],
  });
  assert.equal(restarted.queue.settings.status(peer).stats.conflicts, 1);
});

test("an unavailable probe endpoint leaves the next turn free for delivery even after a slow poll", async (t) => {
  const { r, write, advance } = await lab(t);
  const peer = "a";
  const claim = () => r.claim({ peer, reconcile: true });
  await write("01");
  const first = claim();
  r.queue.finish({
    peer,
    lease: first.lease,
    results: first.records.map((row) => result(row, "stored")),
  });
  advance(60_000);
  const page = claim().audit;
  r.queue.reconciliation.finish({ peer, lease: page.lease, results: null });
  await write("02");
  advance(90_000);
  assert.equal(claim().records[0].short_code, "02");
  assert.equal(claim().audit.records[0].short_code, "01");
});
test("reconciliation restores a lost outbox row and fences old leases, disabled peers and changed versions", async (t) => {
  const { r, write, advance } = await lab(t);
  const peer = "a",
    q = r.queue,
    audit = q.reconciliation;
  await write("01");
  q.db.prepare("DELETE FROM mesh_outbox WHERE peer=?").run(peer);
  assert.equal(audit.next(peer), undefined);
  advance(60000);
  const first = audit.next(peer);
  assert.equal(first.records.length, 1);
  const report = (page, status) =>
    audit.finish({
      peer,
      lease: page.lease,
      results: page.records.map((row) => result(row, status)),
    });
  assert.throws(
    () => audit.finish({ peer, lease: first.lease, results: [] }),
    /invalid_mesh_request/,
  );
  advance(90001);
  const second = audit.next(peer);
  assert.equal(report(first, "missing").accepted, false);
  assert.equal(report(second, "missing").queued, 1);
  assert.equal(report(second, "missing").accepted, false);
  const batch = r.claim({ peer });
  q.finish({
    peer,
    lease: batch.lease,
    results: batch.records.map((row) => result(row, "stored")),
  });
  advance(900000);
  const old = audit.next(peer);
  const sha = await write("01", "changed");
  assert.equal(report(old, "conflict").queued, 0);
  assert.equal(q.settings.status(peer).stats.conflicts, 0);
  const changed = r.claim({ peer });
  assert.equal(changed.records[0].sha256, sha);
  q.finish({
    peer,
    lease: changed.lease,
    results: changed.records.map((row) => result(row, "stored")),
  });
  advance(900000);
  const pending = audit.next(peer);
  q.settings.save({
    peer,
    settings: { ...q.settings.get(peer), enabled: false },
  });
  assert.equal(report(pending, "missing").accepted, false);
  assert.equal(q.settings.status(peer).stats.pending, 0);
  assert.equal(audit.next(peer), undefined);
});
test("bounded reconciliation resumes across restarts and retries a failed page without losing conflicts", async (t) => {
  const { r, write, advance, open } = await lab(t);
  const peer = "b";
  for (let i = 0; i < 65; i++) await write(i.toString(4).padStart(4, "0"));
  r.store.journal.db
    .prepare("UPDATE mesh_outbox SET state='delivered' WHERE peer=?")
    .run(peer);
  const audit = r.queue.reconciliation;
  audit.next(peer);
  advance(60000);
  const first = audit.next(peer);
  assert.equal(first.records.length, 64);
  const results = first.records.map((row, i) =>
    result(row, i === 0 ? "conflict" : "duplicate"),
  );
  assert.equal(audit.finish({ peer, lease: first.lease, results }).queued, 0);
  assert.equal(audit.summary(peer).lastCheck, null);
  const next = await open();
  const resumed = next.queue.reconciliation;
  advance(10000);
  const last = resumed.next(peer);
  assert.equal(last.records.length, 1);
  assert.ok(last.records[0].short_code > first.records.at(-1).short_code);
  resumed.finish({ peer, lease: last.lease, results: null });
  assert.equal(resumed.summary(peer).checkFailures, 1);
  assert.equal(resumed.next(peer), undefined);
  advance(60000);
  const again = resumed.next(peer);
  assert.deepEqual(again.records, last.records);
  resumed.finish({
    peer,
    lease: again.lease,
    results: again.records.map((row) => result(row, "duplicate")),
  });
  assert.equal(resumed.summary(peer).checked, 65);
  assert.ok(resumed.summary(peer).lastCheck);
  assert.equal(next.queue.settings.status(peer).stats.conflicts, 1);
  advance(900000);
  const fixed = resumed.next(peer);
  resumed.finish({
    peer,
    lease: fixed.lease,
    results: fixed.records.map((row) => result(row, "duplicate")),
  });
  assert.equal(next.queue.settings.status(peer).stats.conflicts, 0);
  assert.equal(next.queue.settings.status(peer).stats.duplicates, 0);
});
test("a corrupt batch member backs off while healthy transfers finish and missing receipts recover", async (t) => {
  const a = await lab(t),
    b = await lab(t);
  await a.write("01");
  await a.write("02");
  const peer = "b",
    batch = a.r.claim({ peer });
  const { files } = await a.r.read({ ...batch, peer });
  const broken = [{ ...files[0], validation: null }, files[1]];
  const { results } = await b.r.receive(
    { identity: batch.identity, files: broken },
    true,
  );
  assert.deepEqual(
    results.map((r) => r.status),
    ["retry", "stored"],
  );
  a.r.queue.finish({ peer, lease: batch.lease, results });
  a.advance(60000);
  const retry = a.r.claim({ peer });
  assert.equal(retry.records.length, 1);
  a.r.queue.finish({ peer, lease: retry.lease, results: [results[0]] });
  a.advance(119999);
  assert.equal(a.r.claim({ peer }).records.length, 0);
  a.advance(1);
  assert.equal(a.r.claim({ peer }).records.length, 1);
  b.r.store.journal.validations.delete("02");
  const receipt = await b.r.receive(
    { identity: batch.identity, files: [files[1]] },
    true,
  );
  assert.equal(receipt.results[0].status, "duplicate");
  assert.ok(b.r.store.is_validated("02"));
  assert.equal(b.r.claim({ peer: "a" }).records.length, 0);
});
