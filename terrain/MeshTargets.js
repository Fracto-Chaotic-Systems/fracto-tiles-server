import { operatorColumns } from "./OperatorLevels.js";
import { TERRAIN_MESH_PROFILE } from "@fracto/sdk/terrain/Profile.js";
import { randomUUID } from "node:crypto";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import {
  transform_region,
  transform_candidates,
} from "@fracto/sdk/terrain/TransformPlan.js";
import { reject } from "./Publication.js";

const whole = { focal_point: { x: 0, y: 0 }, scope: 4, aspect_ratio: 1 };
const initial = {
  revision: 0,
  paused: false,
  targets: [{ id: "default", first: 2, last: 34, region: null }],
};

// Match manual region plans without materializing every tile in the level.
// Packet loading can split one x coordinate across several column entries.
// Merge those entries before sorting y, and never reorder the shared index.
function* spatial_candidates(level, data, region, eligible) {
  const columns = data.columns.slice().sort((a, b) => a.left - b.left);
  for (let i = 0; i < columns.length;) {
    const left = columns[i].left;
    const tiles = [];
    do {
      for (const tile of columns[i++].tiles) tiles.push(tile);
    } while (i < columns.length && columns[i].left === left);
    // All tiles have the same level/height, so descending bottom also means
    // descending top, exactly as in plan_mesh_transform.
    tiles.sort((a, b) => b.bottom - a.bottom);
    yield* transform_candidates(
      level,
      { columns: [{ left, tiles }] },
      region,
      eligible,
    );
  }
}

// Merge split columns in one 25-column band at a time. Walk each square
// in six-wide strips so two rows plus the four-tile halo fit in 64 slots.
export function* spatial_blocks(level, data, region, eligible) {
  const unit = 2 ** (level - 2);
  const columns = data.columns.slice().sort((a, b) => a.left - b.left);
  const band = (left) => Math.floor(((left + 2) * unit) / 25);
  const row = (tile) => (2 - tile.bottom) * unit - 1;
  for (let i = 0; i < columns.length;) {
    const xBand = band(columns[i].left);
    const cursors = [];
    while (i < columns.length && band(columns[i].left) === xBand) {
      const { left, tiles } = columns[i++];
      if (
        !tiles.length ||
        left >= region.bounds.right ||
        left + 1 / unit <= region.bounds.left
      )
        continue;
      cursors.push({
        left,
        tiles: tiles.slice().sort((a, b) => b.bottom - a.bottom),
        pos: 0,
      });
    }
    for (;;) {
      let top = Infinity;
      for (const c of cursors)
        if (c.pos < c.tiles.length) top = Math.min(top, row(c.tiles[c.pos]));
      if (!Number.isFinite(top)) break;
      const bottom = (Math.floor(top / 25) + 1) * 25;
      const box = new Map();
      for (const c of cursors) {
        const start = c.pos;
        while (c.pos < c.tiles.length && row(c.tiles[c.pos]) < bottom) c.pos++;
        if (start === c.pos) continue;
        const column = { left: c.left, tiles: c.tiles.slice(start, c.pos) };
        for (const tile of transform_candidates(
          level,
          { columns: [column] },
          region,
          eligible,
        )) {
          if (tile) {
            const x = ((tile.bounds.left + 2) * unit) % 25;
            const y = ((2 - tile.bounds.top) * unit) % 25;
            const strip = Math.floor(x / 6);
            const rank =
              strip * 625 +
              (strip % 2 ? 24 - y : y) * 25 +
              (y % 2 ? 24 - x : x);
            box.set(tile.short_code, { tile, rank });
          }
          yield null;
        }
      }
      if (box.size)
        yield [...box.values()]
          .sort((a, b) => a.rank - b.rank)
          .map((e) => e.tile);
    }
  }
}

