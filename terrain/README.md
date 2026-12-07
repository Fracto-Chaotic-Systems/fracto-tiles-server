# Terrain cache jobs

Mesh sync protocol 3 uses internal POST `/paged-sessions` to reserve the store.
Identity advertises `catalog_modes:["metadata-v1"]`; pass `{mode:"metadata-v1"}`
when opening to page indexed metadata without any file stat/read or source build.
Omitted mode retains checked `validated-v1` pages for older callers. Metadata
pages report `unverified` counts without manufacturing proof. POST
`/:id/prepare/:code` under `/paged-sessions` checks a pinned record and file
signature, then validates/reuses proof and recovers legacy bytes just before copy.
It returns the current ready record and validation flags; an immediate repeated
prepare with the original pin returns the cached result after a lost reply.
POST `/paged-sessions/:id/page` accepts `{snapshot,after,limit}` and starts an
asynchronous check. Poll `/status` for `{status,page,files_checked,total,...counts}`;
`page` contains `{snapshot,after,records,next_cursor}`. The first cursor is `""`;
`null` ends enumeration. Pages contain at most 1,024 strictly sorted records and
2 MiB of JSON. Repeated current-page requests are idempotent. Snapshot tokens,
cursor order and inventory revisions are checked; unexpected changes abort.
POST `/heartbeat`, `/reset`, `/close`, `/read/:code`, `/write/:code` are relative
to that session. Reset starts a fresh snapshot for post-transfer verification.
Reservations block generation and reconciliation, suppress ordinary read-time
observations, and serialize owned updates. Both peers heartbeat during checking.
No complete mesh-tree scan is performed before paging the indexed inventory.
The service uses `InventoryStore({backend:"sqlite"})`; startup migrates legacy
metadata once without deleting it. See the SDK terrain README for storage details.

`transfer_modes` includes `batch-v1` for bounded batch-read/batch-write routes
under the reserved session. Each accepts at most eight distinct mesh records
and 16 MiB aggregate compressed bytes. Independent source reads overlap inside
the batch; file publication and inventory journal updates keep the existing
single-owner queue. The receiver holds that queue for the full group, commits
all write intents in one durable journal transaction, publishes up to eight
independent files concurrently (each retains its own file/directory fsync), then
commits stable observations and receipts in one final durable transaction. This
reduces 24 inventory commits per eight new files to two without weakening durable
acknowledgement. Capacity is checked for the complete group's compressed bytes.
Identity advertises this receiver implementation with `group-commit-v1`; the
request format remains `batch-v1`, so existing coordinators use it automatically.
Failed file writes settle before the group responds; successful files persist,
and uncommitted intents are recovered normally after a crash. The last source batch is cached for lost-reply retry after
legacy retagging. Partial receiver success remains durable and deduplicates by
checksum on retry. A failed batch waits for all active file operations before
the lease can close. Page/reset and unrelated operations remain blocked while
that batch is active. No inventory schema or source-validation rules change.

Single and batch write responses also include optional `timing` in milliseconds:
`validation_ms`, `queue_ms`, `preconditions_ms`, `capacity_ms`, `intent_ms`,
`publication_ms`, `observation_ms`, `commit_ms`, `total_ms`. Single writes retain
the original per-file commit path for compatibility and diagnostic comparisons;
their separate observation commit is reported as `observation_commit_ms`.
These are bounded operational timings, without paths, identities or credentials,
available only through the existing authenticated mesh transfer endpoints.

Identity also advertises `validated-peer-v1`. Read responses include optional
`validation:{version,short_code,sha256,bytes,namespace,source_generation,profile}`
after the actual file matches a durable receipt. Single writes and batch transfer
items accept that optional field. The coordinator forwards it only between peers
advertising the capability and matching the complete receipt. All these routes
require the private service token; remote access additionally requires the paired
peer secret and ownership of the lease. This assertion trusts a configured peer,
not a browser field. Matching assertions use SHA-256/length, bounded gzip/attribute
layout/dimension checks and portable header identity checks instead of numerical
reads/rebuilds. Missing, malformed or incompatible assertions use full validation.
Unverified/stale source files still need full verification and safe repair before
the sender emits an assertion; accepted imports receive their own durable receipt.
No inventory schema changes are required; old peers retain the full-check path.

