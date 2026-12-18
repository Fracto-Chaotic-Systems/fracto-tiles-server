import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  validate_mesh_source,
  validate_window_mesh,
} from "@fracto/sdk/terrain/Validation.js";
import { durable_replace } from "@fracto/sdk/terrain/DurableFile.js";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = (code) => Object.assign(new Error(code), { code, status: 409 });
const rejected = new Set([
  "invalid_mesh_file",
  "mesh_profile_mismatch",
  "mesh_source_mismatch",
  "mesh_source_unavailable",
  "mesh_tile_source_mismatch",
  "mesh_content_mismatch",
  "ENOENT",
]);

export async function verify_sharing_mesh(sync, code, bytes, options) {
  if (sync.store.inventory.windowed)
    return validate_window_mesh(bytes, code, sync.store, {
      read_tile: sync.read_tile,
    });
  let source;
  try {
    source = await sync.read_tile?.(code);
  } catch {
    throw fail("mesh_source_unavailable");
  }
  return validate_mesh_source(
    bytes,
    code,
    source,
    sync.store.journal.source_identity,
    options,
  );
}

/** Hard links preserve originals across atomic replacement. The non-mesh suffix
 * excludes backups from inventory scans, retrieval and transfers.
 */
export async function preserve_original(sync, filename, checksum) {
  const backup = `${filename}.pre-portable-${checksum}`;
  try {
    await fs.link(filename, backup);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if (
    (await fs.lstat(backup)).isSymbolicLink() ||
    sha(await sync.read_bytes(backup)) !== checksum
  )
    throw fail("mesh_snapshot_changed");
  let directory;
  try {
    directory = await fs.open(path.dirname(filename), "r");
    await directory.sync();
  } catch (error) {
    if (
      !["EINVAL", "ENOTSUP", "EISDIR", "EPERM", "EACCES"].includes(error.code)
    )
      throw error;
  } finally {
    await directory?.close();
  }
}

/** Sharing preparation only: startup/retrieval never download or retag meshes.
 * Failed validation preserves the file and excludes it from the ready inventory.
 */
export async function prepare_sharing_record(sync, code) {
  if (sync.store.inventory.windowed && !sync.store.inventory.has_ready(code))
    return { rejected: true, reason: "mesh_window_mismatch" };
  if (sync.store.is_validated(code)) return { trusted: true };
  let checked;
  try {
    const filename = await sync.filename(code),
      bytes = await sync.read_bytes(filename);
    checked = sha(bytes);
    const result = await verify_sharing_mesh(
      sync,
      code,
      bytes,
      sync.store.inventory.windowed ? undefined : { allow_legacy: true },
    );
    await sync.store.enqueue(async () => {
      if (sha(await sync.read_bytes(filename)) !== sha(bytes))
        throw fail("mesh_snapshot_changed");
      sync.store.assert_window(code, result.metadata);
      if (sync.store.inventory.windowed)
        await sync.store.pin_sources(result.metadata);
      if (result.recovered) {
        await sync.capacity(sync.store.root);
        await preserve_original(sync, filename, sha(bytes));
        await sync.store.journal.append({ type: "begin", short_code: code });
        try {
          await durable_replace(filename, result.bytes);
        } finally {
          await sync.store.observe_file(code, true, true);
        }
      } else await sync.store.observe_file(code, false, true);
      await sync.store.confirm_validation_file(code, sha(result.bytes));
    });
    return { recovered: result.recovered, verified: true };
  } catch (error) {
    if (!rejected.has(error.code)) throw error;
    if (error.code === "mesh_source_unavailable")
      return { rejected: true, reason: error.code };
    await sync.store.enqueue(async () => {
      const current = sync.store.inventory.get(code);
      if (!current || current.status !== "ready") return;
      if (checked && current.sha256 !== checked)
        throw fail("mesh_snapshot_changed");
      await sync.store.journal.append({
        type: "observe",
        short_code: code,
        record: { ...current, status: "invalid" },
        signature: sync.store.journal.signatures.get(code),
        complete: false,
      });
    });
    return { rejected: true, reason: error.code };
  }
}
