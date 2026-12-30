import { v3Files } from "./v3_files.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import {
  fixture_geometry,
  fixture_file,
} from "@fracto/sdk/terrain/V3Fixture.js";
import { TERRAIN_MESH_PROFILE } from "@fracto/sdk/terrain/Profile.js";
import {
  cache_terrain_plan,
  terrain_namespace,
} from "@fracto/sdk/terrain/Cache.js";
import { MeshFileSync } from "../terrain/Sync.js";

const identity = { source_generation: "receipt-tests" };
const source = Array.from({ length: 256 }, () =>
  Array.from({ length: 256 }, () => [2, 42]),
);
const mesh = fixture_geometry(source);
const encode = (code, variant = "a") =>
  fixture_file(mesh, {
    short_code: code,
    namespace: terrain_namespace(identity),
    source_generation: identity.source_generation,
    variant,
  }).compressed;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fixture = async (t) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "fracto-validation-receipts-"),
  );
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("fracto-validation-receipts-"));
    await fs.rm(root, { recursive: true, force: true });
  });
  const { options, read } = await v3Files(root, "shortcode", identity, source, [
    "00",
    "011",
  ]);
  const store = await new MeshInventoryStore(options).initialize();
  const write = async (code, variant) =>
    fs.writeFile(path.join(root, `${code}.gz`), encode(code, variant));
  let reads = 0;
  const make = (owner = store) =>
    new MeshFileSync({
      inventory_store: owner,
      capacity: async () => {},
      read_tile: async () => {
        reads++;
        return source;
      },
    });
  return { root, read, options, store, write, make, reads: () => reads };
};
const catalog = async (sync) => {
  const opened = await sync.open();
  sync.close(opened.id);
  return opened.catalog;
};

test("a source validation receipt survives restart and avoids numerical reads and gzip decoding on later previews", async (t) => {
  const f = await fixture(t);
  await f.write("00");
  const first = await catalog(f.make());
  assert.equal(first.validation.verified, 1);
  assert.equal(f.reads(), 1);
  assert.equal(f.store.is_validated("00"), true);
  const warm = await new MeshInventoryStore(f.options).initialize();
  assert.equal(warm.is_validated("00"), true);
  const sync = f.make(warm);
  sync.read_bytes = async () => {
    throw Error("Trusted catalog must not read gzip payloads");
  };
  const readFile = fs.readFile.bind(fs);
  const spy = t.mock.method(fs, "readFile", async (...args) => {
    if (String(args[0]).endsWith(".gz"))
      throw Error("Trusted reconciliation must only stat the file");
    return readFile(...args);
  });
  const next = await catalog(sync);
  assert.equal(next.validation.trusted, 1);
  assert.equal(next.validation.verified, 0);
  assert.equal(f.reads(), 1);
  spy.mock.restore();
});

test("changed, corrupt and missing files invalidate trust; imports earn receipts and identical retries reuse them", async (t) => {
  const f = await fixture(t),
    sync = f.make();
  await f.write("00");
  await catalog(sync);
  const old = f.store.inventory.get("00").sha256;
  await f.write("00", "changed");
  const changed = await catalog(sync);
  assert.equal(changed.validation.verified, 0);
  assert.equal(f.store.is_validated("00"), false);
  assert.equal(f.store.inventory.get("00").status, "invalid");
  assert.equal(f.reads(), 1);
  assert.notEqual(f.store.inventory.get("00").sha256, old);
  const bytes = encode("011"),
    { neighbor_mask, window_sha256 } = (await f.read("011")).metadata,
    record = {
      short_code: "011",
      status: "ready",
      neighbor_mask,
      window_sha256,
      sha256: sha(bytes),
      bytes: bytes.length,
    };
  await sync.write("011", {
    data: bytes.toString("base64"),
    record,
    expected: null,
  });
  assert.equal(f.store.is_validated("011"), true);
  assert.equal(f.reads(), 2);
  assert.equal((await catalog(sync)).validation.trusted, 1);
  assert.equal(
    (
      await sync.write("011", {
        data: bytes.toString("base64"),
        record,
        expected: null,
      })
    ).reused,
    true,
  );
  await sync.read("011", record);
  assert.equal(f.reads(), 2);
  await fs.writeFile(path.join(f.root, "011.gz"), "corrupt");
  await assert.rejects(sync.read("011", record), /mesh_checksum_mismatch/);
  assert.equal(f.store.is_validated("011"), false);
  await fs.unlink(path.join(f.root, "00.gz"));
  await catalog(sync);
  assert.equal(f.store.is_validated("00"), false);
  assert.equal(f.store.inventory.has("00"), false);
});

