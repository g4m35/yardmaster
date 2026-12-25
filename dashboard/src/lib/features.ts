import type { Digest, DigestItem, FeatureList, FeatureRow, FeatureScreenshot, Scorecard } from '../../../src/features-types';
import { dayAndClock, plural } from './format';
import type { HubStore } from './store';

/**
 * The Features view's reads: the list, the scorecard and what changed since the owner last looked. They follow the
 * project the owner chose, like the board, and are read again shortly after the board changes. Like the board's own
 * refresh, one read is out at a time with one more to follow however many changes arrive meanwhile, and every answer
 * for the project in view is shown, so steady activity can never starve the page. An answer for a project the owner
 * has left is dropped. A failed read keeps the last good answer. The scorecard moves slowly, so it is read at most
 * once a minute, and again on a new project or when the owner asks.
 */
export interface FeaturesState {
  /** The project the data below belongs to; null is every project. */
  scope: string | null;
  list: FeatureList | null;
  scorecard: Scorecard | null;
  digest: Digest | null;
  /** The latest failed read's message, or null once a read works. */
  error: string | null;
  /** The hub answered that it has no features methods: it is older than this page. */
  oldHub: boolean;
  pending: boolean;
  /** When the owner last looked. Null on a first visit, which shows no digest. */
  since: number | null;
  /**
   * Pieces the owner sent back with Try again since the list was last read. They are queued again, so their feature
   * leaves Needs you at once; the next list read that started after the retry says where it really is.
   */
  retried: readonly string[];
}

export const LAST_LOOKED = 'ym-last-looked';
const LEFT_AT = 'ym-left-at';
/** Away for longer than this, and coming back counts as a new visit. */
export const AWAY_MS = 60_000;
const DEBOUNCE_MS = 400;
export const SCORECARD_MS = 60_000;
const UNKNOWN_METHOD = /^Unknown method features\./;
const UNREADABLE = 'The hub sent an answer this page cannot read. Update Yardmaster on the hub, then read again.';

function readNumber(key: string): number | null {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch { return null; }
}
function write(key: string, value: number | null) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, String(value)); } catch { /* Settings are a convenience; private windows may refuse them. */ }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isList = (v: unknown): v is FeatureList => isObject(v) && Array.isArray(v.features);
const isScorecard = (v: unknown): v is Scorecard => isObject(v) && Array.isArray(v.weeks) && isObject(v.startToFinish)
  && isObject(v.waitingOnYou) && isObject(v.firstTry) && isObject(v.thrownAway);
const isDigest = (v: unknown): v is Digest => isObject(v) && ['finished', 'needsYou', 'stuck', 'started'].every((k) => Array.isArray(v[k]));

const empty = (scope: string | null, since: number | null): FeaturesState =>
  ({ scope, list: null, scorecard: null, digest: null, error: null, oldHub: false, pending: false, since, retried: [] });

/** Nothing on screen still waits to be read: no digest, or one with nothing in it. */
const digestRead = (d: Digest | null) => !d || (!d.finished.length && !d.needsYou.length && !d.stuck.length && !d.started.length);

export class FeatureStore {
  private state: FeaturesState;
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private users = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null = null;
  private seenBoard: unknown = null;
  private hiddenAt: number | null = null;
  private sinceLoaded = false;
  /** The read that is out, and the one that follows it. */
  private current: { scope: string | null; done: Promise<void> } | null = null;
  private trailing: Promise<void> | null = null;
  private scorecardAt = 0;
  private scorecardDue = false;
  /** When each retried piece was sent back, so only a list read started later replaces the page's view of it. */
  private readonly retriedAt = new Map<string, number>();

  constructor(private readonly hub: HubStore) { this.state = empty(hub.scope, null); }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getState = () => this.state;

