import {
  clearAllOfflineData, isIdempotentRetryable, isQueueableAction, makeQueueId, MAX_QUEUE, offlineScope, readLastDevice,
  readOfflineSnapshot, readQueuedActions, saveLastDevice, saveOfflineSnapshot, saveQueuedActions, type OfflineStorage, type QueuedAction,
} from './offline';
import type { Board, Registry, TaskDetail, YardEvent } from './types';

/**
 * Everything the page knows about the hub, and how it keeps that honest.
 *
 * Live means bytes are arriving on the event stream and the last board read worked. The hub writes a keepalive every
 * 0.7 s, so five seconds of silence means the stream is buffered by a proxy, the laptop slept, or the connection is half
 * open. Then the page says how old its data is, polls every ten seconds and reconnects. When a board read fails the
 * page is offline, whatever the stream does: keepalives prove the connection, not that the board shown is current. It
 * keeps showing what it last read, marked as old, and reads again every ten seconds until a read works.
 */

export type Link = 'connecting' | 'live' | 'stale' | 'offline';

export interface DashboardDevice {
  deviceId: string;
  label: string;
  expiresAt: number;
}

export interface HubState {
  auth: 'ok' | 'checking' | 'missing' | 'expired' | 'unavailable';
  device: DashboardDevice | null;
  /** True when a paired device booted from its scoped offline cache before the hub session was re-verified online. */
  offlineCached: boolean;
  queuedActions: QueuedAction[];
  replayingQueue: boolean;
  board: Board | null;
  boardAt: number | null;
  boardError: string | null;
  registry: Registry | null;
  registryAt: number | null;
  registryError: string | null;
  streamAlive: boolean;
  feed: YardEvent[];
  feedAt: number | null;
  feedError: string | null;
  /** The project the owner chose, or '' for every project. */
  choice: string;
  detail: { id: string; data: TaskDetail | null; error: string | null } | null;
}

export const STALE_AFTER_MS = 5000;
export const POLL_MS = 10000;
export const RECONNECT_MS = 2000;
const FEED_MAX = 150;

export class HubError extends Error {
  readonly network: boolean;
  constructor(message: string, network = false) { super(message); this.network = network; }
}

export function linkOf(s: Pick<HubState, 'streamAlive' | 'boardError' | 'boardAt'>): Link {
  if (s.boardError) return 'offline';
  if (s.streamAlive && s.boardAt) return 'live';
  return s.boardAt ? 'stale' : 'connecting';
}

type Storage = OfflineStorage;

export class HubStore {
  private state: HubState;
  private readonly listeners = new Set<() => void>();
  private refreshInFlight = false;
  private refreshAgain = false;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private stream: AbortController | null = null;
  private lastByteAt = 0;
  private lastEventId = 0;
  private detailSequence = 0;
  private feedSequence = 0;
  private feedCursor = 0;
  private feedReading = false;
  private feedCatchUp = false;
  private stopped = false;
  private deviceRequests: AbortController | null = null;
  private replaying = false;

  constructor(private token: string | null, private readonly storage: Storage, readonly mode: 'local' | 'device' = 'local') {
    const initialScope = mode === 'local' ? offlineScope('local') : null;
    this.state = {
      auth: mode === 'device' ? 'checking' : token ? 'ok' : 'missing', device: null,
      offlineCached: false, queuedActions: initialScope ? readQueuedActions(storage, initialScope) : [], replayingQueue: false,
      board: null, boardAt: null, boardError: null, registry: null, registryAt: null, registryError: null,
      streamAlive: false, feed: [], feedAt: null, feedError: null, choice: storage.getItem('ym-project') || '', detail: null,
    };
  }

