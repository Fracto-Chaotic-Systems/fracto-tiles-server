import { start_service_telemetry } from "@fracto/sdk/utils/TelemetryRuntime.js";
import { telemetry_middleware } from "@fracto/sdk/utils/TelemetryHttp.js";
import { telemetry_runtime } from "@fracto/sdk/utils/TelemetryContext.js";
import { register_configuration_handler } from "@fracto/sdk/utils/ConfigurationRuntime.js";
// These policy functions read process.env on every authorized request.
for (const name of ["FRACTO_MESH_LAB_BYPASS", "FRACTO_ADMIN_SYNC_LAB_BYPASS"]) {
  register_configuration_handler(name, {
    apply(value) { if (value === null) delete process.env[name]; else process.env[name] = value; },
    read() { return process.env[name] ?? null; },
  });
}
import {monitorProduction} from "./terrain/ProductionMetrics.js"
import {freshRequest,freshStore} from "./terrain/FreshStore.js"
import {LevelPolicy, level_handler} from "./terrain/LevelPolicy.js";
import { Production } from "./terrain/Production.js";
import { MeshFileSync } from "./terrain/Sync.js";
import { work_routes, recovery_routes, mesh_principal, mesh_lab_origins } from "./terrain/WorkRoutes.js";
import express from 'express'
import {create_service_cors} from '@fracto/sdk/utils/Cors.js'
import chalk from 'chalk'
const FRACTO_TILES_PORT = Number(process.env.FRACTO_TILES_PORT || 3004)

import {handle_main_status} from './handlers/status.js'
import {create_tile_handlers} from './handlers/tile.js'
import {
   initialize_coverage,
} from '@fracto/sdk/FractoCoverageUtils.js'
import {handle_logs} from './handlers/logs.js'
import {handle_get_canvas_buffer} from './handlers/get_canvas_buffer.js'
import {handle_tile_coverage} from './handlers/tile_coverage.js'
import {handle_heat_map_buffer} from './handlers/heat_map.js'
import {handle_get_hyper_canvas_buffer} from './handlers/get_hyper_canvas_buffer.js'
import FractoTileCache from '@fracto/sdk/FractoTileCache.js'
import {load_tile_index_cache} from '@fracto/sdk/FractoTileIndexCache.js'
import {handle_manifest} from './handlers/handle_manifest.js'
import {handle_cache_status} from './handlers/cache_status.js'
import {handle_metrics, record_request} from './handlers/metrics.js'
import {handle_benchmark_results} from './handlers/benchmark_results.js'
import {handle_preload_coverage} from './handlers/preload_coverage.js'
import { handle_automation, handle_automation_create, handle_automation_claim, handle_automation_update } from './handlers/handle_automation.js'
import { require_enabled_user_if_configured } from "@fracto/sdk/utils/ServiceAuthorization.js"
import { record_runtime_metric } from "@fracto/sdk/utils/WindowedMetrics.js"
import {create_terrain_cache_handlers} from './terrain/Jobs.js'
import {index_from_levels} from '@fracto/sdk/terrain/Dependencies.js'
import {TERRAIN_MESH_PROFILE} from '@fracto/sdk/terrain/Profile.js'
import {initialize_mesh_storage} from "@fracto/sdk/terrain/Paths.js"
import {create_mesh_handler} from './terrain/Access.js'
import {MeshInventoryStore} from "@fracto/sdk/terrain/InventoryStore.js"
import {create_mesh_heat_map_handler} from './terrain/HeatMap.js'
import {create_runtime_terrain_handler} from './terrain/Runtime.js'
import FractoIndexedTiles from '@fracto/sdk/FractoIndexedTiles.js'
import {count_indexed_tiles_in_scope} from "@fracto/sdk/terrain/TileCounts.js"
import {create_mesh_file_sync_router} from './terrain/Sync.js'
import {require_internal_service} from "@fracto/sdk/utils/ServiceAuthorization.js"