test("receipt loss, incompatible source generations and validator versions require full validation again", async (t) => {
  const f = await fixture(t);
  await f.write("00");
  await catalog(f.make());
  const snapshot = JSON.parse(await fs.readFile(f.store.journal.snapshot_file));
  delete snapshot.validations; // Old snapshots are compatible, but carry no proof.
  await fs.writeFile(f.store.journal.snapshot_file, JSON.stringify(snapshot));
  let owner = await new MeshInventoryStore(f.options).initialize();
  assert.equal(owner.is_validated("00"), false);
  await catalog(f.make(owner));
  assert.equal(f.reads(), 2);
  owner.journal.validations.get("00").version = 0;
  await owner.journal.checkpoint();
  owner = await new MeshInventoryStore(f.options).initialize();
  assert.equal(owner.is_validated("00"), false);
  await catalog(f.make(owner));
  assert.equal(f.reads(), 3);
  await assert.rejects(
    async () =>
      new MeshInventoryStore({
        ...f.options,
        source_identity: { source_generation: "other" },
      }).initialize(),
    /Mesh store metadata does not match/,
  );
});

test("journal replay retains proof, but a torn journal or failed receipt append never creates trust", async (t) => {
  const f = await fixture(t);
  await f.write("00");
  await f.store.reconcile();
  const checksum = f.store.inventory.get("00").sha256;
  const append = f.store.journal.append.bind(f.store.journal);
  f.store.journal.append = async () => {
    throw Error("receipt disk failure");
  };
  await assert.rejects(
    f.store.confirm_validation("00", checksum),
    /receipt disk failure/,
  );
  assert.equal(f.store.is_validated("00"), false);
  f.store.journal.append = append;
  await f.store.confirm_validation("00", checksum); // Durable journal, not checkpointed.
  let owner = await new MeshInventoryStore(f.options).initialize();
  assert.equal(owner.is_validated("00"), true);
  await owner.begin("00", owner.inventory.get("00"));
  assert.equal(owner.is_validated("00"), false);
  await owner.recover_pending();
  assert.equal(
    owner.is_validated("00"),
    false,
    "recovering an interrupted write cannot invent a source-validation receipt",
  );
  await catalog(f.make(owner));
  assert.equal(owner.is_validated("00"), true);
  await fs.appendFile(owner.journal.journal_file, '{"sequence":');
  owner = await new MeshInventoryStore(f.options).initialize();
  assert.equal(owner.is_validated("00"), false);
  await catalog(f.make(owner));
  assert.equal(owner.is_validated("00"), true);
});

test("fresh local builds earn trust through the publication handshake; reused unverified files do not", async (t) => {
  const f = await fixture(t);
  const build = (force_rebuild = false) =>
    cache_terrain_plan({
      plan: {
        kind: "region",
        level: 2,
        region: { scope: 1 },
        tiles: [{ short_code: "00", force_rebuild }],
        missing_tiles: [],
      },
      cache_root: f.root,
      mesh_layout: "shortcode",
      source_identity: identity,
      read_tile: async () => source,
      window_index: f.options.window_index,
      before_write: (code, record) => f.store.begin(code, record),
      after_tile: (code, evidence) =>
        f.store.observe(code, { complete: true, ...evidence }),
    });
  await build();
  assert.equal(f.store.is_validated("00"), true);
  assert.equal((await catalog(f.make())).validation.trusted, 1);
  assert.equal(f.reads(), 0);
  f.store.journal.validations.clear();
  assert.equal((await build()).reused, 1);
  assert.equal(f.store.is_validated("00"), false);
  await catalog(f.make());
  assert.equal(f.reads(), 1);
  assert.equal(
    (await build(true)).created,
    1,
    "a rejected header cannot prevent an explicit reconstruction",
  );
  assert.equal(f.store.is_validated("00"), true);
});

test(
  "source-check progress is separate from scanning and counts trusted receipts",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    await f.write("00");
    await catalog(f.make());
    await f.write("011");
    let entered, release;
    const waiting = new Promise((resolve) => {
      entered = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const sync = new MeshFileSync({
      inventory_store: f.store,
      capacity: async () => {},
      read_tile: async () => {
        entered();
        await gate;
        return source;
      },
    });
    const opened = sync.start();
    try {
      await waiting;
      const state = sync.status(opened.id);
      assert.equal(state.stage, "validating");
      assert.equal(state.files_total, 2);
      assert.equal(
        state.files_checked,
        1,
        "the scan's count of two cannot mask validation progress",
      );
      assert.equal(state.trusted, 1);
      assert.equal(state.verified, 0);
    } finally {
      release();
      await sync.sessions.get(opened.id).completion;
      sync.close(opened.id);
    }
  },
);

test("a changed mesh build profile invalidates persisted source-validation receipts", async (t) => {
  const f = await fixture(t);
  await f.write("00");
  await catalog(f.make());
  await assert.rejects(
    async () =>
      new MeshInventoryStore({
        ...f.options,
        source_identity: {
          ...identity,
          profile: { ...TERRAIN_MESH_PROFILE, smoothing: "changed" },
        },
      }).initialize(),
    /Unsupported terrain profile/,
  );
  assert.equal(f.store.is_validated("00"), true);
});
