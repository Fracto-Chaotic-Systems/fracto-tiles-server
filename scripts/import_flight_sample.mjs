// contributors: OpenAI Codex (GPT-6). Offline, local-only v3 bootstrap.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  standaloneV3,
  standaloneRoot as root,
} from "../terrain/StandaloneV3.js";
import { decode_terrain_gzip_v3 } from "@fracto/sdk/terrain/MeshV3.js";
import {
  initialize_mesh_storage,
  mesh_relative_path,
} from "@fracto/sdk/terrain/Paths.js";
import { source_snapshot } from "@fracto/sdk/terrain/SourceSnapshot.js";
import { terrain_namespace } from "@fracto/sdk/terrain/Cache.js";
import { TERRAIN_MESH_PROFILE_V3 as profile } from "@fracto/sdk/terrain/Profile.js";

if (process.env.NODE_ENV !== "development") throw Error("Development only");
const sample = fileURLToPath(
  new URL("../terrain-cache/flight-sample-v3/", import.meta.url),
);
const manifest = await fs.readFile(path.join(sample, "manifest.json"));
const hash = (b) => createHash("sha256").update(b).digest("hex");
if (hash(manifest) !== process.argv[2])
  throw Error("Expected pinned sample manifest");
const { namespace, files } = JSON.parse(manifest);
const generation =
  process.env.FRACTO_TILE_SOURCE_GENERATION || "remote-default";
if (
  terrain_namespace({ source_generation: generation, profile }) !== namespace ||
  files.length !== 75
)
  throw Error("Wrong sample");
const sources = new Map(),
  verified = new Map();
for (const [code, sha] of files) {
  const bytes = await fs.readFile(
    path.join(sample, mesh_relative_path(code, "level")),
  );
  if (hash(bytes) !== sha || verified.has(code))
    throw Error("Invalid mesh digest");
  const { metadata: m } = await decode_terrain_gzip_v3(bytes);
  if (
    m.namespace !== namespace ||
    m.short_code !== code ||
    m.source_generation !== generation
  )
    throw Error("Invalid mesh identity");
  for (const item of [m, ...m.slots.filter(Boolean)]) {
    const prior = sources.get(item.short_code);
    if (prior && prior !== item.source_sha256)
      throw Error("Conflicting sources");
    sources.set(item.short_code, item.source_sha256);
  }
  verified.set(code, { bytes, m });
}
const snapshot = source_snapshot(generation, sources);
for (const [code, { m }] of verified)
  if (!snapshot.matches(code, m)) throw Error("Window mismatch " + code);
await fs.mkdir(root);
await initialize_mesh_storage({ root, namespace_v3: namespace });
await fs.writeFile(
  path.join(root, "sources.json"),
  JSON.stringify({ generation, sources: [...sources] }),
  { flag: "wx" },
);
for (const [code, { bytes }] of verified) {
  const file = path.join(root, mesh_relative_path(code));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes, { flag: "wx" });
}
const store = await standaloneV3({ source_generation: generation });
try {
  for (const [code, sha] of files) await store.confirm_validation(code, sha);
  console.log(store.inventory.summary());
} finally {
  await store.close();
}
