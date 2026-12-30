# Terrain cache jobs

Opt-in SDK telemetry records queue/lease, build/validation, durable publication,
inventory commit and receive/share activity under originating trace context.
Background job context is private and excluded from API snapshots. Browser leases
are server-observed activity; they do not claim browser CPU timing.
The worker-to-owner telemetry relay retains capture timestamps rather than
stamping worker records when the parent event loop receives them.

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

## Mesh failure registry

`MeshFailures.js` stores one row per mesh namespace and tile code in the owner's
SQLite journal, outside the 50-job receipt window. Production updates the row in
the same transaction as each terminal tile outcome. Attempts count leases in
unsuccessful jobs, including the final local attempt. A preflight hold can have
zero attempts. Transient browser errors, cancelled work and service-wide outages
do not imply a defective tile. No source files, credentials or exception traces
are copied to the registry. A subsequent successful creation or reuse resolves
the entry. A new terminal failure reopens it and replaces the last diagnostic.

First startup per namespace imports retained failed and held rows, skipping
ready inventory. Imported timestamps use the job start time. Expired receipts
and old manifests are not scanned. Dismissal removes a record from the open
view without changing discovery, inventory or legacy protection.

Both routes use the existing mesh-work operator and opted-in lab authorization.
The v1 JSON contract is additive. Unauthorized callers receive 403, invalid
filters/actions 400, stale records, busy inventory or protected retries 409,
and unexpected failures 503.

- `GET /mesh-work/failures?status=open&page=0` returns rows, total, page,
  queued and retryableCount. Pages contain up to 25 records in descending
  failure time order. Open includes queued work. Other filters are dismissed
  and resolved. Each row includes code, level, job, reason, diagnostic,
  attempts, first_at, last_at, closed_at (epoch milliseconds or null),
  status, assigned, ready and retryable. Diagnostics use controlled keys.
- `POST /mesh-work/failures` accepts at most 2 KiB of JSON. Send action
  retry, dismiss or reopen with code and the displayed job ID, or retry-all
  alone. The response count reports accepted records. Refresh before repeating
  a request after a lost response. A second submission cannot duplicate an
  already queued record.

Retry all selects open exhausted failures across all pages on assigned levels.
Legacy holds require separate review and can be retried individually once
eligible. Explicit retries wait for the current production job and use ordinary
validated production jobs of up to 64 tiles at one level. Existing ready files
are rechecked for reuse. A new failure stays open for the next explicit pass.
Cancellation or a service stop returns unstarted requests to open. An active
persisted production job resumes through normal restart recovery.

## Operator v3 replication

GET /mesh-production exposes replication.settings and replication.limits on
each paired operator server. The internal-token POST
`/internal/mesh-sync/replication/tune` accepts exactly batch (1–64 meshes),
parallel (1–8 concurrent batches) and the current revision. Defaults are 32
and 4. The response is the effective settings including a new revision.
Invalid input returns 400, unsupported mode 403 and stale revision 409.
The local namespace and paired peer key scope the saved settings. Claims
already issued remain valid. The 16 MiB compressed limit still applies and
each negotiated receive request holds up to 32 meshes. The operator policy
continues to control destination, direction, retry and level coverage.

Paired operator stores accept a delivery independently of duty assignments.
After the peer, run, profile and namespace match, the receiver opens the
level from its local numerical index on first offer. This reuses the durable
operator index marker and grants no production rights. Different level totals
are allowed. Missing local coverage or a mismatched numerical window defers
only the affected file. Automatic flights still enforce owner/receiver grants.

The first start with this change makes deferred, unleased operator retries
due immediately, once per namespace and peer. The existing outbox continues
to drain without new production. Running leases, conflicts and delivered
receipts are preserved. Do not clear the outbox or regenerate a level to
catch up. Compare each sender's pending count and last confirmed delivery
with the receiving level's ready count. Remaining source gaps need repair
on the receiving host.

