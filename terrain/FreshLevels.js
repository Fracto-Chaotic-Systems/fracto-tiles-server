import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import fs from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { create_window_reader } from "@fracto/sdk/terrain/Window.js";
import {
  transform_candidates,
  transform_region,
} from "@fracto/sdk/terrain/TransformPlan.js";
import { tone_layout_v3 } from "@fracto/sdk/terrain/Window.js";
import { stable_json } from "@fracto/sdk/terrain/Identity.js";
import { terrain_samples } from "@fracto/sdk/terrain/Geometry.js";
import { source_snapshot } from "@fracto/sdk/terrain/SourceSnapshot.js";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { reject } from "./Publication.js";

const hex = (x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
export function levelCodes(getLevel, level, sorted = true) {
  const codes = new Set();
  const columns = getLevel(level)?.columns;
  if (!Array.isArray(columns)) throw Error("Incomplete numerical index");
  for (const column of columns)
    for (const { short_code: code } of column.tiles) {
      if (
        typeof code !== "string" ||
        code.length !== level ||
        !/^[01][0-3]+$/.test(code) ||
        codes.has(code)
      )
        throw Error("Invalid numerical index");
      codes.add(code);
    }
  if (!codes.size) throw Error("No indexed tiles at level " + level);
  return sorted ? [...codes].sort() : [...codes];
}

// A bitmap of the northern half needs at most 64 KiB at level 10.
// Numerical indexes can differ after interrupted sharing. Only the replica
// uses the owner's mesh footprint. Both still hash their own numerical tiles.
export function ownerCoverage(p) {
  const { store } = p;
  if (!store.v3 || store.levelPolicy.id !== store.flight.owner)
    reject("Expected v3 flight owner");
  const { codes, proof } = candidate(store, store.fresh.last + 1);
  return {
    proof,
    run: store.fresh.run,
    ...encodeCodes(codes, proof.level),
  };
}

function encodeCodes(codes, level) {
  // A dense level-34 bitmap would take 16 EiB. Keep deeper codes as
  // fixed-width strings so cost follows actual coverage and no digits round.
  if (level > 10) return { shortcodes: codes.sort().join("") };
  const bits = Buffer.alloc((2 * 4 ** (level - 1)) / 8);
  for (const code of codes) {
    const i = parseInt(code, 4);
    bits[i >> 3] |= 1 << (i & 7);
  }
  return { bitmap: bits.toString("base64") };
}

export function admittedCoverage(p, level) {
  const { store } = p;
  if (
    !store.v3 ||
    !Number.isInteger(level) ||
    level < 3 ||
    level > store.fresh.last
  )
    reject("Expected an admitted level", 400);
  const codes = [...store.window_index.codes()].filter(
    (c) => c.length === level,
  );
  return {
    level,
    ...encodeCodes(codes, level),
    namespace: store.fresh.namespace,
  };
}

function fromCoverage(level, { bitmap, shortcodes, proof }) {
  if (level > 10) {
    if (
      typeof shortcodes !== "string" ||
      !shortcodes.length ||
      shortcodes.length !== level * proof?.count
    )
      reject("Invalid v3 flight coverage");
    const codes = [];
    for (let i = 0; i < shortcodes.length; i += level) {
      const code = shortcodes.slice(i, i + level);
      if (!/^[01][0-3]+$/.test(code) || (i && code <= codes.at(-1)))
        reject("Invalid v3 flight coverage");
      codes.push(code);
    }
    return codes;
  }
  const bits = Buffer.from(bitmap, "base64");
  if (
    bits.length !== (2 * 4 ** (level - 1)) / 8 ||
    bits.toString("base64") !== bitmap
  )
    reject("Invalid v3 flight coverage");
  const codes = [];
  for (let i = 0; i < bits.length * 8; i++)
    if (bits[i >> 3] & (1 << (i & 7)))
      codes.push(i.toString(4).padStart(level, "0"));
  if (!codes.length) reject("Empty v3 flight coverage");
  return codes;
}

function candidate(store, level, replayCodes) {
  const s = store.fresh;
  if (!store.flight || level !== s.last + 1 || level > 34)
    reject("Expected the next flight level", 400);
  let codes = replayCodes,
    paired;
  if (
    !codes &&
    store.v3 &&
    level >= 6 &&
    store.levelPolicy &&
    store.levelPolicy.id !== store.flight.owner
  ) {
    const file = path.join(store.flight.dir, "coverage-" + level + ".json");
    if (existsSync(file)) {
      paired = JSON.parse(readFileSync(file, "utf8"));
      codes = fromCoverage(level, paired);
    }
  }
  codes ??= levelCodes(store.flight.getLevel, level);
  const coverage = createHash("sha256");
  for (const code of codes) coverage.update(code + "\n");
  const result = {
    codes,
    proof: {
      level,
      count: codes.length,
      coverage: coverage.digest("hex"),
      previous: s.coverage,
      release: s.release,
      namespace: s.namespace,
    },
  };
  if (paired && (paired.run !== s.run || !same(paired.proof, result.proof)))
    reject("Changed owner coverage");
  return result;
}

// A v3 level is immutable. Read each numerical tile once and derive all
// same-level 5x5 window identities from the resulting digest map.
export function windowProof(codes, sources) {
  const windows = createHash("sha256");
  for (const short_code of codes) {
    const source_sha256 = sources.get(short_code);
    if (!hex(source_sha256)) throw Error("Missing admitted v3 source");
    const slots = tone_layout_v3(short_code).slots.map((slot) =>
      slot && sources.has(slot.short_code)
        ? { ...slot, source_sha256: sources.get(slot.short_code) }
        : null,
    );
    const sha = createHash("sha256")
      .update(stable_json({ short_code, source_sha256, slots }))
      .digest("hex");
    windows.update(short_code + " " + sha + "\n");
  }
  return windows.digest("hex");
}

function checkSeed(s, proof) {
  const seed = s.levels.find((x) => x.level === proof.level);
  if (
    seed &&
    (seed.count !== proof.count ||
      seed.coverage !== proof.coverage ||
      seed.windows !== proof.windows)
  )
    throw Error("Changed v3 seed windows");
}

export function replayV3(stamp, getLevel, db, seed, replica) {
  const store = { fresh: stamp, v3: true, flight: { getLevel } };
  const extensions =
    new SqliteCollection(db, "meta").get("flight-levels") ?? [];
  const sources = new Map(new SqliteCollection(db, "flight-v3-sources"));
  if (!Array.isArray(extensions)) throw Error("Invalid v3 extensions");
  for (const entry of extensions) {
    const pinned =
      replica && entry.level >= 6
        ? [...sources.keys()]
            .filter((code) => code.length === entry.level)
            .sort()
        : undefined;
    const next = candidate(store, entry.level, pinned);
    if (!next.codes.length) throw Error("Missing admitted v3 source");
    const proof = { ...next.proof, windows: windowProof(next.codes, sources) };
    checkSeed(stamp, proof);
    if (!same(proof, entry)) throw Error("Admitted v3 coverage changed");
    for (const c of next.codes) seed.set(c, sources.get(c));
    store.fresh = extend(store.fresh, entry);
  }
  if (sources.size !== seed.size - stamp.counts[3])
    throw Error("Unexpected v3 sources");
  return store.fresh;
}

async function probeV3Page(p, codes, proof, guard) {
  const { flight, fresh } = p.store;
  // A repeat after a completed but mismatched probe must re-read repaired inputs.
  if (
    !same(flight.scan?.proof, proof) ||
    flight.scan.sources.size === codes.length
  )
    flight.scan = { codes, proof, sources: new Map() };
  const { sources } = flight.scan;
  const end = Math.min(codes.length, sources.size + 512);
  for (let i = sources.size; i < end; i += 4) {
    const page = codes.slice(i, Math.min(end, i + 4));
    const entries = await Promise.all(
      page.map(async (code) => {
        let tile;
        try {
          tile = await p.sync.read_tile(code);
          terrain_samples(tile);
        } catch {
          reject("invalid-source-" + code, 422);
        }
        return [
          code,
          createHash("sha256").update(JSON.stringify(tile)).digest("hex"),
        ];
      }),
    );
    guard();
    for (const [code, sha] of entries) sources.set(code, sha);
  }
  if (sources.size < codes.length)
    return { level: proof.level, scanned: sources.size, count: codes.length };
  const preview = { ...proof, windows: windowProof(codes, sources) };
  checkSeed(fresh, preview);
  check(p);
  flight.preview = preview;
  return preview;
}

function extend(s, proof) {
  return {
    ...s,
    last: proof.level,
    coverage: proof.coverage,
    counts: { ...s.counts, [proof.level]: proof.count },
    extensions: [...(s.extensions ?? []), proof],
  };
}

// The original manifest and roster stay immutable. Replay only committed
// extensions, checking every admitted set before opening inventory for writes.
export function replayLevels(store, entries, codes) {
  if (!Array.isArray(entries)) throw Error("Invalid flight levels");
  for (const entry of entries) {
    const { windows, ...rest } = entry;
    const next = candidate(store, entry.level);
    if (!hex(windows) || !same(rest, next.proof))
      throw Error("Admitted coverage changed");
    for (const code of next.codes) codes.add(code);
    store.fresh = extend(store.fresh, entry);
  }
}

export function nextIndex(p) {
  return candidate(p.store, p.store.fresh.last + 1).proof;
}
function check(p) {
  const { store, targets } = p,
    { fresh: s, levelPolicy: policy } = store;
  const owner = policy.id === store.flight.owner;
  const grant = owner ? Object.keys(s.counts).map(Number) : [];
  const q = targets.config;
  if (
    !policy.ready ||
    policy.hold ||
    policy.state.operation_id ||
    policy.membership.blocked ||
    !same(policy.levels, grant) ||
    !same(policy.state.members, store.freshMembers) ||
    !q.paused ||
    !same(q.targets, [
      { id: "flight", first: s.last, last: s.last, region: null },
    ]) ||
    p.leases.size ||
    p.browserClaims.waiting ||
    targets.counter ||
    targets.scanning ||
    targets.run
  )
    reject("Pause and drain the current flight level");
  const inv = store.inventory.summary();
  const receiver = !owner && store.flight.replicationStatus?.().settings;
  if (
    inv.stale ||
    inv.invalid ||
    inv.total !== inv.ready ||
    (owner
      ? inv.ready !== grant.reduce((n, l) => n + s.counts[l], 0)
      : inv.levels.some(
          (row) =>
            row.ready &&
            !(
              receiver?.direction === "receive" &&
              row.level <= receiver.maxLevel &&
              row.ready <= s.counts[row.level] &&
              policy.hasClaim(row.level, store.flight.owner)
            ),
        ))
  )
    reject("Unexpected flight inventory");
  if (
    owner &&
    !same(store.journal.meta.get("flight-audit"), {
      level: s.last,
      revision: inv.revision,
      coverage: s.coverage,
    })
  )
    reject("Audit the completed flight level first");
}

export async function probeLevel(p, level) {
  const guard = p.migration.reserve(true);
  try {
    const { store } = p;
    store.flight.preview = null;
    guard();
    check(p);
    // Keep the same footprint across pages. Admission rechecks the
    // current index before committing the completed proof.
    const scan = store.v3 && store.flight.scan;
    const pending =
      scan &&
      scan.proof.level === level &&
      scan.sources.size < scan.codes.length;
    const { codes, proof } = pending ? scan : candidate(store, level);
    if (store.v3) return await probeV3Page(p, codes, proof, guard);
    const windows = await hashWindows(p, codes);
    guard();
    check(p);
    return (store.flight.preview = { ...proof, windows });
  } finally {
    p.migration.running = false;
  }
}

export async function admitLevel(p, level) {
  const { store, targets, db } = p;
  const guard = p.migration.reserve(true);
  try {
    const { codes, proof } = candidate(store, level);
    const preview = store.flight.preview;
    if (!preview || !same(preview, { ...proof, windows: preview.windows }))
      reject("Probe the next level first");
    // A browser worker cannot authorize expansion. Only an operator on the
    // host can supply the matching file through the read-only config mount.
    const file = path.join(store.flight.dir, "level-" + level + ".json");
    const approval = JSON.parse(await fs.readFile(file, "utf8"));
    if (!same(approval, { members: store.freshMembers, proof: preview }))
      reject("Invalid flight approval");
    return await store.enqueue(async () => {
      guard();
      check(p);
      const next = extend(store.fresh, preview);
      let index;
      if (store.v3) {
        const old = store.window_index;
        const sources = store.flight.scan?.sources;
        if (!sources || windowProof(codes, sources) !== preview.windows)
          reject("Probe the next level first");
        index = source_snapshot(
          old.source_generation,
          (function* () {
            for (const code of old.codes()) yield [code, old.digest(code)];
            yield* sources;
          })(),
        );
      } else {
        index = new Set(store.window_index);
        for (const code of codes) index.add(code);
      }
      const q = {
        revision: targets.config.revision + 1,
        paused: true,
        targets: [{ id: "flight", first: level, last: level, region: null }],
      };
      db.exec("BEGIN IMMEDIATE");
      try {
        if (store.v3) {
          const pinned = new SqliteCollection(db, "flight-v3-sources");
          for (const [code, sha] of store.flight.scan.sources)
            pinned.set(code, sha);
        }
        store.journal.meta.set("flight-levels", next.extensions);
        targets.state.set(p.ns, q);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      // New levels cannot change a lower level's same-level stencil.
      targets.config = q;
      store.fresh = next;
      store.window_index = index;
      store.flight.scan = null;
      store.flight.preview = null;
      store.emit("coverage");
      return next;
    });
  } finally {
    p.migration.running = false;
  }
}

async function hashWindows(p, codes) {
  const index = new Set(codes);
  const reader = create_window_reader({
    source_generation: p.store.source_identity.source_generation,
    has: (c) => index.has(c),
    read_tile: (c) => p.sync.read_tile(c),
  });
  const hash = createHash("sha256");
  for (const code of codes) {
    const { metadata } = await reader(code);
    hash.update(code + " " + metadata.window_sha256 + "\n");
  }
  return hash.digest("hex");
}
export async function verifyWindows(p, level) {
  const guard = p.migration.reserve(true);
  try {
    const { store } = p;
    guard(level);
    if (!p.targets.config.paused || level !== store.fresh.last || level <= 3)
      reject("Expected paused admitted level");
    const codes = levelCodes(store.flight.getLevel, level);
    // The producer checks every numerical read against this pinned snapshot.
    const windows = store.v3
      ? windowProof(
          codes,
          new Map(codes.map((c) => [c, store.window_index.digest(c)])),
        )
      : await hashWindows(p, codes);
    guard(level);
    if (windows !== store.fresh.extensions.at(-1).windows)
      reject("Numerical windows changed");
    return { level, windows };
  } finally {
    p.migration.running = false;
  }
}

// A manual selection can exceed the region planner's maximum. Keep each
// job bounded, and skip already published meshes when the operator repeats it.
export function flightBatch(p, level) {
  const { store, targets } = p;
  if (level !== store.fresh.last || targets.config.paused)
    reject("Expected current unpaused level");
  store.levelPolicy.require(level);
  const region = transform_region(level, {
    scope: 4,
    aspect_ratio: 1,
    focal_point: { x: 0, y: 0 },
  });
  const tiles = [];
  for (const tile of transform_candidates(
    level,
    store.flight.getLevel(level),
    region,
    (code) => store.window_index.has(code) && !store.inventory.has_ready(code),
  )) {
    if (tile) tiles.push(tile);
    if (tiles.length === 4096) break;
  }
  if (!tiles.length) reject("No pending tiles");
  return {
    job: p.enqueue(
      targets.batch(targets.config.targets[0], region, level, tiles),
    ),
  };
}
