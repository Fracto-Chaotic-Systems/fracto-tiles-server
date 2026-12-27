import { installIndexedLevels } from "./IndexedLevels.js";
import { replayOperator } from "./OperatorLevels.js";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as same } from "node:util";
import {
  MESH_LAYOUT,
  mesh_relative_path,
  assert_mesh_capacity,
} from "@fracto/sdk/terrain/Paths.js";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { terrain_namespace } from "@fracto/sdk/terrain/Cache.js";
import { TERRAIN_MESH_PROFILE_V3 as profile } from "@fracto/sdk/terrain/Profile.js";
import { policy_members } from "@fracto/sdk/terrain/LevelAssignment.js";
import { create_window_reader_v3 } from "@fracto/sdk/terrain/Window.js";
import { levelCodes, replayV3 } from "./FreshLevels.js";
import { LevelPolicy } from "./LevelPolicy.js";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const digest = (x) => hash(JSON.stringify(x));
const valid = (x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const requireState = (value, reason) => {
  if (!value) throw Error(reason);
};
export function parseV3(flag, rosters) {
  const m =
    /^--(init-)?mesh-v3=([a-f0-9]{64}):([a-f0-9-]{36}):([a-f0-9]{64}):([a-f0-9]{64}):3:5$/.exec(
      flag,
    );
  requireState(
    m &&
      (m[1]
        ? rosters.length === 0
        : rosters.length === 1 && /^--mesh-roster=.+/.test(rosters[0])),
    "invalid-v3-launch",
  );
  const request = {
    version: 3,
    init: !!m[1],
    release: m[2],
    run: m[3],
    binding: m[4],
    proof: m[5],
    first: 3,
    last: 5,
    roster: rosters[0]?.slice("--mesh-roster=".length),
  };
  validate(request);
  return request;
}
function validate(r) {
  requireState(
    r.version === 3 &&
      typeof r.init === "boolean" &&
      r.first === 3 &&
      r.last === 5 &&
      [r.release, r.binding, r.proof].every(valid) &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        r.run,
      ),
    "invalid-v3-request",
  );
}
// G4 measured ~251 kB per output. Reserve the rounded worst-case compact
// payload and gzip overhead, plus SQLite/WAL and temporary working space.
// The retained v2 tree is already charged against available space.
export function v3Budget(count) {
  requireState(
    Number.isSafeInteger(count) && count >= 1 && count <= 672,
    "invalid-v3-count",
  );
  return {
    outputs: count * 1250000,
    sqlite: 256 * 1024 ** 2,
    temporary: 2 * 1024 ** 3,
  };
}
async function safe(file, dir = false) {
  const st = await fs.lstat(file);
  requireState(
    (dir ? st.isDirectory() : st.isFile() && st.nlink === 1) &&
      !st.isSymbolicLink(),
    "unsafe-v3-path",
  );
}
async function read(file) {
  await safe(file);
  return JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
}
export async function capacityV3(root, count) {
  const parent = path.dirname(root);
  await safe(parent, true);
  requireState((await fs.realpath(parent)) === parent, "unsafe-v3-parent");
  const budget = v3Budget(count),
    space = await fs.statfs(parent);
  requireState(
    !space.files || space.ffree >= count * 2 + 128,
    "insufficient-v3-inodes",
  );
  await assert_mesh_capacity(
    parent,
    Object.values(budget).reduce((x, y) => x + y, 0),
  );
  return budget;
}
export async function probeV3(generation, getLevel, read_tile) {
  const index = new Map(),
    levels = [];
  for (const level of [3, 4, 5]) {
    const codes = levelCodes(getLevel, level),
      present = new Set(codes);
    const reader = create_window_reader_v3({
      source_generation: generation,
      has: (c) => present.has(c),
      retain_json: false,
      read_tile,
    });
    const windows = createHash("sha256");
    for (const c of codes) {
      const { metadata: m } = await reader(c);
      index.set(c, m.source_sha256);
      windows.update(c + " " + m.window_sha256 + "\n");
    }
    levels.push({
      level,
      count: codes.length,
      coverage: hash(codes.join("\n") + "\n"),
      windows: windows.digest("hex"),
    });
  }
  const proof = digest({ profile, generation, levels });
  return { index, levels, proof };
}
// First activation must still see a vacant sibling. On later starts accept
// only level-3 output paths, including interrupted atomic file writes.
async function checkFiles(root, seed, ns, active, last) {
  const fixed = new Set([
    ".fracto-mesh-store.json",
    "fresh-v3.json",
    "inventory.sqlite",
    "inventory.sqlite-wal",
    "inventory.sqlite-shm",
  ]);
  const base = (name) => name.replace(/\.[a-f0-9-]{36}\.tmp$/, "");
  const directories = new Set();
  for (const code of seed.keys()) {
    const parts = mesh_relative_path(code).split("/");
    for (let i = 1; i < parts.length; i++)
      directories.add(parts.slice(0, i).join("/"));
  }
  async function visit(dir, prefix = "") {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const { name } = entry;
      const file = path.join(dir, name);
      const relative = prefix + name;
      if (!prefix && fixed.has(name)) {
        await safe(file);
      } else if (active && relative === "manifests") {
        await safe(file, true);
        for (const id of await fs.readdir(file)) {
          requireState(id === ns, "unexpected-v3-content");
          const folder = path.join(file, id);
          await safe(folder, true);
          for (const item of await fs.readdir(folder)) {
            const match =
              /^region-level-([3-9]|[12][0-9]|3[0-4])(?:-[a-f0-9]{16}){1,2}\.json$/.exec(
                base(item),
              );
            requireState(
              match && Number(match[1]) <= last,
              "unexpected-v3-content",
            );
            await safe(path.join(folder, item));
          }
        }
      } else if (active && directories.has(relative)) {
        await safe(file, true);
        await visit(file, relative + "/");
      } else {
        const code = base(name).slice(0, -3);
        requireState(
          active &&
            entry.isFile() &&
            seed.has(code) &&
            mesh_relative_path(code) === prefix + base(name),
          "unexpected-v3-content",
        );
        await safe(file);
      }
    }
  }
  await visit(root);
}

