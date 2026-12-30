import { freshV3, parseV3 } from "./FreshV3.js";
import { MESH_DIRECTORY } from "@fracto/sdk/terrain/Paths.js";

export function freshRequest(args) {
  const flags = args.filter((a) => /^--(?:init-)?mesh-v/.test(a));
  const rosters = args.filter((a) => a.startsWith("--mesh-roster"));
  if (!flags.length && !rosters.length) return null;
  if (flags.length !== 1) throw Error("Expected one v3 launch flag");
  return parseV3(flags[0], rosters);
}

export function freshStore(
  request,
  source,
  getLevel,
  root = MESH_DIRECTORY,
  readTile,
) {
  return freshV3(request, source, getLevel, root, readTile);
}
