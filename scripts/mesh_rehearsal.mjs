// Local rehearsal only. Never accepts a target address, checkout, store or listener.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { MeshInventoryStore } from "@fracto/sdk/terrain/InventoryStore.js";
import {
  TERRAIN_MESH_PROFILE_V3 as profile,
  TERRAIN_MESH_PROFILE_V2 as v2,
} from "@fracto/sdk/terrain/Profile.js";
import { window_codec } from "@fracto/sdk/terrain/WindowCodec.js";
import {
  create_window_reader_v3,
  create_window_reader,
  tone_layout_v3,
} from "@fracto/sdk/terrain/Window.js";
import { encode_window_mesh } from "@fracto/sdk/terrain/Cache.js";
import { MeshFileSync } from "../terrain/Sync.js";
import { create_mesh_handler } from "../terrain/Access.js";
import { MeshReplication } from "../terrain/Replication.js";
import {
  hash,
  verify,
  evidence,
  confirm,
  expect,
  checkTone,
} from "./mesh_verify.mjs";
export { hash, verify, checkTone };
const json = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const digest = (x) => hash(JSON.stringify(x));
async function save(file, x) {
  const tmp = file + ".new";
  await fs.writeFile(tmp, JSON.stringify(x, null, 2));
  await fs.rename(tmp, file);
}
const phases = [
  "prepare",
  "activateReplica",
  "activateOwner",
  "admitReplica",
  "admitOwner",
  "grant",
  "build",
  "audit",
  "publishReplica",
  "publishOwner",
  "paused",
  "rollback",
  "restoreReplica",
  "restoreOwner",
  "restored",
];
export function transition(s, phase, level) {
  if (!Number.isInteger(level) || level < 3 || level > s.ceiling || level > 5)
    throw Error("level ceiling");
  if (phase === s.phase && level === s.level) return s;
  if (phase === "rollback" && level === s.level && s.active)
    return { ...s, phase };
  if (
    !(phases[phases.indexOf(s.phase) + 1] === phase && level === s.level) &&
    !(
      s.phase === "paused" &&
      phase === "admitReplica" &&
      level === s.level + 1 &&
      s.accepted === s.level
    )
  )
    throw Error("invalid transition");
  return { ...s, phase, level };
}
async function open(lab, h) {
  const store = await new MeshInventoryStore({
    root: h.root,
    backend: "sqlite",
    layout: "shortcode",
    source_identity: {
      source_generation: lab.generation,
      terrain_profile: profile,
    },
    window_index: lab.index,
  }).initialize();
  const sync = new MeshFileSync({
    inventory_store: store,
    read_tile: lab.read,
  });
  const relay = new MeshReplication(
    sync,
    h.id === "owner" ? ["replica"] : [],
    null,
    Date.now,
  );
  Object.assign(h, {
    store,
    sync,
    relay,
    handler: create_mesh_handler({
      inventory_store: store,
      root: h.root,
      layout: "shortcode",
    }),
  });
}
async function listen(lab, h) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1"),
        m = /^\/(internal|public)\/([01][0-3]{2,4})$/.exec(url.pathname);
      if (req.method !== "GET" || !m) {
        res.writeHead(404);
        return res.end();
      }
      const [, kind, c] = m;
      if (kind === "public") {
        if (lab.state.held) {
          res.writeHead(503);
          return res.end();
        }
        if (lab.state.phase === "restored" || lab.state.phase === "prepare") {
          const r = lab.records.find((r) => r.short_code === c);
          if (!r) {
            res.writeHead(404);
            return res.end();
          }
          return res.end(await fs.readFile(path.join(lab.input, r.sha256)));
        }
        if (c.length > lab.state.accepted) {
          res.writeHead(404);
          return res.end();
        }
      }
      if (!h.handler) {
        res.writeHead(503);
        return res.end();
      }
      res.status = (n) => {
        res.statusCode = n;
        return res;
      };
      res.json = (x) => res.end(JSON.stringify(x));
      res.send = (x) => res.end(x);
      await h.handler(
        {
          params: { short_code: c },
          query: Object.fromEntries(url.searchParams),
        },
        res,
      );
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  h.server = server;
  h.url = "http://127.0.0.1:" + server.address().port;
}
async function setup(input, root, ceiling) {
  const snapshot = await json(path.join(input, "snapshot.json")),
    records = await json(path.join(input, "records.json"));
  expect("manifest", digest(records), snapshot.manifest);
  if (snapshot.pair.length === 2) {
    expect("both v2 manifests", snapshot.pair[1].fresh, snapshot.pair[0].fresh);
    expect(
      "v2 assignments",
      snapshot.pair.map((p) => p.assigned),
      [[3, 4, 5], []],
    );
    expect(
      "root gaps",
      Array.from({ length: 32 }, (_, n) =>
        n.toString(4).padStart(3, "0"),
      ).filter((c) => !records.some((r) => r.short_code === c)),
      snapshot.pair[0].fresh.missing_roots,
    );
  }
  const generation = snapshot.pair[0].fresh.source;
  const index = new Map(records.map((r) => [r.short_code, r.source])),
    codes = [...index.keys()].sort();
  expect("unique coverage", index.size, records.length);
  for (const r of records)
    if (
      !/^[01][0-3]{2,4}$/.test(r.short_code) ||
      !/^[a-f0-9]{64}$/.test(r.sha256) ||
      r.short_code.length > ceiling
    )
      throw Error("Invalid input");
  const read = async (c) => {
    const x = await fs.readFile(path.join(input, c + ".json"), "utf8");
    expect(c + " source", hash(x), index.get(c));
    return JSON.parse(x);
  };
  const options = {
    source_generation: generation,
    has: (c) => index.has(c),
    expected_digest: (c) => index.get(c),
    read_tile: read,
  };
  const hosts = ["owner", "replica"].map((id) => ({
    id,
    root: path.join(root, id, "meshes-v3"),
    exportDir: path.join(root, id, "served"),
  }));
  const file = path.join(root, "journal.json");
  const lab = {
    root,
    input,
    snapshot,
    records,
    file,
    generation,
    index,
    codes,
    read,
    options,
    hosts,
    windows: new Map(),
  };
  lab.state = {
    run: randomUUID(),
    release: snapshot.release ?? snapshot.pair[0].fresh.release,
    baseline: snapshot,
    profile,
    generation,
    phase: "prepare",
    level: 3,
    ceiling,
    stopAfter: ceiling,
    paused: false,
    owner: "owner",
    job: null,
    grants: [],
    accepted: 0,
    held: false,
    history: [],
    reports: [],
  };
  lab.close = async () => {
    for (const h of hosts) {
      h.server?.close();
      h.server?.closeAllConnections();
      await h.store?.close();
      h.store = null;
    }
  };
  try {
    for (const h of hosts) {
      await fs.mkdir(h.exportDir, { recursive: true });
      await listen(lab, h);
    }
    await save(file, lab.state);
    return lab;
  } catch (e) {
    await lab.close();
    throw e;
  }
}
async function baseline(lab) {
  for (const r of lab.records) {
    const b = await fs.readFile(path.join(lab.input, r.sha256));
    expect(r.short_code + " rollback", hash(b), r.sha256);
    const { metadata: m } = await window_codec(v2).inflate(b);
    expect(
      r.short_code + " v2",
      [m.source_sha256, m.namespace, m.short_code],
      [r.source, r.namespace, r.short_code],
    );
  }
  for (const h of lab.hosts)
    for (const n of new Set(lab.codes.map((c) => c.length))) {
      const r = lab.records.find((x) => x.short_code.length === n);
      expect(
        h.id + " rollback read",
        hash(
          Buffer.from(
            await (
              await fetch(h.url + "/public/" + r.short_code)
            ).arrayBuffer(),
          ),
        ),
        r.sha256,
      );
    }
}
async function flush(lab) {
  const [a, b] = lab.hosts,
    peer = "replica";
  for (;;) {
    const batch = a.relay.claim({ peer });
    if (!batch.records.length) return;
    for (const r of batch.records) {
      if (
        !lab.index.has(r.short_code) ||
        r.short_code.length !== lab.state.level ||
        r.short_code.length > lab.state.stopAfter
      )
        throw Error("outbox exceeds grant");
    }
    const { files } = await a.relay.read({ ...batch, peer });
    const { results } = await b.relay.receive(
      { identity: batch.identity, files },
      true,
    );
    for (const r of results)
      expect(
        "replica " + r.code + " status",
        ["stored", "duplicate"].includes(r.status),
        true,
      );
    expect(
      "ack",
      a.relay.queue.finish({ peer, lease: batch.lease, results }).count,
      results.length,
    );
  }
}
async function produce(lab, partial) {
  const s = lab.state,
    [a, b] = lab.hosts;
  expect("grant", s.grants, [s.level]);
  expect("admission", s.admitted, [s.level, s.level]);
  expect("job", s.job, s.run + "-" + s.level);
  const read = create_window_reader_v3({ ...lab.options, shared: true });
  let count = 0;
  for (const code of lab.codes.filter((c) => c.length === s.level)) {
    const w = await read(code);
    const { window_sha256, neighbor_mask } = w.metadata;
    lab.windows.set(code, window_sha256);
    if (a.store.is_validated(code)) continue;
    const { compressed } = encode_window_mesh(w);
    await a.sync.write(code, {
      expected: null,
      data: compressed.toString("base64"),
      record: {
        short_code: code,
        bytes: compressed.length,
        sha256: hash(compressed),
        status: "ready",
        window_sha256,
        neighbor_mask,
      },
    });
    count++;
    if (partial) return;
    if (count % 4 === 0) await flush(lab);
  }
  await flush(lab);
  expect(
    "replica coverage",
    b.store.inventory.summary().ready,
    lab.codes.filter((c) => c.length <= s.level).length,
  );
}

