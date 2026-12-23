import { createHash } from "node:crypto";
import { validate_window_mesh } from "@fracto/sdk/terrain/Validation.js";
import { gunzipSync } from "node:zlib";
import { window_codec } from "@fracto/sdk/terrain/WindowCodec.js";
import { same_window } from "@fracto/sdk/terrain/Dependencies.js";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import { digest, reject } from "./Publication.js";

// Walk physical placements independently of the producer's slot layout.
// Right and the three downward directions visit each unordered pair once.
export function* contacts(code, index) {
  const width = 2 ** code.length;
  let x = 0,
    y = 0;
  for (const digit of code) {
    x = x * 2 + (digit % 2);
    y = y * 2 + Math.floor(digit / 2);
  }
  for (const row of [y, width - 1 - y]) {
    for (const [dx, dy] of [
      [1, 0],
      [0, 1],
      [1, 1],
      [-1, 1],
    ]) {
      const col = x + dx,
        next = row + dy;
      if (col < 0 || col >= width || next >= width) continue;
      const flipped = next >= width / 2;
      let a = col,
        b = flipped ? width - 1 - next : next,
        other = "";
      for (let i = 0; i < code.length; i++) {
        other = String((a % 2) + 2 * (b % 2)) + other;
        a = Math.floor(a / 2);
        b = Math.floor(b / 2);
      }
      if (index.has(other))
        yield { other, x, row, dx, dy, mirror: row !== y, flipped };
    }
  }
}

export function compare(level, code, contact, left, right, issue) {
  const { other, x, row, dx, dy, mirror, flipped } = contact;
  const diagonal = dx && dy;
  const stats = diagonal ? level.corners : level.edges;
  stats.expected++;
  if (!left || !right) {
    stats.missing++;
    return;
  }
  stats.compared++;
  let mismatch = false;
  for (let i = 0; i <= (diagonal ? 0 : 256); i++) {
    const u = dx ? (dx > 0 ? 256 : 0) : i,
      v = dy ? 256 : i;
    const a = (mirror ? 256 - v : v) * 257 + u;
    const w = v - dy * 256;
    const b = (flipped ? 256 - w : w) * 257 + u - dx * 256;
    const va = !!(left.validity[a >> 3] & (1 << (a % 8)));
    const vb = !!(right.validity[b >> 3] & (1 << (b % 8)));
    if (va !== vb || left.bits[a] !== right.bits[b]) {
      mismatch = true;
      issue({
        reason: diagonal ? "corner" : "edge",
        codes: [code, other],
        level: code.length,
        coordinate: [x * 256 + u, row * 256 + v],
        validity: [va, vb],
        bits: [left.bits[a], right.bits[b]],
      });
    }
  }
  if (mismatch) stats.mismatched++;
}

const counts = () => ({ expected: 0, compared: 0, missing: 0, mismatched: 0 });

