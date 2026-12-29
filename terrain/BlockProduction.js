import { tone_layout_v3 } from "@fracto/sdk/terrain/Window.js";
import { randomUUID } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import {
  BULK_BUILD, BULK_CENTRES, BULK_SOURCES,
  frame,
  unframe,
  dictionary,
  GROUP,
  PAGE,
} from "@fracto/sdk/terrain/BlockFrames.js";
import { digest, reject } from "./Publication.js";
import { BlockPublisher } from "./BlockPublisher.js";

const zip = promisify(gzip);
const packed = new WeakMap();
async function source(sample) {
  if (!packed.has(sample)) packed.set(sample, zip(sample.json, { level: 1 }));
  return packed.get(sample);
}
// Preserve the reservation order and prepare each physical dependency once.
export function planStrip(rows, index, estimate = 0) {
  const sources = new Set();
  let count = 0;
  for (const {code} of rows) {
    const next = new Set([code]);
    for (const slot of tone_layout_v3(code).slots)
      if (slot && index.has(slot.short_code)) next.add(slot.short_code);
    for (const c of sources) next.delete(c);
    const size = sources.size + next.size;
    if (count && (size > BULK_SOURCES || size * estimate > PAGE)) break;
    for (const c of next) sources.add(c);
    if (++count === BULK_CENTRES) break;
  }
  return {count, sources};
}
const keyOK = (v) => typeof v === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(v);
const active = (b) => !b.closed;
function origin(code) {
  let x = 0,
    y = 0;
  for (const digit of code) {
    x = x * 2 + (digit % 2);
    y = y * 2 + Math.floor(digit / 2);
  }
  return [x - (x % 25), y - (y % 25)];
}

