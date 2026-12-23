import { gunzipSync } from "node:zlib";
import { decode_mesh_attributes } from "@fracto/sdk/terrain/Decode.js";
import { window_codec } from "@fracto/sdk/terrain/WindowCodec.js";
import { encode_window_mesh } from "@fracto/sdk/terrain/Cache.js";

// Frozen here so the maintenance reader survives a production profile switch.
// Never register this reader with runtime, sync or preview decoders.
const v1 = {
  version: 1,
  sample_edge: 256,
  vertex_edge: 257,
  height_reference: 1000000,
  height_encoding: "normalized-log1p",
  smoothing: "gaussian-binomial-radius2-100",
  boundary_policy: "clamp-local-v1",
  palette: "raw-pattern-iteration",
};
const types = {
  positions: Float32Array,
  uvs: Float32Array,
  indices: Uint32Array,
  patterns: Int32Array,
  iterations: Float64Array,
};

async function original(bytes, profile) {
  const limit = 4 * 1024 * 1024;
  if (bytes.length > limit) throw Error("Oversized mesh");
  const raw = gunzipSync(bytes, { maxOutputLength: limit });
  if (raw.length < 16 || raw.readUInt32LE(8) > 65536)
    throw Error("Invalid mesh header");
  if (profile?.version === 3) return window_codec(profile).decode(raw);
  try {
    const mesh = decode_mesh_attributes(raw, v1, types);
    if (
      mesh.metadata.vertex_count !== 66049 ||
      mesh.positions.length !== 66049 * 3 ||
      mesh.uvs.length !== 66049 * 2 ||
      mesh.patterns.length !== 65536 ||
      mesh.iterations.length !== 65536 ||
      !mesh.indices.length ||
      mesh.indices.length > 6 * 65536 ||
      mesh.metadata.triangle_count * 3 !== mesh.indices.length ||
      mesh.indices.some((index) => index >= 66049)
    )
      throw Error("Invalid v1 dimensions");
    return mesh;
  } catch (error) {
    if (error.code !== "MESH_STALE") throw error;
    return window_codec().decode(raw);
  }
}

async function compare(bytes, window) {
  if (!bytes) return "absent";
  let mesh;
  try {
    mesh = await original(bytes, window.metadata.profile);
  } catch {
    return "unreadable";
  }
  const { short_code, source_sha256 } = window.metadata;
  if (mesh.metadata.short_code !== short_code) return "wrong_code";
  const centre = window.tiles.get(short_code);
  for (let i = 0; i < 65536; i++) {
    // Object.is compares paired missing NaNs and preserves signed zero.
    if (
      mesh.patterns[i] !== centre.patterns[i] ||
      !Object.is(mesh.iterations[i], centre.iterations[i])
    )
      return "sample_mismatch";
  }
  // JSON can carry information that does not survive conversion to arrays.
  if (mesh.metadata.source_sha256 !== source_sha256)
    return "source_digest_mismatch";
  return "matched";
}

export async function audit_input(window, bytes) {
  const comparison = await compare(bytes, window);
  return { comparison, compressed: encode_window_mesh(window).compressed };
}
