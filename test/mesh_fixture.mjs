import express from "express";
import { createHash } from "node:crypto";
import { work_routes } from "../terrain/WorkRoutes.js";
import fs from "node:fs/promises";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { Production } from "../terrain/Production.js";
import FractoUtil from "@fracto/sdk/FractoUtil.js";
import assert from "node:assert/strict";
import { serve_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { require_internal_service } from "@fracto/sdk/utils/ServiceAuthorization.js";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { MeshFileSync, create_mesh_file_sync_router } from "../terrain/Sync.js";
import { create_mesh_job_queue } from "../terrain/Queue.js";

if (process.argv.includes("--serve-fixture")) {
  const options = JSON.parse(process.env.FRACTO_TEST_FIXTURE_OPTIONS || "{}");
  const source = Array.from({ length: 256 }, () =>
    Array.from({ length: 256 }, () => [2, 42]),
  );
  const digest = createHash("sha256")
    .update(JSON.stringify(source))
    .digest("hex");
  const store = await new MeshInventoryStore({
    window_index: new Map(
      (options.codes ?? ["01", "03", "112", "113"]).map((code) => [
        code,
        digest,
      ]),
    ),
    root: options.root,
    ...(options.replica ? { backend: "sqlite" } : {}),
    layout: options.layout,
    source_identity: options.identity,
  }).initialize();
  const app = express();
  let active_reads = 0,
    max_active_reads = 0,
    tile_reads = 0;
  const read_tile = async (code) => {
    active_reads++;
    tile_reads++;
    max_active_reads = Math.max(max_active_reads, active_reads);
    try {
      if (options.read_delay_ms)
        await new Promise((r) => setTimeout(r, options.read_delay_ms));
      if (options.canary) {
        let seed = parseInt(String(code).slice(-6), 4) || 1;
        return Array.from({ length: 256 }, (_, x) =>
          Array.from({ length: 256 }, (_, y) => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return [
              2,
              300 +
                Math.round(100 * Math.sin(x / 19) + 100 * Math.cos(y / 17)) +
                (seed >>> 26),
            ];
          }),
        );
      }
      return Array.from({ length: 256 }, () =>
        Array.from({ length: 256 }, () => [2, 42]),
      );
    } finally {
      active_reads--;
    }
  };
  const production = options.replica
    ? new Production(new MeshFileSync({ inventory_store: store, read_tile }), {
        localDelay: 0,
        ...(options.canary ? { browserLimit: 4 } : {}),
      })
    : null;
  app.use(
    "/internal/mesh-sync",
    require_internal_service,
    create_mesh_file_sync_router({
      inventory_store: store,
      production,
      replicationPeers: new Map(options.replica ? [[options.replica, {}]] : []),
      has_active_jobs: () => Boolean(production?.active),
      capacity: async () => {},
      read_tile,
    }),
  );
  if (options.canary)
    app.use(
      "/mesh-work",
      require_internal_service,
      work_routes(production, new Set(), {
        FRACTO_MESH_LAB_BYPASS: "true",
        FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
        FRACTO_AUTH_MODE: "none",
        FRACTO_AUTH_REQUIRED: "false",
        FRACTO_UI_ORIGIN: "http://localhost:3106",
      }),
    );
  await serve_fixture(app, express, {
    ...(options.canary
      ? {
          begin({ codes }) {
            assert.ok(
              codes.length > 0 &&
                codes.length <= 128 &&
                codes.every(
                  (c) =>
                    /^[0-3]{12,13}$/.test(c) && c.length === codes[0].length,
                ),
            );
            const job = production.enqueue({
              kind: "region",
              level: codes[0].length,
              region: { scope: 4 },
              missing_tiles: [],
              tiles: codes.map((short_code) => ({
                short_code,
                bounds: FractoUtil.bounds_from_short_code(short_code),
              })),
            });
            clearInterval(production.timer);
            return job.id;
          },
          async complete({ id }) {
            const job = production.get(id);
            assert.equal(job.processed, job.total);
            await production.tick();
            return production.get(id);
          },
          async hashes({ codes }) {
            return Promise.all(
              codes.map(async (code) => {
                assert.ok(store.is_validated(code));
                const bytes = await production.sync.read_bytes(
                  await production.sync.filename(code),
                );
                const hash = createHash("sha256").update(bytes).digest("hex");
                assert.equal(hash, store.inventory.get(code).sha256);
                return hash;
              }),
            );
          },
        }
      : {}),
    async generate({ code }) {
      production.enqueue({
        kind: "region",
        level: code.length,
        region: { scope: 4 },
        missing_tiles: [],
        tiles: [code, code.slice(0, -1) + "3"].map((short_code) => ({
          short_code,
          bounds: FractoUtil.bounds_from_short_code(short_code),
        })),
      });
      clearInterval(production.timer);
      await production.tick();
      return production.overview().job;
    },
    async loseReplica({ code }) {
      assert.ok(options.replica && store.is_validated(code));
      await fs.unlink(await production.sync.filename(code));
    },
    expireCheck() {
      const state = new SqliteCollection(
        store.journal.db,
        "mesh-reconciliation",
      );
      const key = JSON.stringify([store.inventory.namespace, options.replica]);
      state.set(key, { ...state.get(key), due: 0 });
    },
    replica({ code }) {
      return {
        record: store.inventory.get(code),
        validated: store.is_validated(code),
        active: production.busy(),
        queue: store.journal.db
          .prepare("SELECT code,state,detail FROM mesh_outbox")
          .all(),
      };
    },
    metrics: () => ({ tile_reads, max_active_reads, active_reads }),
    state: () => ({
      sync_owner: store.sync_owner || null,
      layout: store.layout,
      epoch: store.inventory.epoch,
      records: store.inventory.snapshot().records,
    }),
    lock_conflicts: async () => {
      const lock = new MeshFileSync({ inventory_store: store, read_tile }),
        opened = await lock.open();
      const queue = create_mesh_job_queue({ inventory_store: store });
      assert.throws(() => queue.enqueue({}), /synchronization is in progress/);
      await assert.rejects(lock.open(), /mesh_jobs_active/);
      lock.close(opened.id);
      await assert.rejects(
        new MeshFileSync({
          inventory_store: store,
          has_active_jobs: () => true,
        }).open(),
        /mesh_jobs_active/,
      );
      return { catalog: opened.catalog };
    },
  });
}