let latest_level = null
console.log('Loading compiled tile index cache...')
const cache_metadata = load_tile_index_cache(progress => {
   if (progress.level !== latest_level) {
      latest_level = progress.level
      console.log(`Loaded cached level ${progress.level}`)
   }
})
console.log(`Loaded ${cache_metadata.packet_count} cached packets for ${cache_metadata.tile_count} tiles`)
const format_time_ago = timestamp => {
   const elapsed_seconds = Math.max(0, Math.floor((Date.now() - new Date(timestamp).getTime()) / 1000))
   if (elapsed_seconds < 60) return `${elapsed_seconds} sec ago`
   const elapsed_minutes = Math.floor(elapsed_seconds / 60)
   if (elapsed_minutes < 60) return `${elapsed_minutes} min ago`
   const elapsed_hours = Math.floor(elapsed_minutes / 60)
   if (elapsed_hours < 24) return `${elapsed_hours} hr ago`
   const elapsed_days = Math.floor(elapsed_hours / 24)
   return `${elapsed_days} day${elapsed_days === 1 ? '' : 's'} ago`
}
if (cache_metadata.created_at) {
   console.log(`Tile index generated at ${cache_metadata.created_at} (${format_time_ago(cache_metadata.created_at)})`)
}

const app = express()
start_service_telemetry("fracto-tiles-server");
app.use(telemetry_middleware);
const service_cors = create_service_cors()
const mesh_cors = create_service_cors({
   additional_origins: () => mesh_lab_origins(),
   allow_headers: ["Content-Type", "X-Requested-With", "X-Fracto-Service-Token", "X-Fracto-Mesh-Client"],
})
const fresh = freshRequest(process.argv.slice(2))
if (fresh && !fresh.init && process.env.FRACTO_MESH_PRODUCTION !== "true") throw Error("Fresh store requires managed production")
if (!fresh) await initialize_mesh_storage()
const mesh_source_identity = {
   source_generation: process.env.FRACTO_TILE_SOURCE_GENERATION || 'remote-default',
}
const mesh_inventory = fresh ? await freshStore(fresh, mesh_source_identity,
   level => FractoIndexedTiles.get_set_level('indexed', level), undefined,
   async code => {
      try { return await FractoTileCache.get_tile(code) }
      finally { FractoTileCache.release_tile(code) }
   }) : await new MeshInventoryStore({
   source_identity: mesh_source_identity,
   backend: 'sqlite',
   window_index: TERRAIN_MESH_PROFILE.version === 2
      ? index_from_levels(level => FractoIndexedTiles.get_set_level('indexed', level))
      : undefined,
}).initialize()
if (fresh?.init) {
   await mesh_inventory.close()
   const receipt = {...mesh_inventory.fresh, paused: true, server: mesh_inventory.levelPolicy.id}
   await new Promise(resolve => process.stdout.write(JSON.stringify(receipt) + "\n", resolve))
   process.exit(0)
}
mesh_inventory.levelPolicy ??= new LevelPolicy(mesh_inventory)
const mesh_levels = mesh_inventory.inventory.summary().levels
for (const {level, ready, total, stale, invalid} of mesh_levels) {
   console.log(`Mesh inventory level ${level}: ${ready}/${total}/${stale}/${invalid}`)
}
if (!mesh_levels.length) console.log('Mesh inventory: no meshes')
const production =
  process.env.FRACTO_MESH_PRODUCTION === "true"
    ? new Production(
        new MeshFileSync({
          inventory_store: mesh_inventory,
          has_active_jobs: () => terrain_cache.has_active_jobs(),
          read_tile: async (code) => {
            try {
              return await FractoTileCache.get_tile(code, production.metrics.stream(code.length,"source").record);
            } finally {
              FractoTileCache.release_tile(code);
            }
          },
          read_tile_bytes: (code) =>
            FractoTileCache.get_tile_bytes(
              code,
              production.metrics.stream(code.length, "source").record,
            ),
        }),
        {
           getLevel: level => FractoIndexedTiles.get_set_level('indexed',level),
           browserLimit: Number(process.env.FRACTO_MESH_BROWSER_LIMIT ?? 8),
           browserPrefix: process.env.FRACTO_MESH_BROWSER_PREFIX || '',
        },
      )
    : null;