The optional `replication.stats.lastIssue` in GET /mesh-production records
the last retry or conflict with its error code, tile code, level and Unix
timestamp in milliseconds. This is historical even after recovery. A
retry response can carry an optional bounded issue code alongside status.

## Incremental mesh replication

When configured, ReplicationQueue.js installs connection-local SQLite
triggers on validation receipt insertion and update. The receipt and a
mesh_outbox entry per destination commit together. The primary key is the
configured peer key, namespace and tile code. A new checksum replaces the
old pending version, invalidating its lease. Each row tracks the latest
delivery state, attempt count, due time and outcome. Delivery does not depend
on production job retention. Ordinary observations without a receipt, manual
sync sessions and incoming replica writes do not create delivery work.

For legacy sharing, ReplicationSettings.js persists local settings by trusted peer key. POST
status takes a peer key and returns settings and stats. POST save takes peer
and settings with enabled (boolean), direction (both, send or receive), batch
(1–8 meshes), parallel (1–2 requests), retry (5–3600 seconds), and revision.
Unknown peers get 403, invalid values 400 and stale revisions 409. Settings
and the temporary destination list change together. Switching off sending
retains queued records. Receipt authorization is checked independently.

Acknowledged transfer counts, duplicates, deferred or failed attempts, bytes
and timestamps are stored per peer and mesh namespace. The 60-second rate
in bytes per second resets on service restart. Pending includes active leases.
Replay of a completed lease cannot add a second delivery to the totals.

Replication.js runs behind the internal service token under
`/internal/mesh-sync/replication`. POST claim accepts a peer key and returns
up to eight legacy records or 64 operator records totaling at most 16 MiB, an identity and a five-minute
lease when work is available. POST read takes peer, lease and the requested
subset of records. Only current validated bytes with matching checksums
are returned, as files with validation receipts. POST finish takes peer,
lease and results containing code, sha256 and status. The count reports
acknowledged rows. Late or replayed acknowledgements have no effect.
The first retry uses the configured delay (60 seconds by default).
Repeated failures back off up to 16 times that delay, capped at one hour.
Expired leases become claimable after restarts. Different bytes require
manual review.

The private offer and receive routes implement the authenticated protocol
documented in the admin service MESH_SYNC.md. Transfer does not reserve the
inventory or stop distributed production. A manual sync, a legacy queue job,
a pending write or distributed work on the same tile defers receipt. The
owner checks each file again before publishing through the existing durable
publication path. Network requests happen outside the owner queue. A peer
may store levels it does not generate. No existing file is overwritten and
there is no historical backfill. Run the root test:mesh-sync suite for
isolated two-peer, restart, integrity, conflict and authorization checks.

## Operator v3 publication and catch-up

For new meshes, `stage_ms` measures private file creation, writing and flushing
outside the inventory queue. `publication_ms` then includes `commit_wait_ms`,
intent journaling (`intent_ms`), installation (`publish_ms`), observation
(`observation_ms`) and inventory commit (`commit_ms`). The owner checks the
lease, sources and destination before installation. An unchanged file stamp
allows observation to reuse verified metadata. An uncertain stamp triggers
disk inspection. Repairs and recovery keep their existing validation paths.

With a backlog and smoothed commit wait of at least 200, 500 or 1000 ms,
the sender targets recent output plus 100, 60 or 30 meshes per minute,
respectively. The estimate uses up to 30 seconds of local completions.
After 15 seconds without a wait sample, or when paused, new claims carry
no pacing hint. `catchup_interval_ms` records the requested start spacing
on the replica stream. Actual throughput depends on transfer and receiver time.

## Automatic v3 receipt processing

ReplicaReceive.js runs only after the authenticated flight route checks the
peer and flight identity, plus the level claim for automatic flights. Require the owner's exact validation
receipt, hash the compressed payload once and decode its bounded compact
envelope. Locally pinned source digests verify the complete window. Unseen
indexed sources are read locally and shared across concurrent validations.
A malformed file or mismatched source cannot acquire a receipt. Numerical
reconstruction remains available through an independent audit.

