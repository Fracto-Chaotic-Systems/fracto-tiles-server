import { MESH_VALIDATION_VERSION } from "@fracto/sdk/terrain/InventoryJournal.js";
import { trace_activity } from "@fracto/sdk/utils/TelemetryContext.js";
import { createHash } from "node:crypto";
import { durable_replace } from "@fracto/sdk/terrain/DurableFile.js";
import { compute_mesh } from "./Compute.js";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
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
) {
  const { store } = sync,
    name = await sync.filename(code, true);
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
  await store.journal.append({ type: "begin", short_code: code });
  const sha = digest(bytes);
  let replaced = false;
  try {
    await trace_activity("mesh.publish", () => durable_replace(name, bytes), {
      bytes: bytes.length,
    });
    replaced = true;
  } finally {
    const event = await store.observation_event(code, true, true);
    if (
      replaced &&
      validated &&
      event?.record?.sha256 === sha &&
      event.record.status === "ready" &&
      event.record.namespace === store.inventory.namespace
    ) {
      await trace_activity("mesh.commit", () =>
        store.journal.append_many([
          event,
          {
            type: "validated",
            version: MESH_VALIDATION_VERSION,
            namespace: store.inventory.namespace,
            short_code: code,
            sha256: sha,
          },
        ]),
      );
    } else if (event) await store.journal.append(event);
  }
  if (store.inventory.get(code)?.sha256 !== sha) reject("readback failed");
  if (validated) await store.confirm_validation_file(code, sha);
  return sha;
}

export class LegacyRecovery {
  constructor(sync) {
    this.sync = sync;
    this.store = sync.store;
    this.namespace = this.store.inventory.namespace;
    this.records = new SqliteCollection(
      this.store.journal.db,
      "legacy-" + this.namespace,
    );
  }
  eligible(code) {
    const r = this.store.inventory.get(code),
      item = this.records.get(code);
    if (this.store.journal.pending.has(code)) return false;
    if (!r) return !item;
    return (
      r.status !== "ready" &&
      item?.state === "regenerate" &&
      r.sha256 === item.original
    );
  }
  async batch({ action = "inspect", codes, namespace, epoch, checksums } = {}) {
    if (
      (namespace !== undefined && namespace !== this.namespace) ||
      (epoch !== undefined && epoch !== this.store.inventory.epoch)
    )
      reject("recovery identity changed");
    if (
      !["inspect", "apply", "rollback"].includes(action) ||
      !Array.isArray(codes) ||
      !codes.length ||
      codes.length > 32 ||
      codes.some((c) => typeof c !== "string" || !/^[0-3]{2,34}$/.test(c))
    )
      reject("invalid recovery batch", 400);
    if (
      this.store.sync_owner ||
      this.sync.has_active_jobs() ||
      this.store.journal.pending.size
    )
      reject("inventory busy");
    const owner = Symbol("recovery");
    this.store.sync_owner = owner;
    try {
      const results = [];
      for (const code of new Set(codes)) {
        const original = checksums?.[code];
        const prior = this.records.get(code);
        const current = this.store.inventory.get(code);
        if (
          checksums &&
          (!original ||
            (current?.sha256 !== original &&
              !(
                prior?.original === original &&
                prior.replacement === current?.sha256
              )))
        )
          reject("baseline changed");
        if (
          checksums &&
          action === "apply" &&
          ["held", "regenerate"].includes(prior?.state) &&
          prior.original === original
        ) {
          results.push(prior);
          continue;
        }
        if (checksums && action === "rollback" && !prior?.replacement) {
          results.push({ code, state: "unchanged" });
          continue;
        }
        results.push(await this.one(code, action));
      }
      return results;
    } finally {
      if (this.store.sync_owner === owner) delete this.store.sync_owner;
    }
  }
  async one(code, action) {
    const { sync, store, records } = this,
      entry = store.inventory.get(code),
      prior = records.get(code);
    const item = {
      code,
      original: entry?.sha256,
      namespace: entry?.namespace,
      target: this.namespace,
      generation: store.source_identity.source_generation,
    };
    const save = (state, fields = {}) => {
      const row = { ...item, ...fields, state };
      records.set(code, row);
      return row;
    };
    if (!entry) return { code, state: "held", reason: "missing" };
    if (action === "rollback") {
      if (prior?.state === "rolled_back" && entry.sha256 === prior.original)
        return prior;
      if (
        !prior?.replacement ||
        prior.replacement !== entry.sha256 ||
        !["recovered", "publishing"].includes(prior.state)
      )
        reject("rollback snapshot changed");
      const name = await sync.filename(code);
      const bytes = await sync.read_bytes(
        name + ".pre-portable-" + prior.original,
      );
      if (digest(bytes) !== prior.original) reject("backup mismatch");
      await store.enqueue(() =>
        publish(sync, code, bytes, prior.replacement, () => {}, false),
      );
      return save("rolled_back", prior);
    }
    if (entry.status === "ready") {
      if (prior?.state === "publishing" && entry.sha256 === prior.replacement) {
        await store.observe(code, {
          force: true,
          validated_sha256: entry.sha256,
        });
        return save("recovered", prior);
      }
      return { code, state: "current" };
    }
    if (
      action === "apply" &&
      (!["recoverable", "publishing"].includes(prior?.state) ||
        prior.original !== entry.sha256)
    )
      reject("inspect candidate first");
    let bytes;
    try {
      bytes = await sync.read_bytes(await sync.filename(code));
    } catch (e) {
      if (action !== "inspect") throw e;
      return save("held", { reason: e.code || "unreadable" });
    }
    if (digest(bytes) !== entry.sha256) reject("mesh changed");
    let source;
    try {
      source = await sync.read_tile(code);
    } catch {}
    if (!source) return save("held", { reason: "source unavailable" });
    const json = JSON.stringify(source);
    item.source_sha256 = digest(json);
    if (action === "apply" && prior.source_sha256 !== item.source_sha256)
      return save("held", { reason: "source changed" });
    let result;
    try {
      result = await compute_mesh({
        operation: "recover",
        bytes,
        code,
        json,
        identity: store.source_identity,
      });
    } catch (e) {
      const rebuild = [
        "mesh_content_mismatch",
        "mesh_profile_mismatch",
        "invalid_mesh_file",
        "mesh_tile_source_mismatch",
      ].includes(e.code);
      return save(rebuild ? "regenerate" : "held", {
        reason: e.code || "validation failed",
      });
    }
    if (!result.recovered)
      return save("held", { reason: "inventory reconciliation needed" });
    if (action === "inspect") return save("recoverable");
    item.replacement = digest(result.bytes);
    save("publishing");
    await store.enqueue(() =>
      publish(sync, code, result.bytes, item.original, () => {
        if (store.inventory.namespace !== this.namespace)
          reject("generation changed");
      }),
    );
    return save("recovered");
  }
}
