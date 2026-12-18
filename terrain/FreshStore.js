import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  MESH_DIRECTORY,
  MESH_LAYOUT,
  assert_mesh_capacity,
} from "@fracto/sdk/terrain/Paths.js";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { terrain_namespace } from "@fracto/sdk/terrain/Cache.js";
import { policy_members } from "@fracto/sdk/terrain/LevelAssignment.js";
import { LevelPolicy } from "./LevelPolicy.js";

// Never infer activation from environment, disk metadata or a previous launch.
export function freshRequest(args) {
  const flags = args.filter((a) => /^--(?:init-)?mesh-v2/.test(a));
  const rosters = args.filter((a) => a.startsWith("--mesh-roster"));
  if (!flags.length && !rosters.length) return null;
  const m = /^--(init-)?mesh-v2=([a-f0-9]{64}):(\d{1,2}):(\d{1,2})$/.exec(
    flags[0],
  );
  if (flags.length !== 1 || !m || +m[3] < 3 || +m[4] > 34 || +m[3] > +m[4])
    throw Error(
      "Expected one mesh-v2 release digest and bounded first:last levels",
    );
  const roster = rosters[0]?.match(/^--mesh-roster=(.+)$/)?.[1];
  if (m[1] ? rosters.length : !roster || rosters.length !== 1)
    throw Error("Activation requires a single --mesh-roster=FILE");
  return { init: !!m[1], release: m[2], first: +m[3], last: +m[4], roster };
}

export async function freshStore(
  request,
  source_identity,
  getLevel,
  legacy = MESH_DIRECTORY,
) {
  const { init, release, first, last } = request;
  const root = path.resolve(legacy) + "-v2";
  const codes = new Set(),
    hash = createHash("sha256"),
    counts = {};
  for (let n = first; n <= last; n++) {
    const columns = getLevel(n)?.columns;
    if (!Array.isArray(columns)) throw Error("Incomplete numerical index");
    const before = codes.size;
    for (const column of columns)
      for (const { short_code: code } of column.tiles) {
        if (
          typeof code !== "string" ||
          !/^[01][0-3]+$/.test(code) ||
          code.length !== n ||
          codes.has(code)
        )
          throw Error("Invalid numerical index");
        codes.add(code);
        hash.update(code + "\n");
      }
    counts[n] = codes.size - before;
    if (!counts[n]) throw Error("No indexed tiles at level " + n);
  }
  const store = new MeshInventoryStore({
    root,
    backend: "sqlite",
    source_identity,
    window_index: codes,
  });
  const gaps =
    first === 3
      ? Array.from({ length: 32 }, (_, i) =>
          i.toString(4).padStart(3, "0"),
        ).filter((c) => !codes.has(c))
      : null;
  const stamp = {
    namespace: terrain_namespace(store.source_identity),
    missing_roots: gaps,
    release,
    first,
    last,
    counts,
    coverage: hash.digest("hex"),
    source: source_identity.source_generation,
    layout: MESH_LAYOUT,
  };
  const manifest = path.join(root, "fresh-v2.json");
  let members;
  if (init) {
    await assert_mesh_capacity(path.dirname(root));
    await fs.mkdir(root);
  } else {
    for (const file of [
      root,
      manifest,
      path.join(root, "inventory.sqlite"),
      path.join(root, ".fracto-mesh-store.json"),
    ]) {
      const stat = await fs.lstat(file);
      if (
        file === root ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1
      )
        throw Error("Unsafe fresh store path");
    }
    if (
      !isDeepStrictEqual(JSON.parse(await fs.readFile(manifest, "utf8")), stamp)
    )
      throw Error("Fresh release, source or coverage changed");
    const roster = JSON.parse(
      (await fs.readFile(request.roster, "utf8")).replace(/^\uFEFF/, ""),
    );
    if (!Array.isArray(roster)) throw Error("Expected fresh roster array");
    members = policy_members(
      roster.map(({ server, paused, ...entry }) => {
        if (paused !== true || !isDeepStrictEqual(entry, stamp))
          throw Error("Fresh roster mismatch");
        return server;
      }),
    );
    // Reject a substituted v1 database before writable startup can upgrade it.
    const db = new DatabaseSync(path.join(root, "inventory.sqlite"), {
      readOnly: true,
    });
    try {
      const meta = new SqliteCollection(db, "meta");
      const local = new SqliteCollection(db, "mesh-production-settings").get(
        "policy-v1",
      );
      if (
        !members.includes(local?.server_id) ||
        (meta.has("fresh-members") &&
          !isDeepStrictEqual(meta.get("fresh-members"), members))
      )
        throw Error("Fresh roster excludes local inventory or changed");
      if (
        meta.get("schema") !== 2 ||
        !isDeepStrictEqual(meta.get("fresh-v2"), stamp)
      )
        throw Error("Wrong fresh inventory");
    } finally {
      db.close();
    }
  }
  try {
    await store.initialize();
    store.fresh = stamp;
    store.freshMembers = members;
    store.levelPolicy = new LevelPolicy(store);
    const targets = new SqliteCollection(store.journal.db, "mesh-targets"),
      ns = store.inventory.namespace;
    if (ns !== stamp.namespace) throw Error("Fresh namespace changed");
    if (init) {
      targets.set(ns, {
        revision: 0,
        paused: true,
        targets: [{ id: "flight", first, last: first, region: null }],
      });
      store.journal.meta.set("fresh-v2", stamp);
      await fs.writeFile(manifest, JSON.stringify(stamp), { flag: "wx" });
    }
    const config = targets.get(ns);
    if (
      typeof config?.paused !== "boolean" ||
      !Array.isArray(config.targets) ||
      config.targets.some(
        (t) => !counts[t.first] || !counts[t.last] || t.first > t.last,
      )
    )
      throw Error("Missing or unbounded fresh targets");
    if (!init && !store.journal.meta.has("fresh-members"))
      store.journal.meta.set("fresh-members", members);
    return store;
  } catch (error) {
    await store.close();
    throw error;
  }
}