// Discovery runs on automation claims only. Never scan the index on startup.
export default class MeshTargets {
  constructor(production, getLevel) {
    this.p = production;
    this.getLevel = getLevel;
    this.state = new SqliteCollection(production.db, "mesh-targets");
    this.config = this.state.get(production.ns) ?? initial;
  }
  view() {
    return {
      ...this.config,
      ...(this.p.store.operator && this.p.failures && {source_gaps:this.p.failures.summary()}),
      counting: Boolean(this.counter),
      run: this.run ? { ...this.run } : null,
      scanning: this.scanning ?? null,
      waiting: this.retryAt > this.p.now(),
    };
  }
  change({ revision, action, id, first, last, region, priority } = {}) {
    if (revision !== this.config.revision)
      reject("Queue changed. Refresh to retry.");
    let { paused, targets } = this.config;
    targets = targets.slice();
    if (action === "pause" || action === "resume") paused = action === "pause";
    else if (action === "add") {
      if (
        !Number.isInteger(first) ||
        !Number.isInteger(last) ||
        first < 2 ||
        last > 34 ||
        last < first ||
        !["first", "last"].includes(priority)
      )
        reject("Invalid level range or priority", 400);
      const bounds = this.p.store.fresh;
      if (bounds && (first < bounds.first || last > bounds.last))
        reject("Outside fresh level range", 400);
      const assigned = this.p.store.levelPolicy?.levels;
      if (assigned && !assigned.some((n) => n >= first && n <= last))
        reject("No assigned levels in range", 409);
      let area = null;
      if (region !== null) {
        try {
          area = transform_region(first, region);
        } catch {
          reject("Invalid region", 400);
        }
      }
      if (targets[0]?.id === "default") targets = [];
      if (targets.length >= 64) reject("Target queue full", 409);
      if (
        targets.some(
          (t) =>
            t.first === first &&
            t.last === last &&
            JSON.stringify(t.region) === JSON.stringify(area),
        )
      )
        reject("Target already queued");
      targets[priority === "first" ? "unshift" : "push"]({
        id: randomUUID(),
        first,
        last,
        region: area,
      });
    } else {
      const i = targets.findIndex((t) => t.id === id);
      if (i < 0) reject("Unknown target", 404);
      if (action === "remove") targets.splice(i, 1);
      else {
        const next = i + (action === "up" ? -1 : action === "down" ? 1 : 0);
        if (next === i || next < 0 || next >= targets.length)
          reject("Invalid priority", 400);
        [targets[i], targets[next]] = [targets[next], targets[i]];
      }
    }
    const config = { paused, targets, revision: revision + 1 };
    this.state.set(this.p.ns, config);
    this.config = config;
    if (action !== "pause" && action !== "resume") this.reset();
    return this.view();
  }
  reset() {
    this.counter = null;
    this.run = null;
    this.levels = null;
    this.cursor = null;
    this.retryAt = 0;
    this.scanning = null;
  }
  // Count the union of the configured regions once per pass, not on every
  // browser poll. Only one indexed column needs overlap tracking at a time.
  *count() {
    const levels = new Map();
    const run = { total: 0, processed: 0, levels: [], finished: false };
    const store = this.p.store;
    const summary = store.operator && store.inventory.summary?.();
    for (let level = 2; level <= 34; level++) {
      const targets = this.config.targets.filter(
        (t) => t.first <= level && level <= t.last,
      );
      const policy = this.p.store.levelPolicy;
      if (!targets.length || (policy && !policy.permits(level))) continue;
      const gaps = store.operator ? this.p.failures?.gaps(level) : null;
      // The default operator queue covers the entire level. Ready counts
      // come from SQLite aggregates. Recheck eligibility at dispatch.
      if (summary && targets.some(t => !t.region) && store.fresh?.counts[level]) {
        const row = summary.levels.find(row => row.level === level);
        const pending = store.fresh.counts[level] - (row?.ready ?? 0) - (gaps?.size ?? 0);
        if (pending > 0) {
          levels.set(level, operatorColumns(store, level));
          run.total += pending;
          run.levels.push(level);
        }
        continue;
      }
      const data = this.p.store.operator
        ? operatorColumns(this.p.store, level)
        : this.getLevel(level);
      if (!data?.columns?.length) continue;
      const regions = targets.some((t) => !t.region)
        ? [transform_region(level, whole)]
        : targets.map((t) => t.region);
      const before = run.total;
      for (const column of data.columns) {
        const seen = regions.length > 1 ? new Set() : null;
        for (const region of regions) {
          // Returning false skips constructing render bounds for the count.
          yield* transform_candidates(
            level,
            { columns: [column] },
            region,
            (code) => {
              if (!seen?.has(code) && !gaps?.has(code) && this.p.eligible(code)) {
                seen?.add(code);
                run.total++;
              }
              return false;
            },
          );
        }
      }
      if (run.total > before) {
        levels.set(level, data);
        run.levels.push(level);
      }
    }
    this.levels = levels;
    this.run = run;
  }
  async prepare() {
    const counter = (this.counter ??= this.count());
    this.preparing = true;
    const deadline = performance.now() + 1000;
    try {
      let n = 0;
      while (!counter.next().done) {
        if (++n % 2048 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          // A large index can take longer than a browser request. Leave the
          // cursor for the next automation claim and keep other requests responsive.
          if (
            this.counter !== counter ||
            this.config.paused ||
            performance.now() >= deadline
          )
            return;
        }
      }
      this.counter = null;
    } catch (error) {
      if (this.counter === counter) this.counter = null;
      throw error;
    } finally {
      this.preparing = false;
    }
  }
  *scan() {
    for (const target of this.config.targets) {
      for (let level = target.first; level <= target.last; level++) {
        if (
          this.p.store.levelPolicy &&
          !this.p.store.levelPolicy.permits(level)
        )
          continue;
        const data = this.levels.get(level);
        if (!data?.columns?.length) continue;
        const region = target.region ?? transform_region(level, whole);
        this.scanning = { id: target.id, level };
        const seen = new Set();
        const gaps = this.p.store.operator
          ? this.p.failures?.gaps(level)
          : null;
        let tiles = [],
          visited = 0;
        if (this.p.store.operator && this.p.store.v3) {
          let blocks = [];
          // Leave independent blocks available for browsers joining mid-batch.
          const lanes = 8;
          for (const box of spatial_blocks(
            level,
            data,
            region,
            (code) => !gaps?.has(code) && this.p.eligible(code),
          )) {
            if (box) {
              blocks.push([tiles.length, tiles.length + box.length - 1]);
              tiles.push(...box);
            } else {
              visited++;
              yield null;
            }
            if (
              blocks.length >= lanes ||
              (tiles.length && !box && visited >= 2048)
            ) {
              yield { ...this.batch(target, region, level, tiles), blocks };
              blocks = [];
              tiles = [];
              visited = 0;
            }
          }
          if (tiles.length)
            yield { ...this.batch(target, region, level, tiles), blocks };
          continue;
        }
        for (const tile of spatial_candidates(
          level,
          data,
          region,
          (code) => !gaps?.has(code) && this.p.eligible(code),
        )) {
          if (tile && !seen.has(tile.short_code)) {
            tiles.push(tile);
            seen.add(tile.short_code);
          }
          if (tiles.length === 64 || (++visited % 512 === 0 && tiles.length)) {
            yield this.batch(target, region, level, tiles);
            tiles = [];
            seen.clear();
          } else yield null;
        }
        if (tiles.length) yield this.batch(target, region, level, tiles);
      }
    }
  }
  batch(target, region, level, tiles) {
    return {
      kind: "region",
      schema_version: 1,
      target_id: target.id,
      batch_id: randomUUID(),
      level,
      region,
      coverage_kind: "pending-indexed",
      sample_spacing: 2 ** (2 - level) / 256,
      boundary_policy: (this.p.store.inventory?.profile ?? TERRAIN_MESH_PROFILE)
        .boundary_policy,
      tiles,
      missing_tiles: [],
    };
  }
  async discover() {
    const p = this.p;
    if (this.window_index !== p.store.window_index) {
      this.reset();
      this.window_index = p.store.window_index;
    }
    const blocked = () =>
      this.config.paused ||
      this.preparing ||
      p.busy() ||
      p.store.sync_owner ||
      p.store.paged_sync_owner ||
      p.store.journal.pending.size ||
      p.sync.has_active_jobs();
    if (blocked()) return;
    if (p.repairs?.run() || !this.getLevel || this.retryAt > p.now()) return;
    if (!this.levels) {
      await this.prepare();
      if (
        !this.levels ||
        blocked() ||
        this.window_index !== p.store.window_index
      )
        return;
    }
    this.cursor ??= this.scan();
    for (let n = 0; n < 2048; n++) {
      const { done, value } = this.cursor.next();
      if (done) {
        this.run.finished = true;
        this.levels = null;
        this.cursor = null;
        this.scanning = null;
        this.retryAt = p.now() + 60000;
        return;
      }
      if (value) {
        const job = p.enqueue(value);
        this.run.processed += job.processed;
        return;
      }
    }
  }
}