Fresh files share the inventory queue, aggregate capacity check and two
journal transactions per group of up to eight. Each temporary file is
flushed before replacement. The final observation can reuse verified
metadata if the intent and the renamed file's device, inode, size and
modification time agree. A changed stamp or interrupted write uses disk
observation. Acknowledgement follows the durable validation receipt.
Existing files, stale repairs and orphan recovery use individual checks.
Replica receipts never enqueue a return delivery.

The mesh-production response exposes bounded 15-minute timing samples in
`performance.streams` under worker `replica`. Mixed-level groups use level
zero. Group timings cover validation, queue wait, preconditions, capacity,
publication and total wall time. Intent and receipt timings measure the two
journal writes. Per-file publish, observation and commit timings overlap
the group publication time. Do not sum them. Counts distinguish received,
reused, retried and rejected files. Received meshes do not increase local
creation rates. The wire format and retry protocol are unchanged.

## Automatic reconciliation

Reconciliation.js maintains mesh_publications in the same transaction as
local validation and delivery queue insertion. Two indexed shortcode scans
combine this ledger with older outbox records. Each pass uses a fixed upper
bound and persists the cursor and outstanding page per peer and namespace.
Pending transfers and sources without current validation are skipped.

Internal claim with reconcile=true can return an audit containing a 90-second
lease and up to 64 metadata records alongside identity and an empty delivery
list. POST checked takes peer, lease and ordered results or null on failure.
Before committing queue repairs with the cursor, the sender verifies the
lease, settings revision, codes, checksums and current validation. It retries
the same page after a failed request. Busy individual tiles wait for a later
pass. A normal delivery turn follows each issued check.

POST check examines stable file signatures through the owner queue and yields
between tiles. Changed files are inspected before counting as present.
Missing paths and lost receipts go through verified receive again. Matching
files can regain receipts without being rewritten. A bad transfer in a group
leaves the other acknowledgements intact.

## Server-owned mesh levels

`LevelPolicy.js` owns versioned local levels, stable installation identity,
operation decisions and durable exclusive participant claims in SQLite. Startup
recovers unchanged committed levels through the admin coordinator even when peers
are offline; new claims still require all-member reconciliation. New
installations, unrestricted legacy state and interrupted partner divisions start
paused; committed legacy lists are held candidates until all-member approval.
The old `division` record remains unchanged as the migration backup.

Peer reservations never edit this server's own levels. Settings use a local
revision and a durable generation barrier, with all-member grants required for
additions. Claims and decisions survive restart, do not expire, and use sequence
fencing against delayed release messages. Production defers persisted job recovery
until activation and fences worker claims/uploads/publication by policy revision.
The legacy worker queue checks policy again before beginning a file write.

A pause/removal remains local when peers are unavailable, with release notices
retried later. Existing mesh files, validation receipts, target queues and replica
reception are preserved. See the admin service's `MESH_LEVELS.md` for browser,
peer/internal contracts, deployment order and recovery. Run the root
`test:mesh-levels` suite for three-node races and disk-backed restart checks.

`Membership.js` owns private enrollment and group transition records in the same SQLite owner. All-member prepare barriers fence production and level edits, commit atomically installs private connections and the new group identity, and completion requires every commit acknowledgement. Configured level lists are unchanged. Read-only summaries redact all peer/temporary secrets. Startup validates persisted UI-managed membership before resuming jobs.

`WorkRoutes.mesh_lab_origins` supplies the same canonical UI/LAN lab allowlist to
worker authorization and credentialed CORS. It is evaluated per request, so live
lab flag changes also revoke LAN access. Browser worker UUIDs still scope leases;
alias access cannot acquire another server's level or bypass assignment holds.

Private level action `resume` restores only committed levels when the configured
group, membership revision and peer configuration still match durable state. It
cannot bypass pending operations/membership or recorded safety holds. `hold`
persists detected conflicts until full valid reconciliation clears them. The
level handler resumes persisted production jobs after either recovery path.