// Reservations use the existing leased state, with no attempt or token until
// the browser requests a strip. Startup already returns such rows to pending.
export class BlockProduction {
  blocks = new Map();
  publisher = new BlockPublisher();
  preparing = 0;
  constructor(p) {
    this.p = p;
  }
  get enabled() {
    return !!(
      this.p.dynamicBrowsers &&
      !this.p.browserPrefix &&
      process.env.FRACTO_MESH_BLOCKS !== "0"
    );
  }
  status() {
    const blocks = [...this.blocks.values()].filter(active);
    return {
      version: this.enabled ? 1 : 0,
      active: blocks.length,
      reserved: blocks.reduce((n, b) => n + b.todo.length, 0),
      ...this.publisher.status(),
    };
  }
  get(id, user, generation, closed = false) {
    const b = this.blocks.get(id);
    if (
      !b ||
      b.user !== user ||
      b.generation !== generation ||
      (!closed && b.closed)
    )
      reject("inactive block");
    if (!b.closed) {
      if (
        this.p.active !== b.j ||
        b.j.cancelling ||
        this.p.now() >= b.until ||
        b.revision !== this.p.store.levelPolicy?.state.revision
      ) {
        this.release(b);
        reject("expired block");
      }
      this.p.store.levelPolicy?.require(b.j.level);
      b.until = this.p.now() + this.p.leaseMs;
      for (const l of b.leases.values()) if (!l.accepted) l.until = b.until;
    }
    return b;
  }
  relinquish(b, n) {
    const rows = b.todo.splice(-n, n);
    if (rows.length) {
      this.p.run(
        "UPDATE production_tiles SET state='pending' WHERE job=? AND state='leased' AND token IS NULL AND idx IN (" +
          rows.map(() => "?").join(",") +
          ")",
        b.j.id,
        ...rows.map((r) => r.idx),
      );
      for (const r of rows) b.removed.add(r.code);
    }
    return rows;
  }
  share(j, amount = 1) {
    const b = [...this.blocks.values()]
      .filter((b) => !b.closed && b.j === j && b.todo.length)
      .sort((a, b) => b.todo.length - a.todo.length)[0];
    if (!b) return [];
    return this.relinquish(b, Math.min(amount, Math.ceil(b.todo.length / 2)));
  }
  // Sources of a strip nobody has read before. The browser takes the first
  // look: it unpacks and checks them and answers with their digests, which are
  // recorded here. One it could not read, or that has no stored file, is read
  // on the server, which records the gap.
  async learn(b, sources, digests) {
    const { stored } = this.p,
      { window_index } = this.p.store;
    for (const entry of digests) {
      if (!Array.isArray(entry) || !b.asked?.has(entry[0]))
        reject("unexpected source digest", 400);
      const [code, sha] = entry;
      if (sha === null) stored.doubt([code]);
      else if (!/^[a-f0-9]{64}$/.test(sha)) reject("invalid source digest", 400);
    }
    await Promise.all(
      digests.map(async ([code, sha]) => {
        if (!sha || window_index.digest(code)) return;
        await window_index.bulk(code, sha);
        b.metrics.count("learned_sources");
      }),
    );
    const unseen = [...sources].filter(
      (code) =>
        window_index.has(code) &&
        !window_index.digest(code) &&
        stored.trusts(code),
    );
    const files = await b.metrics.time("bulk_prefetch_ms", () =>
      Promise.all(unseen.map((code) => stored.load(code))),
    );
    b.asked ??= new Set();
    const answer = new Map();
    let size = 0;
    for (const [i, data] of files.entries()) {
      if (!data || data.length > PAGE) continue;
      if (size + data.length > PAGE) break;
      size += data.length;
      answer.set(unseen[i], data);
      b.asked.add(unseen[i]);
      b.seen.add(unseen[i]);
    }
    if (!answer.size) return null;
    b.estimate = size / answer.size;
    b.metrics.count("block_sources", 0, answer.size);
    b.metrics.count("block_source_bytes", 0, size);
    return answer;
  }
  // The identity of a centre when every source of its window is pinned and in
  // the current strip, so that a missing or doubtful one takes the full path.
  async describe(b, code) {
    const { window_index } = this.p.store;
    if (!this.p.stored || !b.strip) return null;
    return this.p
      .windowReader()
      .describe(code, (c) => b.strip.has(c) && window_index.digest(c));
  }
  // What the browser gets for one source: the stored file if it is pinned and
  // not in doubt, otherwise the checked numbers packed again.
  async payload(b, code, sha, samples) {
    const p = this.p;
    if (
      b.bulk &&
      p.stored?.trusts(code) &&
      p.store.window_index.digest(code) === sha
    ) {
      const data = await p.stored.load(code);
      if (data && data.length <= PAGE) {
        b.metrics.count("stored_sources");
        return data;
      }
    }
    const sample = samples?.get(code) ?? (await p.windowReader().sample(code));
    if (sample.source_sha256 !== sha) reject("source changed");
    if (b.bulk) b.metrics.count("repacked_sources");
    return source(sample);
  }
  release(b) {
    if (b.closed) return;
    b.closed = true;
    // The browser left these unfinished, perhaps because a source did not match.
    if (b.bulk && this.p.stored)
      for (const l of b.leases.values())
        if (!l.accepted && l.metadata.slots)
          this.p.stored.doubt(
            [l.metadata, ...l.metadata.slots]
              .filter(Boolean)
              .map((s) => s.short_code),
          );
    this.relinquish(b, b.todo.length);
    for (const l of b.leases.values())
      if (!l.accepted && this.p.leases.has(l.token)) {
        this.p.leases.delete(l.token);
        l.telemetry.end("canceled");
        this.p.run(
          "UPDATE production_tiles SET state='pending',attempts=MAX(0,attempts-?) WHERE job=? AND idx=? AND state='leased' AND token IS NULL",
          b.bulk ? 0 : 1,
          b.j.id,
          l.row.idx,
        );
      }
    b.leases.clear();
    b.page = null;
    b.previous = null;
    b.older = null;
    b.strip = null;
    b.asked = null;
    b.seen.clear();
    b.until = this.p.now() + 2 * this.p.leaseMs;
    this.p.browserClaims.wake(true);
  }
  sweep(all = false) {
    for (const [id, b] of this.blocks) {
      if (
        !b.closed &&
        (all ||
          b.j !== this.p.active ||
          b.until <= this.p.now() ||
          b.revision !== this.p.store.levelPolicy?.state.revision)
      )
        this.release(b);
      if (b.closed && !b.pending && b.until <= this.p.now())
        this.blocks.delete(id);
    }
  }
  async claim(user, { request_id, strict = false, build = "v1" } = {}) {
    if (!keyOK(build) || !keyOK(request_id) || typeof strict !== "boolean")
      reject("invalid block request", 400);
    const p = this.p;
    this.sweep();
    if (!this.enabled) return { legacy: true };
    if (p.store.closing || p.store.journal.failure) return null;
    if (!p.active && !p.targets.config.paused) await p.targets.discover();
    const j = p.active;
    if (!j) return null;
    if (j.plan.repair || j.plan.failure_retry || !j.plan.blocks?.length)
      return { legacy: true };
    for (const b of this.blocks.values())
      if (b.user === user) {
        if (b.request === request_id) {
          this.get(b.id, user, b.generation);
          return b.offer;
        }
        if (!b.closed) return null;
      }
    if (
      j.cancelling ||
      j.paused ||
      p.targets.config.paused ||
      !this.publisher.credits()
    )
      return null;
    p.store.levelPolicy?.require(j.level);
    const started = performance.now();
    const pending = p.db.prepare(
      "SELECT idx,code FROM production_tiles WHERE job=? AND state='pending' AND attempts<2 AND idx BETWEEN ? AND ? ORDER BY idx LIMIT 625",
    );
    let rows = [];
    for (const [first, last] of j.plan.blocks) {
      rows = pending.all(j.id, first, last);
      if (rows.length) break;
    }
    if (!rows.length) rows = this.share(j, 312);
    if (!rows.length) return null;
    const id = randomUUID(),
      generation = j.id,
      metrics = p.metrics.stream(j.level, "browser");
    p.run(
      "UPDATE production_tiles SET state='leased' WHERE job=? AND state='pending' AND idx IN (" +
        rows.map(() => "?").join(",") +
        ")",
      j.id,
      ...rows.map((r) => r.idx),
    );
    const codes = rows.map((r) => r.code);
    const [x, y] = origin(codes[0]);
    const mask = Array(625).fill(0);
    for (const code of codes) {
      let col = 0,
        row = 0;
      for (const d of code) {
        col = col * 2 + (d % 2);
        row = row * 2 + Math.floor(d / 2);
      }
      mask[(row - y) * 25 + col - x] = 1;
    }
    const bulk = build === BULK_BUILD && user.startsWith("lab:") &&
      !strict && process.env.FRACTO_MESH_BLOCK_STRICT !== "1" &&
      !this.publisher.strict.has(user);
    const offer = {
      ...(bulk && {bulk: true}),
      id,
      generation,
      codes,
      mask: mask.join(""),
      origin: [x, y],
      level: j.level,
      namespace: p.ns,
      source_generation: p.store.source_identity.source_generation,
      profile: p.store.inventory.profile,
      scope: j.plan.region.scope,
      lease_ms: p.leaseMs,
    };
    this.blocks.set(id, {
      id,
      user,
      generation,
      j,
      offer,
      bulk,
      build,
      request: request_id,
      revision: p.store.levelPolicy?.state.revision,
      strict: strict || user.startsWith("user:"),
      metrics,
      until: p.now() + p.leaseMs,
      todo: rows,
      removed: new Set(),
      leases: new Map(),
      pending: 0,
      receipts: new Map(),
      events: [],
      cursor: 0,
      seen: new Set(),
    });
    metrics.count("block_claims");
    metrics.record("block_claim_ms", performance.now() - started);
    return offer;
  }
  async sources(user, body) {
    const { id, generation, cursor, cache = [], offset = 0, digests } = body;
    const b = this.get(id, user, generation),
      p = this.p;
    if (
      !Number.isInteger(cursor) ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Array.isArray(cache) ||
      cache.length > (b.bulk ? BULK_SOURCES : 64) ||
      cache.some((h) => !Array.isArray(h) || h.length !== 2) ||
      (digests !== undefined &&
        (!Array.isArray(digests) || digests.length > BULK_SOURCES))
    )
      reject("invalid source request", 400);
    if (p.targets.config.paused || b.j.paused) reject("paused", 409);
    if (b.reading || this.preparing >= 4) reject("source busy", 429);
    if (
      cursor !== b.cursor &&
      cursor !== b.page?.cursor &&
      cursor !== b.previous?.cursor && cursor !== b.older?.cursor
    )
      reject("stale source cursor");
    if (
      cursor !== b.page?.cursor &&
      [...b.leases.values()].filter((l) => !l.accepted).length >= (b.bulk ? 96 : 48)
    )
      reject("flush results", 429);
    b.reading = true;
    this.preparing++;
    try {
      return await b.metrics.time("block_source_ms", async () => {
        let tilesForPage;
        if (cursor === b.cursor) {
          if (p.store.fresh) {
            try {
              await p.sync.capacity(p.store.root, 1250000);
            } catch (error) {
              if (["ENOSPC", "MESH_CAPACITY"].includes(error.code))
                p.capacityStop();
              throw error;
            }
            this.get(id, user, generation);
          }
          let centres = 6;
          if (b.bulk) {
            const strip = planStrip(b.todo, p.store.window_index, b.estimate);
            centres = strip.count;
            if (digests && p.stored && p.store.window_index.bulk) {
              const files = await this.learn(b, strip.sources, digests);
              this.get(id, user, generation);
              if (files)
                return frame(
                  { id, cursor, learn: true, sources: [...files.keys()] },
                  [...files.values()],
                );
            }
            const reader = p.windowReader();
            // Claim handles missing sources in order and logs the first gap.
            b.metrics.count("bulk_dependencies", 0, strip.sources.size);
            const held = new Map(cache), {window_index} = p.store;
            b.strip = new Set();
            const loaded = await b.metrics.time("bulk_prefetch_ms", () =>
              Promise.allSettled([...strip.sources].map(async code => {
                const sha = window_index.digest?.(code);
                const ready = sha && p.stored?.trusts(code) &&
                  (held.get(code) === sha || (await p.stored.load(code)));
                if (!ready) await reader.sample(code);
                b.strip?.add(code);
              })));
            for (const item of loaded)
              if (item.status === "rejected" && ["ENOSPC", "EIO", "EROFS"].includes(item.reason?.code))
                throw item.reason;
            this.get(id, user, generation);
            b.older = b.previous;
          }
          b.previous = b.page;
          const descriptors = [],
            tiles = (tilesForPage = new Map());
          b.page = null;
          for (let n = 0; n < centres && b.todo.length && !b.gap; n++) {
            const reserved = b.todo.shift();
            const row = p.db
              .prepare("SELECT * FROM production_tiles WHERE job=? AND idx=?")
              .get(b.j.id, reserved.idx);
            if (!row || row.state !== "leased") continue;
            let task;
            try {
              task = await p.claim(user, false, true, true, { row, block: b });
            } finally {
              if (!task && !b.closed && p.active === b.j)
                p.run(
                  "UPDATE production_tiles SET state='pending' WHERE job=? AND idx=? AND state='leased' AND token IS NULL",
                  b.j.id,
                  reserved.idx,
                );
            }
            if (task?.token && b.closed) {
              const l = p.leases.get(task.token);
              if (l) p.retry(l);
              reject("block released");
            }
            this.get(id, user, generation);
            if (task?.source_failure) {
              b.gap = task.source_failure;
              break;
            }
            if (!task) continue;
            const l = p.leases.get(task.token);
            if (!l) reject("inactive centre");
            b.leases.set(row.code, l);
            descriptors.push(l.metadata);
            for (const [code, s] of l.window.tiles ?? []) tiles.set(code, s);
            l.window = { metadata: l.metadata };
            if (!b.bulk && tiles.size >= 40) break;
          }
          if (b.bulk) b.metrics.count("bulk_centres", 0, descriptors.length);
          const dict = dictionary(descriptors);
          const page = {
            ...dict,
            id,
            cursor,
            next: ++b.cursor,
            done: !b.todo.length || !!b.gap,
            gap: b.gap,
          };
          b.page = page;
          b.metrics.count("block_source_pages");
        }
        const page = [b.page, b.previous, b.older].find(page => page?.cursor === cursor);
        if (offset > page.sources.length) reject("invalid offset", 400);
        const known = new Map(cache),
          parts = [];
        let size = 0;
        const ready = new Map();
        if (b.bulk && tilesForPage) {
          const missing = page.sources.filter(([code, sha]) => known.get(code) !== sha);
          await b.metrics.time("bulk_pack_ms", () =>
            Promise.all(missing.map(async ([code, sha]) =>
              ready.set(code, await this.payload(b, code, sha, tilesForPage)))));
          if (ready.size)
            b.estimate = [...ready.values()].reduce((n, data) => n + data.length, 0) / ready.size;
        }
        for (let i = offset; i < page.sources.length; i++) {
          const [code, sha] = page.sources[i];
          let data = Buffer.alloc(0);
          if (known.get(code) !== sha) {
            data = ready.get(code) ??
              (await this.payload(b, code, sha, tilesForPage));
            if (data.length > PAGE) reject("oversized source", 413);
            if (size + data.length > PAGE) break;
            size += data.length;
            b.metrics.count(
              b.seen.has(code) ? "block_repeat_sources" : "block_sources",
            );
            b.seen.add(code);
          }
          parts.push(data);
        }
        this.get(id, user, generation);
        b.metrics.count("block_source_bytes", 0, size);
        return frame({ ...page, offset }, parts);
      });
    } finally {
      b.reading = false;
      this.preparing--;
    }
  }
  results(user, data, received = 0) {
    const start = performance.now();
    let parsed;
    try {
      parsed = unframe(data);
    } catch {
      reject("invalid result frame", 400);
    }
    const { header: h, parts } = parsed;
    if (
      !Number.isSafeInteger(h.sequence) ||
      h.sequence < 0 ||
      h.sequence >= 625 ||
      !Array.isArray(h.results) ||
      h.results.length !== parts.length ||
      !parts.length ||
      parts.length > 64
    )
      reject("invalid result group", 400);
    if (parts.length > 1 && parts.reduce((s, x) => s + x.length, 0) > GROUP)
      reject("oversized group", 413);
    if (this.p.store.closing) reject("inventory closing");
    const b = this.get(h.id, user, h.generation, true);
    const hash = digest(data),
      prior = b.receipts.get(h.sequence);
    if (prior) {
      if (prior.hash !== hash) reject("conflicting group");
      return prior.reply;
    }
    if (b.closed) reject("inactive block");
    if (b.receipts.size >= 625) reject("too many result groups");
    const seen = new Set(),
      jobs = [],
      states = [];
    for (let i = 0; i < parts.length; i++) {
      const entry = h.results[i],
        l = b.leases.get(entry?.code);
      if (
        !l ||
        seen.has(entry.code) ||
        entry.window !== l.metadata.window_sha256 ||
        !parts[i].length ||
        digest(parts[i]) !== entry.sha
      ) {
        states.push("rejected");
        continue;
      }
      seen.add(entry.code);
      if (l.accepted) {
        states.push(l.accepted === entry.sha ? "duplicate" : "rejected");
        continue;
      }
      try {
        this.p.check(l.token, user);
      } catch {
        states.push("retry");
        continue;
      }
      jobs.push({
        l,
        b,
        entry,
        bytes: Buffer.from(parts[i]),
        p: this.p,
        queued: start,
      });
      states.push("accepted");
    }
    if (this.p.store.journal.failure) reject("inventory unavailable", 503);
    if (!this.publisher.admit(jobs)) reject("publication busy", 429);
    b.metrics.record("block_body_ms", received);
    b.metrics.record("block_accept_ms", performance.now() - start);
    if (Number.isFinite(h.ack) && h.ack >= 0 && h.ack <= 600000)
      b.metrics.record("block_response_ms", h.ack);
    b.metrics.count("block_groups");
    b.metrics.count("block_result_bytes", 0, data.byteLength);
    b.metrics.count("block_submitted", 0, parts.length);
    b.metrics.count("block_accepted", 0, jobs.length);
    const reply = {
      sequence: h.sequence,
      states,
      accepted: states.map((s) => (s === "accepted" ? 1 : 0)).join(""),
      credits: this.publisher.credits(),
    };
    b.receipts.set(h.sequence, { hash, reply });
    return reply;
  }
  progress(user, { id, generation, cursor = 0, release = false }) {
    const b = this.get(id, user, generation, true);
    if (
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      cursor > b.events.length ||
      typeof release !== "boolean"
    )
      reject("bad progress cursor", 400);
    if (release) this.release(b);
    return {
      cursor: b.events.length,
      events: b.events.slice(cursor),
      pending: b.pending,
      removed: [...b.removed],
      closed: !!b.closed,
      credits: this.publisher.credits(),
      gap: b.gap,
    };
  }
}
