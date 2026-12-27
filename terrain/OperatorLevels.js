// Operator assignments pin each level independently. Only source identities
// cross the peer channel. Mesh uploads still validate actual numerical data.
import { createHash } from "node:crypto";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { policy_error as fail } from "@fracto/sdk/terrain/LevelAssignment.js";
import { source_snapshot } from "@fracto/sdk/terrain/SourceSnapshot.js";
import { terrain_samples } from "@fracto/sdk/terrain/Geometry.js";
import { tone_layout_v3 } from "@fracto/sdk/terrain/Window.js";
import { levelCodes } from "./FreshLevels.js";

import { indexedLevel, installIndexedLevels } from "./IndexedLevels.js";

const pageSize = 128;
const hash = (entries) =>
  createHash("sha256").update(JSON.stringify(entries)).digest("hex");
const conflict = () => {
  throw fail("mesh_operator_mismatch", 409);
};
const validate = (level, entries) => {
  let prev = "";
  for (const [code, digest] of entries) {
    if (
      typeof code !== "string" ||
      code.length !== level ||
      !/^[01][0-3]+$/.test(code) ||
      code <= prev ||
      !/^[a-f0-9]{64}$/.test(digest)
    )
      conflict();
    prev = code;
  }
};
function extend(fresh, level, count) {
  return {
    ...fresh,
    last: Math.max(fresh.last, level),
    counts: { ...fresh.counts, [level]: count },
  };
}
export function replayOperator(fresh, db, seed, indexed, getLevel) {
  const entries = new SqliteCollection(db, "operator-sources");
  const levels = new Map();
  for (const row of entries) {
    const n = row[0].length;
    if (!levels.has(n)) levels.set(n, []);
    levels.get(n).push(row);
  }
  for (const [level, rows] of levels) {
    if (level < 3 || level > 34 || fresh.counts[level]) conflict();
    rows.sort(([a], [b]) => (a < b ? -1 : 1));
    validate(level, rows);
    if (
      new SqliteCollection(db, "meta").get("operator-level-" + level) !==
      hash(rows)
    )
      conflict();
    for (const [code, digest] of rows) seed.set(code, digest);
    fresh = extend(fresh, level, rows.length);
  }
  const meta = new SqliteCollection(db, "meta");
  for (let n = 3; n <= 34; n++) {
    const count = meta.get("operator-index-" + n);
    if (count === undefined) continue;
    if (fresh.counts[n]) conflict();
    const data = indexedLevel(getLevel(n), n);
    if (data.count !== count) conflict();
    indexed.set(n, data);
    fresh = extend(fresh, n, count);
  }
  return fresh;
}

