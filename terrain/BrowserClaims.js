import { bind_telemetry } from "@fracto/sdk/utils/TelemetryContext.js";
const busy = (message) => Object.assign(Error(message), { status: 429 });

/** FIFO waiting requests share bounded work capacity without client registration. */
export class BrowserClaims {
  constructor(available, { parallel = 8, backlog = 256 } = {}) {
    Object.assign(this, { available, parallel, backlog });
    this.entries = new Map();
    this.inFlight = 0;
  }
  get waiting() {
    return [...this.entries.values()].filter((e) => e.state === "waiting")
      .length;
  }
  get activeRequests() {
    return [...this.entries.values()].filter((e) => e.active).length;
  }
  drop(key, entry) {
    if (this.entries.get(key) === entry) this.entries.delete(key);
    if (!this.activeRequests) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
  wait(key, take, { signal, waitMs = 20000, abandon = () => {} } = {}) {
    if (signal?.aborted) return Promise.resolve(null);
    const previous = this.entries.get(key);
    if (previous && previous.state !== "parked")
      return Promise.reject(busy("worker already waiting"));
    if (!previous && this.entries.size >= this.backlog)
      return Promise.reject(busy("worker queue full"));
    clearTimeout(previous?.timer);
    return new Promise((resolve, reject) => {
      const entry = {
        active: true,
        state: "waiting",
        take: bind_telemetry(take),
        abandon,
        deadline: Date.now() + waitMs,
      };
      const finish = (result, error) => {
        if (!entry.active) return;
        entry.active = false;
        clearTimeout(entry.timer);
        signal?.removeEventListener("abort", abort);
        this.drop(key, entry);
        if (error) reject(error);
        else resolve(result);
        this.wake();
      };
      const park = () => {
        if (!entry.active) return;
        entry.active = false;
        signal?.removeEventListener("abort", abort);
        // Preserve queue order across bounded HTTP waits without retaining the request.
        const ticket = { state: "parked", active: false };
        ticket.timer = setTimeout(() => this.drop(key, ticket), 30000);
        ticket.timer.unref?.();
        this.entries.set(key, ticket);
        if (!this.activeRequests) {
          clearInterval(this.timer);
          this.timer = null;
        }
        resolve({ queued: true, retry_after_ms: 100 });
      };
      const abort = () => finish(null);
      entry.finish = finish;
      entry.arm = () => {
        entry.timer = setTimeout(
          park,
          Math.max(0, entry.deadline - Date.now()),
        );
        entry.timer.unref?.();
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.entries.set(key, entry);
      entry.arm();
      this.timer ??= setInterval(() => this.wake(), 250);
      this.timer.unref?.();
      this.wake();
    });
  }
  wake(immediate = false) {
    if (immediate) for (const entry of this.entries.values()) entry.retryAt = 0;
    if (this.scheduled || !this.entries.size) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.pump();
    });
  }
  pump() {
    let budget = Math.max(
      0,
      Math.min(this.available(), this.parallel - this.inFlight),
    );
    for (const entry of this.entries.values()) {
      if (!budget) break;
      if (entry.state !== "waiting" || entry.retryAt > Date.now()) continue;
      budget--;
      entry.state = "claiming";
      clearTimeout(entry.timer); // Once capacity is assigned, source preparation uses the normal request deadline.
      this.inFlight++;
      void Promise.resolve()
        .then(() => (entry.active ? entry.take() : null))
        .then(async (task) => {
          if (!entry.active) {
            if (task?.token) await entry.abandon(task);
          } else if (task?.token || task?.source_failure) entry.finish(task);
          else {
            entry.state = "waiting";
            entry.retryAt = Date.now() + 1000; // Let other request types try without hot polling.
            entry.arm();
          }
        })
        .catch((error) => entry.finish(null, error))
        .finally(() => {
          this.inFlight--;
          this.wake();
        });
    }
  }
}