Automatic generation visits targets in configured priority order and assigned
levels in ascending order. Within each target/level, it visits tiles left to
right, then top to bottom within each column, matching manual region plans.
The order spans batch boundaries (up to64 tiles per batch), independent of index
packet arrival order. A copied column view merges split columns and sorts one
column's tiles at a time without changing the shared index. Existing persisted
batches finish in their saved order; newly discovered batches use spatial order.
Lease retries can revisit earlier tiles, and completion order depends on clients.

`BrowserClaims.js` schedules waiting browsers in arrival order. POST
`/mesh-work/{claim,automate}?wait_ms=20000` waits for capacity rather than making
clients race through repeated empty polls. The normal lease/source/result contract
is unchanged. A successful reply contains the assigned task; a bounded wait may
return `{queued:true,retry_after_ms:100}`. The per-document worker ID preserves
queue priority for 30 seconds across these HTTP waits. Absent requests reserve no
tile, paused/disconnected requests cancel, and abandoned source preparations are
released. Immediate calls without `wait_ms` remain supported and do not jump an
attached queue. Invalid wait parameters return400; duplicate/full waits return429.

Operator v3 admits browsers dynamically whenever a tile buffer is free.
All browsers, local work and pending writes share eight outstanding tile leases.
A browser with a pending write cannot reserve the next tile ahead of a waiter.
Zero disables browser work. Positive `FRACTO_MESH_BROWSER_LIMIT` values only
set a numerical limit in older modes. Dynamic dispatch reports null for
`workers.capacity` and `rollout.browserLimit`. The bounded HTTP backlog holds
256 requests or tickets and asks excess callers to retry. Source preparation can overlap, while validation/publication retain their
existing integrity and concurrency controls. Public `workers` reports aggregate
`active`, `waiting` and `capacity` counts only. No new account or client enrollment
is required, and level ownership/overlap checks remain in force.

HTTP duration metrics include intentional long-poll waiting; they are not CPU/build timings. Manual waiters cannot block automatic batch discovery, and legacy controllers can still discover work while queued clients retain lease priority.

Telemetry profiling is demand-gated: three admitted viewers per server, fixed
60-second memory history, and no capture while all views are closed. Hidden,
inactive and paused UI views close immediately; overview/trace handoff keeps one
viewer identity. Private short leases and worker shared flags stop stale capture;
late records from older windows cannot appear as current activity. Readiness and
incomplete trace boundaries remain explicit. See root ADR-0019/runtime docs.

## Operator mesh blocks

BlockProduction.js reserves eligible squares for operator tabs and materializes short strips on demand. BlockPublisher.js limits queued bytes and concurrency, samples numerical comparisons and feeds the existing publication and replication path. Production status reports block credits, queue age and performance streams. FRACTO_MESH_BLOCKS=0 disables claims and FRACTO_MESH_BLOCK_STRICT=1 forces full comparison.

## T1–T4 operator mesh production

For v3 operator blocks, only a lab principal with the negotiated v3-blocks-2 offer can submit trusted geometry. The owner uses the lease window and worker counts, skips producer-side decoding and sampling, and batches storage work. Set FRACTO_MESH_BLOCK_STRICT=1 for full comparisons. A bad lab result may be stored and replicated. The durable outbox can reuse compressed bytes from a bounded recent-file cache.

StoredSources.js sends sources that were checked and pinned before as their stored files, without unpacking them. The browser compares each with its pinned digest. Sources in doubt or without a file take the full path in the window reader. FRACTO_MESH_STORED_SOURCES=false turns this off. Sources nobody has read before go to the tab first, which answers with their digests (BlockProduction.learn).

A receiver in operator mode stores meshes of its paired server on their SHA-256, receipt and window identity (accept_peer_mesh, root ADR-0038), without decoding geometry or reading sources. FRACTO_MESH_TRUST_PEER=false restores the full check.
