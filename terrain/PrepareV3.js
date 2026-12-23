import fs from "node:fs/promises";
// This entry point runs inside the already deployed tiles image. It has no
// HTTP write route. All source reads use the current service's numerical index.
import { MESH_DIRECTORY } from "@fracto/sdk/terrain/Paths.js";
import { TERRAIN_MESH_PROFILE_V3 as profile } from "@fracto/sdk/terrain/Profile.js";
import { createHash } from "node:crypto";
import { capacityV3, probeV3, freshV3 } from "./FreshV3.js";
const check = (ok, reason) => {
  if (!ok) throw Error(reason);
};
const sha = (s) => createHash("sha256").update(s).digest("hex");
async function get(route) {
  const r = await fetch("http://127.0.0.1:3004/" + route, {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(30000),
  });
  check(r.ok, "local-read-failed");
  return r.json();
}
export async function numericalProof(source, request = get) {
  const levels = new Map();
  const coverage = [];
  let id;
  for (const level of [3, 4, 5]) {
    const codes = [],
      total = 2 * 4 ** (level - 1);
    for (let start = 0; start < total; start += 32) {
      const batch = Array.from({ length: 32 }, (_, i) =>
        (start + i).toString(4).padStart(level, "0"),
      );
      const { availability, source_id } = await request(
        "tile_availability?short_codes=" + batch.join(","),
      );
      id ??= source_id;
      check(
        typeof id === "string" &&
          source_id === id &&
          JSON.parse(id).source_generation === source,
        "index-source-changed",
      );
      for (const c of batch) {
        check(typeof availability?.[c] === "boolean", "unknown-coverage-" + c);
        if (availability[c]) codes.push(c);
      }
    }
    check(
      codes.length === [20, 64, 206][level - 3],
      "coverage-changed-" + level,
    );
    levels.set(level, {
      columns: [{ tiles: codes.map((short_code) => ({ short_code })) }],
    });
    coverage.push(sha(codes.join("\n") + "\n"));
  }
  const read = async (c) => {
    const tile = await request("tile?short_code=" + c);

    check(
      tile.short_code === c &&
        tile.source_id === id &&
        JSON.parse(id).source_generation === source,
      "source-changed-" + c,
    );
    return tile.tile_data;
  };
  const level = (n) => levels.get(n);
  const { index, proof, levels: windows } = await probeV3(source, level, read);
  const sources = [3, 4, 5].map((n) =>
    sha(
      [...index]
        .filter(([c]) => c.length === n)
        .map(([c, d]) => c + " " + d + "\n")
        .join(""),
    ),
  );
  return { read, level, proof, coverage, sources, windows };
}
export async function prepareSibling({
  source,
  action,
  run,
  binding,
  release,
  expected,
}) {
  check(
    MESH_DIRECTORY === "/var/lib/fracto/tiles/meshes",
    "unexpected-mesh-root",
  );
  const budget = await capacityV3(MESH_DIRECTORY + "-v3", 290);
  const { read, level, proof, coverage, sources, windows } =
    await numericalProof(source);
  const result = {
    proof,
    profile: sha(JSON.stringify(profile)),
    coverage,
    sources,
    windows,
    budget,
  };
  const probe = action === "probe";
  if (
    probe &&
    !(await fs.lstat(MESH_DIRECTORY + "-v3").catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    }))
  )
    return result;
  check(
    probe || (["initialize", "confirm"].includes(action) && proof === expected),
    "changed-v3-inputs",
  );
  const store = await freshV3(
    {
      init: true,
      inspectOnly: probe,
      existing: action === "confirm",
      version: 3,
      run,
      release,
      binding,
      proof,
      first: 3,
      last: 5,
    },
    { source_generation: source },
    level,
    MESH_DIRECTORY,
    read,
  );
  if (probe) return result;
  try {
    return {
      ...result,
      receipt: { ...store.fresh, paused: true, server: store.levelPolicy.id },
    };
  } finally {
    await store.close();
  }
}
