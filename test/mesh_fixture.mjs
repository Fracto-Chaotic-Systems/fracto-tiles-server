import express from "express";
import assert from "node:assert/strict";
import { serve_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { require_internal_service } from "@fracto/sdk/utils/ServiceAuthorization.js";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { MeshFileSync, create_mesh_file_sync_router } from "../terrain/Sync.js";
import { create_mesh_job_queue } from "../terrain/Queue.js";

if (process.argv.includes("--serve-fixture")) {
  const options = JSON.parse(process.env.FRACTO_TEST_FIXTURE_OPTIONS || "{}");
  const store = await new MeshInventoryStore({
    root: options.root,
    layout: options.layout,
    source_identity: options.identity,
  }).initialize();
  const app = express();
  let active_reads = 0,
    max_active_reads = 0,
    tile_reads = 0;
  const read_tile = async () => {
    active_reads++;
    tile_reads++;
    max_active_reads = Math.max(max_active_reads, active_reads);
    try {
      if (options.read_delay_ms)
        await new Promise((r) => setTimeout(r, options.read_delay_ms));
      return Array.from({ length: 256 }, () =>
        Array.from({ length: 256 }, () => [2, 42]),
      );
    } finally {
      active_reads--;
    }
  };
  app.use(
    "/internal/mesh-sync",
    require_internal_service,
    create_mesh_file_sync_router({
      inventory_store: store,
      protocol_version: options.paged ? 3 : 2,
      capacity: async () => {},
      read_tile,
    }),
  );
  await serve_fixture(app, express, {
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