export async function audit_acceptance(p, id, on_issue, freshLevel) {
  const { store, sync, db, ns } = p,
    index = store.window_index;
  const codes = index instanceof Set ? index : index.codes?.();
  if (!codes) reject("acceptance requires enumerable coverage");
  const fresh = store.v3 || freshLevel !== undefined;
  const expected = store.fresh?.extensions?.find((e) => e.level === freshLevel);
  const windows = expected && createHash("sha256");
  const selected = (code) =>
    freshLevel === undefined || code.length === freshLevel;
  const records = new SqliteCollection(db, "mesh-audit-" + ns + "-" + id);
  const levels = new Map(),
    issues = [];
  // Changing pass ids must not erase proof obligations for a prior rewrite.
  const prior = db
    .prepare(
      "SELECT DISTINCT collection FROM inventory_values WHERE collection GLOB ? AND collection<>?",
    )
    .all("mesh-audit-" + ns + "-*", records.name)
    .map(({ collection }) => new SqliteCollection(db, collection));
  let failures = 0;
  function issue(detail) {
    failures++;
    if (issues.length < 32) issues.push(detail);
    on_issue?.(detail);
  }
  function level(code) {
    if (!levels.has(code.length))
      levels.set(code.length, {
        level: code.length,
        indexed: 0,
        files: 0,
        records: 0,
        receipts: 0,
        checkpoints: 0,
        missing: 0,
        stale: 0,
        invalid: 0,
        edges: counts(),
        corners: counts(),
      });
    return levels.get(code.length);
  }
  function account(code, key) {
    if (!selected(code)) return;
    level(code)[key]++;
    if (!index.has(code)) issue({ code, reason: "unindexed_" + key });
  }
  for (const row of store.inventory.entries()) {
    if (!selected(row.short_code)) continue;
    account(row.short_code, "records");
    if (["stale", "invalid"].includes(row.status))
      level(row.short_code)[row.status]++;
  }
  for (const [code] of store.journal.validations) account(code, "receipts");
  for (const [code] of records) account(code, "checkpoints");
  for await (const code of store.disk_codes()) account(code, "files");

  // Only retain a small working set, even for a full-volume pass.
  const cache = new Map();
  async function load(code) {
    if (cache.has(code)) return cache.get(code);
    let value;
    try {
      const filename = await sync.filename(code);
      const bytes = await sync.read_bytes(filename);
      const { metadata, heights, validity } = await window_codec(
        store.inventory.profile,
      ).decode(gunzipSync(bytes, { maxOutputLength: 4 * 1024 * 1024 }));
      if (fresh || store.v3)
        await validate_window_mesh(bytes, code, store, {
          read_tile: sync.read_tile,
        });
      value = {
        filename,
        metadata,
        sha: digest(bytes),
        size: bytes.length,
        validity,
        bits: new Uint32Array(
          heights.buffer,
          heights.byteOffset,
          heights.length,
        ),
      };
    } catch (error) {
      value = { error: error.code || error.message };
    }
    if (cache.size >= 16) cache.delete(cache.keys().next().value);
    cache.set(code, value);
    return value;
  }
  if (fresh && (prior.length || records.size))
    reject("Correction evidence requires migration audit");
  for (const pass of prior) {
    for (const [code, row] of pass) {
      if (!index.has(code)) issue({ code, reason: "prior_unindexed" });
      else if (
        row.original_sha256 !== null &&
        row.original_sha256 !== records.get(code)?.original_sha256
      ) {
        await verifyOriginal(code, row.original_sha256, await load(code));
      }
    }
  }
  async function verifyOriginal(code, original, { filename, sha }) {
    if (original === null) return;
    try {
      if (
        !filename ||
        typeof original !== "string" ||
        !/^[a-f0-9]{64}$/.test(original)
      )
        throw Error();
      if (
        original !== sha &&
        digest(
          await sync.read_bytes(filename + ".pre-portable-" + original),
        ) !== original
      )
        throw Error();
    } catch {
      issue({ code, reason: "original" });
    }
  }
  for (const code of codes) {
    if (!selected(code)) continue;
    if (!/^[01][0-3]{1,33}$/.test(code) || !index.has(code))
      reject("invalid acceptance index");
    const stats = level(code);
    stats.indexed++;
    const file = await load(code);
    const { metadata, sha, size } = file;
    const row = store.inventory.get(code),
      cp = records.get(code);
    if (!metadata) {
      stats.missing++;
      issue({ code, reason: "unavailable", error: file.error });
    } else {
      windows?.update(code + " " + metadata.window_sha256 + "\n");
      // Agreement at the seam alone cannot detect different tone inputs.
      for (const source of [metadata, ...metadata.slots.filter(Boolean)]) {
        const key = source.short_code,
          sha = source.source_sha256;
        if (
          (!fresh &&
            (records.get(key)?.source_sha256 !== sha ||
              cp?.sources?.[key] !== sha)) ||
          (store.v3
            ? index.digest(key)
            : store.journal.sources.get(ns + "/" + key)) !== sha
        )
          issue({ code, reason: "source_identity", source: key });
      }
      try {
        store.assert_window(code, metadata);
      } catch {
        issue({ code, reason: "coverage" });
      }
      if (
        metadata.short_code !== code ||
        metadata.namespace !== ns ||
        row?.status !== "ready" ||
        row.namespace !== ns ||
        row.sha256 !== sha ||
        row.compressed_bytes !== size ||
        !same_window(row, metadata) ||
        !store.is_validated(code, sha)
      )
        issue({ code, reason: "inventory_or_receipt" });
    }
    if (
      !fresh &&
      (!metadata ||
        cp?.namespace !== ns ||
        cp.short_code !== code ||
        cp.level !== code.length ||
        !["verified", "corrected", "regenerated"].includes(cp.outcome) ||
        cp.reason ||
        cp.published_sha256 !== sha ||
        cp.target_sha256 !== sha ||
        cp.source_sha256 !== metadata.source_sha256 ||
        !same_window(cp, metadata))
    )
      issue({ code, reason: "checkpoint" });
    if (!fresh) await verifyOriginal(code, cp?.original_sha256, file);
    for (const contact of contacts(code, index)) {
      const other = await load(contact.other);
      compare(
        stats,
        code,
        contact,
        metadata && file,
        other.metadata && other,
        issue,
      );
    }
  }
  if (
    fresh &&
    !store.v3 &&
    levels.get(freshLevel)?.indexed !== store.fresh.counts[freshLevel]
  )
    issue({ reason: "coverage_count" });
  if (windows && windows.digest("hex") !== expected.windows)
    issue({ reason: "admitted_sources_changed" });
  if (!levels.size) issue({ reason: "empty_index" });
  for (const stats of levels.values()) {
    if (
      (fresh
        ? ["files", "records", "receipts"]
        : ["files", "records", "receipts", "checkpoints"]
      ).some((key) => stats[key] !== stats.indexed)
    )
      issue({ reason: "totals", level: stats.level });
  }
  const repairs = db
    .prepare("SELECT count(*) n FROM mesh_repairs WHERE ns=?")
    .get(ns).n;
  const conflicts = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mesh_outbox'",
    )
    .get()
    ? db
        .prepare(
          "SELECT count(*) n FROM mesh_outbox WHERE ns=? AND state='conflict'",
        )
        .get(ns).n
    : 0;
  const open = db
    .prepare(
      "SELECT count(*) n FROM mesh_failures WHERE ns=? AND status NOT IN ('resolved','dismissed')",
    )
    .get(ns).n;
  if (repairs || conflicts || open)
    issue({ reason: "outstanding", repairs, conflicts, open });
  if (store.v3 && store.window_index !== index)
    issue({ reason: "snapshot_changed" });
  return {
    id,
    ...(fresh && {
      scope: store.v3 ? "v3-snapshot" : "fresh-level",
      level: freshLevel,
      missing_roots: store.fresh?.missing_roots,
    }),
    namespace: ns,
    passed: !failures,
    retired: false,
    failures,
    issues,
    levels: [...levels.values()].sort((a, b) => a.level - b.level),
  };
}
