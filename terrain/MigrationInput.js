import { gunzipSync } from "node:zlib";
import { window_codec } from "@fracto/sdk/terrain/WindowCodec.js";
import { encode_window_mesh } from "@fracto/sdk/terrain/Cache.js";

async function original(bytes, profile) {
  const limit = 4 * 1024 * 1024;
  if (bytes.length > limit) throw Error("Oversized mesh");
  const raw = gunzipSync(bytes, { maxOutputLength: limit });
  if (raw.length < 16 || raw.readUInt32LE(8) > 65536)
    throw Error("Invalid mesh header");
  return window_codec(profile).decode(raw);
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
