import express from "express";
import { randomUUID } from "node:crypto";
import {
  MESH_PAGE_SIZE,
  MESH_PAGE_BYTES,
  check_mesh_record,
  mesh_sync_error as fail,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import { prepare_sharing_record } from "./SharingValidation.js";
import { stable_json } from "@fracto/sdk/terrain/Identity.js";

const wire = (row) => {
  if (!row) throw fail("mesh_snapshot_changed");
  return {
    short_code: row.short_code,
    sha256: row.sha256,
    bytes: row.compressed_bytes,
    status: row.status,
  };
};

/** Reservations protect an indexed catalog; only a single bounded page is retained. */
export class PagedMeshSessions {
  constructor(sync) {
    this.sync = sync;
    this.store = sync.store;
    this.sessions = new Map();
  }
  touch(id, s) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => this.close(id), this.sync.ttl_ms);
    s.timer.unref?.();
  }
  async open(options = {}) {
    if(!options || Array.isArray(options) || typeof options!=="object" || Object.keys(options).some(key=>key!=="mode"))throw fail("invalid_mesh_request",400);
    const {mode="validated-v1"}=options;
    if (!["metadata-v1", "validated-v1"].includes(mode))
      throw fail("invalid_mesh_request", 400);
    return this.store.enqueue(async () => {
      if (
        this.store.sync_owner ||
        this.sync.has_active_jobs() ||
        this.store.journal.pending.size
      )
        throw fail("mesh_jobs_active");
      const id = randomUUID(),
        s = {
          busy: false,
          mode,
          status: "ready",
          cursor: "",
          counts: { trusted: 0, verified: 0, recovered: 0, rejected: 0 },
        };
      this.store.sync_owner = id;
      this.store.paged_sync_owner = id;
      this.sessions.set(id, s);
      this.reset(id);
      return this.status(id);
    });
  }
  get(id) {
    const s = this.sessions.get(id);
    if (!s || s.abandoned || this.store.sync_owner !== id)
      throw fail("mesh_session_expired", 404);
    return s;
  }
  reset(id) {
    const s = this.get(id);
    if (s.busy) throw fail("mesh_session_busy");
    if (s.expected_revision !== undefined) this.revision(s);
    s.snapshot = randomUUID();
    s.expected_revision = this.store.inventory.revision;
    s.cursor = "";
    s.page = null;
    s.last_prepare = null;
    s.status = "ready";
    s.files_checked = 0;
    s.counts = {
      trusted: 0,
      verified: 0,
      recovered: 0,
      rejected: 0,
      unverified: 0,
    };
    s.total = this.store.inventory.summary().total;
    this.touch(id, s);
    return this.status(id);
  }
  status(id) {
    const s = this.get(id);
    this.touch(id, s);
    return {
      id,
      status: s.status,
      mode: s.mode,
      identity: this.sync.identity(),
      snapshot: s.snapshot,
      total: s.total,
      files_checked: s.files_checked || 0,
      ...s.counts,
      ...(s.page ? { page: s.page } : {}),
      ...(s.error ? { error: s.error } : {}),
    };
  }
  heartbeat(id) {
    const s = this.get(id);
    this.touch(id, s);
    return { alive: true };
  }
  close(id) {
    const s = this.sessions.get(id);
    if (!s) return;
    clearTimeout(s.timer);
    if (s.busy) {
      s.abandoned = true;
      return;
    }
    this.sessions.delete(id);
    if (this.store.sync_owner === id) {
      this.store.sync_owner = null;
      this.store.paged_sync_owner = null;
    }
  }
  revision(s) {
    if (this.store.inventory.revision !== s.expected_revision)
      throw fail("mesh_snapshot_changed");
  }
  start_page(id, { after = "", limit = MESH_PAGE_SIZE, snapshot } = {}) {
    const s = this.get(id);
    if (
      snapshot !== s.snapshot ||
      (after !== "" && !/^[0-3]{2,34}$/.test(after)) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MESH_PAGE_SIZE
    )
      throw fail("invalid_mesh_request", 400);
    if (s.page?.after === after || (s.busy && s.request_after === after)) {
      this.touch(id, s);
      return { status: s.status };
    }
    if (s.busy) throw fail("mesh_session_busy");
    if (after !== s.cursor) throw fail("mesh_snapshot_changed");
    this.revision(s);
    s.busy = true;
    s.request_after = after;
    s.status = "checking";
    s.error = null;
    s.page = null;
    s.files_checked = 0;
    this.touch(id, s);
    s.task = (async () => {
      try {
        const batch = this.store.inventory.page(after, limit + 1),
          rows = batch.slice(0, limit),
          records = [];
        for (const row of rows) {
          if (s.abandoned) throw fail("mesh_session_expired", 404);
          if (s.mode === "metadata-v1") {
            // Inventory comparison never reads files or downloads numerical tiles.
            const trusted = this.store.is_validated(row.short_code);
            s.counts.trusted += Number(trusted);
            s.counts.unverified += Number(!trusted && row.status !== "invalid");
            records.push(wire(row));
            s.files_checked++;
            continue;
          }
          // Cheap stat/signature check invalidates receipts for externally changed files.
          await this.store.enqueue(() =>
            this.store.observe_file(row.short_code, false, false),
          );
          const result = await prepare_sharing_record(
            this.sync,
            row.short_code,
          );
          for (const key of Object.keys(s.counts))
            s.counts[key] += Number(Boolean(result[key]));
          const current = this.store.inventory.get(row.short_code);
          if (!current) throw fail("mesh_snapshot_changed");
          records.push({
            short_code: current.short_code,
            sha256: current.sha256,
            bytes: current.compressed_bytes,
            status: current.status,
          });
          s.files_checked++;
          s.expected_revision = this.store.inventory.revision;
        }
        s.page = {
          snapshot: s.snapshot,
          after,
          records,
          next_cursor: batch.length > limit ? rows.at(-1).short_code : null,
        };
        if (Buffer.byteLength(JSON.stringify(s.page)) > MESH_PAGE_BYTES)
          throw fail("mesh_transfer_limit", 413);
        s.cursor = s.page.next_cursor || rows.at(-1)?.short_code || after;
        s.status = "ready";
      } catch (error) {
        s.status = "failed";
        s.error = error.status ? error.code : "mesh_sync_storage_failed";
      } finally {
        s.busy = false;
        if (s.abandoned) this.close(id);
        else this.touch(id, s);
      }
    })();
    return { status: "checking" };
  }
  async operation(id, fn) {
    const s = this.get(id);
    if (s.busy) throw fail("mesh_session_busy");
    this.revision(s);
    s.busy = true;
    try {
      return await fn();
    } finally {
      s.expected_revision = this.store.inventory.revision;
      s.busy = false;
      if (s.abandoned) this.close(id);
      else this.touch(id, s);
    }
  }
  prepare(id, code, record) {
    check_mesh_record(record);
    if (record.short_code !== code) throw fail("invalid_mesh_request", 400);
    return this.operation(id, async () => {
      const session = this.get(id);
      await this.store.enqueue(() =>
        this.store.observe_file(code, false, false),
      );
      const current = wire(this.store.inventory.get(code)),
        expected = stable_json(record);
      const cached = session.last_prepare;
      if (
        cached?.code === code &&
        cached.expected === expected &&
        stable_json(cached.result.record) === stable_json(current)
      )
        return cached.result;
      if (stable_json(current) !== expected)
        throw fail("mesh_snapshot_changed");
      const result = await prepare_sharing_record(this.sync, code);
      if (result.reason === "mesh_source_unavailable")
        throw fail(result.reason);
      const response = {
        record: wire(this.store.inventory.get(code)),
        trusted: Boolean(result.trusted),
        verified: Boolean(result.verified),
        recovered: Boolean(result.recovered),
        rejected: Boolean(result.rejected),
      };
      session.last_prepare = { code, expected, result: response };
      return response;
    });
  }
}

