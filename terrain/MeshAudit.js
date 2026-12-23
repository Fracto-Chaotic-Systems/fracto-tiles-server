import { window_codec } from "@fracto/sdk/terrain/WindowCodec.js";
import {
  window_fields,
  same_window,
} from "@fracto/sdk/terrain/Dependencies.js";
import { WINDOW_VALIDATION_VERSION } from "@fracto/sdk/terrain/InventoryJournal.js";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { compute_mesh } from "./Compute.js";
import { digest, publish, reject } from "./Publication.js";

async function readOriginal(sync, code) {
  try {
    return await sync.read_bytes(await sync.filename(code));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

const checksum = (bytes) => (bytes === null ? null : digest(bytes));
const changed = () => reject("original_changed");

async function quarantine(store, code) {
  const current = store.inventory.get(code);
  if (current && current.status !== "invalid")
    await store.journal.append({
      type: "observe",
      short_code: code,
      record: { ...current, status: "invalid" },
    });
}

async function verifyCurrent(store, code, bytes, metadata) {
  const sha256 = digest(bytes);
  // An interrupted intent may have left a numerically correct file invalid.
  // Only an exact match to the fresh owner encoding can restore its receipt.
  if (
    store.is_validated(code, sha256) &&
    same_window(store.inventory.get(code), metadata)
  )
    return;
  const fields = window_fields(metadata);
  const namespace = store.inventory.namespace;
  await store.journal.append_many([
    {
      type: "observe",
      short_code: code,
      record: {
        short_code: code,
        namespace,
        sha256,
        compressed_bytes: bytes.length,
        status: "ready",
        dependency_current: true,
        ...fields,
      },
    },
    {
      type: "validated",
      version: store.v3 ? 3 : WINDOW_VALIDATION_VERSION,
      short_code: code,
      namespace,
      sha256,
      ...fields,
    },
  ]);
}

async function auditFile({ p, check, read, records }, code) {
  const { store, sync } = p;
  const guard = () => check(code.length);
  guard();
  const row = records.get(code) ?? {
    short_code: code,
    level: code.length,
    namespace: p.ns,
    published_sha256: null,
    window_sha256: null,
    neighbor_mask: null,
  };
  const save = (outcome, reason = null) => {
    Object.assign(row, { outcome, reason });
    records.set(code, row);
    return outcome;
  };
  let phase = "read";
  try {
    const original = await readOriginal(sync, code);
    const expected = checksum(original);
    if (!Object.hasOwn(row, "original_sha256")) row.original_sha256 = expected;
    // The planned hash also covers a crash between rename and observation.
    const replay = !!row.target_sha256 && expected === row.target_sha256;
    if (!replay && expected !== (row.published_sha256 ?? row.original_sha256))
      changed();
    const interrupted = replay && row.published_sha256 !== expected;
    phase = "source";
    const window = await read(code);
    guard();
    store.assert_window(code, window.metadata);
    // A coverage change can add or remove neighbours, never change the
    // numerical content of a shared tile within this generation.
    await store.pin_sources(window.metadata);
    const sources = Object.fromEntries(
      [...window.tiles].map(([key, tile]) => [key, tile.source_sha256]),
    );
    for (const [key, sha] of Object.entries(sources))
      if (!store.v3 && row.sources?.[key] && row.sources[key] !== sha) {
        await quarantine(store, code);
        return save("held", "source_changed");
      }
    Object.assign(row, window_fields(window.metadata), {
      sources: { ...row.sources, ...sources },
      source_sha256: window.metadata.source_sha256,
    });
    phase = "build";
    const result = await compute_mesh({
      operation: "audit",
      window,
      bytes: original,
    });
    const bytes = Buffer.from(result.compressed);
    const target = digest(bytes);
    guard();
    phase = "publish";
    const compare = async () => {
      if (checksum(await readOriginal(sync, code)) !== expected) changed();
    };
    await compare();
    guard();
    if (original?.equals(bytes)) {
      const recovered = interrupted && row.planned_outcome;
      row.comparison ??= result.comparison;
      await verifyCurrent(store, code, bytes, window.metadata);
      row.published_sha256 = target;
      row.target_sha256 = target;
      return save(recovered ? row.planned_outcome : "verified");
    }
    if (replay) row.published_sha256 = expected;
    row.comparison = result.comparison;
    row.planned_outcome =
      result.comparison === "matched" ? "corrected" : "regenerated";
    row.target_sha256 = target;
    save("publishing");
    // Bring absent and unindexed originals under the same guarded publication
    // contract as inventoried files. Never expose unchecked bytes as ready.
    const current = store.inventory.get(code);
    if (
      (!original && current) ||
      (original && (current?.sha256 !== expected || current.status === "ready"))
    ) {
      await store.journal.append({
        type: "observe",
        short_code: code,
        record: original
          ? {
              short_code: code,
              status: "invalid",
              compressed_bytes: original.length,
              sha256: expected,
              namespace: null,
            }
          : null,
      });
    }
    await publish(
      sync,
      code,
      bytes,
      expected,
      guard,
      true,
      window.metadata,
      () => check(code.length, code),
    );
    row.published_sha256 = target;
    return save(row.planned_outcome);
  } catch (error) {
    if (store.journal.failure || store.journal.pending.size) throw error;
    guard();
    if (["MESH_CAPACITY", "ENOSPC", "EDQUOT"].includes(error.code)) {
      save("failed", error.code);
      throw error;
    }
    if (
      [
        "original_changed",
        "mesh changed",
        "unindexed mesh exists",
        "mesh exists",
      ].includes(error.message)
    ) {
      await quarantine(store, code);
      return save("held", "original_changed");
    }
    if (error.code === "mesh_source_changed")
      return save("held", "source_changed");
    if (phase === "source" || (phase === "build" && error.status === 422))
      return save("held", "window_unavailable");
    if (phase === "build") return save("failed", "build_failed");
    if (phase === "read")
      return save("held", error.code || "original_unavailable");
    return save(
      "failed",
      error.message === "readback failed"
        ? "readback_failed"
        : error.code || "publication_failed",
    );
  }
}

function session(p, id, check) {
  const { store, db } = p;
  const records = new SqliteCollection(db, "mesh-audit-" + p.ns + "-" + id);
  const read = window_codec(store.inventory.profile).reader({
    source_generation: store.source_identity.source_generation,
    has: (code) => store.window_index.has(code),
    read_tile: (code) => p.sync.read_tile(code),
  });
  return { p, check, records, read };
}

// Use one temporary SQLite key set for the union, including checkpoints for
// files whose inventory row and directory entry both disappeared mid-pass.
export async function correct_meshes({ id, owners, candidates = [] }) {
  if (
    typeof id !== "string" ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
    !Array.isArray(owners) ||
    !owners.length ||
    owners.some((p) => !p.migration || p.ns !== owners[0].ns)
  )
    reject("invalid migration owners or pass", 400);
  const reserved = new Map();
  const db = owners[0].db;
  let scanning = false;
  try {
    for (const p of owners) reserved.set(p, p.migration.reserve());
    db.exec(
      "CREATE TEMP TABLE audit_codes(level INTEGER,code TEXT,PRIMARY KEY(level,code)) WITHOUT ROWID",
    );
    scanning = true;
    const insert = db.prepare("INSERT OR IGNORE INTO audit_codes VALUES(?,?)");
    function include(code) {
      if (typeof code !== "string" || !/^[0-3]{2,34}$/.test(code))
        reject("invalid migration code", 400);
      insert.run(code.length, code);
    }
    const sessions = owners.map((p) => session(p, id, reserved.get(p)));
    for (const { p, records } of sessions) {
      for (const { short_code } of p.store.inventory.entries())
        include(short_code);
      for await (const code of p.store.disk_codes()) include(code);
      for (const [code] of records) include(code);
    }
    for await (const code of candidates) include(code);
    const levels = db
      .prepare(
        "SELECT level,count(*) total FROM audit_codes GROUP BY level ORDER BY level",
      )
      .all();
    const assignments = new Map();
    for (const { level } of levels) {
      const matches = sessions.filter(
        ({ p }) => p.store.levelPolicy?.permits(level) ?? true,
      );
      if (matches.length !== 1)
        reject("migration requires exactly one owner for level " + level);
      assignments.set(level, matches[0]);
    }
    const page = db.prepare(
      "SELECT code FROM audit_codes WHERE level=? AND code>? ORDER BY code LIMIT 128",
    );
    for (const summary of levels)
      Object.assign(summary, {
        corrected: 0,
        regenerated: 0,
        verified: 0,
        held: 0,
        failed: 0,
      });
    const report = () => ({
      id,
      namespace: owners[0].ns,
      levels: levels.map((row) => ({ ...row })),
    });
    for (const summary of levels) {
      const { level } = summary;
      const owner = assignments.get(level);
      let after = "";
      for (;;) {
        const rows = page.all(level, after);
        if (!rows.length) break;
        for (const { code } of rows) {
          try {
            const outcome = await owner.p.store.enqueue(() =>
              auditFile(owner, code),
            );
            summary[outcome]++;
          } catch (error) {
            if (owner.records.get(code)?.outcome === "failed") summary.failed++;
            error.report = report();
            throw error;
          }
          after = code;
        }
      }
    }
    return report();
  } finally {
    for (const p of reserved.keys()) p.migration.running = false;
    if (scanning) db.exec("DROP TABLE temp.audit_codes");
  }
}
