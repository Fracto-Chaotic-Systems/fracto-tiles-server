import { window_codec } from "@fracto/sdk/terrain/WindowCodec.js";
import { same_window } from "@fracto/sdk/terrain/Dependencies.js";
import { MeshFileSync } from "./Sync.js";
import { publish } from "./Publication.js";
import path from "node:path";
import {
  begin_activity,
  telemetry_runtime,
} from "@fracto/sdk/utils/TelemetryContext.js";
import { Worker } from "node:worker_threads";
import { randomUUID, createHash } from "node:crypto";
import { MESH_DIRECTORY } from "@fracto/sdk/terrain/Paths.js";

const ACTIVE = ["queued", "running", "stopping"];
const snapshot = (job) => ({
  id: job.id,
  ...(job.boundary_policy && {
    boundary_policy: job.boundary_policy,
    namespace: job.namespace,
    profile: job.profile,
    preview_sha256: job.preview_sha256,
  }),
  bailiwick_id: job.plan.bailiwick_id,
  status: job.status,
  level: job.plan.level,
  native_resolution: job.plan.native_resolution,
  total: job.total,
  missing: job.missing,
  processed: job.processed,
  created: job.created,
  reused: job.reused,
  failed: job.failed,
  short_code: job.short_code || null,
  preview_short_code: job.preview_short_code || null,
  result: job.result || null,
  error: job.error || null,
});

