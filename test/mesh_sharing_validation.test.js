import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  build_terrain_tile,
  TERRAIN_MESH_PROFILE,
} from "@fracto/sdk/terrain/Mesh.js";
import {
  encode_terrain_mesh,
  decode_terrain_mesh,
  terrain_namespace,
} from "@fracto/sdk/terrain/Cache.js";
import { validate_mesh_source } from "@fracto/sdk/terrain/Validation.js";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { read_mesh_file } from "@fracto/sdk/terrain/Storage.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { mesh_validation_receipt } from "@fracto/sdk/terrain/PeerValidation.js";
import { durable_replace } from "@fracto/sdk/terrain/DurableFile.js";

const identity = { source_generation: "remote-default" };
const source = Array.from({ length: 256 }, (_, x) =>
  Array.from({ length: 256 }, (_, y) => [2, x + y + 1]),
);
const geometry = build_terrain_tile(source);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const encoded = (code, options = {}) =>
  encode_terrain_mesh(geometry, {
    short_code: code,
    namespace: terrain_namespace(identity),
    source_generation: identity.source_generation,
    ...options,
  }).compressed;
const legacy = (code) =>
  encode_terrain_mesh(geometry, {
    short_code: code,
    namespace: createHash("sha256")
      .update(
        JSON.stringify({
          source_identity: {
            index_fingerprint: "old-timestamp-dependent-index",
            source_mode: "remote-cache",
            source_generation: "remote-default",
          },
          profile: TERRAIN_MESH_PROFILE,
        }),
      )
      .digest("hex")
      .slice(0, 32),
  }).compressed;

for (const backend of ["journal", "sqlite"])
  test(`bounded receiver groups preserve durability with two barriers (${backend})`, async (t) => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "fracto-receiver-group-"),
    );
    let store;
    t.after(async () => {
      await store?.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    store = await new MeshInventoryStore({
      root,
      layout: "shortcode",
      source_identity: identity,
      backend,
    }).initialize();
    const original = legacy("00");
    await fs.writeFile(path.join(root, "00.gz"), original);
    await store.observe("00", { force: true });
    let active = 0,
      maximum = 0,
      reservation;
    const sync = new MeshFileSync({
      inventory_store: store,
      capacity: async (_root, bytes) => {
        reservation = bytes;
      },
      publish_file: async (filename, bytes) => {
        active++;
        maximum = Math.max(maximum, active);
        assert.equal(
          store.journal.pending.size,
          8,
          "all intents must be durable before any file is published",
        );
        try {
          await durable_replace(filename, bytes);
        } finally {
          active--;
        }
      },
    });
    const transfers = ["00", "01", "02", "03", "10", "11", "12", "13"].map(
      (code) => {
        const bytes = encoded(code),
          record = {
            short_code: code,
            status: "ready",
            sha256: sha(bytes),
            bytes: bytes.length,
          };
        return {
          record,
          data: bytes.toString("base64"),
          expected: code === "00" ? sha(original) : null,
          validation: mesh_validation_receipt(code, record, sync.identity()),
        };
      },
    );
    const batches = [],
      append = store.journal.append_many.bind(store.journal);
    store.journal.append_many = async (events) => {
      if (events.length) batches.push(events.map((e) => e.type));
      return append(events);
    };
    const result = await sync.write_batch(transfers);
    assert.equal(result.results.length, 8);
    assert.equal(
      reservation,
      transfers.reduce((n, t) => n + t.record.bytes, 0),
    );
    assert.deepEqual(
      await fs.readFile(path.join(root, `00.gz.pre-portable-${sha(original)}`)),
      original,
      "group publication preserves the exact stale original",
    );
    assert.equal(
      maximum,
      8,
      "independent durable file writes overlap within the bounded group",
    );
    assert.deepEqual(
      batches.map((b) => b.length),
      [8, 16],
      "24 per-file journal commits become two durable group commits",
    );
    assert.ok(
      Object.values(result.timing).every((v) => Number.isFinite(v) && v >= 0),
    );
    await store.close();
    store = await new MeshInventoryStore({
      root,
      layout: "shortcode",
      source_identity: identity,
      backend,
    }).initialize();
    for (const { record } of transfers)
      assert.equal(store.is_validated(record.short_code, record.sha256), true);
    const retry = new MeshFileSync({
      inventory_store: store,
      capacity: async () => {},
      publish_file: () => {
        throw Error("retry rewrote a file");
      },
    });
    assert.ok(
      (await retry.write_batch(transfers)).results.every((r) => r.reused),
    );
  });

