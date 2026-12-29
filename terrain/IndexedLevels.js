import { indexed_snapshot } from "@fracto/sdk/terrain/SourceSnapshot.js";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { policy_error } from "@fracto/sdk/terrain/LevelAssignment.js";

// Keep references to the already-loaded packet columns. Build membership
// sets only for the working strip, including split columns across packets.
export function indexedLevel(data, level) {
  const groups = new Map(), recent = new Map();
  const columns = data?.columns?.slice() ?? [];
  let count = 0;
  for (const {left, tiles} of columns) {
    if (!Number.isFinite(left) || !Array.isArray(tiles))
      throw policy_error("mesh_operator_source", 422);
    count += tiles.length;
    if (!groups.has(left)) groups.set(left, []);
    groups.get(left).push(tiles);
  }
  if (!count) throw policy_error("mesh_operator_source", 422, {level});
  return {
    columns, count,
    has(code) {
      if (code.length !== level || !/^[01][0-3]+$/.test(code)) return false;
      let x = 0;
      for (const digit of code) x = x * 2 + digit % 2;
      const left = -2 + x * 2 ** (2 - level);
      if (!groups.has(left)) return false;
      if (!recent.has(left)) {
        const codes = new Set();
        for (const tiles of groups.get(left))
          for (const tile of tiles) codes.add(tile.short_code);
        if (recent.size >= 16) recent.delete(recent.keys().next().value);
        recent.set(left, codes);
      }
      return recent.get(left).has(code);
    },
  };
}

// Pins survive restarts. Cache hits are bounded regardless of level size.
export function withIndexedLevels(store, base, levels) {
  const cache = new Map();
  let table;
  const pins = () => table ??= new SqliteCollection(store.journal.db, "operator-pins");
  const indexed = code => levels.has(code.length);
  // Coalesce first observations from concurrent page reads into one SQLite write.
  let pending = [];
  function flush() {
    const rows = pending;
    pending = [];
    const db = store.journal.db;
    try {
      db.exec("SAVEPOINT production_pins");
      try {
        for (const row of rows) {
          const prior = pins().get(row.code);
          row.value = prior ?? row.sha;
          if (!prior) pins().set(row.code, row.sha);
        }
        db.exec("RELEASE production_pins");
      } catch (error) {
        db.exec("ROLLBACK TO production_pins; RELEASE production_pins");
        throw error;
      }
      for (const row of rows) {
        remember(row.code, row.value);
        row.resolve(row.value);
      }
    } catch (error) {
      for (const row of rows) row.reject(error);
    }
  }
  function digest(code) {
    if (!indexed(code)) return;
    if (cache.has(code)) return cache.get(code);
    const sha = pins().get(code);
    if (sha) remember(code, sha);
    return sha;
  }
  function remember(code, sha) {
    if (cache.size >= 4096) cache.delete(cache.keys().next().value);
    cache.set(code, sha);
  }
  return indexed_snapshot(base, {
    indexed, digest,
    has: code => levels.get(code.length)?.has(code) ?? false,
    *codes() {
      for (const {columns} of levels.values())
        for (const {tiles} of columns)
          for (const tile of tiles) yield tile.short_code;
    },
    bulk(code, sha) {
      const prior = digest(code);
      if (prior) return prior;
      if (!levels.get(code.length)?.has(code) || !/^[a-f0-9]{64}$/.test(sha))
        throw Error("Invalid indexed source");
      return new Promise((resolve, reject) => {
        if (!pending.length) setImmediate(flush);
        pending.push({code, sha, resolve, reject});
      });
    },
    observe(code, sha) {
      const prior = digest(code);
      if (prior) return prior;
      if (!levels.get(code.length)?.has(code) || !/^[a-f0-9]{64}$/.test(sha))
        throw Error("Invalid indexed source");
      pins().set(code, sha);
      remember(code, sha);
      return sha;
    },
  });
}

export function installIndexedLevels(store, levels, base = store.pinnedIndex ?? store.window_index) {
  store.pinnedIndex = base;
  store.indexedLevels = levels;
  store.window_index = withIndexedLevels(store, base, levels);
}