  private set(patch: Partial<FeaturesState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** The Features view keeps the data fresh while it is open. Leaving it stops reads; the last answer stays for names elsewhere. */
  retain(): () => void {
    if (this.users++ === 0) this.attach();
    return () => { if (--this.users === 0) this.detach(); };
  }

  private attach() {
    this.loadSince();
    this.unsubscribe = this.hub.subscribe(this.onHub);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.seenBoard = this.hub.getState().board;
    if (this.hub.scope !== this.state.scope) this.set(empty(this.hub.scope, this.state.since));
    // The first read waits for the board, so a hub that cannot be reached is shown once, by the board.
    if (this.seenBoard) void this.read();
  }

  private detach() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
  }

  private onHub = () => {
    const board = this.hub.getState().board;
    if (this.hub.scope !== this.state.scope) {
      ++this.generation;
      this.scorecardAt = 0;
      this.retriedAt.clear();
      if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
      this.set(empty(this.hub.scope, this.state.since));
      this.seenBoard = board;
      if (board) void this.read();
      return;
    }
    if (board === this.seenBoard) return;
    const first = !this.seenBoard;
    this.seenBoard = board;
    if (!board) return;
    if (first && !this.state.list && !this.state.pending) void this.read();
    else this.schedule();
  };

  /** Events come in bursts; one read follows a burst. */
  private schedule() {
    if (this.timer !== null || document.hidden) return;
    this.timer = setTimeout(() => { this.timer = null; void this.read(); }, DEBOUNCE_MS);
  }

  /**
   * A first visit records the time and shows nothing. A visit that ended (the page hidden for over a minute, then
   * closed) moves the mark to when it ended, so the next visit tells what changed since the owner left.
   */
  private loadSince() {
    if (this.sinceLoaded) return;
    this.sinceLoaded = true;
    const now = Date.now();
    let since = readNumber(LAST_LOOKED);
    const left = readNumber(LEFT_AT);
    write(LEFT_AT, null);
    if (left !== null && now - left > AWAY_MS && (since === null || left > since)) { since = left; write(LAST_LOOKED, left); }
    if (since === null) write(LAST_LOOKED, now);
    this.set({ since });
  }

  /**
   * Coming back after a minute away starts a new visit, but the mark only moves past what the owner has read: a digest
   * still on screen and not marked read keeps its mark, here and for a page closed while hidden.
   */
  private onVisibility = () => {
    const now = Date.now();
    const read = digestRead(this.state.digest);
    if (document.hidden) { this.hiddenAt = now; write(LEFT_AT, read ? now : null); return; }
    const away = this.hiddenAt;
    this.hiddenAt = null;
    write(LEFT_AT, null);
    if (away === null || now - away <= AWAY_MS) return;
    if (read) {
      write(LAST_LOOKED, away);
      this.set({ since: away, digest: null });
    }
    void this.read();
  };

  /** The owner has read the digest: it starts again from now. */
  markRead() {
    const now = Date.now();
    write(LAST_LOOKED, now);
    this.set({ since: now, digest: null });
  }

  /** For a surface that only needs names (Add work, a task's details): read once when nothing is known for this project. */
  ensureList() {
    const s = this.state;
    if (s.pending || s.oldHub || (s.list && s.scope === this.hub.scope)) return;
    void this.read();
  }

  /**
   * Reads the list, the digest and, when due, the scorecard. While a read for the same project is out, one more follows
   * it, shared by every caller meanwhile; the promise settles once a read that started after the call has answered.
   * `scorecard` asks for the scorecard whatever its last read, as "Read again" does.
   */
  read = (opts: { scorecard?: boolean } = {}): Promise<void> => {
    if (opts.scorecard) this.scorecardDue = true;
    const scope = this.hub.scope;
    const current = this.current;
    if (current && current.scope === scope) {
      const next = () => { this.trailing = null; return this.read(); };
      const trailing = this.trailing ?? current.done.then(next, next);
      this.trailing = trailing;
      return trailing;
    }
    // A read for a project the owner has left is not waited for; its answer is dropped when it lands.
    this.trailing = null;
    const entry: { scope: string | null; done: Promise<void> } = { scope, done: Promise.resolve() };
    entry.done = this.readOnce().finally(() => { if (this.current === entry) this.current = null; });
    this.current = entry;
    return entry.done;
  };

