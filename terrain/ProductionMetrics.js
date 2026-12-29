import { statfs } from "node:fs/promises";
import { performance } from "node:perf_hooks";

// Fixed-size rings. No event log, code labels, credentials or network traffic.
const seconds = 900,
  limit = 256;
class Series {
  buckets = new Array(seconds);
  samples = new Map();
  add(second, key, bytes = 0, amount = 1) {
    const i = second % seconds;
    if (this.buckets[i]?.second !== second)
      this.buckets[i] = { second, bytes: 0 };
    const b = this.buckets[i];
    b[key] = (b[key] || 0) + amount;
    b.bytes += bytes;
  }
  record(second, stage, ms) {
    if (!Number.isFinite(ms) || ms < 0) return;
    if (!this.samples.has(stage))
      this.samples.set(stage, { next: 0, values: [] });
    const r = this.samples.get(stage);
    r.values[r.next++ % limit] = { second, ms };
  }
  read(now, elapsed) {
    const counts = {
      created: 0,
      received: 0,
      reused: 0,
      failed: 0,
      retries: 0,
      held: 0,
      rejected: 0,
      block_claims: 0,
      bulk_dependencies: 0,
      bulk_centres: 0,
      trusted_results: 0,
      publish_groups: 0,
      publish_files: 0,
      replica_hot: 0,
      replica_disk: 0,
      replica_binary: 0,
      block_source_pages: 0,
      block_sources: 0,
      block_repeat_sources: 0,
      stored_sources: 0,
      learned_sources: 0,
      repacked_sources: 0,
      block_source_bytes: 0,
      block_groups: 0,
      block_result_bytes: 0,
      block_submitted: 0,
      block_accepted: 0,
      block_failed: 0,
      block_verified: 0,
      block_mismatch: 0,
      source_reads: 0,
      source_hits: 0,
      source_shared: 0,
      histogram_hits: 0,
      histogram_misses: 0,
      corner_hits: 0,
      corner_misses: 0,
      bytes: 0,
    };
    let recent = 0;
    for (const b of this.buckets) {
      if (!b || b.second <= now - seconds || b.second > now) continue;
      for (const k in counts) counts[k] += b[k] || 0;
      if (b.second > now - 60) recent += b.created || 0;
    }
    const timings = {};
    for (const [key, r] of this.samples) {
      const values = r.values
        .filter((s) => s.second > now - seconds && s.second <= now)
        .map((s) => s.ms)
        .sort((a, b) => a - b);
      const n = values.length;
      if (n)
        timings[key] = {
          n,
          median: values[Math.ceil(n * 0.5) - 1],
          p95: values[Math.ceil(n * 0.95) - 1],
          max: values[n - 1],
        };
    }
    return {
      ...counts,
      rate_1m: (recent * 60) / Math.min(elapsed, 60),
      rate_15m: (counts.created * 60) / elapsed,
      bytes_per_hour: (counts.bytes * 3600) / elapsed,
      timings,
    };
  }
}
export class ProductionMetrics {
  streams = new Map();
  resources = null;
  constructor(now = Date.now) {
    this.now = now;
    this.start = now();
  }
  // Recent local completions only. The peer must always have headroom
  // to drain old deliveries while new meshes continue to arrive.
  completions = [];
  pressure = 0;
  pressureAt = -Infinity;
  catchupInterval(files) {
    const now = this.now();
    if (now - this.pressureAt > 15000 || this.pressure < 200) return 0;
    const recent = this.completions.filter((t) => t > now - 30000);
    if (!recent.length) return 0;
    const rate = (recent.length * 60000) / Math.max(10000, now - recent[0]);
    const headroom =
      this.pressure >= 1000 ? 30 : this.pressure >= 500 ? 60 : 100;
    return Math.min(10000, Math.ceil((files * 60000) / (rate + headroom)));
  }
  stream(level, worker) {
    const key = level + "/" + worker;
    if (!this.streams.has(key)) this.streams.set(key, new Series());
    const series = this.streams.get(key);
    const second = () => Math.floor(this.now() / 1000);
    const producing = worker === "browser" || worker === "local";
    const record = (name, ms) => {
      if (
        producing &&
        name === "commit_wait_ms" &&
        Number.isFinite(ms) &&
        ms >= 0
      ) {
        const now = this.now();
        this.pressure =
          now - this.pressureAt > 15000 ? ms : this.pressure * 0.8 + ms * 0.2;
        this.pressureAt = now;
      }
      series.record(second(), name, ms);
    };
    return {
      record,
      count: (key, bytes, amount) => {
        if (producing && key === "created") {
          this.completions.push(this.now());
          if (this.completions.length > 512) this.completions.shift();
        }
        series.add(second(), key, bytes, amount);
      },
      async time(name, fn) {
        const begin = performance.now();
        try {
          return await fn();
        } finally {
          record(name, performance.now() - begin);
        }
      },
    };
  }
  snapshot(levels = [], counts = {}) {
    const at = this.now(),
      elapsed = Math.max(1, Math.min(seconds, (at - this.start) / 1000));
    const streams = [];
    let bytes_per_hour = 0,
      rate_1m = 0,
      rate_15m = 0;
    for (const [key, series] of this.streams) {
      const [n, worker] = key.split("/");
      const row = series.read(Math.floor(at / 1000), elapsed);
      if (
        !Object.keys(row.timings).length &&
        !(
          row.source_hits ||
          row.source_reads ||
          row.source_shared ||
          row.created ||
          row.failed ||
          row.retries ||
          row.rejected ||
          row.held ||
          row.reused
        )
      )
        continue;
      streams.push({ level: +n, worker, ...row });
      bytes_per_hour += row.bytes_per_hour;
      rate_1m += row.rate_1m;
      rate_15m += row.rate_15m;
    }
    const coverage = Object.entries(counts).map(([n, total]) => {
      const ready = levels.find((l) => l.level === +n)?.ready || 0;
      const rate = streams.reduce(
        (sum, s) => (s.level === +n ? sum + s.rate_15m : sum),
        0,
      );
      return {
        level: +n,
        ready,
        total,
        minutes: ready === total ? 0 : rate ? (total - ready) / rate : null,
      };
    });
    const r = this.resources;
    return {
      at,
      elapsed,
      streams,
      coverage,
      rate_1m,
      rate_15m,
      bytes_per_hour,
      resources: r,
      hours_to_reserve:
        r && bytes_per_hour
          ? Math.max(0, r.free - r.reserve) / bytes_per_hour
          : null,
    };
  }
}

