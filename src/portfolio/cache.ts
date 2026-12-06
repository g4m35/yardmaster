/**
 * A small in-memory cache for provider reads: one request in flight per key, and only results the caller says are
 * worth keeping are kept (a failed read is never cached, so the next ask tries again).
 */
export class TtlCache<V> {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly kept = new Map<string, { value: V; at: number }>();
  private readonly inFlight = new Map<string, Promise<V>>();

  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  get(key: string, load: () => Promise<V>, opts: { refresh?: boolean; keep: (value: V) => boolean }): Promise<V> {
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const hit = this.kept.get(key);
    if (hit && !opts.refresh && this.now() - hit.at < this.ttlMs) return Promise.resolve(hit.value);
    const started = load().then((value) => {
      if (opts.keep(value)) this.kept.set(key, { value, at: this.now() });
      else this.kept.delete(key);
      return value;
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, started);
    return started;
  }

  delete(key: string): void {
    this.kept.delete(key);
  }

  forget(prefix: string): void {
    for (const key of this.kept.keys()) if (key.startsWith(prefix)) this.kept.delete(key);
  }
}
