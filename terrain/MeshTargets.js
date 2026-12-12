import { randomUUID } from "node:crypto";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import {
  transform_region,
  transform_candidates,
} from "@fracto/sdk/terrain/TransformPlan.js";
import { reject } from "./LegacyRecovery.js";

const whole = { focal_point: { x: 0, y: 0 }, scope: 4, aspect_ratio: 1 };
const initial = {
  revision: 0,
  paused: false,
  targets: [{ id: "default", first: 2, last: 34, region: null }],
};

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
    this.reset();
    return this.view();
  }
  reset() {
    this.cursor = null;
    this.retryAt = 0;
    this.scanning = null;
  }
  *scan() {
    for (const target of this.config.targets) {
      for (let level = target.first; level <= target.last; level++) {
        if (
          this.p.store.levelPolicy &&
          !this.p.store.levelPolicy.permits(level)
        )
          continue;
        const data = this.getLevel(level);
        if (!data?.columns?.length) continue;
        const region = target.region ?? transform_region(level, whole);
        this.scanning = { id: target.id, level };
        const seen = new Set();
        let tiles = [],
          visited = 0;
        for (const tile of transform_candidates(level, data, region, (code) =>
          this.p.recovery.eligible(code),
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
      boundary_policy: "clamp-local-v1",
      tiles,
      missing_tiles: [],
    };
  }
  discover() {
    const p = this.p;
    if (
      this.config.paused ||
      !this.getLevel ||
      this.retryAt > p.now() ||
      p.active ||
      p.store.sync_owner ||
      p.store.journal.pending.size ||
      p.sync.has_active_jobs()
    )
      return;
    this.cursor ??= this.scan();
    for (let n = 0; n < 2048; n++) {
      const { done, value } = this.cursor.next();
      if (done) {
        this.reset();
        this.retryAt = p.now() + 60000;
        return;
      }
      if (value) {
        p.enqueue(value);
        return;
      }
    }
  }
}
