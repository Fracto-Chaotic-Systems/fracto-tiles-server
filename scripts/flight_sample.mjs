// contributors: OpenAI Codex (GPT-6), local performance sample requested by Mike Hall.
import express from "express";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { MeshInventory } from "@fracto/sdk/terrain/Inventory.js";
import { mesh_relative_path } from "@fracto/sdk/terrain/Paths.js";
import { TERRAIN_MESH_PROFILE_V3 as profile } from "@fracto/sdk/terrain/Profile.js";
import { decode_terrain_gzip_v3 } from "@fracto/sdk/terrain/MeshV3.js";
import { create_mesh_handler } from "../terrain/Access.js";
import { create_runtime_terrain_handler } from "../terrain/Runtime.js";

const root = fileURLToPath(
  new URL("../terrain-cache/flight-sample-v3/", import.meta.url),
);
const layout = "level";
const source_identity = { source_generation: "remote-default", profile };
const inventory = new MeshInventory(source_identity);
const { namespace, files } = JSON.parse(
  await fs.readFile(path.join(root, "manifest.json"), "utf8"),
);
if (
  namespace !== inventory.namespace ||
  !Array.isArray(files) ||
  !files.length ||
  files.length > 128
)
  throw Error("Invalid local sample manifest");
const digests = new Map();
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const filename = (code) => path.join(root, mesh_relative_path(code, layout));
for (const [code, sha256] of files) {
  if (!/^[01][0-3]{2,9}$/.test(code) || digests.has(code))
    throw Error("Invalid sample code");
  const bytes = await fs.readFile(filename(code));
  if (digest(bytes) !== sha256) throw Error("Sample checksum mismatch " + code);
  const { metadata } = await decode_terrain_gzip_v3(bytes);
  if (metadata.namespace !== namespace || metadata.short_code !== code)
    throw Error("Sample identity mismatch " + code);
  inventory.upsert({
    short_code: code,
    namespace,
    sha256,
    compressed_bytes: bytes.length,
    dependency_current: true,
    neighbor_mask: metadata.neighbor_mask,
    window_sha256: metadata.window_sha256,
  });
  digests.set(code, sha256);
}
const host = "127.0.0.1",
  port = 3194;
const base = "/api/tiles";
if (process.argv[2] === "serve") {
  const app = express();
  const origins = new Set([
    "http://localhost:3106",
    "http://127.0.0.1:3106",
    "http://[::1]:3106",
  ]);
  app.use((req, res, next) => {
    const origin = req.get("Origin");
    if (origin && !origins.has(origin)) return res.sendStatus(403);
    if (origin) res.set("Access-Control-Allow-Origin", origin).vary("Origin");
    next();
  });
  app.get(base + "/mesh_inventory", (_req, res) =>
    res.json(inventory.summary()),
  );
  // The fixture's entire spatial index consists of the sampled records.
  app.get(
    base + "/mesh_terrain",
    create_runtime_terrain_handler(
      inventory,
      (...args) => inventory.tiles_in_scope(...args).length,
    ),
  );
  const read = create_mesh_handler({
    root,
    layout,
    source_identity,
    inventory_store: {
      inventory,
      v3: true,
      is_validated: (code, sha) => digests.get(code) === sha,
      async observe() {
        throw Error("Read-only sample changed");
      },
    },
  });
  app.get(base + "/meshes/:short_code", (req, res) => {
    if (!digests.has(req.params.short_code)) return res.sendStatus(404);
    return read(req, res);
  });
  app.listen(port, host, () =>
    console.log("Flight sample", host, port, inventory.summary().ready),
  );
} else if (process.argv[2] === "bench") {
  // Warm filesystem and process. HTTP results include reading the full body.
  const url = (code) =>
    "http://" +
    host +
    ":" +
    port +
    base +
    "/meshes/" +
    code +
    "?namespace=" +
    namespace +
    "&profile=3";
  async function http(code) {
    const r = await fetch(url(code), {
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (!r.ok) throw Error(code + " HTTP " + r.status);
    return Buffer.from(await r.arrayBuffer());
  }
  async function measure(stage, width, read) {
    const queue = files.values(),
      times = [];
    let transferred = 0;
    const start = performance.now();
    await Promise.all(
      Array.from({ length: width }, async () => {
        for (const [code, sha] of queue) {
          const t = performance.now();
          const bytes = await read(code);
          times.push(performance.now() - t);
          if (digest(bytes) !== sha) throw Error("Wrong bytes " + code);
          transferred += bytes.length;
        }
      }),
    );
    const elapsed = performance.now() - start;
    times.sort((a, b) => a - b);
    const percentile = (p) =>
      +times[Math.ceil(p * times.length) - 1].toFixed(2);
    console.log(
      JSON.stringify({
        stage,
        width,
        files: times.length,
        bytes: transferred,
        p50_ms: percentile(0.5),
        p95_ms: percentile(0.95),
        total_ms: Math.round(elapsed),
        files_s: Math.round((times.length * 1000) / elapsed),
      }),
    );
  }
  await http(files[0][0]);
  const disk = (code) => fs.readFile(filename(code));
  await measure("disk", 1, disk);
  await measure("disk+inflate", 1, async (code) => {
    const bytes = await disk(code);
    await decode_terrain_gzip_v3(bytes);
    return bytes;
  });
  for (const width of [1, 4]) await measure("http", width, http);
} else throw Error("Expected serve or bench");
