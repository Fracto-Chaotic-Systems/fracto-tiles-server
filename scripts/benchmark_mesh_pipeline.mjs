// Isolated level-five replay. Run each profile in a fresh process.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { decode_terrain_gzip_v2 } from "@fracto/sdk/terrain/MeshV2.js";
import {
  TERRAIN_MESH_PROFILE_V2 as v2,
  TERRAIN_MESH_PROFILE_V3 as v3,
} from "@fracto/sdk/terrain/Profile.js";
import {
  create_window_reader,
  create_window_reader_v3,
  tone_layout_v3,
} from "@fracto/sdk/terrain/Window.js";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { MeshReplication } from "../terrain/Replication.js";
import { compute_mesh } from "../terrain/Compute.js";
import { ProductionMetrics } from "../terrain/ProductionMetrics.js";
const [dir, version] = process.argv.slice(2);
assert.ok(["2", "3"].includes(version));
const profile = version === "3" ? v3 : v2;
const hash = (b) => createHash("sha256").update(b).digest("hex");
const records = JSON.parse(
  await fs.readFile(path.join(dir, "records.json")),
).filter((r) => r.short_code.length === 5);
const available = new Set(records.map((r) => r.short_code));
const cover = (c) => [
  c,
  ...tone_layout_v3(c)
    .slots.filter(Boolean)
    .map((s) => s.short_code),
];
const codes = records.map((r) => r.short_code).sort();
const density = (b) =>
  b.reduce((n, c) => n + cover(c).filter((x) => available.has(x)).length, 0);
const block =
  codes
    .map((c) => codes.filter((x) => x.startsWith(c.slice(0, 3))))
    .filter((b) => b.length === 16)
    .sort((a, b) => density(b) - density(a))[0] ?? codes.slice(0, 16);
const bounds = (c) => tone_layout_v3(c).bounds;
block.sort(
  (a, b) =>
    bounds(a).left - bounds(b).left || bounds(b).bottom - bounds(a).bottom,
);
const wanted = new Set(block.flatMap(cover)),
  sources = new Map(),
  index = new Map();
for (const { short_code: c, sha256 } of records) {
  if (!wanted.has(c)) continue;
  assert.match(sha256, /^[0-9a-f]{64}$/);
  const bytes = await fs.readFile(path.join(dir, sha256));
  assert.equal(hash(bytes), sha256);
  const { patterns, iterations, metadata } =
    await decode_terrain_gzip_v2(bytes);
  assert.equal(metadata.short_code, c);
  const json = JSON.stringify(
    Array.from({ length: 256 }, (_, x) =>
      Array.from({ length: 256 }, (_, y) => {
        const i = y * 256 + x;
        return patterns[i] === -2147483648
          ? null
          : [patterns[i], iterations[i]];
      }),
    ),
  );
  sources.set(c, json);
  index.set(c, hash(json));
}
const source_generation = "replay",
  read_tile = (c) => JSON.parse(sources.get(c));
const options = {
  source_generation,
  read_tile,
  has: (c) => index.has(c),
  expected_digest: (c) => index.get(c),
  retain_json: false,
};
if (process.argv.includes("--capacity")) {
  for (const capacity of [25, 40, 64]) {
    let reads = 0;
    const read = create_window_reader_v3({
      ...options,
      capacity,
      on_cache: (key) => {
        if (key === "source_reads") reads++;
      },
    });
    for (const pass of ["cold", "warm"]) {
      reads = 0;
      for (const code of block) await read(code);
      console.log(
        JSON.stringify({ capacity, pass, reads, unique: index.size }),
      );
    }
  }
  process.exit(0);
}
let metrics;
const read = (version === "3" ? create_window_reader_v3 : create_window_reader)(
  {
    ...options,
    shared: version === "3",
    on_cache: (key) => metrics.count(key),
  },
);
for (const pass of ["cold", "warm"]) {
  let validationReads = 0;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-replay-")),
    stores = [];
  try {
    async function open(name) {
      const store = await new MeshInventoryStore({
        root: path.join(root, name),
        backend: "sqlite",
        layout: "shortcode",
        source_identity: { source_generation, terrain_profile: profile },
        window_index: index,
      }).initialize();
      stores.push(store);
      const sync = new MeshFileSync({
        inventory_store: store,
        read_tile: (c) => {
          validationReads++;
          return read_tile(c);
        },
      });
      return {
        sync,
        relay: new MeshReplication(sync, ["peer"], null, Date.now),
      };
    }
    const owner = await open("owner"),
      peer = await open("peer"),
      telemetry = new ProductionMetrics();
    metrics = telemetry.stream(5, "local");
    const start = performance.now();
    for (const code of block) {
      const window = await metrics.time("source_ms", () => read(code));
      const { compressed } = await compute_mesh(
        { operation: "build", window },
        metrics,
      );
      const { window_sha256, neighbor_mask } = window.metadata;
      const written = await metrics.time("owner_validate_write_ms", () =>
        owner.sync.write(code, {
          data: Buffer.from(compressed).toString("base64"),
          expected: null,
          record: {
            short_code: code,
            bytes: compressed.length,
            sha256: hash(compressed),
            status: "ready",
            window_sha256,
            neighbor_mask,
          },
        }),
      );
      metrics.record("validation_ms", written.timing.validation_ms);
      metrics.count("created", compressed.length);
      await metrics.time("replication_ms", async () => {
        const batch = owner.relay.claim({ peer: "peer" });
        const { files } = await owner.relay.read({ ...batch, peer: "peer" });
        const { results } = await peer.relay.receive(
          { identity: batch.identity, files },
          true,
        );
        assert.equal(results.length, 1);
        assert.equal(results[0].status, "stored");
        owner.relay.queue.finish({ peer: "peer", lease: batch.lease, results });
      });
    }
    const elapsed = performance.now() - start;
    assert.equal(owner.relay.claim({ peer: "peer" }).records.length, 0);
    console.log(
      JSON.stringify({
        version,
        pass,
        block,
        validationReads,
        elapsed,
        tilesPerMinute: (block.length * 60000) / elapsed,
        peakRSS: process.resourceUsage().maxRSS * 1024,
        ...telemetry.snapshot().streams[0],
      }),
    );
  } finally {
    for (const s of stores) await s.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