Legacy mesh sync acquisition uses internal `/sessions/start` and
`/sessions/:id/status` POST routes behind the service token. Scans reserve the
store, report checked-file counts, and return the catalog when ready, so large
volumes do not need one long HTTP request. Closing an in-flight scan marks it
abandoned and releases its reservation after outstanding reads finish. The
legacy `/sessions` route remains available. Numerical tile directories are not
traversed; sharing reads only the source tile for each candidate mesh, through
the configured tile loader (which may download missing remote-cache tiles).
Sources are released after each read to bound retained memory.
Internal POST `/identity` exposes version 3, portable namespace, source generation
and build profile for a cheap compatibility check before reserving either store.
Both peers must support version 3; index coverage/fingerprints and source storage
mode may differ. Legacy catalog helpers remain bounded to 500,000 records/64 MiB
and are not used by protocol 3. Files remain limited to 16 MiB compressed/decompressed. All internal
requests require the private service token; admin peer hops use the pair secret.

`SharingValidation.js` owns serial per-file source validation and legacy repair
during transfer preparation (or legacy checked pages). It verifies the complete geometry against
the numerical tile and current profile via the SDK. Only proven legacy files
are retagged. Before atomic journaled replacement, a fsynced-directory hard link
`<shortcode>.gz.pre-portable-<original-sha256>` preserves the exact original file.
These backups are never scanned, served or shared; they remain until deliberately
removed by an operator. A filesystem that cannot preserve a hard link stops
recovery without replacing the original. No startup-wide migration occurs.
Differing sources and corrupt/profile-incompatible files retain their bytes and
are excluded from readiness and sharing. Temporarily unavailable sources stop
preparation without changing file readiness. Later applies retry validation.
Recovery/exclusion counts reach the UI. Metadata preview never changes mesh files.
When a valid peer copy replaces a rejected stale/invalid target, the target's
original bytes are retained with the same backup convention before publication.

Each mesh earns a durable validation receipt once, bound to exact compressed
SHA-256, source/profile namespace and validator version. New local builds earn
proof through their acknowledged publication checksum; new imports and legacy
files earn it after full source/geometry verification or the authenticated peer
receipt path below. Unchanged files then use
indexed metadata during preview and signature checks when preparing a copy, with no
numerical reads, gzip payload reads or geometry reconstruction. Proof survives
restart in the existing inventory snapshot/journal and is discarded on detected
byte changes, missing/corrupt files, pending writes or identity/version changes.
An older installation without receipts validates incrementally while copying.
Existing recovered meshes are retained; partial receipt progress is durable.

Sender reads still checksum the actual bytes before transfer. New received bytes
undergo full source validation or peer envelope checks before receipt creation; identical
retries reuse proof. Evidence found while reading refreshes the inventory instead
of continuing to trust an old receipt. Known-invalid files are rebuilt by selected
build jobs rather than reused. Validation failure never publishes the import;
409 source/content/profile errors require correct source access or a rebuild,
422 checksum/format errors require valid transfer bytes. Existing reservations,
snapshot checks, disk-capacity checks and durable publication remain in force.

Legacy acquisition status distinguishes `stage: scanning|validating`, `files_checked`,
`files_total` (validation only), `trusted` and `verified`. The phase counter resets
between metadata scanning and receipt/source checks; the earlier scan total no
longer masks progress. Admin forwards only these bounded operational fields.
Only existing mesh files are traversed, not every possible numerical tile.
Paged metadata comparison remains O(number of stored meshes), with bounded
memory. Deployment-scale performance at 70 million meshes still needs measurement.

`Jobs.js` owns queued test jobs launched from the freeform bailiwick panel.
POST `/terrain-cache/jobs` accepts a bailiwick ID, loads its saved display region
from the data service and plans a minimum 1000-sample native resolution. GET
`/terrain-cache/jobs/:id` reports progress and the final relative cache manifest.
Both routes inherit tile-service authentication and mutation-origin checks.
The data service exposes only ID/display settings for a freeform record.

One worker runs at a time, with at most eight active/queued jobs. Identical
active plans are deduplicated. Worker construction, source reads and cache writes
stay off the HTTP event loop. Ten-minute timeouts and worker failures release
the queue; up to 50 recent job summaries are retained in memory. Jobs do not
survive a service restart, but complete tile files and manifests do.

Mesh storage is now the `meshes/` subtree on the active numerical tile volume.
The former service-local `terrain-cache/` and `FRACTO_TERRAIN_CACHE_DIR` override
are no longer used. Old files remain untouched; rerun selected-entry tests to
populate the new layout. Source identities remain inside files, not directories.