if (production) monitorProduction(production, () => FractoTileCache.get_stats())
if (production)
  telemetry_runtime()?.register_gauge("mesh.production", () => ({queued: production.active ? Math.max(0, production.active.total - production.active.processed - production.leases.size) : 0, inFlight: production.leases.size, reason: production.active?.paused ? "paused" : production.leases.size ? "active" : "waiting"}));
if (production?.recovery)
  app.use(
    "/internal/mesh-recovery",
    require_internal_service,
    recovery_routes(production),
  );
if (production) app.post('/internal/mesh-production/drain',require_internal_service,async (_req,res)=>{
   await production.drainBrowsers()
   res.json({browserLimit:0})
})
const terrain_cache = create_terrain_cache_handlers({production, source_identity: mesh_source_identity, inventory_store: mesh_inventory})
const handle_mesh = create_mesh_handler({root: mesh_inventory.root, source_identity: mesh_source_identity, inventory_store: mesh_inventory})
app.post('/internal/mesh-sync/levels', require_internal_service, express.json({limit:'64kb'}), level_handler(mesh_inventory.levelPolicy, terrain_cache.has_active_jobs, production))
if (fresh && !mesh_inventory.v3) app.post('/internal/mesh-production/fresh-audit', require_internal_service, express.json({limit:'1kb'}), async (req,res) => {
   try { res.json(await production.migration.freshAcceptance(req.body?.level)) }
   catch (error) { res.status(error.status || 503).json({error:error.status ? error.message : 'Fresh audit unavailable'}) }
})
// Membership remains available. No inherited replication peers or legacy sessions.
if (!fresh || mesh_inventory.flight) app.use('/internal/mesh-sync', require_internal_service, create_mesh_file_sync_router({
   inventory_store: mesh_inventory,
   production,
   has_active_jobs: terrain_cache.has_active_jobs,
   read_tile: async code => {
      try { return await FractoTileCache.get_tile(code) }
      finally { FractoTileCache.release_tile(code) }
   },
}))
// Automation jobs may contain thousands of shortcodes. Keep this configurable
// for installations with larger or stricter request-size requirements.
const json_body_limit = process.env.FRACTO_JSON_BODY_LIMIT || '25mb'
app.use(express.json({limit: json_body_limit}))
app.use((req, res, next) => {
   const started = Date.now()
   const is_canvas_buffer = req.method === 'GET' && req.path === '/canvas_buffer'
   res.once('finish', () => {
      const duration_ms = Date.now() - started
      record_request(res, duration_ms)
      if (is_canvas_buffer) {
         record_runtime_metric('canvas_buffer_request', duration_ms, res.statusCode)
      }
   })
   const cors = req.path === '/mesh-production' || req.path.startsWith('/mesh-work/') ? mesh_cors : service_cors
   cors(req, res, next)
})

app.listen(FRACTO_TILES_PORT, () => {
   console.log(chalk.green(`fracto-tiles-server is running on http://localhost:${FRACTO_TILES_PORT}`))
   initialize_coverage(() => {
      console.log(chalk.blue('local indexed coverage is initialized; remote classification preload is awaiting supervisor'))
   })
})

