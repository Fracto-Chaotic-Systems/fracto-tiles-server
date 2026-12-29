/**
 * Compressed source tiles exactly as they are stored, for browsers that check
 * them. A source is read, checked and pinned in full the first time
 * (Window.js). After that its file can go out untouched: the browser compares
 * the numbers with the pinned digest and refuses anything else.
 *
 * A source in doubt takes the full path again, where a damaged or changed file
 * is diagnosed and recorded as a gap.
 */
export class StoredSources {
  entries = new Map();
  pending = new Map();
  doubted = new Set();
  waiting = [];
  active = 0;
  bytes = 0;
  constructor(read, { limit = 128 * 1024 ** 2, concurrency = 24 } = {}) {
    Object.assign(this, { read, limit, concurrency });
  }
  trusts(code) {
    return !this.doubted.has(code);
  }
  doubt(codes) {
    for (const code of codes) {
      this.drop(code);
      this.doubted.delete(code);
      this.doubted.add(code);
    }
    while (this.doubted.size > 8192)
      this.doubted.delete(this.doubted.values().next().value);
  }
  drop(code) {
    this.bytes -= this.entries.get(code)?.length ?? 0;
    this.entries.delete(code);
  }
  /** The stored bytes, or null: then the full path has to find out why. */
  async load(code) {
    const held = this.entries.get(code);
    if (held) {
      this.entries.delete(code);
      this.entries.set(code, held);
      return held;
    }
    if (!this.pending.has(code))
      this.pending.set(
        code,
        this.fetch(code).finally(() => this.pending.delete(code)),
      );
    return this.pending.get(code);
  }
  async fetch(code) {
    if (this.active >= this.concurrency)
      await new Promise((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      const data = await this.read(code);
      if (!data?.length) return null;
      this.drop(code);
      this.entries.set(code, data);
      this.bytes += data.length;
      while (this.bytes > this.limit)
        this.drop(this.entries.keys().next().value);
      return data;
    } catch (error) {
      if (["ENOSPC", "EIO", "EROFS"].includes(error.code)) throw error;
      return null;
    } finally {
      if (this.waiting.length) this.waiting.shift()();
      else this.active--;
    }
  }
}