`Access.js` implements GET `/meshes/:short_code`, returning the complete gzip
binary asset (`application/gzip`, no HTTP Content-Encoding). It checks the
current source/profile before returning bytes. Missing files return 404, stale
files 409, invalid shortcodes 400, and unreadable/corrupt files 503. Reads never
generate meshes or download numerical tiles. This route uses the same service
authentication as the other tile routes. The SDK `read_mesh_file()` also decodes
typed arrays for server-side consumers; browser assembly uses the shared SDK
decoder and the runtime terrain manifest.

Before listening, the service initializes and verifies the mesh directory with
an atomic write/rename/read-back probe. An unwritable store or mismatched layout
stops startup instead of silently falling back to an ephemeral directory.
Builds enforce the existing tile-volume minimum free-space setting. See the SDK
README for preparation commands and the read-only local-source mount exception.
The SDK's `terrain/README.md` defines the binary format and transform contract.
Missing tiles produce partial results. Build-time neighbor sampling is deferred;
runtime assembly uses `/mesh_terrain` and the simulator's seam/welding logic.

The service owns one `MeshInventoryStore` for the mesh volume. It loads durable
snapshots/journals and recovers pending publications before listening; an absent
or corrupt index is rebuilt by scanning the existing mesh files. Workers use
acknowledged begin/observe messages so progress follows durable index updates.
Job completion/failure recovers pending writes after worker termination.
`Access.js` observes retrievals to repair missing/corrupt inventory records.

GET `/mesh_inventory` returns counts, revision and `inventory_epoch`, which
identifies the revision history across index recovery. POST
`/mesh_inventory/reconcile` verifies files, incorporates external additions or
changes, and removes deleted entries. Both use existing authentication and
the POST uses the existing mutation-origin checks. The SDK terrain README
describes snapshot/journal recovery and the single-owner deployment contract.

`HeatMap.js` registers GET `/mesh_heat_map_buffer`, backed by the SDK's pure
inventory rasterizer. It returns `[0, level]` pixels, per-level ready-mesh counts
and compressed sizes, visible pixel counts, uncovered pixels, dimensions, timings,
namespace and inventory revision. Only ready meshes contribute; finer levels
win and upper-half coverage is mirrored. Empty pixels have level 0. The route
does not read files or use numerical tile classifications. See the SDK terrain
README for query parameters, dimension/candidate limits and error responses.
The production handler injects an in-memory compiled-index counter and includes
`tile_count` and `can_do = tile_count - mesh_count` in each coverage row. Rows
include tile-only levels as well as ready-mesh levels. This reads index metadata
only; it neither downloads numerical tiles nor scans the filesystem.

### Navigator transform jobs

POST /mesh-transforms/jobs accepts {count, level, region: {focal_point: {x,y}, scope, aspect_ratio}}. It selects indexed tiles without ready meshes and returns {job} with HTTP 202. Invalid selections return 400, changed counts 409, queue saturation 429. GET /terrain-cache/jobs/:id polls both region and bailiwick jobs; POST /terrain-cache/jobs/:id/cancel stops either kind. Unknown IDs return 404. All routes retain service authentication and mutation-origin guards.

Queue.js owns the shared single-worker queue (eight pending/active jobs, fifty retained terminal records, ten-minute job timeout). Stop terminates the worker and recovers pending inventory publications before returning counters. Completed mesh files remain available for a new selection or Resume. Terminal records discard tile arrays. Jobs are process-local; durable mesh files and inventory survive restart. Neighbor stitching remains deferred.

Job snapshots include preview_short_code, the latest successfully published mesh sampled by progress. A failed source tile updates job counters without replacing this preview. Previews use the existing authenticated GET /meshes/:short_code binary endpoint.

GET /mesh_terrain accepts focal_point_x, focal_point_y, scope, aspect_ratio (default 1), and minimum_resolution (default 1000). Runtime.js returns an uncached, read-only assembly manifest from the ready inventory and compiled numerical index. It reports the selected level, effective samples, unmet minimums, missing counts, placement bounds and file checksums. It reads no mesh or numerical files and never starts a cache job. Invalid input returns 400; inventory errors return 503. The SDK RuntimePlan contract defines fallback order and the 256-file display budget.

Startup logs print one line per populated level as `Mesh inventory level N: ready/total/stale/invalid`. The full inventory metadata object is not dumped to the console. Empty inventories print `Mesh inventory: no meshes`.

Runtime terrain manifests also include ready child quartets per parent placement (one additional level only). Availability requires all four children to be current and ready; missing or stale children keep the parent as the only candidate. Child records expose only shortcode, bounds, checksum and mirrored placements. Asset loading and camera-based selection belong to the browser.