app.get('/', handle_main_status)
app.use((req, res, next) => req.path === '/' ? next() : require_enabled_user_if_configured(req, res, next))
const mesh_operators = new Set((process.env.FRACTO_MESH_OPERATOR_IDS || '').split(',').map(id => id.trim()).filter(Boolean))
app.get('/mesh-production', (req,res) => {
   const {ready, stale, invalid, levels} = mesh_inventory.inventory.summary()
   const principal = mesh_principal(req, res.locals.enabledUser, mesh_operators)
   res.set('Cache-Control', 'no-store').json({
      enabled: Boolean(production),
      fresh: mesh_inventory.fresh,
      ...(fresh && {v3_preparation: 1}),
      ...(mesh_inventory.v3 && mesh_inventory.flight && (mesh_inventory.operator ? {v3_operator: true} : {v3_automatic: 34})),
      flight_preview: mesh_inventory.flight?.preview,
      replication: mesh_inventory.flight?.replicationStatus?.(),
      allowed: Boolean(production?.browserLimit && principal),
      assigned_levels: mesh_inventory.levelPolicy.levels,
      ...(mesh_inventory.operator && {level_inventory: levels}),
      assignment_pending: Boolean(mesh_inventory.levelPolicy.state.operation_id || mesh_inventory.levelPolicy.hold),
      ready, stale, invalid, ...production?.overview(),
   })
})
if (production) app.use('/mesh-work', work_routes(production, mesh_operators))
const numerical_tiles = create_tile_handlers({
   get_level: level => FractoIndexedTiles.get_set_level('indexed', level),
   get_tile: code => FractoTileCache.get_tile(code),
   // Numerical availability still changes with index coverage; mesh portability does not.
   source_id: JSON.stringify({
      ...mesh_source_identity,
      index_fingerprint: cache_metadata.fingerprint,
      source_mode: process.env.FRACTO_TILE_SOURCE_MODE || 'remote-cache',
   }),
})
app.get('/tile', numerical_tiles.tile)
app.get('/tile_availability', numerical_tiles.availability)
app.get('/meshes/:short_code', handle_mesh)
app.get('/mesh_inventory', (_req, res) => res.json(mesh_inventory.inventory.summary()))
app.get('/mesh_terrain', create_runtime_terrain_handler(mesh_inventory.inventory, (level, focal_point, scope, aspect_ratio) =>
   count_indexed_tiles_in_scope(FractoIndexedTiles.get_set_level('indexed', level), focal_point, scope, aspect_ratio)))
app.post('/mesh_inventory/reconcile', async (_req, res) => {
   try { res.json(await mesh_inventory.reconcile({force: true})) }
   catch { res.status(503).json({error: 'Mesh inventory reconciliation failed'}) }
})
app.post('/terrain-cache/jobs', terrain_cache.start)
app.post('/mesh-transforms/jobs', terrain_cache.start_region)
app.post('/terrain-cache/jobs/:id/cancel', terrain_cache.cancel)
app.get('/terrain-cache/jobs/:id', terrain_cache.status)
app.get('/logs', handle_logs)
app.get('/tile_coverage', handle_tile_coverage)
app.get('/canvas_buffer', handle_get_canvas_buffer)
app.get('/hyper_canvas_buffer', handle_get_hyper_canvas_buffer)
app.get('/heat_map_buffer', handle_heat_map_buffer)
app.get('/mesh_heat_map_buffer', create_mesh_heat_map_handler(mesh_inventory.inventory, {
   count_tiles_in_scope: (level, focal_point, scope, aspect_ratio) =>
      count_indexed_tiles_in_scope(FractoIndexedTiles.get_set_level('indexed', level), focal_point, scope, aspect_ratio),
}))
app.get('/manifest', handle_manifest)
app.get('/cache_status', handle_cache_status)
app.get('/metrics', handle_metrics)
app.get('/benchmark_results', handle_benchmark_results)
app.get('/preload_coverage', handle_preload_coverage)
app.get('/automation', handle_automation)
app.post('/automation', handle_automation_create)
app.post('/automation/claim', handle_automation_claim)
app.put('/automation/:id', handle_automation_update)

setInterval(() => {
   FractoTileCache.trim_cache()
}, 10000)
