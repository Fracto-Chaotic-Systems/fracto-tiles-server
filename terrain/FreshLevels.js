import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { create_window_reader } from "@fracto/sdk/terrain/Window.js";
import {
  transform_candidates,
  transform_region,
} from "@fracto/sdk/terrain/TransformPlan.js";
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

function candidate(store, level) {
  const s = store.fresh;
  if (!store.flight || level !== s.last + 1 || level > 34)
    reject("Expected the next flight level", 400);
  const codes = levelCodes(store.flight.getLevel, level);
  const coverage = createHash("sha256");
  for (const code of codes) coverage.update(code + "\n");
  return {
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
    const { codes, proof } = candidate(store, level);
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
      const index = new Set(store.window_index);
      for (const code of codes) index.add(code);
      const q = {
        revision: targets.config.revision + 1,
        paused: true,
        targets: [{ id: "flight", first: level, last: level, region: null }],
      };
      db.exec("BEGIN IMMEDIATE");
      try {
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
    const windows = await hashWindows(
      p,
      levelCodes(store.flight.getLevel, level),
    );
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
