// Explicit local benchmark executable; never mounted by the application.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import express from "express";
import assert from "node:assert/strict";
import { telemetry_load_profile } from "@fracto/sdk/testing/TelemetryLoadProfile.js";
import {
  prepare_aged_spool,
  compact_aged_spool,
} from "@fracto/sdk/testing/TelemetryAgedSpool.js";
import { serve_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { start_service_telemetry } from "@fracto/sdk/utils/TelemetryRuntime.js";
import { telemetry_middleware } from "@fracto/sdk/utils/TelemetryHttp.js";
import {
  trace_activity,
  telemetry_context,
} from "@fracto/sdk/utils/TelemetryContext.js";
import FractoTileCache from "@fracto/sdk/FractoTileCache.js";
import FractoUtil from "@fracto/sdk/FractoUtil.js";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { require_internal_service } from "@fracto/sdk/utils/ServiceAuthorization.js";
import { mesh_relative_path } from "@fracto/sdk/terrain/Paths.js";
import { Production } from "../terrain/Production.js";
import { MeshFileSync, create_mesh_file_sync_router } from "../terrain/Sync.js";

const options = JSON.parse(process.env.FRACTO_TEST_FIXTURE_OPTIONS);
Object.assign(process.env, options.telemetry);
const agedSpoolBytes = options.agedSpool
  ? await prepare_aged_spool(
      options.telemetry.FRACTO_TELEMETRY_DIRECTORY,
      "fracto-tiles-server",
    )
  : 0;
let runtime = start_service_telemetry("fracto-tiles-server");
const store = await new MeshInventoryStore({
  root: options.root,
  layout: "shortcode",
  source_identity: { source_generation: "remote-default" },
  backend: "sqlite",
}).initialize();
const read_tile = (code) => FractoTileCache.get_tile(code);
const sync = new MeshFileSync({ inventory_store: store, read_tile });
const production = new Production(sync, { localDelay: 0, browserLimit: 0 });
const app = express();
app.use(telemetry_middleware);
app.use(
  "/internal/mesh-sync",
  require_internal_service,
  create_mesh_file_sync_router({
    inventory_store: store,
    read_tile,
    protocol_version: 3,
  }),
);
let cpu;
const profile = telemetry_load_profile(
  path.join(options.root, "profile"),
  runtime.disk,
);
await serve_fixture(
  app,
  express,
  {
    async recover({ url }) {
      await runtime.close();
      process.env.FRACTO_TELEMETRY_COLLECTOR_URL = url;
      runtime = start_service_telemetry("fracto-tiles-server");
      return {};
    },
    async error() {
      const context = telemetry_context();
      try {
        await trace_activity("tile.disk", () => {
          throw Object.assign(Error("benchmark diagnostic excluded"), {
            code: "ENOENT",
          });
        });
      } catch {}
      return { traceId: context?.traceId, actionId: context?.actionId };
    },
    async start() {
      await profile.start();
      cpu = process.cpuUsage();
      return {};
    },
    async tiles({ codes, release = false }) {
      await Promise.all(
        codes.map(async (code) => {
          if (release) FractoTileCache.release_tile(code);
          const tile = await read_tile(code);
          assert.ok(tile);
          assert.equal(tile.length, 256);
        }),
      );
      return FractoTileCache.get_stats();
    },
    async build({ codes }) {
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
      for (let i = 0; i < codes.length + 2 && production.active; i++)
        await production.tick();
      assert.equal(production.get(job.id).status, "completed");
      return { created: production.get(job.id).created };
    },
    async hashes({ codes }) {
      return Promise.all(
        codes.map(async (code) => {
          assert.ok(store.is_validated(code));
          const hash = createHash("sha256")
            .update(
              await fs.readFile(
                path.join(store.root, mesh_relative_path(code, "shortcode")),
              ),
            )
            .digest("hex");
          assert.equal(hash, store.inventory.get(code).sha256);
          return hash;
        }),
      );
    },
    async metrics() {
      await profile.stop();
      await runtime.flush();
      return {
        cpu: process.cpuUsage(cpu),
        rss: process.memoryUsage.rss(),
        maxRssKiB: process.resourceUsage().maxRSS,
        cache: FractoTileCache.get_stats(),
        telemetry: runtime.state || {},
        agedSpoolBytes,
        pending: runtime.enabled
          ? !!(await runtime.disk.call("pending"))
          : false,
        storage: runtime.enabled ? await runtime.disk.call("stats") : null,
      };
    },
  },
  {
    async close() {
      await runtime.close();
      if (options.agedSpool)
        compact_aged_spool(
          options.telemetry.FRACTO_TELEMETRY_DIRECTORY,
          "fracto-tiles-server",
        );
      await store.close();
    },
  },
);