test("receiver partial writes settle before failure; failed final commit recovers without manufacturing proof", async (t) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "fracto-receiver-recovery-"),
  );
  let store;
  t.after(async () => {
    await store?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  store = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: identity,
    backend: "sqlite",
  }).initialize();
  let active = 0;
  const sync = new MeshFileSync({
    inventory_store: store,
    capacity: async () => {},
    publish_file: async (filename, bytes) => {
      active++;
      try {
        if (filename.endsWith("01.gz")) throw Error("disk failure");
        await durable_replace(filename, bytes);
      } finally {
        active--;
      }
    },
  });
  const transfers = ["00", "01"].map((code) => {
    const bytes = encoded(code),
      record = {
        short_code: code,
        status: "ready",
        sha256: sha(bytes),
        bytes: bytes.length,
      };
    return {
      record,
      data: bytes.toString("base64"),
      expected: null,
      validation: mesh_validation_receipt(code, record, sync.identity()),
    };
  });
  await assert.rejects(sync.write_batch(transfers), /disk failure/);
  assert.equal(active, 0);
  assert.equal(store.is_validated("00"), true);
  assert.equal(store.is_validated("01"), false);
  sync.publish_file = durable_replace;
  const append = store.journal.append_many.bind(store.journal);
  store.journal.append_many = (events) => {
    if (events.some((e) => e.type === "observe")) throw Error("commit failure");
    return append(events);
  };
  await assert.rejects(sync.write_batch(transfers), /commit failure/);
  assert.equal(store.journal.pending.has("01"), true);
  await store.close();
  store = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: identity,
    backend: "sqlite",
  }).initialize();
  assert.equal(store.is_validated("00"), true);
  assert.equal(
    store.is_validated("01"),
    false,
    "a durable file alone must not manufacture a validation receipt",
  );
  const retry = new MeshFileSync({
    inventory_store: store,
    capacity: async () => {},
  });
  assert.ok(
    (await retry.write_batch(transfers)).results.every((r) => r.reused),
  );
  assert.equal(store.is_validated("01"), true);
});

test("authenticated peer receipts skip numerical rebuilds only for exact current files; unknown proofs fall back", async (t) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "fracto-peer-validation-"),
  );
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const store = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: identity,
  }).initialize();
  let reads = 0;
  const sync = new MeshFileSync({
    inventory_store: store,
    capacity: async () => {},
    read_tile: async () => {
      reads++;
      return source;
    },
  });
  const bytes = encoded("00"),
    record = {
      short_code: "00",
      status: "ready",
      sha256: sha(bytes),
      bytes: bytes.length,
    };
  const validation = mesh_validation_receipt("00", record, sync.identity());
  const body = {
    data: bytes.toString("base64"),
    record,
    expected: null,
    validation,
  };
  for (const change of [
    { version: 999 },
    { short_code: "01" },
    { sha256: "f".repeat(64) },
    { bytes: 1 },
    { namespace: "f".repeat(32) },
    { source_generation: "other" },
    { profile: {} },
    { extra: true },
  ]) {
    await sync.validate("00", bytes, record, { ...validation, ...change });
  }
  assert.equal(
    reads,
    8,
    "incompatible assertions require the full numerical check",
  );
  await sync.validate("00", bytes, record);
  assert.equal(reads, 9, "no assertion requires the full check");
  await sync.write("00", body);
  assert.equal(reads, 9);
  assert.equal(store.is_validated("00", record.sha256), true);
  assert.deepEqual((await sync.read("00", record)).validation, validation);
  const restarted = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: identity,
  }).initialize();
  assert.equal(
    restarted.is_validated("00", record.sha256),
    true,
    "accepted proof persists only after publication",
  );
  const corrupted = Buffer.from(bytes);
  corrupted[0] ^= 1;
  await assert.rejects(
    sync.validate("01", corrupted, { ...record, short_code: "01" }, validation),
    /mesh_checksum_mismatch/,
  );
  for (const options of [
    { short_code: "02" },
    { source_generation: "other" },
    { namespace: "f".repeat(32) },
    { bounds: { left: 1 } },
  ]) {
    const bad = encoded("01", options),
      badRecord = {
        ...record,
        short_code: "01",
        sha256: sha(bad),
        bytes: bad.length,
      };
    await assert.rejects(
      sync.write("01", {
        data: bad.toString("base64"),
        record: badRecord,
        expected: null,
        validation: mesh_validation_receipt("01", badRecord, sync.identity()),
      }),
      /mesh_source_mismatch|invalid_mesh_file/,
    );
  }
  const malformed = gzipSync(Buffer.from("invalid mesh")),
    badRecord = {
      ...record,
      short_code: "01",
      sha256: sha(malformed),
      bytes: malformed.length,
    };
  await assert.rejects(
    sync.write("01", {
      data: malformed.toString("base64"),
      record: badRecord,
      expected: null,
      validation: mesh_validation_receipt("01", badRecord, sync.identity()),
    }),
    /invalid_mesh_file/,
  );
  await assert.rejects(fs.stat(path.join(root, "01.gz")), { code: "ENOENT" });
  assert.equal(store.is_validated("01", badRecord.sha256), false);
});

