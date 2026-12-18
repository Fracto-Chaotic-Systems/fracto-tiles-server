// Isolated fresh v2 production with real worker, gzip, publication and SQLite.
// Alternate collection and a no-op recorder in the same warm process.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { window_layout } from "@fracto/sdk/terrain/Window.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { Production } from "../terrain/Production.js";
import { monitorProduction } from "../terrain/ProductionMetrics.js";

const rounds = Number(process.argv[2] || 6);
assert.ok(Number.isInteger(rounds) && rounds >= 2 && rounds <= 100);
const codes = Array.from({ length: 12 }, (_, i) =>
  i.toString(4).padStart(3, "0"),
);
const source = Array.from({ length: 256 }, (_, x) =>
  Array.from({ length: 256 }, (_, y) => [x % 7, (7 * x + y) % 509]),
);
const noop = { count() {}, record() {}, time: (_, fn) => fn() };
let baseline;
async function run(enabled) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-metrics-"));
  const store = await new MeshInventoryStore({
    root,
    layout: "shortcode",
    window_index: new Set(codes),
    backend: "sqlite",
    source_identity: { source_generation: "benchmark" },
  }).initialize();
  try {
    const p = new Production(
      new MeshFileSync({ inventory_store: store, read_tile: () => source }),
      { localDelay: 0 },
    );
    if (enabled) monitorProduction(p, () => ({ requests: 0 }));
    else p.metrics.stream = () => noop;
    const begin = performance.now(),
      times = [];
    p.enqueue({
      kind: "region",
      level: 3,
      region: { scope: 4 },
      missing_tiles: [],
      tiles: codes.map((short_code) => ({
        short_code,
        bounds: window_layout(short_code).bounds,
      })),
    });
    clearInterval(p.timer);
    for (const code of codes) {
      const start = performance.now();
      await p.tick();
      times.push(performance.now() - start);
      assert.ok(store.inventory.has_ready(code));
    }
    await p.tick();
    if (enabled)
      assert.equal(
        p.overview().performance.streams.find((s) => s.worker === "local")
          .created,
        codes.length,
      );
    const rate = (1000 * codes.length) / (performance.now() - begin);
    const hashes = codes.map((c) => store.inventory.get(c).sha256);
    baseline ??= hashes;
    assert.deepEqual(hashes, baseline);
    return { rate, times };
  } finally {
    await store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
await run(false);
await run(true);
const samples = [[], []];
for (let i = 0; i < rounds; i++)
  for (const j of i % 2 ? [1, 0] : [0, 1])
    samples[j].push(await run(Boolean(j)));
const sort = (values) => values.sort((a, b) => a - b);
const [off, on] = samples.map((rows) => {
  const rates = sort(rows.map((x) => x.rate)),
    times = sort(rows.flatMap((x) => x.times));
  return {
    median:
      (rates[Math.floor(rounds / 2)] + rates[Math.floor((rounds - 1) / 2)]) / 2,
    p95: times[Math.ceil(times.length * 0.95) - 1],
  };
});
const loss = 1 - on.median / off.median,
  increase = on.p95 - off.p95;
const passed = loss <= 0.02 && increase <= Math.max(1, 0.02 * off.p95);
console.log(
  JSON.stringify({
    rounds,
    tilesPerMode: rounds * codes.length,
    off,
    on,
    loss,
    increase,
    passed,
  }),
);
if (!passed) process.exitCode = 2;