export function paged_mesh_router(sync) {
  const router = express.Router(),
    sessions = new PagedMeshSessions(sync);
  const safe = (fn) => async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      res
        .status(e.status || 503)
        .json({ error: e.status ? e.code : "mesh_sync_storage_failed" });
    }
  };
  router.post(
    "/",
    safe((req) => sessions.open(req.body)),
  );
  router.post(
    "/:id/status",
    safe((req) => sessions.status(req.params.id)),
  );
  router.post(
    "/:id/heartbeat",
    safe((req) => sessions.heartbeat(req.params.id)),
  );
  router.post(
    "/:id/page",
    safe((req) => sessions.start_page(req.params.id, req.body)),
  );
  router.post(
    "/:id/reset",
    safe((req) => sessions.reset(req.params.id)),
  );
  router.post(
    "/:id/prepare/:code",
    safe((req) =>
      sessions.prepare(req.params.id, req.params.code, req.body.record),
    ),
  );
  router.post(
    "/:id/close",
    safe(async (req) => {
      const pending = sessions.sessions.get(req.params.id)?.task;
      sessions.close(req.params.id);
      // Cancellation stays pending until the current source check releases ownership.
      await pending;
      return { closed: true };
    }),
  );
  for (const action of ["read", "write"])
    router.post(
      `/:id/${action}/:code`,
      safe((req) =>
        sessions.operation(req.params.id, () =>
          action === "read"
            ? sync.read(req.params.code, req.body.record)
            : sync.write(req.params.code, req.body),
        ),
      ),
    );
  return router;
}
