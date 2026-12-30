// V3 disk fixtures shared by lifecycle tests. Use the real window reader so
// each file includes the complete halo of the declared test snapshot.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { create_window_reader_v3 } from "@fracto/sdk/terrain/Window.js";
import {
  encode_window_mesh,
  terrain_namespace,
} from "@fracto/sdk/terrain/Cache.js";
import {
  initialize_mesh_storage,
  mesh_relative_path,
} from "@fracto/sdk/terrain/Paths.js";

export async function v3Files(root, layout, identity, source, codes) {
  const digest = createHash("sha256")
    .update(JSON.stringify(source))
    .digest("hex");
  const window_index = new Map(codes.map((code) => [code, digest]));
  await initialize_mesh_storage({
    root,
    layout,
    namespace_v3: terrain_namespace(identity),
  });
  const reader = (id) =>
    create_window_reader_v3({
      ...id,
      has: (code) => window_index.has(code),
      read_tile: () => source,
    });
  const read = reader(identity);
  const options = { root, layout, source_identity: identity, window_index };
  const filename = (code) => path.join(root, mesh_relative_path(code, layout));
  async function write(code, alternate = identity) {
    const window = await (alternate === identity ? read : reader(alternate))(
      code,
    );
    const encoded = encode_window_mesh(window);
    await fs.mkdir(path.dirname(filename(code)), { recursive: true });
    await fs.writeFile(filename(code), encoded.compressed);
    return filename(code);
  }
  return { options, filename, write, read };
}
