
The automatic v3 receiver fixtures in `mesh_fresh_v3.test.js` exercise
production peer receipts, shared publications, failure isolation and crash
recovery with temporary SQLite stores. `mesh_v3_pipeline.test.js` checks
the source cache, snapshot changes and independent validation paths.

`telemetry_load_fixture.mjs` is an explicit authenticated fixture executable for
representative telemetry validation. It uses the configured remote tile source,
an isolated writable cache, actual Production/Compute workers and the durable
mesh inventory and sharing routes. It supports cache counters, checksum checks,
CPU/RSS profiling and error-trace recovery without mounting benchmark routes in
the running application.

## Dependency boundaries

`mesh_validation_receipts.test.js` covers durable one-time source verification,
warm previews without numerical/gzip reads, changed/missing/corrupt file
invalidation, generation/profile/validator-version changes, old snapshot and
journal failure recovery, build/import/retry receipts, and phase-aware progress.

`mesh_sharing_validation.test.js` checks index/storage-independent identity,
source and complete-geometry verification, original-preserving stale recovery,
backup collision rejection, unavailable/mismatched source retries, restart
durability and destination-source rejection before publication.

Tests import only their owner’s implementation and the `@fracto/sdk` npm exports.
Cross-service integration launches isolated owner fixture executables and uses
HTTP contracts; it never imports another service. See the SDK testing README
for fixture authentication, lifecycle and bounded control requests.

The mesh fixture's opt-in `canary` mode provides synthetic terrain, four
client leases, authenticated work routes, bounded job setup, completion
and file checksum verification for the two-server replication benchmark.

`mesh_level_policy.test.js` reopens disk-backed SQLite settings and reservations to verify migration backups, stable identity, startup holds, all-member grants, abort tombstones and delayed-message sequence fencing.

The level fixture now reopens actual SQLite files, including private membership state, and deletes only its uniquely created OS temporary directory on exit. The membership rollback test injects a SQLite failure and verifies identity/configuration stay atomic, completion requires all receipts, and credentials survive a real disk reopen.

Offline continuity tests restore only committed unchanged ownership, retain conflict holds across disk restart, block unfinished transitions and resume a persisted level-13 job. That job publishes two mesh files while delivery fails; the durable outbox then acknowledges both after simulated peer recovery.

Fair-admission tests run twenty clients through two work lanes, verify unique
assigned-level tiles and FIFO turns, retain priority across bounded HTTP waits,
overlap source preparation, and clean up cancellations, abandoned work and
backlog overload. Legacy immediate requests remain supported.

## Operator mesh blocks

The block cases in mesh_fresh_v3.test.js exercise loopback HTTP, SQLite publication, pressure, lost replies, gaps, restart and independent peer delivery. Set FRACTO_BLOCK_BENCH=1 to run all 625 builds in the dense reservation fixture.