// A reassigned level may include codes missing from the local numerical index.
export function operatorColumns(store, level) {
  if (store.indexedLevels?.has(level)) return store.indexedLevels.get(level);
  const columns = new Map();
  for (const short_code of (store.pinnedIndex ?? store.window_index).codes()) {
    if (short_code.length !== level) continue;
    const { left, bottom } = tone_layout_v3(short_code).bounds;
    if (!columns.has(left)) columns.set(left, { left, tiles: [] });
    columns.get(left).tiles.push({ short_code, bottom });
  }
  return { columns: [...columns.values()] };
}
function commit(p, level, rows) {
  const { store, db } = p;
  if (store.fresh.counts[level]) conflict();
  validate(level, rows);
  const old = store.pinnedIndex ?? store.window_index;
  const next = source_snapshot(
    old.source_generation,
    (function* () {
      for (const c of old.codes()) yield [c, old.digest(c)];
      yield* rows;
    })(),
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    const table = new SqliteCollection(db, "operator-sources");
    for (const [c, digest] of rows) table.set(c, digest);
    store.journal.meta.set("operator-level-" + level, hash(rows));
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  store.fresh = extend(store.fresh, level, rows.length);
  if (store.indexedLevels) installIndexedLevels(store, store.indexedLevels, next);
  else store.window_index = next;
  store.emit("coverage");
}
function enable(p) {
  const { store, targets, db } = p;
  if (store.operator) return;
  if (
    p.busy() ||
    p.leases.size ||
    store.levelPolicy.busy() ||
    !targets.config.paused
  )
    throw fail("mesh_jobs_active");
  const q = {
    revision: targets.config.revision + 1,
    paused: false,
    targets: [{ id: "default", first: 3, last: 34, region: null }],
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    store.journal.meta.set("operator-v3", true);
    targets.state.set(p.ns, q);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  store.operator = true;
  targets.config = q;
  targets.reset();
  p.browserLimit = p.configuredBrowserLimit;
  p.readerIndex = null;
  store.emit("operator");
}
export async function operatorPage(
  p,
  { run, level, offset = 0, rows, count, receive = false, publish = false, local = false, indexed = false },
) {
  const s = p?.store;
  if (
    !s?.v3 ||
    !s.flight ||
    !s.levelPolicy.ready ||
    s.levelPolicy.hold ||
    s.levelPolicy.membership.blocked ||
    s.fresh.run !== run ||
    s.levelPolicy.state.operation_id
  )
    conflict();
  if (level === 0) {
    await s.enqueue(() => enable(p));
    return { enabled: true };
  }
  if (
    !s.operator ||
    !Number.isInteger(level) ||
    level < 3 ||
    level > 34 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset % pageSize
  )
    conflict();
  const pinned = s.fresh.counts[level];
  if (publish && (!pinned || receive)) conflict();
  if (!receive && local && pinned && !offset && !publish)
    return { count: pinned, scanned: pinned };
  if (!offset && ((!receive && ((local && !publish) || s.indexedLevels?.has(level))) ||
      (receive && indexed === true))) {
    if (receive && (!Number.isSafeInteger(count) || count < 1 || rows)) conflict();
    if (!pinned) await s.enqueue(() => {
      if (s.fresh.counts[level]) conflict();
      const data = indexedLevel(s.flight.getLevel(level), level);
      if (receive && data.count !== count) conflict();
      const meta = s.journal.meta;
      p.db.exec("BEGIN IMMEDIATE");
      try {
        meta.set("operator-index-" + level, data.count);
        meta.set("operator-level-" + level, hash(["indexed", run, level, data.count]));
        p.db.exec("COMMIT");
      } catch (e) {
        p.db.exec("ROLLBACK");
        throw e;
      }
      if (s.flight.receiving?.level === level) s.flight.receiving = null;
      if (s.flight.preparing?.level === level) s.flight.preparing = null;
      s.fresh = extend(s.fresh, level, data.count);
      installIndexedLevels(s, new Map(s.indexedLevels).set(level, data));
      s.emit("coverage");
    });
    const total = s.indexedLevels?.get(level)?.count;
    if (!total || (receive && total !== count)) conflict();
    return { scanned: total, count: total, indexed: true };
  }
  if (
    receive &&
    (!Number.isSafeInteger(count) ||
      count <= offset ||
      !Array.isArray(rows) ||
      rows.length !== Math.min(pageSize, count - offset))
  )
    conflict();
  if (receive) validate(level, rows);
  if (receive && pinned) {
    if (
      count !== pinned ||
      rows.some(([c, h]) => s.window_index.digest(c) !== h)
    )
      conflict();
    return { scanned: offset + rows.length, count };
  }
  const key = receive ? "receiving" : publish ? "publishing" : "preparing";
  if (!offset) {
    const other = s.flight[receive ? "preparing" : "receiving"];
    if (other?.level === level && !pinned) {
      // Abandon only the unfinished incoming scan. A peer can retry later
      // against the locally committed source hashes.
      if (local && !receive) s.flight.receiving = null;
      else if (Date.now() - other.last < 60000) conflict();
    }
    const codes = receive
      ? null
      : pinned
        ? [...(s.pinnedIndex ?? s.window_index).codes()].filter((c) => c.length === level).sort()
        : levelCodes(s.flight.getLevel, level);
    s.flight[key] = {
      last: Date.now(),
      level,
      codes,
      count: codes?.length ?? count,
      entries: [],
    };
  }
  const scan = s.flight[key];
  if (
    !scan ||
    scan.level !== level ||
    scan.entries.length !== offset ||
    (receive && scan.count !== count)
  )
    conflict();
  if (!receive) {
    count = scan.count;
    rows = [];
    for (let i = offset; i < Math.min(count, offset + pageSize); i += 4) {
      rows.push(
        ...(await Promise.all(
          scan.codes.slice(i, Math.min(i + 4, count)).map(async (code) => {
            if (pinned) return [code, s.window_index.digest(code)];
            try {
              const tile = await p.sync.read_tile(code);
              terrain_samples(tile);
              return [
                code,
                createHash("sha256").update(JSON.stringify(tile)).digest("hex"),
              ];
            } catch {
              throw fail("mesh_operator_source", 422, { code });
            }
          }),
        )),
      );
    }
  }
  if (s.flight[key] !== scan || scan.entries.length !== offset) conflict();
  scan.last = Date.now();
  scan.entries.push(...rows);
  const scanned = scan.entries.length;
  if (scanned === count) {
    if (!pinned) await s.enqueue(() => commit(p, level, scan.entries));
    s.flight[key] = null;
  }
  return { scanned, count, ...(!receive && { rows }) };
}
