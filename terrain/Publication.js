import { lstat } from "node:fs/promises";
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

// One inventory owner, distinct leased codes. Each writer waits for durable
// intent before rename and durable observation before receipt. A failed file
// leaves the barrier so the remaining writers can always finish.
export async function publish_group(journal, actions, metrics) {
  const directories = new Map();
  let active = actions.length,
    waiting = [];
  function flush() {
    if (!active || waiting.length !== active) return;
    const batch = waiting;
    waiting = [];
    Promise.resolve()
      .then(async () => {
        // All group members have renamed or exited before observation commit.
        if (directories.size) {
          const begin = performance.now();
          const syncs = [...directories.values()];
          directories.clear();
          await Promise.all(syncs.map(sync => sync()));
          metrics?.record("group_directory_ms", performance.now() - begin);
        }
        return journal.append_many(batch.flatMap((b) => b.events));
      })
      .then(
        () => batch.forEach((b) => b.resolve()),
        (error) => batch.forEach((b) => b.reject(error)),
      );
  }
  const append = (events) =>
    new Promise((resolve, reject) => {
      waiting.push({ events, resolve, reject });
      flush();
    });
  append.directories = directories;
  return Promise.allSettled(
    actions.map(async (action) => {
      try {
        return await action(append);
      } finally {
        active--;
        flush();
      }
    }),
  );
}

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
  append,
  fresh,
) {
  const replica = fresh && !fresh.staged;
  const { store } = sync,
    name = fresh?.filename ?? (await sync.filename(code, true));
  if (store.inventory.windowed) {
    store.assert_window(code, window_record);
    await store.pin_sources(window_record);
  }
  if (!fresh) await sync.capacity(store.root, bytes.length);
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
    if (!replica)
      try {
        if (fresh) await lstat(name);
        else await sync.read_bytes(name);
        reject("unindexed mesh exists");
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
  }
  guard();
  const sha = fresh?.sha256 ?? digest(bytes);
  const write =
    append ??
    ((events) =>
      events.length === 1
        ? store.journal.append(events[0])
        : store.journal.append_many(events));
  const intent = performance.now();
  await write([
    store.intent(
      code,
      window_record && { ...window_record, sha256: sha },
      validated && !replica && !store.replicaCode && !store.sync_owner,
    ),
  ]);
  if (fresh?.staged) metrics?.record("intent_ms", performance.now() - intent);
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
            if (fresh) await lstat(name);
            else await sync.read_bytes(name);
            reject("unindexed mesh exists");
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        await beforeRename?.();
      }
    : beforeRename;
  let replaced = false,
    written;
  const started = performance.now();
  try {
    written = await trace_activity(
      "mesh.publish",
      () =>
        fresh?.staged
          ? fresh.staged.install(finalGuard, fresh.bulk ? append?.directories : undefined)
          : replica
            ? sync.publish_file(name, bytes, finalGuard, true)
            : durable_replace(name, bytes, finalGuard),
      {
        bytes: bytes.length,
      },
    );
    replaced = true;
    metrics?.record("publish_ms", performance.now() - started);
  } finally {
    const observation = performance.now();
    const event = await store.observation_event(
      code,
      true,
      true,
      fresh && replaced && written
        ? {
            stat: written,
            metadata: window_record,
            bytes: bytes.length,
            sha256: sha,
          }
        : undefined,
    );
    metrics?.record("observation_ms", performance.now() - observation);
    if (
      replaced &&
      validated &&
      event?.record?.sha256 === sha &&
      event.record.status === "ready" &&
      event.record.namespace === store.inventory.namespace
    ) {
      const commit = performance.now();
      await trace_activity("mesh.commit", () =>
        write([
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
      await write([event]);
    }
  }
  if (store.inventory.get(code)?.sha256 !== sha) reject("readback failed");
  if (validated) await store.confirm_validation_file(code, sha);
  if (fresh?.bulk && store.operator && validated)
    store.recentMeshes?.put(code, sha, bytes);
  return sha;
}
