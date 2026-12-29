import { compute_mesh } from "./Compute.js";
import { reject } from "./Publication.js";
import { GROUP } from "@fracto/sdk/terrain/BlockFrames.js";

// Accepted work lives in memory. Inventory replay, not an HTTP response,
// determines which centres survive a restart.
export class BlockPublisher {
  queue = [];
  running = 0;
  bytes = 0;
  strict = new Set();
  oldest = new Set();
  status() {
    return {
      lastMismatch: this.lastMismatch,
      queued: this.queue.length,
      writing: this.running,
      bytes: this.bytes,
      credits: this.credits(),
      oldest_ms: this.bytes
        ? Math.round(
            performance.now() - this.oldest.values().next().value.queued,
          )
        : 0,
    };
  }
  credits() {
    const limit =
      this.bytes &&
      performance.now() - this.oldest.values().next().value.queued > 5000
        ? 2 * GROUP
        : 8 * GROUP;
    return this.oldest.size >= 128 ? 0 : Math.max(0, limit - this.bytes);
  }
  admit(jobs) {
    if (!jobs.length) return true;
    const size = jobs.reduce((n, j) => n + j.bytes.length, 0);
    if (this.credits() < size || this.oldest.size + jobs.length > 128)
      return false;
    const group = { size, directories: new Map() };
    this.bytes += size;
    for (const j of jobs) {
      const { b, l, entry } = j;
      if (b.bulk) l.stageGroup = group;
      if (b.bulk && Number.isSafeInteger(entry.sourceWait) && entry.sourceWait >= 0 &&
          entry.sourceWait <= 600000)
        b.metrics.record("browser_page_idle_ms", entry.sourceWait);
      if (b.bulk && Number.isSafeInteger(entry.triangles) &&
          entry.triangles > 0 && entry.triangles <= 131072 &&
          j.bytes.length >= 18 && j.bytes[0] === 31 && j.bytes[1] === 139)
        l.triangles = entry.triangles;
      b.pending++;
      l.accepted = entry.sha;
      l.until = Infinity;
      this.queue.push(j);
      this.oldest.add(j);
    }
    // Register the whole group before replying, including tasks waiting for a
    // publication slot. Closing must not race a retry against a closed DB.
    const p = jobs[0].p;
    const done = jobs.map(
      (j) =>
        new Promise((resolve) => {
          j.finish = resolve;
        }),
    );
    p.store.stage(() => Promise.all(done)).catch(() => p.fail());
    setImmediate(() => this.pump());
    return true;
  }
  pump() {
    while (this.running < 16 && this.queue.length) {
      const j = this.queue.shift();
      this.running++;
      this.publish(j)
        .catch(() => j.p.fail())
        .finally(() => {
          this.bytes -= j.bytes.length;
          this.running--;
          this.oldest.delete(j);
          j.finish();
          this.pump();
        });
    }
  }
  async publish({ l, b, p, entry, bytes, queued }) {
    const { metrics } = b;
    try {
      metrics.record("block_wait_ms", performance.now() - queued);
      p.check(l.token, b.user);
      const result = await p.submit(l.token, b.user, bytes, entry.timings);
      b.events.push({ code: entry.code, status: "ready", bytes: result.bytes });
      metrics.record("block_ready_ms", performance.now() - queued);
    } catch (e) {
      if (p.leases.has(l.token)) p.retry(l, "publish_failed");
      metrics.count("block_failed");
      b.events.push({
        code: entry.code,
        status: "failed",
        diagnostic: e.status === 422 ? "invalid_mesh" : "publish_failed",
      });
    } finally {
      b.pending--;
      b.leases.delete(entry.code);
    }
  }
  async verify(p, l, bytes) {
    const b = l.block,
      code = l.row.code;
    // Only the negotiated operator lab path trusts the worker's compact mesh.
    // The receipt and dependency identity come from the lease, not the client.
    if (b.bulk && l.triangles && !b.strict && !this.strict.has(b.user) &&
        process.env.FRACTO_MESH_BLOCK_STRICT !== "1") {
      l.metrics.count("trusted_results");
      return {
        compressed: bytes,
        raw_bytes: bytes.readUInt32LE(bytes.length - 4),
        vertex_count: 66049, triangle_count: l.triangles,
        source_sha256: l.metadata.source_sha256,
        window_sha256: l.metadata.window_sha256,
        neighbor_mask: l.metadata.neighbor_mask,
      };
    }
    // Check at least one centre per square, even for a new tab on a small level.
    // Other submissions share the first check before using structural validation.
    const check = async () => {
      l.metrics.count("block_verified");
      const window = await p.readWindow(code);
      if (window.metadata.window_sha256 !== l.metadata.window_sha256)
        reject("mesh_window_mismatch");
      const verified = await compute_mesh(
        { operation: "verify", window, bytes },
        l.metrics,
      );
      if (!verified) reject("mesh validation failed", 422);
      return verified;
    };
    if (!b.reference) {
      const first = check();
      b.reference = first.then(
        () => true,
        () => false,
      );
      return this.audit(p, b, code, first);
    }
    if (
      !(await b.reference) ||
      b.strict ||
      process.env.FRACTO_MESH_BLOCK_STRICT === "1" ||
      this.strict.has(b.user)
    )
      return this.audit(p, b, code, check());
    const result = await compute_mesh(
      { operation: "block-inspect", metadata: l.metadata, bytes },
      l.metrics,
    );
    if (!result) reject("invalid block mesh", 422);
    return { ...result, compressed: bytes };
  }
  async audit(p, b, code, verification) {
    try {
      return await verification;
    } catch (error) {
      if (error.status === 422) {
        this.strict.add(b.user);
        b.strict = true;
        if (this.strict.size > 256)
          this.strict.delete(this.strict.values().next().value);
        this.lastMismatch = { block: b.id, job: b.j.id, code };
        p.store.journal.meta.set("block-mismatch-" + b.id, {
          ...this.lastMismatch,
          centres: b.offer.codes,
          at: p.now(),
          worker: b.user,
          build: b.build,
        });
        b.metrics.count("block_mismatch");
      }
      throw error;
    }
  }
}