// Only the running service samples resources. Never stat the disk per UI request.
export function monitorProduction(p, cacheStats) {
  const { store, metrics } = p;
  let cpu = process.cpuUsage(),
    last = performance.now(),
    closed = false,
    timer;
  const reserve = Number(process.env.FRACTO_TILE_MIN_FREE_BYTES || 1024 ** 3);
  const sample = async () => {
    const now = performance.now(),
      delta = now - last,
      usage = process.cpuUsage(cpu);
    cpu = process.cpuUsage();
    last = now;
    try {
      const { bavail, bsize } = await statfs(store.root);
      if (closed) return;
      const {
        requests,
        memory_hits,
        disk_hits,
        downloads,
        download_bytes,
        failures,
      } = cacheStats();
      const free = bavail * bsize;
      const backlog = p.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mesh_outbox' AND EXISTS(SELECT 1 FROM sqlite_temp_master WHERE name='replication_destinations')",
        )
        .get()
        ? p.db
            .prepare(
              "SELECT count(*) n FROM (SELECT 1 FROM mesh_outbox INDEXED BY mesh_outbox_due WHERE peer IN (SELECT peer FROM replication_destinations) AND ns=? AND state='pending' LIMIT 10001)",
            )
            .get(p.ns).n
        : null;
      metrics.resources = {
        free,
        reserve,
        rss: process.memoryUsage.rss(),
        peak_rss: process.resourceUsage().maxRSS * 1024,
        cpu_percent: (usage.user + usage.system) / Math.max(1, delta) / 10,
        timer_lag_ms: Math.max(0, delta - 5000),
        backlog,
        cache: {
          requests,
          memory_hits,
          disk_hits,
          downloads,
          download_bytes,
          failures,
        },
      };
      if (free <= reserve && !p.targets.config.paused)
        p.targets.change({
          action: "pause",
          revision: p.targets.config.revision,
        });
    } catch {
      metrics.resources = null;
    }
  };
  let pending = false;
  const refresh = () => {
    if (!pending) {
      pending = true;
      sample().finally(() => {
        pending = false;
      });
    }
  };
  timer = setInterval(refresh, 5000);
  timer.unref();
  store.once("closing", () => {
    closed = true;
    clearInterval(timer);
  });
  refresh();
}