  private get currentScope(): string | null {
    return offlineScope(this.mode, this.state.device?.deviceId);
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getState = () => this.state;

  private set(patch: Partial<HubState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private get authed() { return this.state.auth === 'ok' && !this.stopped; }

  private get authHeaders(): Record<string, string> {
    if (this.state.device) return { 'x-yardmaster-device': this.state.device.deviceId };
    return this.mode === 'local' && this.token ? { authorization: 'Bearer ' + this.token } : {};
  }

  async rpc<T = unknown>(method: string, params: object = {}, signal?: AbortSignal): Promise<T> {
    const session = this.deviceRequests?.signal;
    if (this.mode === 'device' && !session) throw new HubError('Pair this device to open the dashboard.');
    const requestSignal = session && signal ? AbortSignal.any([session, signal]) : session ?? signal;
    let res: Response;
    try {
      res = await fetch('/api/rpc/' + method, {
        method: 'POST', headers: { 'content-type': 'application/json', ...this.authHeaders },
        body: JSON.stringify(params), credentials: 'same-origin', redirect: 'error', signal: requestSignal,
      });
    } catch {
      throw new HubError('Cannot reach your hub. Check that it is running with ym doctor.', true);
    }
    if (session?.aborted) throw new HubError('This device session ended.');
    if (res.status === 401) {
      this.loseAuth();
      throw new HubError(this.mode === 'device' ? 'Pair this device again.' : 'Owner access required. Open a fresh link from ym dashboard.');
    }
    if (!res.ok && res.status !== 403) throw new HubError(`The hub did not answer (HTTP ${res.status}). Retry, or check it with ym doctor.`, res.status >= 500);
    const body = await res.json() as { ok: boolean; result?: T; error?: string };
    if (session?.aborted) throw new HubError('This device session ended.');
    if (!body.ok) throw new HubError(body.error || 'The hub refused the request.');
    return body.result as T;
  }

  private loseAuth(auth: 'expired' | 'missing' = 'expired') {
    if (this.state.auth !== 'ok' && !this.state.offlineCached) return;
    const prevScope = this.currentScope;
    const last = this.mode === 'device' ? readLastDevice(this.storage) : null;
    this.disconnect();
    this.token = null;
    if (this.mode === 'local') this.storage.removeItem('ym-token');
    else {
      this.storage.removeItem('ym-project');
      this.storage.removeItem('ym-last-looked');
      this.storage.removeItem('ym-left-at');
    }
    clearAllOfflineData(this.storage, prevScope ?? (last ? offlineScope('device', last.deviceId) : null));
    this.lastEventId = this.feedCursor = 0;
    this.feedSequence++;
    this.detailSequence++;
    this.feedReading = this.feedCatchUp = false;
    this.set({
      auth, device: null, offlineCached: false, queuedActions: [], replayingQueue: false,
      board: null, boardAt: null, boardError: null, registry: null, registryAt: null, registryError: null,
      streamAlive: false, feed: [], feedAt: null, feedError: null, choice: this.mode === 'device' ? '' : this.state.choice, detail: null,
    });
  }

  private async deviceFetch(path: string, options: RequestInit = {}): Promise<Response> {
    try {
      return await fetch('/api/dashboard/' + path, {
        ...options, credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new HubError('Cannot reach the private dashboard. Check your connection and try again.', true);
    }
  }

  private acceptDevice(device: DashboardDevice) {
    if (this.stopped || (this.authed && !this.state.offlineCached)) return;
    const prevDeviceId = this.state.device?.deviceId ?? readLastDevice(this.storage)?.deviceId;
    const switched = !!prevDeviceId && prevDeviceId !== device.deviceId;
    if (switched) {
      clearAllOfflineData(this.storage, offlineScope('device', prevDeviceId));
      this.storage.removeItem('ym-project');
      this.storage.removeItem('ym-last-looked');
      this.storage.removeItem('ym-left-at');
      this.lastEventId = this.feedCursor = 0;
      this.feedSequence++;
      this.detailSequence++;
    }
    saveLastDevice(this.storage, device);
    const scope = offlineScope('device', device.deviceId)!;
    const queuedActions = readQueuedActions(this.storage, scope);
    this.deviceRequests = new AbortController();
    this.set({
      auth: 'ok', device, offlineCached: false, queuedActions,
      ...(switched ? { board: null, boardAt: null, boardError: null, registry: null, registryAt: null, registryError: null, feed: [], feedAt: null, feedError: null, choice: '', detail: null } : {}),
    });
    this.connect();
    if (queuedActions.some((q) => q.status === 'queued')) void this.flushQueue();
  }

  async restoreDeviceSession() {
    if (this.mode !== 'device' || (this.authed && !this.state.offlineCached) || this.stopped) return;
    if (!this.state.offlineCached) this.set({ auth: 'checking' });
    try {
      const res = await this.deviceFetch('session');
      if (this.stopped || (this.authed && !this.state.offlineCached)) return;
      if (res.status === 401) {
        if (this.state.offlineCached) {
          this.loseAuth('expired');
          return;
        }
        const last = readLastDevice(this.storage);
        clearAllOfflineData(this.storage, last ? offlineScope('device', last.deviceId) : this.currentScope);
        this.storage.removeItem('ym-project');
        this.set({ auth: 'missing', choice: '' });
        return;
      }
      if (!res.ok) throw new HubError('The dashboard session could not be checked.');
      const body = await res.json() as { ok?: boolean; result?: DashboardDevice };
      if (!body.ok || !body.result?.deviceId || !Number.isSafeInteger(body.result.expiresAt)) {
        throw new HubError('The dashboard session could not be checked.');
      }
      this.acceptDevice(body.result);
    } catch (err) {
      if (this.stopped || (this.authed && !this.state.offlineCached)) return;
      if (err instanceof HubError && err.network) {
        const last = readLastDevice(this.storage);
        const scope = last ? offlineScope('device', last.deviceId) : null;
        const snap = scope ? readOfflineSnapshot(this.storage, scope) : null;
        if (last && scope && snap && snap.board) {
          this.set({
            auth: 'ok', device: last, offlineCached: true,
            board: snap.board, boardAt: snap.boardAt, boardError: 'Cannot reach the private dashboard. Showing your last saved snapshot.',
            registry: snap.registry, registryAt: snap.registryAt, registryError: null,
            feed: snap.feed, feedAt: snap.feedAt, feedError: null,
            choice: snap.choice, streamAlive: false, queuedActions: readQueuedActions(this.storage, scope),
          });
          this.listenOnline();
          this.updatePolling();
          return;
        }
      }
      if (!this.state.offlineCached) this.set({ auth: 'unavailable' });
    }
  }

  async pairDevice(code: string, label: string) {
    const res = await this.deviceFetch('pair', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, label }),
    });
    if (res.status === 409) { await this.restoreDeviceSession(); return; }
    const body = await res.json() as { ok: boolean; error?: string; result?: DashboardDevice };
    if (!res.ok || !body.ok || !body.result) throw new HubError(body.error || 'This device could not be paired.');
    this.acceptDevice(body.result);
  }

  async signOutDevice() {
    const deviceId = this.state.device?.deviceId;
    if (!deviceId) return;
    const session = this.deviceRequests?.signal;
    let res: Response;
    try {
      res = await this.deviceFetch('session', { method: 'DELETE', headers: { 'x-yardmaster-device': deviceId } });
    } catch {
      throw new HubError('Could not sign out. Try again when the private dashboard is reachable, or revoke this device on the hub with ym dashboard revoke.', true);
    }
    if (!res.ok && res.status !== 401) throw new HubError('Could not sign out. Try again when the private dashboard is reachable.');
    if (!session?.aborted) this.loseAuth('missing');
  }

  /** The project id board and registry reads are scoped to; null asks for every project. */
  get scope(): string | null { return this.state.choice || null; }

  /** The project an owner action applies to: the chosen one, or the only one. Null means every project. */
  get actionProject(): string | null {
    const projects = this.state.board?.projects ?? [];
    if (this.state.choice && projects.some((p) => p.id === this.state.choice)) return this.state.choice;
    return projects.length === 1 ? projects[0]!.id : null;
  }

  // ---------- snapshots ----------

  /** At most one snapshot pair in flight, with one trailing refresh however many events arrive meanwhile. */
  scheduleRefresh = () => {
    if (!this.authed || this.state.offlineCached || document.hidden || this.refreshTimer !== null) return;
    this.refreshTimer = setTimeout(() => { this.refreshTimer = null; void this.refresh(); }, 250);
  };

  refresh = async (): Promise<void> => {
    if (this.state.offlineCached) {
      await this.restoreDeviceSession();
      return;
    }
    if (!this.authed) return;
    if (this.refreshInFlight) { this.refreshAgain = true; return; }
    this.refreshInFlight = true;
    const scope = this.scope;
    try {
      const [board, registry] = await Promise.allSettled([
        this.rpc<Board>('board.status', { projectId: scope, queueLimit: 20 }),
        this.rpc<Registry>('registry.list', scope ? { projectId: scope } : {}),
      ]);
      if (!this.authed) return;
      if (scope !== this.scope) { this.refreshAgain = true; return; }
      const now = Date.now();
      const patch: Partial<HubState> = {
        registryError: registry.status === 'rejected' ? (registry.reason as Error).message : null,
        boardError: board.status === 'rejected' ? (board.reason as Error).message : null,
      };
      if (registry.status === 'fulfilled') { patch.registry = registry.value; patch.registryAt = now; }
      if (board.status === 'fulfilled') { patch.board = board.value; patch.boardAt = now; }
      if (board.status === 'rejected' && !this.state.board && this.mode === 'local') {
        const saved = readOfflineSnapshot(this.storage, 'local');
        if (saved?.board && saved.choice === this.state.choice) {
          patch.board = saved.board;
          patch.boardAt = saved.boardAt;
          if (!this.state.registry && saved.registry) { patch.registry = saved.registry; patch.registryAt = saved.registryAt; }
          if (!this.state.feed.length && saved.feed.length) { patch.feed = saved.feed; patch.feedAt = saved.feedAt; }
        }
      }
      this.set(patch);
      this.persistSnapshot();
      this.updatePolling();
      if (board.status === 'fulfilled' && this.state.queuedActions.some((q) => q.status === 'queued')) {
        void this.flushQueue();
      }
      const open = this.state.detail?.id;
      if (open) await this.loadDetail(open);
    } finally {
      this.refreshInFlight = false;
      if (this.refreshAgain) { this.refreshAgain = false; this.scheduleRefresh(); }
    }
  };

  private persistSnapshot() {
    const scope = this.currentScope;
    if (!scope || !this.authed || this.state.offlineCached || !this.state.board) return;
    saveOfflineSnapshot(this.storage, scope, {
      choice: this.state.choice,
      board: this.state.board,
      boardAt: this.state.boardAt,
      registry: this.state.registry,
      registryAt: this.state.registryAt,
      feed: this.state.feed,
      feedAt: this.state.feedAt,
    });
  }

  // ---------- the task in view ----------

  openTask(id: string | null) {
    if (!id) { ++this.detailSequence; this.set({ detail: null }); return; }
    if (this.state.detail?.id !== id) this.set({ detail: { id, data: null, error: null } });
    void this.loadDetail(id);
  }

  /** A late answer for a task the owner has moved away from never replaces the newer one. */
  private async loadDetail(id: string) {
    const request = ++this.detailSequence;
    try {
      const data = await this.rpc<TaskDetail>('task.get', { id });
      if (request !== this.detailSequence || this.state.detail?.id !== id) return;
      this.set({ detail: { id, data, error: null } });
    } catch (e) {
      if (request !== this.detailSequence || this.state.detail?.id !== id) return;
      this.set({ detail: { id, data: this.state.detail?.data ?? null, error: (e as Error).message } });
    }
  }

  // ---------- events ----------

  private mine(events: YardEvent[]) {
    const scope = this.scope;
    return events.filter((e) => !scope || !e.project_id || e.project_id === scope);
  }

  pushEvents(events: YardEvent[]) {
    const byId = new Map([...this.state.feed, ...this.mine(events)].map((event) => [event.id, event]));
    this.set({ feed: [...byId.values()].sort((a, b) => b.id - a.id).slice(0, FEED_MAX), feedAt: Date.now() });
  }

  /**
   * The recent events for the project in view. Only the latest read may answer: leaving a project and coming back
   * starts a new one, and an older read for the same project would put back a shorter history. Events the stream
   * delivered while the read was out are newer than its answer, so they stay.
   */
  private async loadFeed(incremental = false) {
    if (!this.authed || this.state.offlineCached) return;
    if (incremental && this.feedReading) { this.feedCatchUp = true; return; }
    const scope = this.scope;
    const request = ++this.feedSequence;
    this.feedReading = true;
    try {
      const events = await this.rpc<YardEvent[]>('events.since', {
        after: incremental ? this.feedCursor : 0, limit: incremental ? FEED_MAX : 60, projectId: scope,
      });
      if (!this.authed || request !== this.feedSequence || scope !== this.scope) return;
      this.feedCursor = Math.max(this.feedCursor, events.at(-1)?.id ?? 0);
      this.pushEvents(events);
      if (this.state.feedError) this.set({ feedError: null });
      this.updatePolling();
    } catch (error) {
      if (this.authed && request === this.feedSequence) {
        this.set({ feedError: (error as Error).message });
        this.updatePolling();
      }
    } finally {
      if (request === this.feedSequence) {
        this.feedReading = false;
        if (this.feedCatchUp) { this.feedCatchUp = false; void this.loadFeed(true); }
      }
    }
  }

  setProject(choice: string) {
    if (choice === this.state.choice) return;
    this.storage.setItem('ym-project', choice);
    ++this.detailSequence;
    this.feedCursor = 0;
    this.set({ choice, board: null, boardAt: null, registry: null, registryAt: null, registryError: null,
      feed: [], feedAt: null, feedError: null, detail: null });
    void this.refresh();
    void this.loadFeed();
  }

  // ---------- live stream ----------

  private signal() {
    this.lastByteAt = Date.now();
    // Keepalives arrive every 0.7 s; only the change to live is news for the page.
    if (this.state.streamAlive) return;
    this.set({ streamAlive: true });
    this.updatePolling();
    this.scheduleRefresh();
  }

  private lose() {
    if (!this.state.streamAlive) return false;
    this.set({ streamAlive: false });
    this.updatePolling();
    return true;
  }

  async runStream() {
    const session = this.deviceRequests?.signal;
    const active = () => this.authed && !session?.aborted;
    await this.loadFeed();
    while (active()) {
      const controller = new AbortController();
      this.stream = controller;
      try {
        const res = await fetch('/api/stream?after=' + this.lastEventId, {
          headers: this.authHeaders, credentials: 'same-origin', redirect: 'error', signal: controller.signal,
        });
        if (!active()) return;
        if (res.status === 401) { this.loseAuth(); return; }
        if (!res.ok || !res.body) throw new Error('Stream unavailable');
        this.lastByteAt = Date.now();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (!active()) { await reader.cancel(); return; }
          if (done) break;
          // Headers alone prove nothing: only bytes, a keepalive included, count as a live connection.
          this.signal();
          buffer += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
          let i: number;
          while ((i = buffer.indexOf('\n\n')) >= 0) {
            const chunk = buffer.slice(0, i); buffer = buffer.slice(i + 2);
            if (chunk.startsWith('event: session-ended')) { this.loseAuth(); return; }
            if (chunk.startsWith('event: refresh')) { this.scheduleRefresh(); continue; }
            const data = chunk.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('');
            if (!data) continue;
            // A first stream starts at the hub's current frontier. Read any event inserted since the initial history.
            if (chunk.startsWith('event: hello')) { void this.loadFeed(true); continue; }
            const events = JSON.parse(data) as YardEvent[];
            if (Array.isArray(events) && events.length) {
              this.lastEventId = Math.max(this.lastEventId, events.at(-1)!.id);
              this.pushEvents(events);
              this.scheduleRefresh();
            }
          }
        }
      } catch { /* A dropped, refused or aborted stream is retried below. */ }
      if (!active()) return;
      // Losing a live stream is checked at once, so a stopped hub shows as unreachable within seconds.
      if (this.lose()) void this.refresh();
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS));
    }
  }

  private startWatchdog() {
    this.watchdog ??= setInterval(() => {
      if (this.state.streamAlive && Date.now() - this.lastByteAt > STALE_AFTER_MS) {
        this.lose();
        this.stream?.abort();
      }
    }, 1000);
  }
  private stopWatchdog() { if (this.watchdog !== null) { clearInterval(this.watchdog); this.watchdog = null; } }

  /** Ten-second snapshots while the stream is quiet or a read failed, never while the page is hidden. */
  updatePolling = () => {
    const enabled = this.authed && (!this.state.streamAlive || !!this.state.boardError || !!this.state.feedError) && !document.hidden;
    if (enabled && this.pollTimer === null) this.pollTimer = setInterval(() => {
      void this.refresh();
      void this.loadFeed(true);
    }, POLL_MS);
    else if (!enabled && this.pollTimer !== null) { clearInterval(this.pollTimer); this.pollTimer = null; }
  };

  private onVisibility = () => {
    if (document.hidden) {
      if (this.refreshTimer !== null) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
    } else {
      this.scheduleRefresh();
      if (!this.state.streamAlive) void this.loadFeed(true);
    }
    this.updatePolling();
  };

  private onOnline = () => {
    if (this.stopped) return;
    if (this.state.offlineCached) { void this.restoreDeviceSession(); return; }
    if (this.authed) {
      void this.refresh();
      if (!this.state.streamAlive) void this.loadFeed(true);
    }
  };

  private listenOnline() {
    if (typeof window !== 'undefined') window.addEventListener('online', this.onOnline);
  }

  private unlistenOnline() {
    if (typeof window !== 'undefined') window.removeEventListener('online', this.onOnline);
  }

  start() {
    if (this.mode === 'device') { void this.restoreDeviceSession(); return; }
    this.connect();
  }

  private connect() {
    if (!this.authed) return;
    document.addEventListener('visibilitychange', this.onVisibility);
    this.listenOnline();
    this.startWatchdog();
    this.updatePolling();
    void this.refresh();
    void this.runStream();
  }

  stop() {
    this.stopped = true;
    this.disconnect();
  }

  private disconnect() {
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.unlistenOnline();
    this.deviceRequests?.abort();
    this.deviceRequests = null;
    this.stream?.abort();
    this.stream = null;
    this.stopWatchdog();
    if (this.pollTimer !== null) { clearInterval(this.pollTimer); this.pollTimer = null; }
    if (this.refreshTimer !== null) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
  }

  /** Runs an owner action, then reads the board again so the page shows its effect. */
  async act<T>(method: string, params: object): Promise<T> {
    const result = await this.rpc<T>(method, params);
    void this.refresh();
    if (!this.state.streamAlive) void this.loadFeed(true);
    return result;
  }

  // ---------- offline queued actions ----------

  private updateQueue(next: QueuedAction[]) {
    const scope = this.currentScope;
    if (scope) saveQueuedActions(this.storage, scope, next);
    this.set({ queuedActions: next });
  }

  queueAction(method: string, params: Record<string, unknown>, label: string): QueuedAction {
    if (!this.authed && !this.state.offlineCached) throw new HubError('Sign in to queue an action.');
    if (!isQueueableAction(method, params)) throw new HubError('This action requires a live connection to the hub.');
    if (this.state.queuedActions.length >= MAX_QUEUE) throw new HubError(`At most ${MAX_QUEUE} actions can be queued offline.`);
    const item: QueuedAction = { id: makeQueueId(), method, params, label, queuedAt: Date.now(), status: 'queued' };
    this.updateQueue([...this.state.queuedActions, item]);
    return item;
  }

  /**
   * Runs a safe action immediately when online, or queues it in device-scoped storage when offline so it replays
   * automatically on reconnect. Non-idempotent creations are only queued when already offline before dispatch.
   */
  async queueOrAct<T>(method: string, params: Record<string, unknown>, label: string): Promise<{ queued: true; item: QueuedAction } | { queued: false; result: T }> {
    const isOffline = this.state.offlineCached || linkOf(this.state) === 'offline' || (typeof navigator !== 'undefined' && navigator.onLine === false);
    if (isOffline && isQueueableAction(method, params)) {
      return { queued: true, item: this.queueAction(method, params, label) };
    }
    try {
      const result = await this.act<T>(method, params);
      return { queued: false, result };
    } catch (err) {
      if (err instanceof HubError && err.network && isIdempotentRetryable(method, params)) {
        return { queued: true, item: this.queueAction(method, params, label) };
      }
      throw err;
    }
  }

  discardQueuedAction(id: string) {
    this.updateQueue(this.state.queuedActions.filter((item) => item.id !== id));
  }

  clearQueuedActions() {
    this.updateQueue([]);
  }

  retryQueuedActions() {
    const reset = this.state.queuedActions.map((item) => ({ ...item, status: 'queued' as const, error: undefined }));
    this.updateQueue(reset);
    if (this.state.offlineCached) void this.restoreDeviceSession();
    else void this.flushQueue();
  }

  async flushQueue(): Promise<void> {
    if (this.replaying || !this.authed || this.state.offlineCached) return;
    if (!this.state.queuedActions.some((item) => item.status === 'queued')) return;
    this.replaying = true;
    this.set({ replayingQueue: true });
    let replayedAny = false;
    try {
      while (this.authed && !this.state.offlineCached) {
        const next = this.state.queuedActions.find((item) => item.status === 'queued');
        if (!next) break;
        if (!isQueueableAction(next.method, next.params)) {
          this.updateQueue(this.state.queuedActions.filter((item) => item.id !== next.id));
          continue;
        }
        try {
          await this.rpc(next.method, next.params);
          replayedAny = true;
          if (!this.authed) break;
          this.updateQueue(this.state.queuedActions.filter((item) => item.id !== next.id));
        } catch (err) {
          if (!this.authed) break;
          if (err instanceof HubError && err.network && isIdempotentRetryable(next.method, next.params)) break;
          const message = err instanceof Error ? err.message : 'The hub refused this queued action.';
          this.updateQueue(this.state.queuedActions.map((item) =>
            item.id === next.id ? { ...item, status: 'failed' as const, error: message } : item,
          ));
        }
      }
    } finally {
      this.replaying = false;
      this.set({ replayingQueue: false });
      if (replayedAny && this.authed) {
        void this.refresh();
        if (!this.state.streamAlive) void this.loadFeed(true);
      }
    }
  }

  /** Stop is offered only while the hub reports it can be requested, and is checked again at the moment of the click. */
  async requestStop(taskId: string): Promise<void> {
    const scope = this.scope;
    const registry = await this.rpc<Registry>('registry.list', scope ? { projectId: scope } : {});
    if (scope === this.scope) this.set({ registry, registryAt: Date.now(), registryError: null });
    if (!registry.entries.some((e) => e.taskId === taskId && e.capabilities?.requestStop === true)) {
      throw new HubError('Stop is no longer available for this task. Its latest connection state is under Hub.');
    }
    await this.act('task.control', { id: taskId, action: 'stop', by: 'dashboard' });
  }
}

export function canStop(state: Pick<HubState, 'registry' | 'registryError'>, taskId: string): boolean {
  return !state.registryError && !!state.registry?.entries.some((e) => e.taskId === taskId && e.capabilities?.requestStop === true);
}