test("mesh identity ignores coverage, index timestamps and storage mode, but binds numerical generation", () => {
  assert.equal(
    terrain_namespace({
      ...identity,
      source_mode: "local",
      index_fingerprint: "new",
    }),
    terrain_namespace({
      ...identity,
      source_mode: "remote-cache",
      index_fingerprint: "old",
    }),
  );
  assert.notEqual(
    terrain_namespace(identity),
    terrain_namespace({ source_generation: "changed" }),
  );
});

test("mesh validation checks actual source and every geometry attribute, shortcode, generation and profile", () => {
  const bytes = encoded("00");
  assert.equal(
    validate_mesh_source(bytes, "00", source, identity).bytes,
    bytes,
  );
  assert.throws(
    () => validate_mesh_source(bytes, "01", source, identity),
    /invalid_mesh_file/,
  );
  assert.throws(
    () => validate_mesh_source(bytes, "00", null, identity),
    /mesh_source_unavailable/,
  );
  assert.throws(
    () =>
      validate_mesh_source(bytes, "00", source, { source_generation: "other" }),
    /mesh_source_mismatch/,
  );
  const altered = structuredClone(source);
  altered[0][0][1]++;
  assert.throws(
    () => validate_mesh_source(bytes, "00", altered, identity),
    /mesh_tile_source_mismatch/,
  );
  for (const name of [
    "positions",
    "uvs",
    "indices",
    "patterns",
    "iterations",
  ]) {
    const forged = { ...geometry, [name]: geometry[name].slice() };
    forged[name][0]++;
    const corrupt = encode_terrain_mesh(
      forged,
      decode_terrain_mesh(bytes, false).metadata,
    ).compressed;
    assert.throws(
      () => validate_mesh_source(corrupt, "00", source, identity),
      /mesh_content_mismatch/,
      name,
    );
  }
  const raw = gunzipSync(bytes);
  const header = raw
    .subarray(16, 16 + raw.readUInt32LE(8))
    .toString()
    .replace('"version":1', '"version":2');
  raw.write(header, 16);
  assert.throws(
    () =>
      validate_mesh_source(gzipSync(raw), "00", source, identity, {
        allow_legacy: true,
      }),
    /mesh_profile_mismatch/,
  );
  assert.throws(
    () => validate_mesh_source(legacy("00"), "00", source, identity),
    /mesh_source_mismatch/,
  );
  const recovered = validate_mesh_source(legacy("00"), "00", source, identity, {
    allow_legacy: true,
  });
  assert.equal(recovered.recovered, true);
  assert.deepEqual(
    recovered.bytes,
    encoded("00"),
    "recovery and fresh builds have identical portable bytes",
  );
  assert.equal(
    decode_terrain_mesh(recovered.bytes, false).metadata.namespace,
    terrain_namespace(identity),
  );
});

