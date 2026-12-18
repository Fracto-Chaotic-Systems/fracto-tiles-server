// Exercise the publisher on copies only. No production inventory or network access.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import {
  MESH_DIRECTORY,
  mesh_relative_path,
} from "@fracto/sdk/terrain/Paths.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { LegacyRecovery } from "../terrain/LegacyRecovery.js";
import { digest } from "../terrain/Publication.js";
const codes = [...new Set(process.argv.slice(2))];
if (!codes.length || codes.length > 32)
  throw Error("Supply 1-32 legacy short codes");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "fracto-recovery-pilot-"));
const file = (code) => mesh_relative_path(code, "shortcode");
const opts = {
  root,
  layout: "shortcode",
  source_identity: {
    source_generation:
      process.env.FRACTO_TILE_SOURCE_GENERATION || "remote-default",
  },
  backend: "sqlite",
};
const original = new Map();
async function read_tile(code) {
  return JSON.parse(
    gunzipSync(await fs.readFile(path.join(MESH_DIRECTORY, "..", file(code))), {
      maxOutputLength: 16777216,
    }),
  );
}
let store;
async function open() {
  store = await new MeshInventoryStore(opts).initialize();
  return new LegacyRecovery(
    new MeshFileSync({ inventory_store: store, read_tile }),
  );
}
try {
  for (const code of codes) {
    const rel = file(code),
      target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(MESH_DIRECTORY, rel), target);
    original.set(code, digest(await fs.readFile(target)));
  }
  let recovery = await open();
  const run = async (action, state) => {
    const rows = await recovery.batch({ action, codes });
    assert.equal(rows.length, codes.length);
    for (const row of rows) assert.equal(row.state, state, row.code);
    console.log(action, state, rows.length, store.inventory.summary().ready);
  };
  await run("inspect", "recoverable");
  await run("apply", "recovered");
  await store.close();
  recovery = await open();
  await run("apply", "current");
  for (const code of codes) assert.ok(store.is_validated(code));
  await run("rollback", "rolled_back");
  for (const code of codes) {
    assert.equal(
      digest(await fs.readFile(path.join(root, file(code)))),
      original.get(code),
    );
    assert.equal(store.inventory.get(code).status, "stale");
  }
  console.log("All originals restored in disposable pilot");
} finally {
  await store?.close();
  if (
    path.dirname(root) === path.resolve(os.tmpdir()) &&
    path.basename(root).startsWith("fracto-recovery-pilot-")
  )
    await fs.rm(root, { recursive: true, force: true });
}
