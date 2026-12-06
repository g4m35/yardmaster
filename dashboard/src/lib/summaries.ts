import type { HubStore } from './store';
import type { TaskDetail } from './types';

/** At most this many summary reads are out at once, however many approval rows show. */
export const MAX_SUMMARY_READS = 4;
const KEEP = 200;

interface Pending { wanted: number; promise: Promise<string | null>; start: () => void }

/**
 * What the agent says it did, read once per task and commit and shared by every row that shows it (the list, the panel,
 * the tab opened again). Reads wait their turn behind the first few; one nobody waits for any more is never sent. A failed
 * read is not kept, so the next row that shows the task asks again.
 */
export class SummaryReads {
  private readonly hub: HubStore;
  private readonly known = new Map<string, string | null>();
  private readonly pending = new Map<string, Pending>();
  private readonly queue: string[] = [];
  private inFlight = 0;

  constructor(hub: HubStore) { this.hub = hub; }

  /** The summary when it is already read; undefined while it is not. */
  cached(id: string, head: string | null | undefined): string | null | undefined {
    return this.known.get(keyOf(id, head));
  }

  /** Asks for the summary. `release` says the row has gone: its answer is not wanted, and a read not yet sent is dropped. */
  want(id: string, head: string | null | undefined): { promise: Promise<string | null>; release: () => void } {
    const key = keyOf(id, head);
    if (this.known.has(key)) return { promise: Promise.resolve(this.known.get(key) ?? null), release: () => {} };
    let entry = this.pending.get(key);
    if (!entry) {
      let start = () => {};
      const promise = new Promise<string | null>((resolve) => {
        start = () => {
          this.inFlight++;
          this.hub.rpc<TaskDetail | null>('task.get', { id }).then(
            (d) => { const summary = d?.task?.summary?.trim() || null; this.remember(key, summary); resolve(summary); },
            // The approval does not depend on the summary; the code changes stay one press away.
            () => resolve(null),
          ).finally(() => { this.inFlight--; this.pending.delete(key); this.next(); });
        };
      });
      entry = { wanted: 0, promise, start };
      this.pending.set(key, entry);
      this.queue.push(key);
    }
    const mine = entry;
    mine.wanted++;
    this.next();
    let released = false;
    return { promise: mine.promise, release: () => { if (!released) { released = true; mine.wanted--; } } };
  }

  private next() {
    while (this.inFlight < MAX_SUMMARY_READS && this.queue.length) {
      const key = this.queue.shift()!;
      const entry = this.pending.get(key);
      if (!entry) continue;
      if (entry.wanted <= 0) { this.pending.delete(key); continue; }
      entry.start();
    }
  }

  private remember(key: string, summary: string | null) {
    this.known.delete(key);
    this.known.set(key, summary);
    if (this.known.size > KEEP) {
      const oldest = this.known.keys().next();
      if (!oldest.done) this.known.delete(oldest.value);
    }
  }
}

const keyOf = (id: string, head: string | null | undefined) => `${id}\0${head ?? ''}`;

const reads = new WeakMap<HubStore, SummaryReads>();

export function summariesOf(hub: HubStore): SummaryReads {
  let r = reads.get(hub);
  if (!r) { r = new SummaryReads(hub); reads.set(hub, r); }
  return r;
}