export async function freshV3(request, source, getLevel, legacy, read_tile) {
  validate(request);
  const root = path.resolve(legacy) + "-v3",
    file = path.join(root, "fresh-v3.json");
  const { release, run, binding, proof, init } = request;
  const generation = source.source_generation;
  const inputs = await probeV3(generation, getLevel, read_tile);
  requireState(inputs.proof === proof, "changed-v3-inputs");
  const identity = { source_generation: generation, terrain_profile: profile };
  const ns = terrain_namespace(identity);
  const seed = new Map([...inputs.index].filter(([c]) => c.length === 3));
  const stamp = {
    schema: 3,
    profile,
    namespace: ns,
    release,
    run,
    binding,
    proof,
    source: generation,
    layout: MESH_LAYOUT,
    first: 3,
    last: 3,
    ceiling: 5,
    counts: { 3: seed.size },
    coverage: inputs.levels[0].coverage,
    levels: inputs.levels,
    missing_roots: Array.from({ length: 32 }, (_, i) =>
      i.toString(4).padStart(3, "0"),
    ).filter((c) => !seed.has(c)),
  };
  const options = {
    root,
    backend: "sqlite",
    layout: MESH_LAYOUT,
    source_identity: identity,
    window_index: seed,
  };
  const group = "flight-" + release;
  const targets = {
    revision: 0,
    paused: true,
    targets: [{ id: "flight", first: 3, last: 3, region: null }],
  };
  const exists = await fs.lstat(root).then(
    () => true,
    (e) => {
      if (e.code === "ENOENT") return false;
      throw e;
    },
  );
  if (request.existing) requireState(exists, "missing-v3-sibling");
  if (init) await capacityV3(root, inputs.index.size);
  else requireState(exists, "v3-not-initialized");
  const indexed = new Map();
  let members,
    owner,
    server,
    admitted = stamp;
  if (exists) {
    await safe(root, true);
    requireState((await fs.realpath(root)) === root, "unsafe-v3-parent");
    requireState(same(await read(file), stamp), "conflicting-v3-manifest");
    const marker = await read(path.join(root, ".fracto-mesh-store.json"));
    requireState(
      marker.namespace_v3 === ns && marker.layout === MESH_LAYOUT,
      "wrong-v3-marker",
    );
    const dbFile = path.join(root, "inventory.sqlite");
    await safe(dbFile);
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const meta = new SqliteCollection(db, "meta"),
        local = new SqliteCollection(db, "mesh-production-settings").get(
          "policy-v1",
        );
      server = local?.server_id;
      const active = !init && meta.has("fresh-members");
      if (active)
        admitted = replayV3(
          stamp,
          getLevel,
          db,
          seed,
          server !== meta.get("flight-owner"),
        );
      const operator = active && meta.get("operator-v3") === true;
      if (operator) admitted = replayOperator(admitted, db, seed, indexed, getLevel);
      const last = admitted.last;
      // Check existing files against observed pins without enumerating
      // unworked numerical tiles or loading all their digests into memory.
      const pins = new SqliteCollection(db, "operator-pins");
      const observed = {
        *keys() {
          yield* seed.keys();
          for (const [code] of pins) yield code;
        },
        has: code => seed.has(code) || (indexed.has(code.length) && pins.has(code)),
      };
      await checkFiles(root, observed, ns, active, last);
      const queue = new SqliteCollection(db, "mesh-targets").get(ns);
      requireState(
        meta.get("schema") === 2 &&
          same(meta.get("fresh-v3"), stamp) &&
          server &&
          local.group_id === group &&
          (active
            ? (operator
                ? Array.isArray(local.levels) &&
                  local.levels.every((n) => admitted.counts[n])
                : same(local.levels, []) ||
                  (server === meta.get("flight-owner") &&
                    [last, last - 1].some(
                      (n) =>
                        n >= 3 &&
                        same(
                          local.levels,
                          Array.from({ length: n - 2 }, (_, i) => i + 3),
                        ),
                    ))) &&
              Number.isSafeInteger(queue?.revision) &&
              queue.revision >= 0 &&
              typeof queue.paused === "boolean" &&
              (operator
                ? Array.isArray(queue.targets)
                : same(queue.targets, [
                    { id: "flight", first: last, last, region: null },
                  ])) &&
              !db
                .prepare(
                  "SELECT 1 FROM meshes WHERE namespace IS NOT ? OR level NOT BETWEEN 3 AND ? LIMIT 1",
                )
                .get(ns, last) &&
              !db
                .prepare(
                  "SELECT 1 FROM mesh_counts WHERE namespace IS NOT ? OR level NOT BETWEEN 3 AND ? LIMIT 1",
                )
                .get(ns, last) &&
              db
                .prepare("SELECT code,level FROM meshes")
                .iterate()
                .every(
                  (row) => observed.has(row.code) && row.level === row.code.length,
                )
            : local.levels.length === 0 &&
              !local.operation_id &&
              same(queue, targets) &&
              !db.prepare("SELECT 1 FROM meshes LIMIT 1").get() &&
              !db.prepare("SELECT 1 FROM mesh_counts LIMIT 1").get() &&
              !db
                .prepare(
                  "SELECT 1 FROM inventory_values WHERE collection NOT IN ('meta','mesh-production-settings','mesh-targets') LIMIT 1",
                )
                .get()),
        "invalid-v3-inventory",
      );
      if (init) requireState(!meta.has("fresh-members"), "already-activated");
      else {
        const roster = await read(request.roster);
        requireState(
          Array.isArray(roster) && roster.length === 2,
          "invalid-v3-roster",
        );
        members = policy_members(
          roster.map(({ server, paused, ...entry }) => {
            requireState(
              paused === true && same(stamp, entry),
              "invalid-v3-receipt",
            );
            return server;
          }),
        );
        owner = roster[0].server;
        requireState(
          members.length === 2 &&
            members.includes(server) &&
            (!meta.has("fresh-members") ||
              (same(meta.get("fresh-members"), members) &&
                meta.get("flight-owner") === owner)),
          "changed-v3-roster",
        );
      }
    } finally {
      db.close();
    }
  }
  if (request.inspectOnly) return null;
  if (!exists) await fs.mkdir(root);
  const store = new MeshInventoryStore(options);
  if (indexed.size) installIndexedLevels(store, indexed);
  try {
    await store.initialize();
    store.fresh = admitted;
    store.freshMembers = members;
    store.levelPolicy = new LevelPolicy(store, { group });
    requireState(
      store.inventory.namespace === ns &&
        (!server || store.levelPolicy.id === server),
      "changed-v3-identity",
    );
    if (!exists) {
      new SqliteCollection(store.journal.db, "mesh-targets").set(ns, targets);
      store.journal.meta.set("fresh-v3", stamp);
      await fs.writeFile(file, JSON.stringify(stamp), { flag: "wx" });
    }
    if (!init) {
      store.operator = store.journal.meta.get("operator-v3") === true;
      store.flight = { owner, dir: path.dirname(request.roster), getLevel };
      store.journal.meta.set("flight-owner", owner);
      store.journal.meta.set("fresh-members", members);
    }
    return store;
  } catch (e) {
    await store.close();
    throw e;
  }
}