/** One queue shares the inventory owner across bailiwick tests and manual transforms. */
export function create_mesh_job_queue({
  source_identity,
  cache_root = MESH_DIRECTORY,
  inventory_store = null,
  create_worker = (workerData) =>
    new Worker(new URL(import.meta.resolve("@fracto/sdk/terrain/Worker.js")), {
      workerData,
    }),
  timeout_ms = 10 * 60 * 1000,
} = {}) {
  const windowed = Boolean(inventory_store?.inventory?.windowed);
  const sync = windowed ? new MeshFileSync({ inventory_store }) : null;
  const jobs = new Map(),
    queue = [];
  let active = false;
  const pump = () => {
    if (active || !queue.length) return;
    active = true;
    const job = queue.shift();
    job.status = "running";
    job.telemetry.event("started");
    let worker,
      timer,
      finished = false,
      finish_promise;
    const finish = (error, result) => {
      if (finish_promise) return finish_promise;
      finished = true;
      clearTimeout(timer);
      finish_promise = (async () => {
        try {
          if (worker) await worker.terminate();
          await inventory_store?.recover_pending();
          if (job.plan.kind === "region" && inventory_store) {
            const saved = job.plan.tiles.filter((tile) =>
              inventory_store.inventory.has_ready(tile.short_code),
            ).length;
            job.created = Math.max(job.created, saved - job.reused);
            job.processed = Math.max(job.processed, saved + job.failed);
          }
        } catch (failure) {
          error = failure;
        }
        job.status = error ? "failed" : result.status;
        if (error) job.telemetry.error(error);
        job.telemetry.end(
          error
            ? "failed"
            : result.status === "cancelled"
              ? "canceled"
              : "completed",
        );
        if (error)
          job.error =
            error.code === "MESH_CAPACITY"
              ? "Insufficient space for meshes"
              : "Terrain cache construction failed";
        else job.result = result;
        // Terminal records retain counters, not potentially hundreds of thousands of tile objects.
        job.plan = { ...job.plan, tiles: [] };
        delete job.stop;
        active = false;
        pump();
      })();
      return finish_promise;
    };
    job.stop = () => {
      job.status = "stopping";
      return finish(null, { status: "cancelled" });
    };
    try {
      const policyRevision = inventory_store?.levelPolicy?.state.revision;
      const guard = () => {
        if (finished) throw Error("Mesh job cancelled");
        inventory_store?.levelPolicy?.require(job.plan.level);
        if (inventory_store?.levelPolicy?.state.revision !== policyRevision)
          throw Error("Mesh policy changed");
      };
      const windowRequest = async (request) => {
        const { short_code: code } = request;
        guard();
        if (request.action === "window") {
          const index = inventory_store.window_index;
          const codes = [
            code,
            ...window_codec(inventory_store.inventory.profile)
              .layout(code)
              .slots.filter(Boolean)
              .map((s) => s.short_code),
          ];
          return {
            codes: [...new Set(codes)].filter((c) => {
              const present = index.has(c);
              if (typeof present !== "boolean") throw Error("Unknown coverage");
              return present;
            }),
            record: inventory_store.inventory.get(code),
            ...(inventory_store.v3 && {
              validated: inventory_store.is_validated(code),
            }),
          };
        }
        if (request.action !== "commit")
          throw Error("Invalid window worker request");
        await inventory_store.enqueue(async () => {
          guard();
          const index = inventory_store.window_index;
          if (!request.reuse && index?.indexed?.(code)) {
            // Only the local compute worker returns these numerical hashes.
            const {source_sha256, slots} = request.metadata;
            index.observe(code, source_sha256);
            for (const slot of slots) {
              if (slot) index.observe(slot.short_code, slot.source_sha256);
            }
          }
          inventory_store.assert_window(code, request);
          if (request.reuse) {
            const record = inventory_store.inventory.get(code);
            if (
              (inventory_store.v3 &&
                !inventory_store.is_validated(code, request.sha256)) ||
              record?.status !== "ready" ||
              request.sha256 !== record.sha256 ||
              !same_window(record, request)
            )
              throw Error("Mesh changed");
            return;
          }
          await publish(
            sync,
            code,
            Buffer.from(request.compressed),
            request.expected,
            guard,
            true,
            request.metadata,
            guard,
          );
        });
      };
      worker = create_worker({
        telemetryContext: job.telemetry.context,
        telemetryObservation: telemetry_runtime()?.workerObservation || null,
        plan: {
          ...job.plan,
          tiles: job.plan.tiles.map((tile) => ({
            ...tile,
            force_rebuild: ["invalid", "stale"].includes(
              inventory_store?.inventory?.get?.(tile.short_code)?.status,
            ),
          })),
        },
        source_identity: windowed
          ? inventory_store.source_identity
          : source_identity,
        ...(windowed ? { windowed, mesh_layout: inventory_store.layout } : {}),
        cache_root: path.resolve(windowed ? inventory_store.root : cache_root),
        maintain_inventory: Boolean(inventory_store),
      });
      worker.on("message", (message) => {
        if (finished) return;
        if (message.telemetryEvent) {
          // The worker emits through this process's private spool and identity.
          telemetry_runtime()?.relay(message.telemetryEvent);
        } else if (message.inventory_request) {
          const request = message.inventory_request;
          const operation = windowed
            ? () => windowRequest(request)
            : request.action === "begin"
              ? () => {
                  inventory_store?.levelPolicy?.require(job.plan.level);
                  if (
                    inventory_store?.levelPolicy &&
                    inventory_store.levelPolicy.state.revision !==
                      policyRevision
                  )
                    throw new Error("Mesh policy changed");
                  return inventory_store.begin(request.short_code);
                }
              : request.action === "observe"
                ? () =>
                    inventory_store.observe(request.short_code, {
                      complete: true,
                      validated_sha256: request.validated_sha256,
                    })
                : () =>
                    Promise.reject(new Error("Unknown inventory operation"));
          Promise.resolve()
            .then(operation)
            .then(
              (value) => {
                if (!finished)
                  worker.postMessage({
                    inventory_response: { id: request.id, value },
                  });
              },
              (error) => {
                if (!finished)
                  worker.postMessage({
                    inventory_response: {
                      id: request.id,
                      error: true,
                      code: error.code,
                    },
                  });
              },
            );
        } else if (message.progress && !message.progress.warning) {
          if (message.progress.mesh_ready) {
            job.preview_short_code = message.progress.short_code;
            if (windowed) job.preview_sha256 = message.progress.sha256;
          }
          const { processed, created, reused, failed, short_code } =
            message.progress;
          Object.assign(job, {
            processed,
            created,
            reused,
            failed,
            short_code,
          });
        } else if (message.error)
          finish(
            Object.assign(new Error(message.error), { code: message.code }),
          );
        else if (message.result) finish(null, message.result);
      });
      worker.on("error", finish);
      worker.on("exit", () => {
        if (!finished) finish(new Error("Worker exited early"));
      });
      timer = setTimeout(
        () => finish(new Error("Terrain cache job timed out")),
        timeout_ms,
      );
      timer.unref?.();
    } catch (error) {
      finish(error);
    }
  };
  return {
    busy() {
      return active || queue.length > 0;
    },
    enqueue(plan) {
      inventory_store?.levelPolicy?.require(plan.level);
      if (inventory_store?.sync_owner)
        throw Object.assign(new Error("Mesh synchronization is in progress"), {
          status: 409,
        });
      const identity = createHash("sha256")
        .update(JSON.stringify(plan))
        .digest("hex");
      for (const job of jobs.values())
        if (job.identity === identity && ACTIVE.includes(job.status))
          return snapshot(job);
      if (
        [...jobs.values()].filter((job) => ACTIVE.includes(job.status))
          .length >= 8
      )
        throw Object.assign(new Error("Terrain cache queue is full"), {
          status: 429,
        });
      while (jobs.size >= 50) {
        const oldest = [...jobs.values()].find(
          (job) => !ACTIVE.includes(job.status),
        );
        if (!oldest) break;
        jobs.delete(oldest.id);
      }
      const job = {
        telemetry: begin_activity("mesh.queue", { phase: "queued" }),
        id: randomUUID(),
        identity,
        profile: windowed ? inventory_store.inventory.profile : undefined,
        namespace: windowed ? inventory_store.inventory.namespace : undefined,
        boundary_policy: windowed
          ? inventory_store.inventory.profile.boundary_policy
          : undefined,
        plan,
        total: plan.tiles.length,
        missing: plan.missing_tiles.length,
        status: "queued",
        processed: 0,
        created: 0,
        reused: 0,
        failed: 0,
      };
      jobs.set(job.id, job);
      queue.push(job);
      pump();
      return snapshot(job);
    },
    get(id) {
      const job = jobs.get(id);
      return job ? snapshot(job) : null;
    },
    async cancel(id) {
      const job = jobs.get(id);
      if (!job) return null;
      if (job.status === "queued") {
        job.telemetry.end("canceled");
        queue.splice(queue.indexOf(job), 1);
        job.status = "cancelled";
        job.plan = { ...job.plan, tiles: [] };
      } else if (job.stop) await job.stop();
      return snapshot(job);
    },
  };
}
