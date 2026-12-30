// contributors: OpenAI Codex (GPT-6), validated gzip delivery requested by Mike Hall.
import fs from "node:fs/promises";
import path from "node:path";
import {
  MESH_DIRECTORY,
  mesh_relative_path,
} from "@fracto/sdk/terrain/Paths.js";
import { terrain_namespace } from "@fracto/sdk/terrain/Cache.js";
import { createHash } from "node:crypto";
import { read_mesh_file } from "@fracto/sdk/terrain/Storage.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function read_for_delivery(code, store, options) {
  const inventory = store?.inventory;
  const source_identity = store?.source_identity ?? options.source_identity;
  if (store?.v3 && inventory.profile.version === 3) {
    // A current v3 receipt binds the code, namespace, window and exact gzip
    // digest. Check it again after I/O before returning any bytes.
    const record = inventory.get(code);
    if (
      record?.status === "ready" &&
      record.namespace === inventory.namespace &&
      (!source_identity ||
        terrain_namespace(source_identity) === inventory.namespace) &&
      store.is_validated(code, record.sha256)
    ) {
      const file = mesh_relative_path(code, options.layout);
      const compressed = await fs.readFile(
        path.join(options.root ?? MESH_DIRECTORY, file),
      );
      const sha = digest(compressed);
      if (sha !== record.sha256)
        throw Object.assign(new Error("Mesh changed"), { code: "MESH_STALE" });
      return { compressed, sha };
    }
  }
  const { compressed } = await read_mesh_file(code, {
    ...options,
    ...(store && { inventory, source_identity }),
    include_attributes: false,
  });
  return { compressed, sha: digest(compressed) };
}

/** Meshes are prebuilt; reads never trigger generation or numerical downloads. */
export function create_mesh_handler(options = {}) {
  const { inventory_store, ...storage_options } = options;
  return async (req, res) => {
    if (!/^[0-3]{2,34}$/.test(req.params.short_code || ""))
      return res.status(400).json({ error: "Invalid mesh short code" });
    const matches = () => {
      const q = req.query ?? {};
      if (
        !inventory_store ||
        !["namespace", "profile", "epoch", "revision"].some((k) => k in q)
      )
        return true;
      const inv = inventory_store.inventory;
      return (
        q.namespace === inv.namespace &&
        q.profile === String(inv.profile.version) &&
        ((q.epoch === undefined && q.revision === undefined) ||
          (q.epoch === inv.epoch && q.revision === String(inv.revision)))
      );
    };
    if (!matches())
      return res.status(409).json({ error: "Mesh inventory changed" });
    try {
      const { compressed, sha } = await read_for_delivery(
        req.params.short_code,
        inventory_store,
        storage_options,
      );
      const record = inventory_store?.inventory?.get?.(req.params.short_code);
      if (record?.status !== "ready" || record.sha256 !== sha)
        await inventory_store?.observe(req.params.short_code);
      const current = inventory_store?.inventory.get(req.params.short_code);
      if (
        inventory_store &&
        (current?.status !== "ready" ||
          current.sha256 !== sha ||
          (inventory_store.v3 &&
            !inventory_store.is_validated(req.params.short_code, sha)))
      )
        return res.status(409).json({ error: "Mesh requires rebuilding" });
      if (!matches())
        return res.status(409).json({ error: "Mesh inventory changed" });
      if (inventory_store?.inventory.profile) {
        res.setHeader(
          "X-Mesh-Profile",
          String(inventory_store.inventory.profile.version),
        );
        res.setHeader("X-Mesh-Namespace", inventory_store.inventory.namespace);
      }
      res.setHeader("Content-Type", "application/gzip");
      // The gzip file is the binary asset, not HTTP content encoding.
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("ETag", `"${sha}"`);
      return res.send(compressed);
    } catch (error) {
      try {
        await inventory_store?.observe(req.params.short_code);
      } catch {
        return res.status(503).json({ error: "Mesh inventory unavailable" });
      }
      const status =
        error.code === "ENOENT" ? 404 : error.code === "MESH_STALE" ? 409 : 503;
      return res.status(status).json({
        error:
          status === 404
            ? "Mesh not found"
            : status === 409
              ? "Mesh requires rebuilding"
              : "Mesh unavailable",
      });
    }
  };
}