  private async readOnce(): Promise<void> {
    const attempt = this.generation;
    const scope = this.hub.scope;
    if (scope !== this.state.scope) { this.scorecardAt = 0; this.retriedAt.clear(); this.set(empty(scope, this.state.since)); }
    const since = this.state.since;
    const project = scope ? { project: scope } : {};
    const now = Date.now();
    const wantScorecard = this.scorecardDue || now - this.scorecardAt >= SCORECARD_MS;
    // Only an answer marks the scorecard as read, so a failed read is tried again with the next read of the list.
    if (wantScorecard) this.scorecardDue = false;
    this.set({ pending: true });
    const [list, scorecard, digest] = await Promise.allSettled([
      this.hub.rpc<unknown>('features.list', project),
      wantScorecard ? this.hub.rpc<unknown>('features.scorecard', project) : Promise.resolve(null),
      since === null ? Promise.resolve(null) : this.hub.rpc<unknown>('features.digest', { ...project, since }),
    ]);
    if (attempt !== this.generation || scope !== this.hub.scope) return;
    const failures = [list, scorecard, digest].filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => r.reason instanceof Error ? r.reason.message : String(r.reason));
    if (failures.some((m) => UNKNOWN_METHOD.test(m))) {
      this.set({ oldHub: true, pending: false, error: null });
      return;
    }
    const patch: Partial<FeaturesState> = { pending: false, oldHub: false };
    const errors = [...failures];
    if (list.status === 'fulfilled') {
      if (isList(list.value)) {
        patch.list = list.value;
        for (const [id, at] of this.retriedAt) if (at <= now) this.retriedAt.delete(id);
        patch.retried = [...this.retriedAt.keys()];
      } else errors.push(UNREADABLE);
    }
    if (wantScorecard && scorecard.status === 'fulfilled') {
      if (isScorecard(scorecard.value)) { patch.scorecard = scorecard.value; this.scorecardAt = now; } else errors.push(UNREADABLE);
    }
    // A digest asked for an older mark is not what the owner is reading now.
    if (digest.status === 'fulfilled' && since !== null && since === this.state.since) {
      if (isDigest(digest.value)) patch.digest = digest.value; else errors.push(UNREADABLE);
    }
    patch.error = errors[0] ?? null;
    this.set(patch);
  }

  /** An owner's approval, answer or retry changes the numbers, so the next read asks for the scorecard too. */
  acted() { this.scorecardDue = true; }

  /** The owner's Try again was accepted for this piece: its feature leaves Needs you without waiting for the list. */
  retried(taskId: string) {
    this.retriedAt.set(taskId, Date.now());
    this.set({ retried: [...this.retriedAt.keys()] });
  }

  /** Owner changes go through the hub, then the list is read again so the page shows their effect. */
  async rename(id: string, name: string, outcome: string): Promise<void> {
    await this.hub.act('features.rename', { id, name, outcome });
    await this.read();
  }

  async assign(taskIds: string[], feature: { id: string } | { name: string; outcome?: string } | null): Promise<void> {
    await this.hub.act('features.assign', { taskIds, feature });
    await this.read();
  }
}

const stores = new WeakMap<HubStore, FeatureStore>();

export function featuresOf(hub: HubStore): FeatureStore {
  let store = stores.get(hub);
  if (!store) { store = new FeatureStore(hub); stores.set(hub, store); }
  return store;
}

