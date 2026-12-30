// contributors: OpenAI Codex (GPT-6), local performance sample requested by Mike Hall.
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mesh_relative_path } from "@fracto/sdk/terrain/Paths.js";
import { decode_terrain_gzip_v3 } from "@fracto/sdk/terrain/MeshV3.js";

const root = fileURLToPath(
  new URL("../terrain-cache/flight-sample-v3/", import.meta.url),
);
const { namespace, files } = JSON.parse(
  await fs.readFile(path.join(root, "manifest.json"), "utf8"),
);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const host = "127.0.0.1",
  port = 3104;
const filename = (code) => path.join(root, mesh_relative_path(code, "level"));
if (process.argv[2] !== "bench") throw Error("Expected bench");
// Warm filesystem and process. HTTP results include reading the full body.
const url = (code) =>
  "http://" +
  host +
  ":" +
  port +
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
  const percentile = (p) => +times[Math.ceil(p * times.length) - 1].toFixed(2);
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
