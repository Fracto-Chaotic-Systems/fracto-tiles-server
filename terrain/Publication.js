import { window_fields } from "@fracto/sdk/terrain/Dependencies.js";
import { validation_version } from "@fracto/sdk/terrain/InventoryJournal.js";
import { trace_activity } from "@fracto/sdk/utils/TelemetryContext.js";
import { createHash } from "node:crypto";
import { durable_replace } from "@fracto/sdk/terrain/DurableFile.js";
import { preserve_original } from "./SharingValidation.js";

export const digest = (data) => createHash("sha256").update(data).digest("hex");
export const reject = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};

// Called only under the single inventory owner's queue.
export async function publish(
  sync,
  code,
  bytes,
  expected,
  guard,
  validated = true,
  window_record,
  beforeRename,
  metrics,
) {
  const { store } = sync,
    name = await sync.filename(code, true);
  if (store.inventory.windowed) {
    store.assert_window(code, window_record);
    await store.pin_sources(window_record);
  }
  await sync.capacity(store.root, bytes.length);
  if (store.journal.pending.has(code)) reject("pending publication");
  if (expected) {
    if (
      store.inventory.get(code)?.sha256 !== expected ||
      digest(await sync.read_bytes(name)) !== expected
    )
      reject("mesh changed");
    await preserve_original(sync, name, expected);
  } else {
    if (store.inventory.has(code)) reject("mesh exists");
    try {
      await sync.read_bytes(name);
      reject("unindexed mesh exists");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  guard();
  const sha = digest(bytes);
  await store.journal.append(
    store.intent(
      code,
      window_record && { ...window_record, sha256: sha },
      validated && !store.replicaCode && !store.sync_owner,
    ),
  );
  // A repair can be paused or lose ownership while its temporary file is
  // being flushed. Check the destination again before replacing it.
  const finalGuard = store.inventory.windowed
    ? async () => {
        store.assert_window(code, window_record);
        if (expected) {
          try {
            if (digest(await sync.read_bytes(name)) !== expected)
              reject("mesh changed");
          } catch (error) {
            if (error.code === "ENOENT") reject("mesh changed");
            throw error;
          }
        } else {
          try {
            await sync.read_bytes(name);
            reject("unindexed mesh exists");
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        await beforeRename?.();
      }
    : beforeRename;
  let replaced = false;
  const started = performance.now();
  try {
    await trace_activity(
      "mesh.publish",
      () => durable_replace(name, bytes, finalGuard),
      {
        bytes: bytes.length,
      },
    );
    replaced = true;
    metrics?.record("publish_ms", performance.now() - started);
  } finally {
    const event = await store.observation_event(code, true, true);
    if (
      replaced &&
      validated &&
      event?.record?.sha256 === sha &&
      event.record.status === "ready" &&
      event.record.namespace === store.inventory.namespace
    ) {
      const commit = performance.now();
      await trace_activity("mesh.commit", () =>
        store.journal.append_many([
          event,
          {
            type: "validated",
            version: validation_version(event.record, store.inventory.profile),
            ...window_fields(event.record, store.inventory.profile),
            namespace: store.inventory.namespace,
            short_code: code,
            sha256: sha,
          },
        ]),
      );
      metrics?.record("commit_ms", performance.now() - commit);
    } else if (event) {
      // A different valid gzip with the same window is still a failed write.
      if (
        window_record &&
        replaced &&
        event.record &&
        event.record.sha256 !== sha
      )
        event.record.status = "invalid";
      await store.journal.append(event);
    }
  }
  if (store.inventory.get(code)?.sha256 !== sha) reject("readback failed");
  if (validated) await store.confirm_validation_file(code, sha);
  return sha;
}