/** The feature a task belongs to: the board row's own link first, then the loaded list's pieces. */
export function featureOfTask(list: FeatureList | null, taskId: string, featureId: string | null | undefined): FeatureRow | null {
  if (!list) return null;
  if (featureId) return list.features.find((f) => f.id === featureId) ?? null;
  return list.features.find((f) => f.named && f.pieces.some((p) => p.taskId === taskId)) ?? null;
}

// ---------- since you last looked ----------

export interface DigestLine { featureId: string; name: string; text: string }
export interface DigestSummary { lead: string; lines: DigestLine[] }

/** Plain sentences from the digest's facts. Nothing to say when every list is empty. */
export function digestSummary(digest: Digest, now: number): DigestSummary | null {
  const { finished, needsYou, stuck, started } = digest;
  if (!finished.length && !needsYou.length && !stuck.length && !started.length) return null;
  const parts: string[] = [];
  const add = (n: number, one: string, many: string) => {
    if (!n) return;
    parts.push(parts.length ? `${n} ${n === 1 ? one : many}` : plural(n, 'feature ' + one, 'features ' + many));
  };
  add(finished.length, 'finished', 'finished');
  add(needsYou.length, 'needs you', 'need you');
  add(stuck.length, 'got stuck', 'got stuck');
  // The hub lists a feature here when its first piece was created after the mark, so it was added, not started. It
  // always names features: "8 added" alone could be tasks.
  if (started.length) parts.push(plural(started.length, 'feature added', 'features added'));
  const lead = `Since ${dayAndClock(digest.since, now)}: ${parts.join(', ')}.`;
  // Most urgent first, one line per feature.
  const projects = new Set([...finished, ...needsYou, ...stuck, ...started].map((i) => i.projectName));
  const named = (item: DigestItem) => projects.size > 1 ? `${item.name} (${item.projectName})` : item.name;
  const seen = new Set<string>();
  const lines: DigestLine[] = [];
  const take = (items: DigestItem[], text: (item: DigestItem) => string) => {
    for (const item of items) {
      if (seen.has(item.featureId) || lines.length >= 5) continue;
      seen.add(item.featureId);
      lines.push({ featureId: item.featureId, name: named(item), text: text(item) });
    }
  };
  take(needsYou, (i) => i.why ? `needs you: ${i.why}` : 'needs you');
  take(stuck, (i) => i.why ? `got stuck: ${i.why}` : 'got stuck');
  take(finished, () => 'finished');
  take(started, () => 'added');
  return { lead, lines };
}

// ---------- screenshots ----------

const MAX_IN_FLIGHT = 6;
const shots = new Map<string, FeatureScreenshot>();
const loading = new Map<string, Promise<FeatureScreenshot | null>>();
const queue: (() => void)[] = [];
let inFlight = 0;

export const cachedScreenshot = (taskId: string) => shots.get(taskId) ?? null;

/** One read per task, at most six at a time. A failed read is not kept, so the next sight of the row tries again. */
export function loadScreenshot(hub: HubStore, taskId: string): Promise<FeatureScreenshot | null> {
  const known = shots.get(taskId);
  if (known) return Promise.resolve(known);
  const running = loading.get(taskId);
  if (running) return running;
  const promise = new Promise<FeatureScreenshot | null>((resolve) => {
    const start = () => {
      inFlight++;
      hub.rpc<FeatureScreenshot>('features.screenshot', { taskId })
        .then((shot) => {
          if (isObject(shot) && (shot.state === 'ready' || shot.state === 'unavailable')) { shots.set(taskId, shot); resolve(shot); }
          else resolve(null);
        })
        .catch(() => resolve(null))
        .finally(() => {
          inFlight--;
          loading.delete(taskId);
          queue.shift()?.();
        });
    };
    if (inFlight < MAX_IN_FLIGHT) start(); else queue.push(start);
  });
  loading.set(taskId, promise);
  return promise;
}

export function forgetScreenshots() {
  shots.clear();
  loading.clear();
  queue.length = 0;
  inFlight = 0;
}
