import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import {
  TERRAIN_MESH_PROFILE_V3 as profile,
  mesh_query,
} from "@fracto/sdk/terrain/Profile.js";
import { create_window_reader_v3 } from "@fracto/sdk/terrain/Window.js";
import { encode_window_mesh } from "@fracto/sdk/terrain/Cache.js";
import { window_codec } from "@fracto/sdk/terrain/WindowCodec.js";
import { mesh_relative_path } from "@fracto/sdk/terrain/Paths.js";
import { terrain_samples } from "@fracto/sdk/terrain/Geometry.js";
import { contacts, compare } from "../terrain/MeshAcceptance.js";
import {
  level_palettes,
  map_tones,
  compareSamples,
} from "./mesh_reference.mjs";
export const hash = (b) => createHash("sha256").update(b).digest("hex");
const digest = (x) => hash(JSON.stringify(x));
export function expect(label, actual, expected) {
  if (!same(actual, expected))
    throw Error(
      label +
        " expected " +
        JSON.stringify(expected)?.slice(0, 180) +
        " actual " +
        JSON.stringify(actual)?.slice(0, 180) +
        "; pause, repair the first difference and retry",
    );
}
export function checkTone(code, a, b) {
  expect(code + " tone length", a.length, b.length);
  for (let i = 0; i < a.length; i++)
    if (a[i] !== b[i]) expect(code + " tone " + i, a[i], b[i]);
}
const counts = () => ({ expected: 0, compared: 0, missing: 0, mismatched: 0 });
export function evidence(lab, level, replace = {}) {
  const all = lab.codes.filter((c) => c.length <= level),
    hosts = [];
  for (const h of lab.hosts) {
    const { inventory: inv, journal } = h.store;
    const records = (replace.records ?? identity)(inv.snapshot().records).sort(
      (a, b) => a.short_code.localeCompare(b.short_code),
    );
    expect(
      h.id + " profile",
      (replace.profile ?? identity)(inv.profile),
      profile,
    );
    expect(
      h.id + " coverage",
      records.map((r) => r.short_code),
      all,
    );
    expect(
      h.id + " receipts",
      Array.from(journal.validations, ([c]) => c).sort(),
      all,
    );
    expect(h.id + " pending", journal.pending.size, 0);
    const outbox = (replace.queue ?? identity)(
      journal.db
        .prepare(
          "SELECT peer,ns,code,sha,state,detail FROM mesh_outbox ORDER BY code",
        )
        .all(),
    );
    expect(
      h.id + " outbox",
      outbox.length,
      h === lab.hosts[0] ? all.length : 0,
    );
    for (const [i, r] of records.entries()) {
      const c = r.short_code;
      expect(h.id + " " + c + " window", r.window_sha256, lab.windows.get(c));
      expect(
        h.id + " " + c + " receipt",
        journal.matches_validation(
          c,
          (replace.receipt ?? identity)(journal.validations.get(c)),
        ),
        true,
      );
      if (h === lab.hosts[0]) {
        const o = outbox[i];
        expect(
          h.id + " " + c + " outbox",
          [
            o.peer,
            o.ns,
            o.code,
            o.sha,
            o.state,
            ["duplicate", "stored"].includes(o.detail),
          ],
          ["replica", inv.namespace, c, r.sha256, "delivered", true],
        );
      }
    }
    hosts.push({
      id: h.id,
      namespace: inv.namespace,
      epoch: inv.epoch,
      revision: inv.revision,
      manifest: digest(
        records.map((r) => [
          r.short_code,
          r.sha256,
          r.compressed_bytes,
          r.neighbor_mask,
          r.window_sha256,
        ]),
      ),
      watermark: digest(outbox),
      acknowledged: outbox.length,
    });
  }
  expect("replica manifest", hosts[1].manifest, hosts[0].manifest);
  return hosts;
}
const identity = (x) => x;
export async function verify(lab, level, replace = {}) {
  const started = performance.now(),
    hosts = evidence(lab, level, replace);
  const codes = lab.codes.filter((c) => c.length === level),
    tiles = new Map(),
    decoded = new Map();
  const report = {
    level,
    hosts,
    count: codes.length,
    codes: hash(codes.join("\n") + "\n"),
    windows: hash(
      codes.map((c) => c + " " + lab.windows.get(c) + "\n").join(""),
    ),
    tones: 0,
    edges: counts(),
    corners: counts(),
    samples: {},
    original: {
      grey: { count: 0, absolute: 0 },
      pattern: { count: 0, absolute: 0 },
    },
  };
  for (const h of lab.hosts) {
    const files = (await fs.readdir(h.root, { recursive: true }))
      .filter((f) => f.endsWith(".gz"))
      .map((f) => f.split(path.sep).join("/"))
      .sort();
    expect(
      h.id + " physical coverage",
      files,
      lab.codes
        .filter((c) => c.length <= level)
        .map((c) => mesh_relative_path(c, "shortcode"))
        .sort(),
    );
  }
  for (const c of codes) tiles.set(c, terrain_samples(await lab.read(c)));
  const palette = level_palettes(tiles, level);
  const read = create_window_reader_v3(lab.options);
  for (const c of codes) {
    const w = await read(c);
    const expected = map_tones(tiles.get(c), palette(c)).blended;
    const canonical = encode_window_mesh(w).compressed;
    for (const [i, h] of lab.hosts.entries()) {
      const inv = h.store.inventory,
        r = inv.get(c),
        label = h.id + " " + c;
      const res = await fetch(
        h.url +
          "/internal/" +
          c +
          mesh_query({
            profile,
            namespace: inv.namespace,
            inventory_epoch: inv.epoch,
            inventory_revision: inv.revision,
          }),
        { redirect: "error", signal: AbortSignal.timeout(15000) },
      );
      expect(label + " HTTP", res.status, 200);
      const bytes = (replace.bytes ?? identity)(
        Buffer.from(await res.arrayBuffer()),
      );
      const mesh = await window_codec(profile).inflate(bytes);
      checkTone(label, mesh.tones, expected);
      expect(label + " canonical", hash(bytes), hash(canonical));
      expect(
        label + " file",
        [
          r.sha256,
          r.compressed_bytes,
          r.neighbor_mask,
          r.namespace,
          r.status,
          mesh.metadata.window_sha256,
        ],
        [
          hash(bytes),
          bytes.length,
          w.metadata.neighbor_mask,
          w.metadata.namespace,
          "ready",
          w.metadata.window_sha256,
        ],
      );
      if (!i)
        decoded.set(c, {
          ...mesh,
          bits: new Uint32Array(
            mesh.heights.buffer,
            mesh.heights.byteOffset,
            mesh.heights.length,
          ),
        });
      const out = path.join(h.exportDir, hash(bytes));
      await fs.writeFile(out, bytes);
    }
    report.tones += expected.length;
  }
  for (const c of codes)
    for (const contact of contacts(c, decoded)) {
      const a = decoded.get(c),
        b = decoded.get(contact.other);
      compare(report, c, contact, a, b, (detail) => {
        throw Error("owner geometry " + JSON.stringify(detail));
      });
      compareSamples(report, contact, a, b);
    }
  expect("stable evidence", evidence(lab, level), hosts);
  report.ms = Math.round(performance.now() - started);
  return report;
}

export async function confirm(lab, level) {
  const report = lab.state.reports.at(-1);
  expect("accepted evidence level", report.level, level);
  expect("inventory evidence", evidence(lab, level), report.hosts);
  for (const h of lab.hosts) {
    const files = (await fs.readdir(h.root, { recursive: true }))
      .filter((f) => f.endsWith(".gz"))
      .map((f) => f.split(path.sep).join("/"))
      .sort();
    const admitted = lab.codes.filter((c) => c.length <= level);
    expect(
      h.id + " files",
      files,
      admitted.map((c) => mesh_relative_path(c, "shortcode")).sort(),
    );
    for (const c of admitted) {
      const bytes = await h.sync.read_bytes(await h.sync.filename(c));
      expect(
        h.id + " " + c + " disk SHA",
        hash(bytes),
        h.store.inventory.get(c).sha256,
      );
    }
  }
}
