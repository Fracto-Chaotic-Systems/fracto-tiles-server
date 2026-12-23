import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { trace_activity } from "@fracto/sdk/utils/TelemetryContext.js";
import { gunzipSync } from "node:zlib";
import {
  encode_terrain_mesh,
  encode_window_mesh,
} from "@fracto/sdk/terrain/Cache.js";
import { build_terrain_tile } from "@fracto/sdk/terrain/Mesh.js";
import { pack_terrain_mesh } from "@fracto/sdk/terrain/Pack.js";
import { validate_mesh_source } from "@fracto/sdk/terrain/Validation.js";

// One reusable CPU lane keeps gzip and numerical comparisons off the HTTP event loop.
function compute(
  { operation, json, metadata, code, identity, bytes, window },
  timing,
) {
  if (window) {
    if (operation === "audit")
      return import("./MigrationInput.js").then(({ audit_input }) =>
        audit_input(window, bytes),
      );
    if (operation === "build")
      return encode_window_mesh(window, undefined, timing);
    if (operation === "verify" && bytes)
      return encode_window_mesh(window, bytes, timing);
    throw Error("Unsupported window operation");
  }
  const tile = JSON.parse(json);
  if (operation === "recover")
    return validate_mesh_source(Buffer.from(bytes), code, tile, identity, {
      allow_legacy: true,
    });
  const geometry = build_terrain_tile(tile);
  if (operation === "build")
    return encode_terrain_mesh(geometry, metadata).compressed;
  const raw = gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 });
  if (!raw.equals(pack_terrain_mesh(geometry, metadata))) return false;
  return {
    raw_bytes: raw.length,
    vertex_count: geometry.vertex_count,
    triangle_count: geometry.triangle_count,
    source_sha256: geometry.source_sha256,
  };
}
if (!isMainThread)
  parentPort.on("message", async (task) => {
    try {
      const timing = {};
      parentPort.postMessage({ result: await compute(task, timing), timing });
    } catch (e) {
      parentPort.postMessage({ error: e.code || "invalid_mesh" });
    }
  });
let worker,
  chain = Promise.resolve();
export function compute_mesh(task, metrics) {
  return trace_activity(
    task.operation === "build" ? "mesh.build" : "mesh.validate",
    () => compute_observed(task, metrics),
  );
}
function compute_observed(task, metrics) {
  const queued = performance.now();
  const next = chain.then(
    () =>
      new Promise((resolve, reject) => {
        const start = performance.now();
        metrics?.record("compute_wait_ms", start - queued);
        const w = (worker ??= new Worker(new URL(import.meta.url)));
        w.ref();
        const timer = setTimeout(() => w.terminate(), 30000);
        function cleanup() {
          clearTimeout(timer);
          w.off("message", message);
          w.off("error", failure);
          w.off("exit", failure);
          w.unref();
        }
        function failure() {
          cleanup();
          worker = null;
          reject(Error("mesh worker stopped"));
        }
        function message({ error, result, timing }) {
          metrics?.record(
            task.operation === "build" ? "build_ms" : "validate_ms",
            performance.now() - start,
          );
          for (const [stage, ms] of Object.entries(timing || {}))
            if (stage.endsWith("_ms")) metrics?.record(stage, ms);
            else metrics?.count?.(stage, 0, ms);
          cleanup();
          if (error)
            reject(Object.assign(Error(error), { code: error, status: 422 }));
          else resolve(result);
        }
        w.once("message", message);
        w.once("error", failure);
        w.once("exit", failure);
        w.postMessage(task);
      }),
  );
  chain = next.catch(() => {});
  return next;
}