async function step(lab, phase, level, restart) {
  const start = Date.now(),
    [a, b] = lab.hosts;
  const s = (lab.state = transition(lab.state, phase, level));
  const file = lab.file;
  if (phase === "prepare") {
    await baseline(lab);
    const st = await fs.statfs(lab.root);
    if (st.bavail * st.bsize < 1073741824 + lab.codes.length * 5000000)
      throw Error("Insufficient reserve");
    for (const h of lab.hosts) {
      await fs.mkdir(h.root);
      await open(lab, h);
    }
    s.namespace = a.store.inventory.namespace;
    expect("pair namespace", b.store.inventory.namespace, s.namespace);
    if (s.namespace === lab.records[0].namespace) throw Error("v2 collision");
    s.active = [2, 2];
    s.admitted = [0, 0];
    s.published = [0, 0];
  }
  if (phase === "activateReplica") {
    s.held = true;
    s.active[1] = 3;
  }
  if (phase === "activateOwner") {
    expect(
      "v3 pair",
      lab.hosts.map((h) => [
        h.store.inventory.profile,
        h.store.inventory.namespace,
      ]),
      lab.hosts.map(() => [profile, s.namespace]),
    );
    s.active[0] = 3;
    s.held = false;
  }
  if (phase === "admitReplica" || phase === "admitOwner") {
    if (level > 3)
      expect(
        "prior evidence",
        evidence(lab, level - 1),
        s.reports.at(-1).hosts,
      );
    expect("pair", s.active, [3, 3]);
    expect("watermark", s.accepted, level === 3 ? 0 : level - 1);
    for (const c of lab.codes.filter((c) => c.length <= level))
      await lab.read(c);
    s.admitted[phase === "admitReplica" ? 1 : 0] = level;
  }
  if (phase === "grant") {
    expect("paired admission", s.admitted, [level, level]);
    expect("idle", s.grants, []);
    s.grants = [level];
    s.job = s.run + "-" + level;
  }
  if (phase === "build") {
    if (restart) {
      await produce(lab, true);
      await save(file, { ...s, phase: "grant", paused: true });
      await reopen(lab);
      expect("paused recovery", lab.state.paused, true);
      expect("partial job", lab.state.job, s.job);
      await save(file, { ...s, phase: "grant", paused: false });
      lab.state = s;
    }
    await produce(lab, false);
    s.windows = Object.fromEntries(lab.windows);
  }
  if (phase === "audit") {
    s.reports.push(await verify(lab, level));
    s.grants = [];
    s.job = null;
  }
  if (phase.startsWith("publish")) {
    for (const c of lab.codes.filter((c) => c.length <= level))
      await lab.read(c);
    await confirm(lab, level);
    s.published[phase === "publishReplica" ? 1 : 0] = level;
    s.accepted = Math.min(...s.published);
  }
  if (phase === "publishReplica") {
    for (const h of lab.hosts)
      expect(
        "premature publication",
        (
          await fetch(
            h.url + "/public/" + lab.codes.find((c) => c.length === level),
          )
        ).status,
        404,
      );
  }
  if (phase === "paused") {
    for (const h of lab.hosts) {
      const records = h.store.inventory
        .snapshot()
        .records.map(({ short_code, namespace, sha256 }) => ({
          short_code,
          namespace,
          sha256,
        }));
      await save(path.join(h.exportDir, "records.json"), records);
      for (const l of new Set(lab.codes.map((c) => c.length))) {
        const c = lab.codes.find((c) => c.length === l);
        const res = await fetch(h.url + "/public/" + c);
        expect(h.id + " public " + c, res.status, l <= level ? 200 : 404);
        if (res.ok)
          await window_codec(profile).inflate(
            Buffer.from(await res.arrayBuffer()),
          );
      }
    }
  }
  if (phase === "rollback") {
    s.held = true;
    s.grants = [];
    s.job = null;
    s.retainedOutbox = a.store.journal.db
      .prepare("SELECT state,count(*) n FROM mesh_outbox GROUP BY state")
      .all()
      .map((r) => ({ ...r }));
  }
  if (phase === "restoreReplica") s.active[1] = 2;
  if (phase === "restoreOwner") s.active[0] = 2;
  if (phase === "restored") {
    expect("rollback profiles", s.active, [2, 2]);
    s.held = false;
    await baseline(lab);
    s.paused = true;
  }
  if (s.held)
    for (const h of lab.hosts)
      expect(
        "read fence",
        (await fetch(h.url + "/public/" + lab.codes[0])).status,
        503,
      );
  s.history.push({
    phase,
    level,
    active: [...s.active],
    admitted: [...s.admitted],
    grants: [...s.grants],
    job: s.job,
    published: [...s.published],
    accepted: s.accepted,
    held: s.held,
    ms: Date.now() - start,
  });
  await save(file, s);
  if (restart) {
    await reopen(lab);
    expect("idempotent request", transition(lab.state, phase, level), s);
  }
}
async function reopen(lab) {
  lab.state = await json(lab.file);
  lab.windows = new Map(Object.entries(lab.state.windows ?? {}));
  for (const h of lab.hosts) {
    await h.store.close();
    await open(lab, h);
  }
}
// Only the in-process rehearsal driver can issue commands. The two ports serve GETs.
export async function request(lab, { run, phase, level }, restart = false) {
  const s = lab.state;
  expect("run identity", run, s.run);
  if (phase === "status") return structuredClone(s);
  if (lab.busy) throw Error("busy");
  if (s.phase === "restored" && phase !== "restored")
    throw Error("closed rehearsal");
  if (["pause", "resume", "stopAfter"].includes(phase)) {
    if (phase === "stopAfter") {
      if (!Number.isInteger(level) || level < s.level || level > s.ceiling)
        throw Error("level ceiling");
      s.stopAfter = level;
    } else s.paused = phase === "pause";
    lab.busy = true;
    try {
      await save(lab.file, s);
    } finally {
      lab.busy = false;
    }
    return structuredClone(s);
  }
  if (s.phase === phase && s.level === level && s.history.length)
    return structuredClone(s);
  if ((s.paused && phase !== "rollback") || level > s.stopAfter)
    throw Error("paused at ceiling");
  const before = structuredClone(s);
  try {
    lab.busy = true;
    if (phase === "rollback") s.paused = false;
    if (phase !== "rollback") {
      expect("profile", s.profile, profile);
      expect("owner", s.owner, "owner");
      expect("source generation", s.generation, lab.generation);
      expect(
        "snapshot",
        await json(path.join(lab.input, "snapshot.json")),
        s.baseline,
      );
      expect(
        "manifest",
        digest(await json(path.join(lab.input, "records.json"))),
        s.baseline.manifest,
      );
    }
    await step(lab, phase, level, restart);
  } catch (e) {
    lab.state = {
      ...before,
      paused: true,
      error: { phase, level, message: e.message },
    };
    await save(lab.file, lab.state);
    throw e;
  } finally {
    lab.busy = false;
  }
  return structuredClone(lab.state);
}
export async function exercise(lab, restart = false, rollback = false) {
  const run = async (phase, n) => {
    try {
      await request(lab, { run: lab.state.run, phase, level: n }, restart);
      if (restart) await request(lab, { run: lab.state.run, phase, level: n });
    } catch (e) {
      e.message = phase + " level " + n + " " + e.message;
      throw e;
    }
  };
  for (const phase of phases.slice(0, 3)) await run(phase, 3);
  for (let n = 3; n <= lab.state.stopAfter; n++) {
    for (const phase of phases.slice(3, 11)) await run(phase, n);
    console.log("accepted", n, lab.state.reports.at(-1).count);
  }
  if (rollback)
    for (const phase of phases.slice(11)) await run(phase, lab.state.level);
}
export const recover = (lab) => exercise(lab, true, true);
export async function synthetic(t, dense) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-g5-")),
    input = path.join(root, "baseline");
  await fs.mkdir(input);
  let lab;
  t.after(async () => {
    await lab?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const codes = ["000", "030", "022"];
  if (dense)
    codes.push(
      "0030",
      ...tone_layout_v3("0030").slots.map((s) => s.short_code),
    );
  const raw = Array.from({ length: 256 }, (_, x) =>
    Array.from({ length: 256 }, (_, y) => [(x % 3) - 1, 5 + (y % 4)]),
  );
  const read = create_window_reader({
    source_generation: "fixture",
    has: (c) => codes.includes(c),
    read_tile: () => raw,
  });
  const records = [];
  for (const short_code of codes) {
    const w = await read(short_code),
      { compressed } = encode_window_mesh(w),
      sha256 = hash(compressed);
    await fs.writeFile(path.join(input, sha256), compressed);
    await fs.writeFile(
      path.join(input, short_code + ".json"),
      JSON.stringify(raw),
    );
    records.push({
      short_code,
      sha256,
      namespace: w.metadata.namespace,
      source: w.metadata.source_sha256,
    });
  }
  await save(path.join(input, "records.json"), records);
  await save(path.join(input, "snapshot.json"), {
    pair: [{ fresh: { source: "fixture", release: "fixture" } }],
    manifest: digest(records),
  });
  lab = await setup(input, root, dense ? 4 : 3);
  return lab;
}
if (process.argv[1] === import.meta.filename) {
  const root = await fs.mkdtemp(path.resolve("tmp", "g5-run-"));
  console.log(root);
  const lab = await setup(path.resolve(process.argv[2]), root, 5);
  try {
    expect(
      "reference counts",
      [3, 4, 5].map((n) => lab.codes.filter((c) => c.length === n).length),
      [20, 64, 206],
    );
    await recover(lab);
    console.log("restored v2", lab.state.run);
  } finally {
    await lab.close();
  }
}