test("sharing repairs proven stale meshes durably, retains originals, skips failures and retries safely", async (t) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "fracto-sharing-validation-"),
  );
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("fracto-sharing-validation-"));
    await fs.rm(root, { recursive: true, force: true });
  });
  const store = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: identity,
  }).initialize();
  const originals = new Map(
    ["00", "01", "02", "03"].map((code) => [code, legacy(code)]),
  );
  for (const [code, data] of originals)
    await fs.writeFile(path.join(root, `${code}.gz`), data);
  await fs.writeFile(path.join(root, "10.gz"), "broken mesh");
  await store.reconcile();
  assert.equal(store.inventory.summary().stale, 4);
  let unavailable = true,
    changed = true;
  const sync = new MeshFileSync({
    inventory_store: store,
    capacity: async () => {},
    read_tile: async (code) => {
      if (code === "01" && unavailable) throw Error("offline");
      if (code === "02" && changed) {
        const other = structuredClone(source);
        other[0][0][1]++;
        return other;
      }
      return source;
    },
  });
  const blockedBackup = path.join(
    root,
    `03.gz.pre-portable-${sha(originals.get("03"))}`,
  );
  await fs.writeFile(blockedBackup, "retain");
  await assert.rejects(sync.open(), /mesh_snapshot_changed/);
  assert.deepEqual(
    await fs.readFile(path.join(root, "03.gz")),
    originals.get("03"),
  );
  assert.equal(await fs.readFile(blockedBackup, "utf8"), "retain");
  await fs.unlink(blockedBackup);
  let opened = await sync.open();
  assert.equal(opened.catalog.version, 2);
  assert.equal(opened.catalog.source_generation, "remote-default");
  assert.equal(opened.catalog.validation.rejected, 3);
  assert.equal(store.inventory.has_ready("00"), true);
  for (const code of ["00", "03"]) {
    assert.deepEqual(
      await fs.readFile(
        path.join(root, `${code}.gz.pre-portable-${sha(originals.get(code))}`),
      ),
      originals.get(code),
    );
    await read_mesh_file(code, {
      root,
      layout: "shortcode",
      source_identity: identity,
    });
  }
  for (const code of ["01", "02"]) {
    assert.deepEqual(
      await fs.readFile(path.join(root, `${code}.gz`)),
      originals.get(code),
    );
    assert.equal(store.inventory.has_ready(code), false);
  }
  assert.equal(
    await fs.readFile(path.join(root, "10.gz"), "utf8"),
    "broken mesh",
  );
  sync.close(opened.id);
  unavailable = changed = false;
  opened = await sync.open();
  assert.equal(opened.catalog.validation.recovered, 2);
  sync.close(opened.id);
  const restarted = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: { ...identity, index_fingerprint: "newer" },
  }).initialize();
  assert.equal(restarted.inventory.summary().ready, 4);
  opened = await sync.open();
  assert.equal(
    opened.catalog.validation.recovered,
    0,
    "repeated previews do not rewrite current files",
  );
  sync.close(opened.id);
  const bytes = encoded("11"),
    record = { sha256: sha(bytes), bytes: bytes.length };
  const destination = new MeshFileSync({
    inventory_store: store,
    capacity: async () => {},
    read_tile: async () => {
      const other = structuredClone(source);
      other[0][0][1]++;
      return other;
    },
  });
  await assert.rejects(
    destination.write("11", {
      data: bytes.toString("base64"),
      record,
      expected: null,
    }),
    /mesh_tile_source_mismatch/,
  );
  await assert.rejects(fs.stat(path.join(root, "11.gz")), { code: "ENOENT" });
  const replacement = encoded("10");
  await sync.write("10", {
    data: replacement.toString("base64"),
    record: { sha256: sha(replacement), bytes: replacement.length },
    expected: sha("broken mesh"),
  });
  assert.equal(
    await fs.readFile(
      path.join(root, `10.gz.pre-portable-${sha("broken mesh")}`),
      "utf8",
    ),
    "broken mesh",
    "replacement by a good peer also preserves the rejected original",
  );
  assert.equal(store.inventory.has_ready("10"), true);
});
