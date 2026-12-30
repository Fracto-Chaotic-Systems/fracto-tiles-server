import { decode_terrain_mesh_v3 } from "@fracto/sdk/terrain/MeshV3Node.js";
import { encode_window_mesh } from "@fracto/sdk/terrain/Cache.js";
import { window_fields } from "@fracto/sdk/terrain/Dependencies.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  fixture_geometry,
  fixture_file,
} from "@fracto/sdk/terrain/V3Fixture.js";
import { terrain_namespace } from "@fracto/sdk/terrain/Cache.js";
import { validate_mesh_source_v3 } from "@fracto/sdk/terrain/MeshV3.js";
import { create_window_reader_v3 } from "@fracto/sdk/terrain/Window.js";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { read_mesh_file } from "@fracto/sdk/terrain/Storage.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { mesh_validation_receipt } from "@fracto/sdk/terrain/PeerValidation.js";
import { durable_replace } from "@fracto/sdk/terrain/DurableFile.js";

const identity = { source_generation: "remote-default" };
const source = Array.from({ length: 256 }, (_, x) =>
  Array.from({ length: 256 }, (_, y) => [2, x + y + 1]),
);
const geometry = fixture_geometry(source);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const encoded = (code, options = {}) =>
  fixture_file(geometry, {
    short_code: code,
    namespace: terrain_namespace(identity),
    source_generation: identity.source_generation,
    ...options,
  }).compressed;
const foreignFile = (code) =>
  fixture_file(geometry, { short_code: code, source_generation: "foreign" }).compressed;

async function group(codes) {
  const window_index = new Map(
    codes.map((code) => [code, geometry.source_sha256]),
  );
  const read = create_window_reader_v3({
    ...identity,
    has: (c) => window_index.has(c),
    read_tile: () => source,
  });
  const files = new Map();
  for (const code of codes) {
    const window = await read(code);
    const { compressed: bytes } = encode_window_mesh(window);
    const fields = window_fields(window.metadata);
    const record = {
      short_code: code,
      status: "ready",
      sha256: sha(bytes),
      bytes: bytes.length,
      ...fields,
    };
    files.set(code, { bytes, record, data: bytes.toString("base64") });
  }
  return { window_index, files };
}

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
    const { window_index, files } = await group([
      "00",
      "01",
      "02",
      "03",
      "10",
      "11",
      "12",
      "13",
    ]);
    store = await new MeshInventoryStore({
      root,
      layout: "shortcode",
      source_identity: identity,
      backend,
      window_index,
    }).initialize();
    const original = foreignFile("00");
    await fs.writeFile(path.join(root, "00.gz"), original);
    await store.observe("00", { force: true });
    let active = 0,
      maximum = 0,
      reservation;
    const sync = new MeshFileSync({
      inventory_store: store,
      read_tile: () => source,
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
        const { bytes, record } = files.get(code);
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
      window_index,
    }).initialize();
    for (const { record } of transfers)
      assert.equal(store.is_validated(record.short_code, record.sha256), true);
    const retry = new MeshFileSync({
      read_tile: () => source,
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
  const { window_index, files } = await group(["00", "01"]);
  store = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: identity,
    backend: "sqlite",
    window_index,
  }).initialize();
  let active = 0;
  const sync = new MeshFileSync({
    inventory_store: store,
    read_tile: () => source,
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
    const { bytes, record } = files.get(code);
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
    window_index,
  }).initialize();
  assert.equal(store.is_validated("00"), true);
  assert.equal(
    store.is_validated("01"),
    false,
    "a durable file alone must not manufacture a validation receipt",
  );
  const retry = new MeshFileSync({
    read_tile: () => source,
    inventory_store: store,
    capacity: async () => {},
  });
  assert.ok(
    (await retry.write_batch(transfers)).results.every((r) => r.reused),
  );
  assert.equal(store.is_validated("01"), true);
});

test("incorrect peer receipts fail closed and missing proofs require full verification", async (t) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "fracto-peer-validation-"),
  );
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const { window_index, files } = await group(["00","011"]);
  const store = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: identity,
    window_index,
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
  const { bytes, record } = files.get("00");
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
    await assert.rejects(
      sync.validate("00", bytes, record, { ...validation, ...change }),
      /mesh_source_mismatch/,
    );
  }
  assert.equal(reads, 0);
  await sync.validate("00", bytes, record);
  assert.equal(reads, 1);
  await sync.write("00", body);
  assert.equal(store.is_validated("00", record.sha256), true);
  assert.deepEqual((await sync.read("00", record)).validation, validation);
  const restarted = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: identity,
    window_index,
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
    { corruptBounds: true },
  ]) {
    let bad = encoded("011", options);
    if (options.corruptBounds) {
      const raw = gunzipSync(bad);
      const offset = raw.indexOf('"bounds"');
      assert.ok(offset >= 0);
      raw.write('"broken"', offset);
      bad = gzipSync(raw);
    }
    const badRecord = {
        ...files.get("011").record,
        short_code: "011",
        sha256: sha(bad),
        bytes: bad.length,
      };
    await assert.rejects(
      sync.write("011", {
        data: bad.toString("base64"),
        record: badRecord,
        expected: null,
        validation: mesh_validation_receipt("011", badRecord, sync.identity()),
      }),
      /mesh_source_mismatch|invalid_mesh_file/,
    );
  }
  const malformed = gzipSync(Buffer.from("invalid mesh")),
    badRecord = {
      ...files.get("011").record,
      short_code: "011",
      sha256: sha(malformed),
      bytes: malformed.length,
    };
  await assert.rejects(
    sync.write("011", {
      data: malformed.toString("base64"),
      record: badRecord,
      expected: null,
      validation: mesh_validation_receipt("011", badRecord, sync.identity()),
    }),
    /invalid_mesh_file/,
  );
  await assert.rejects(fs.stat(path.join(root, "011.gz")), { code: "ENOENT" });
  assert.equal(store.is_validated("011", badRecord.sha256), false);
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

