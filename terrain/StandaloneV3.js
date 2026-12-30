// contributors: OpenAI Codex (GPT-6), standalone v3 inventory.
import fs from "node:fs/promises";
import path from "node:path";
import { MESH_DIRECTORY } from "@fracto/sdk/terrain/Paths.js";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { TERRAIN_MESH_PROFILE_V3 as profile } from "@fracto/sdk/terrain/Profile.js";

// A standalone inventory must never open a coordinated operator's store.
export const standaloneRoot = MESH_DIRECTORY + "-standalone-v3";

export async function standaloneV3(source, root = standaloneRoot) {
  const snapshot = await fs
    .readFile(path.join(root, "sources.json"), "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return { generation: source.source_generation, sources: [] };
    });
  if (snapshot.generation !== source.source_generation)
    throw Error("Standalone mesh source generation changed");
  return new MeshInventoryStore({
    root,
    backend: "sqlite",
    source_identity: { ...source, terrain_profile: profile },
    window_index: new Map(snapshot.sources),
  }).initialize();
}
