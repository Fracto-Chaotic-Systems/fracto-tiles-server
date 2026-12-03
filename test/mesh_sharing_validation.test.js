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
