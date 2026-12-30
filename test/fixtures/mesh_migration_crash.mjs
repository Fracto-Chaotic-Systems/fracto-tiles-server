// Run only against the temporary store created by mesh_correction.test.js.
import fs from "node:fs/promises";
import path from "node:path";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { Production } from "../../terrain/Production.js";
import { MeshFileSync } from "../../terrain/Sync.js";

const [, , root, phase] = process.argv;
if (
  !root ||
  !path.basename(root).startsWith("fracto-c6-") ||
  !["before", "after"].includes(phase)
)
  throw Error("Expected isolated crash fixture");
import { createHash } from "node:crypto";
const tile = Array.from({ length: 256 }, () => Array(256).fill([0, 7]));
const store = await new MeshInventoryStore({
  root,
  layout: "shortcode",
  source_identity: { source_generation: "audit" },
  backend: "sqlite",
  window_index: new Map([
    ["02", createHash("sha256").update(JSON.stringify(tile)).digest("hex")],
  ]),
}).initialize();
store.flight = true;
const p = new Production(
  new MeshFileSync({ inventory_store: store, read_tile: () => tile }),
);
const rename = fs.rename;
fs.rename = async (from, to) => {
  if (to !== path.join(root, "02.gz")) return rename(from, to);
  if (!store.journal.pending.has("02")) throw Error("Missing durable intent");
  if (phase === "before") process.exit(77);
  await rename(from, to);
  process.exit(78);
};
await p.migration.correct({ id: "crash" });
throw Error("Expected rename");
