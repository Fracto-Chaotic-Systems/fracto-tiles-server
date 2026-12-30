import { performance } from "node:perf_hooks";
import { mesh_sync_error as fail } from "@fracto/sdk/terrain/SyncProtocol.js";
import { publish, publish_group } from "./Publication.js";

// The private flight route has checked the peer, binding, records, group
// size and unique codes. Only validation runs outside the inventory queue.
export async function receiveFlight(rep, identity, files) {
  const { store, sync } = rep;
  const levels = new Set(files.map((f) => f.record.short_code.length));
  const metrics = store.productionMetrics?.stream(
    levels.size === 1 ? [...levels][0] : 0,
    "replica",
  );
  const start = performance.now();
  const stage = (key, fn) => (metrics ? metrics.time(key, fn) : fn());
  const results = files.map(({ record: r }) => ({
    code: r.short_code,
    sha256: r.sha256,
    status: "retry",
  }));
  const failed = (error) => {
    if (
      files.length === 1 &&
      (error?.status === 422 ||
        error?.code === "invalid_mesh_file" ||
        error?.code === "mesh_source_mismatch")
    )
      throw error;
  };
  try {
    const validated = await stage("validation_ms", () =>
      Promise.allSettled(files.map(async (file) => {
        if (store.operator) rep.flight.check(identity, [file.record], false);
        return rep.prepareFile(file, true);
      })),
    );
    const prepared = [];
    for (const [i, item] of validated.entries()) {
      if (item.status === "rejected") {
        failed(item.reason);
        if (store.operator) results[i].issue = item.reason?.code ?? "invalid_mesh_file";
      }
      else prepared.push({ ...item.value, result: results[i] });
    }
    if (!prepared.length) return { results };
    const queued = performance.now();
    await store.enqueue(async () => {
      metrics?.record("queue_ms", performance.now() - queued);
      const guard = (item) => {
        rep.flight.check(identity, [item.record], false);
        if (rep.busy(item.code, true)) throw fail("mesh_jobs_active");
      };
      const fresh = [];
      // Rare stale replacements, duplicates and orphan files retain the
      // single-file recovery path and its independent disk verification.
      await stage("preconditions_ms", async () => {
        const paths = await Promise.allSettled(
          prepared.map(async (item) => {
            guard(item);
            if (!store.inventory.has(item.code) && !rep.busy(item.code))
              return sync.destination(item.code, true);
          }),
        );
        for (const [i, item] of prepared.entries()) {
          try {
            const path = paths[i];
            if (path.status === "rejected") throw path.reason;
            guard(item);
            if (!path.value || path.value.exists)
              item.result.status = await rep.storePrepared(item);
            else fresh.push({ ...item, filename: path.value.filename });
          } catch (error) {
            failed(error);
            if (store.operator) item.result.issue = error.code ?? "mesh_sync_storage_failed";
          }
        }
      });
      if (!fresh.length) return;
      await stage("capacity_ms", () =>
        sync.capacity(
          store.root,
          fresh.reduce((sum, file) => sum + file.bytes.length, 0),
        ),
      );
      // Scope the trigger exclusion to these codes until every writer has
      // settled. No sibling can acknowledge an uncommitted receipt.
      store.replicaCodes = new Set(fresh.map((f) => f.code));
      try {
        let barrier = 0;
        const journal = {
          append_many: (events) =>
            stage(barrier++ ? "receipt_ms" : "intent_ms", () =>
              store.journal.append_many(events),
            ),
        };
        const writes = await stage("publication_ms", () =>
          publish_group(
            journal,
            fresh.map(
              (item) => (append) =>
                publish(
                  sync,
                  item.code,
                  item.bytes,
                  undefined,
                  () => guard(item),
                  true,
                  item.metadata,
                  () => guard(item),
                  metrics,
                  append,
                  { filename: item.filename, sha256: item.record.sha256 },
                ),
            ),
          ),
        );
        for (const [i, write] of writes.entries()) {
          if (write.status === "fulfilled") fresh[i].result.status = "stored";
          else if (write.reason?.message === "unindexed mesh exists")
            fresh[i].result.status = "conflict";
          else {
            failed(write.reason);
            if (store.operator) fresh[i].result.issue = "mesh_sync_storage_failed";
          }
        }
      } finally {
        delete store.replicaCodes;
      }
    });
    return { results };
  } catch (error) {
    failed(error);
    if (store.operator)
      for (const result of results)
        if (result.status === "retry") result.issue ??= "mesh_sync_storage_failed";
    return { results };
  } finally {
    metrics?.record("total_ms", performance.now() - start);
    if (metrics)
      for (const { status } of results)
        metrics.count(
          status === "stored"
            ? "received"
            : status === "duplicate"
              ? "reused"
              : status === "retry"
                ? "retries"
                : "rejected",
        );
  }
}
