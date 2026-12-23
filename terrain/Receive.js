import { createHash } from "node:crypto";
import { trace_activity } from "@fracto/sdk/utils/TelemetryContext.js";
import { performance } from "node:perf_hooks";
import { window_fields } from "@fracto/sdk/terrain/Dependencies.js";
import { validation_version } from "@fracto/sdk/terrain/InventoryJournal.js";
import {
  MESH_BATCH_FILES,
  MESH_BATCH_BYTES,
  mesh_sync_error as fail,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import { preserve_original } from "./SharingValidation.js";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function settled(values, operation) {
  const results = await Promise.allSettled(values.map(operation));
  const error = results.find((r) => r.status === "rejected");
  if (error) throw error.reason;
  return results.map((r) => r.value);
}

/** Bound parallel file I/O; two durable journal barriers per group. The owner
 * queue spans preconditions, write intents, all file writes, and final receipts.
 * Never acknowledge or release a lease while a publication is still running.
 */
export async function receive_meshes(sync, transfers) {
  return trace_activity(
    "mesh.receive",
    () => receive_observed(sync, transfers),
    { itemCount: transfers?.length || 0 },
  );
}
async function receive_observed(sync, transfers) {
  if (
    !Array.isArray(transfers) ||
    transfers.length < 1 ||
    transfers.length > MESH_BATCH_FILES ||
    new Set(transfers.map((t) => t.code)).size !== transfers.length ||
    transfers.reduce((n, t) => n + t.record.bytes, 0) > MESH_BATCH_BYTES
  )
    throw fail("mesh_transfer_limit", 413);
  const timing = {},
    started = performance.now();
  const timed = async (key, fn) => {
    const t = performance.now();
    try {
      return await trace_activity(
        `mesh.${key === "commit_ms" ? "commit" : key === "publication_ms" ? "publish" : key === "validation_ms" ? "validate" : "receive"}`,
        fn,
      );
    } finally {
      timing[key] = performance.now() - t;
    }
  };
  const files = await timed("validation_ms", () =>
    settled(transfers, async (item) => {
      if (
        typeof item.data !== "string" ||
        item.data.length > Math.ceil((16 * 1024 * 1024) / 3) * 4
      )
        throw fail("mesh_file_limit", 413);
      const bytes = Buffer.from(item.data, "base64");
      if (bytes.toString("base64") !== item.data)
        throw fail("invalid_mesh_file", 422);
      const verified = await sync.validate(
        item.code,
        bytes,
        item.record,
        item.validation,
      );
      return { ...item, bytes, metadata: verified?.metadata };
    }),
  );
  const queued = performance.now();
  return sync.store.enqueue(async () => {
    timing.queue_ms = performance.now() - queued;
    const store = sync.store;
    try {
      await timed("preconditions_ms", () =>
        settled(files, async (file) => {
          store.assert_window(file.code, file.record);
          file.filename = await sync.filename(file.code, true);
          let current = null;
          try {
            current = hash(await sync.read_bytes(file.filename));
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          if (store.inventory.windowed)
            sync.check_destination(file.code, current, file.record);
          file.reused = current === file.record.sha256;
          if (!file.reused && current !== file.expected) {
            file.conflict = true;
            throw fail("mesh_snapshot_changed");
          }
          if (
            !file.reused &&
            current !== null &&
            !store.inventory.has_ready(file.code)
          )
            await preserve_original(sync, file.filename, current);
        }),
      );
    } catch (error) {
      for (const file of files)
        if (file.conflict) await store.observe_file(file.code, false, true);
      throw error;
    }
    if (store.inventory.windowed)
      for (const file of files) await store.pin_sources(file.metadata);
    const changed = files.filter((file) => !file.reused);
    if (changed.length) {
      await timed("capacity_ms", () =>
        sync.capacity(
          store.root,
          changed.reduce((n, f) => n + f.bytes.length, 0),
        ),
      );
      await timed("intent_ms", () =>
        store.journal.append_many(
          changed.map((file) => store.intent(file.code, file.record)),
        ),
      );
    }
    const publications = await timed("publication_ms", () =>
      Promise.allSettled(
        files.map(async (file) => {
          if (!file.reused) await sync.publish_file(file.filename, file.bytes);
        }),
      ),
    );
    const observations = await timed("observation_ms", () =>
      Promise.allSettled(
        files.map((file) => store.observation_event(file.code, true, true)),
      ),
    );
    const events = [];
    let changed_during_read;
    for (const [i, result] of observations.entries()) {
      if (result.status !== "fulfilled") continue; // Leave unreadable files pending for recovery.
      if (result.value) events.push(result.value);
      const file = files[i],
        record = result.value?.record || store.inventory.get(file.code);
      if (
        publications[i].status === "fulfilled" &&
        record?.sha256 === file.record.sha256 &&
        record.namespace === store.inventory.namespace &&
        record.status === "ready"
      ) {
        if (!store.is_validated(file.code, file.record.sha256))
          events.push({
            type: "validated",
            short_code: file.code,
            version: validation_version(record, store.inventory.profile),
            ...window_fields(record, store.inventory.profile),
            namespace: store.inventory.namespace,
            sha256: file.record.sha256,
          });
      } else if (publications[i].status === "fulfilled")
        changed_during_read ||= fail("mesh_snapshot_changed");
    }
    await timed("commit_ms", () => store.journal.append_many(events));
    for (const [i, file] of files.entries()) {
      if (
        publications[i].status === "fulfilled" &&
        observations[i].status === "fulfilled" &&
        store.inventory.get(file.code)?.sha256 === file.record.sha256
      )
        trace_activity("mesh.receive.accepted", () => undefined, {
          itemCount: 1,
          bytes: file.bytes.length,
          reason: file.reused ? "reused" : "durably_stored",
        });
    }
    const error = [...publications, ...observations].find(
      (r) => r.status === "rejected",
    );
    if (error) throw error.reason;
    if (changed_during_read) throw changed_during_read;
    timing.total_ms = performance.now() - started;
    // A batch may span levels. Report its wall time once, never per file.
    const levels = new Set(files.map((file) => file.code.length));
    const stats = store.productionMetrics?.stream(
      levels.size === 1 ? files[0].code.length : 0,
      "replica",
    );
    if (stats)
      for (const [stage, ms] of Object.entries(timing)) stats.record(stage, ms);
    return {
      results: files.map((f) =>
        f.reused ? { reused: true } : { stored: true },
      ),
      timing,
    };
  });
}