test("v3 validation checks source, all five attributes, code, generation and profile", async () => {
  const bytes = encoded("00");
  const { metadata } = await decode_terrain_mesh_v3(bytes);
  const windowFor = (
    code,
    tile = source,
    generation = identity.source_generation,
  ) =>
    create_window_reader_v3({
      source_generation: generation,
      has: (c) => c === code,
      read_tile: () => tile,
    })(code);
  const window = await windowFor("00");
  const raw = gunzipSync(bytes);
  await validate_mesh_source_v3(raw, window);
  await assert.rejects(windowFor("00", null));
  const altered = structuredClone(source);
  altered[0][0][1]++;
  for (const other of [
    await windowFor("01"),
    await windowFor("00", altered),
    await windowFor("00", source, "other"),
  ])
    await assert.rejects(validate_mesh_source_v3(raw, other));
  for (const name of [
    "heights",
    "validity",
    "tones",
    "patterns",
    "iterations",
  ]) {
    const forged = { ...geometry, [name]: geometry[name].slice() };
    forged[name][0]++;
    const corrupt = fixture_file(forged, metadata).compressed;
    await assert.rejects(validate_mesh_source_v3(gunzipSync(corrupt), window));
  }
  const header = raw.subarray(16, 16 + raw.readUInt32LE(8)).toString();
  raw.write(header.replace('"version":3', '"version":2'), 16);
  await assert.rejects(validate_mesh_source_v3(raw, window));
  await assert.rejects(
    validate_mesh_source_v3(gunzipSync(foreignFile("00")), window),
  );
  await validate_mesh_source_v3(gunzipSync(encoded("00")), window);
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
  const { window_index, files } = await group([
    "00",
    "01",
    "02",
    "03",
    "10",
    "11",
  ]);
  const store = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: identity,
    window_index,
  }).initialize();
  const originals = new Map(
    ["00", "01", "02", "03"].map((code) => [code, foreignFile(code)]),
  );
  for (const [code, data] of originals)
    await fs.writeFile(path.join(root, `${code}.gz`), data);
  await fs.writeFile(path.join(root, "10.gz"), "broken mesh");
  await store.reconcile();
  assert.equal(store.inventory.summary().invalid, 5);
  let unavailable = false,
    changed = false;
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
  const replace = (code) =>
    sync.write(code, {
      ...files.get(code),
      expected: sha(originals.get(code)),
    });
  await assert.rejects(replace("03"), /mesh_snapshot_changed/);
  assert.deepEqual(
    await fs.readFile(path.join(root, "03.gz")),
    originals.get("03"),
  );
  assert.equal(await fs.readFile(blockedBackup, "utf8"), "retain");
  await fs.unlink(blockedBackup);
  await store.activate_index(window_index);
  unavailable = true;
  await assert.rejects(replace("00"), /mesh_source_unavailable/);
  unavailable = false;
  await store.activate_index(window_index);
  changed = true;
  await assert.rejects(
    replace("00"),
    /mesh_source_unavailable|mesh_content_mismatch|mesh_source_mismatch/,
  );
  await store.activate_index(window_index);
  changed = false;
  await replace("00");
  await replace("03");
  let opened = await sync.open();
  assert.equal(opened.catalog.version, 5);
  assert.equal(opened.catalog.source_generation, "remote-default");
  assert.equal(store.inventory.summary().invalid, 3);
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
  await replace("01");
  await replace("02");
  opened = await sync.open();
  assert.equal(opened.catalog.validation.recovered, 0);
  sync.close(opened.id);
  const restarted = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    source_identity: { ...identity, index_fingerprint: "newer" },
    window_index,
  }).initialize();
  assert.equal(restarted.inventory.summary().ready, 4);
  opened = await sync.open();
  assert.equal(
    opened.catalog.validation.recovered,
    0,
    "repeated previews do not rewrite current files",
  );
  sync.close(opened.id);
  const { bytes, record } = files.get("11");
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
    /mesh_source_unavailable|mesh_source_mismatch|mesh_content_mismatch/,
  );
  await assert.rejects(fs.stat(path.join(root, "11.gz")), { code: "ENOENT" });
  const replacement = files.get("10");
  await sync.write("10", {
    data: replacement.data,
    record: replacement.record,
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
