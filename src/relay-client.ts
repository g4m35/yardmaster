import { hostname } from 'node:os';
import { allowsDashboardRpc, DashboardPairInput } from './dashboard-auth.ts';
import type { DashboardSessions } from './dashboard-session.ts';
import type { RelayFeed } from './event-stream.ts';
import { readCloudConfig, type CloudConfig, type CloudStatus } from './cloud-config.ts';
import { dispatch, type Methods } from './api.ts';
import type { MachineGateway } from './machine-gateway.ts';
import { Traffic } from './socket-traffic.ts';
import { VERSION } from './version.ts';

type InboundMessage =
  | { type: 'auth_ok'; features?: unknown; watching?: unknown }
  | { type: 'auth_err'; error?: string }
  | { type: 'pong' }
  | { type: 'watching'; devices?: unknown }
  | { type: 'machine_open'; channel?: unknown }
  | { type: 'machine_close'; channel?: unknown }
  | { type: 'pair'; reqId: string; code: unknown; label: unknown; origin: string }
  | { type: 'session_get'; reqId: string; token: string; origin: string }
  | { type: 'session_delete'; reqId: string; token: string; origin: string }
  | { type: 'stream_auth'; reqId: string; token: string; origin: string }
  | { type: 'rpc'; reqId: string; method: string; params: unknown; token: string; deviceHeader?: string; origin: string };

export interface RelayClientDeps {
  sessions: DashboardSessions;
  methods: Methods;
  feed: RelayFeed;
  /** Serves joined computers. Their messages are sealed; this client only carries them. */
  machines?: MachineGateway;
  onLog?: (level: 'info' | 'warn', message: string) => void;
  /** Tests connect to a relay in memory. */
  openSocket?: (url: string) => WebSocket;
}

const TICK_MS = 2_000;
/** The clock moved this far between two ticks: the computer slept and its old connection is gone, or the time was corrected and no ping would be due for long. */
export const SLEPT_MS = 20_000;
const PING_EVERY_MS = 25_000;
const PONG_WITHIN_MS = 10_000;
const CONNECT_WITHIN_MS = 10_000;
const RETRY_MIN_MS = 1_500;
const RETRY_MAX_MS = 30_000;
/** A relay that refuses this hub will not change its mind in seconds. */
const REFUSED_RETRY_MS = 5 * 60_000;
/** Relays from before event batches only pass on "something changed". */
const CHANGE_EVERY_MS = 4_000;
/** Joined computers find this hub again within moments of a shorter break, so it cost them nothing that counts. */
const LONG_BREAK_MS = 60_000;

const CHANNEL = /^[0-9a-f]{16}$/;
const CHANNEL_BYTES = 8;

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/**
 * Keeps an outgoing WebSocket tunnel from this hub to the relay, so no port has to be open. Every browser request still
 * passes this hub's own DashboardSessions, allowsDashboardRpc and dispatch checks.
 */
export class CloudRelayClient {
  private readonly deps: RelayClientDeps;
  private cfg: CloudConfig | null = null;
  private ws: WebSocket | null = null;
  private traffic = new Traffic();
  private stopped = false;
  private connected = false;
  private lastConnectedAt: number | null = null;
  private lostAt = 0;
  /** When the last long break ended. */
  private backAt = 0;
  private lastError: string | null = null;
  private refused = false;
  private retryMs = RETRY_MIN_MS;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private changeTimer: NodeJS.Timeout | null = null;
  private changedAgain = false;
  private ticker: NodeJS.Timeout | null = null;
  private tickedAt = 0;
  private openedAt = 0;
  private pingedAt = 0;
  private answered = true;
  private batches = false;
  private carriesMachines = false;
  /** Devices with a page open. Events are read and sent only while there is one. */
  private watching = new Set<string>();
  private eventSeq = 0;

  constructor(deps: RelayClientDeps) {
    this.deps = deps;
  }

  start(): void {
    this.stopped = false;
    this.cfg = readCloudConfig();
    if (!this.cfg?.enabled) return;
    this.connect();
  }

  reload(): CloudStatus {
    this.disconnectSocket();
    this.cfg = readCloudConfig();
    this.lastError = null;
    this.refused = false;
    this.retryMs = RETRY_MIN_MS;
    if (this.cfg?.enabled && !this.stopped) {
      this.connect();
    }
    return this.status();
  }

  stop(): void {
    this.stopped = true;
    this.disconnectSocket();
  }

  status(): CloudStatus {
    const cfg = this.cfg ?? readCloudConfig();
    return {
      enabled: Boolean(cfg?.enabled),
      connected: this.connected,
      machines: this.connected && this.carriesMachines,
      url: cfg?.url ?? null,
      hubId: cfg?.hubId ?? null,
      hasAccessCode: this.deps.sessions.hasAccessCode(),
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
    };
  }

  /** Since when joined computers could reach this hub through the relay: from now on at best, while it is not connected. */
  reachableSince(): number {
    if (!this.cfg?.enabled) return 0;
    return this.connected ? this.backAt : Date.now();
  }

  /** Push active code lookup hashes (user-made code + active invites) to the relay immediately. */
  syncCodes(): void {
    if (this.connected) this.send({ type: 'codes', codeHashes: this.deps.sessions.activeLookupHashes() });
  }

  /** Tells an older relay that something changed. A newer one is sent the events themselves, on the tick. */
  notifyChange(): void {
    if (!this.connected || this.batches) return;
    if (this.changeTimer) { this.changedAgain = true; return; }
    this.send({ type: 'event', id: ++this.eventSeq, ts: Date.now() });
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      if (!this.changedAgain) return;
      this.changedAgain = false;
      this.notifyChange();
    }, CHANGE_EVERY_MS);
  }

  private send(payload: object): void {
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        const text = JSON.stringify(payload);
        this.ws.send(text);
        this.traffic.sent(text.length, this.ws.bufferedAmount);
      }
    } catch { /* socket close handler schedules reconnect */ }
  }

  private disconnectSocket(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.changeTimer) { clearTimeout(this.changeTimer); this.changeTimer = null; }
    if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
    if (this.connected) this.lostAt = Date.now();
    this.connected = false;
    this.batches = false;
    this.carriesMachines = false;
    this.deps.machines?.detach();
    this.watching.clear();
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      // Closing a dead connection can hang, so nothing waits for it.
      try { old.close(); } catch { /* ignore */ }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || !this.cfg?.enabled || this.reconnectTimer) return;
    // Spread out, so hubs that lost the same relay do not all return in the same second.
    const wait = (this.refused ? REFUSED_RETRY_MS : this.retryMs) * (1 + Math.random() * 0.3);
    this.retryMs = Math.min(RETRY_MAX_MS, Math.round(this.retryMs * 1.8));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && this.cfg?.enabled) this.connect();
    }, wait);
  }

  /** Leaves a connection that no longer answers. The operating system can take many minutes to notice one. */
  private abandon(reason: string, how = reason): void {
    const lost = this.connected;
    this.disconnectSocket();
    this.lastError = reason;
    this.scheduleReconnect();
    if (lost) this.logBreak(how);
  }

  /** The technical side of each break, once, so that a bad network can be recognised later. */
  private logBreak(how: string): void {
    const line = `Remote access lost its connection to the relay: ${this.traffic.describe(how)}.`;
    try { this.deps.onLog?.('info', line); } catch { console.error(line); }
  }

  private tick(): void {
    const now = Date.now();
    const slept = Math.abs(now - this.tickedAt) > SLEPT_MS;
    this.tickedAt = now;
    if (slept) {
      this.retryMs = RETRY_MIN_MS;
      if (this.connected) this.logBreak('this computer slept, or its clock changed');
      this.connect();
      return;
    }
    if (!this.connected) {
      if (now - this.openedAt > CONNECT_WITHIN_MS) this.abandon(this.refused && this.lastError ? this.lastError : 'The relay did not answer. Trying again.');
      return;
    }
    if (this.ws && this.ws.readyState > WebSocket.OPEN) {
      // Node says so only once the network connection under it has ended, which can take long after a closing frame.
      this.abandon('The relay closed the connection. Trying again.', 'closed by the relay');
      return;
    }
    if (!this.answered && now - this.pingedAt > PONG_WITHIN_MS) {
      this.abandon('The connection to the relay was lost. Trying again.', 'no answer to a ping');
      return;
    }
    if (now - this.pingedAt >= PING_EVERY_MS) {
      this.pingedAt = now;
      this.answered = false;
      // Exactly this text: the relay's platform answers it without waking the relay.
      this.send({ type: 'ping' });
    }
    this.sendEvents();
  }

  private sendEvents(): void {
    if (!this.batches || !this.watching.size) return;
    for (const deviceId of [...this.watching]) if (!this.deps.sessions.active(deviceId)) {
      this.watching.delete(deviceId);
      this.send({ type: 'session_end', deviceId });
    }
    const batch = this.watching.size ? this.deps.feed.next() : null;
    if (batch) this.send({ type: 'events', ...batch });
  }

  private watch(devices: string[]): void {
    if (!this.watching.size && devices.length) this.deps.feed.start();
    this.watching = new Set(devices);
  }

  private connect(): void {
    const cfg = this.cfg;
    if (!cfg?.enabled || this.stopped) return;
    this.disconnectSocket();
    this.openedAt = this.tickedAt = Date.now();
    this.answered = true;
    const wsBase = cfg.url.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
    const endpoint = `${wsBase}/relay/hub/${encodeURIComponent(cfg.hubId)}`;
    let ws: WebSocket;
    try {
      ws = this.deps.openSocket?.(endpoint) ?? new WebSocket(endpoint);
    } catch (err) {
      this.abandon((err as Error).message);
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.traffic = new Traffic();
    this.ticker = setInterval(() => this.tick(), TICK_MS);

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.send({
        type: 'auth',
        hubId: cfg.hubId,
        hubSecret: cfg.hubSecret,
        name: hostname(),
        version: VERSION,
        features: this.deps.machines ? ['machines'] : [],
        codeHashes: this.deps.sessions.activeLookupHashes(),
      });
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      this.answered = true;
      this.traffic.got(ev.data as string | ArrayBuffer);
      if (typeof ev.data !== 'string') {
        const message = Buffer.from(ev.data as ArrayBuffer);
        if (message.length > CHANNEL_BYTES) this.deps.machines?.receive(message.toString('hex', 0, CHANNEL_BYTES), message.subarray(CHANNEL_BYTES));
        return;
      }
      let msg: InboundMessage;
      try {
        msg = JSON.parse(ev.data) as InboundMessage;
      } catch {
        return;
      }
      void this.handleMessage(msg).catch((err: unknown) => this.answerFailure(msg, err));
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.abandon(this.lastError ?? `The relay closed the connection (code ${ev.code}). Trying again.`, `close code ${ev.code}`);
    });

    ws.addEventListener('error', (ev) => {
      if (this.ws !== ws) return;
      this.traffic.failed(ev);
      this.lastError = 'The relay could not be reached. Trying again.';
    });
  }

  private carryMachines(hubId: string): void {
    const { ws, traffic } = this;
    this.deps.machines?.attach({
      hubId,
      send: (channel, sealed) => {
        if (ws?.readyState !== WebSocket.OPEN) return;
        ws.send(Buffer.concat([Buffer.from(channel, 'hex'), sealed]));
        traffic.sent(CHANNEL_BYTES + sealed.length, ws.bufferedAmount);
      },
      close: (channel, code) => this.send({ type: 'machine_close', channel, code }),
      ready: (channel) => this.send({ type: 'machine_ready', channel }),
    });
  }

  /** One request that failed must not end the hub. Written to the console: the hub's own log is in the database that may have failed. */
  private answerFailure(msg: InboundMessage, err: unknown): void {
    console.error(`Remote access could not handle a ${msg.type} message: ${(err as Error).message}`);
    if ('reqId' in msg) this.send({ type: 'res', reqId: msg.reqId, status: 500, body: { ok: false, error: 'Your hub could not do this. Try again in a moment.' } });
  }

  private async handleMessage(msg: InboundMessage): Promise<void> {
    if (msg.type === 'pong') return;
    if (msg.type === 'auth_ok') {
      this.connected = true;
      this.pingedAt = this.lastConnectedAt = Date.now();
      if (this.lastConnectedAt - this.lostAt >= LONG_BREAK_MS) this.backAt = this.lastConnectedAt;
      this.lastError = null;
      this.refused = false;
      this.retryMs = RETRY_MIN_MS;
      this.batches = strings(msg.features).includes('events');
      this.carriesMachines = strings(msg.features).includes('machines');
      if (this.carriesMachines) this.carryMachines(this.cfg!.hubId);
      this.watch(strings(msg.watching));
      this.deps.onLog?.('info', `Remote access is connected (${this.cfg?.url ?? ''}).`);
      return;
    }
    if (msg.type === 'auth_err') {
      this.connected = false;
      this.refused = true;
      this.lastError = msg.error || 'The relay refused this hub.';
      this.deps.onLog?.('warn', `Remote access could not connect: ${this.lastError}`);
      return;
    }
    if (msg.type === 'machine_open' || msg.type === 'machine_close') {
      if (typeof msg.channel !== 'string' || !CHANNEL.test(msg.channel)) return;
      if (msg.type === 'machine_open') this.deps.machines?.opened(msg.channel);
      else this.deps.machines?.closed(msg.channel);
      return;
    }
    if (msg.type === 'watching') {
      this.watch(strings(msg.devices));
      return;
    }
    if (msg.type === 'pair') {
      const parsed = DashboardPairInput.safeParse({ code: msg.code, label: msg.label });
      if (!parsed.success) {
        this.send({ type: 'res', reqId: msg.reqId, status: 400, body: { ok: false, error: 'Enter your code and a name for this device.' } });
        return;
      }
      const redeemed = this.deps.sessions.redeem(parsed.data.code, parsed.data.label, msg.origin);
      if (!redeemed) {
        this.send({ type: 'res', reqId: msg.reqId, status: 403, body: { ok: false, error: 'That code did not work. It may have expired or been used already. Make a new one on your hub computer with ym cloud invite.' } });
        return;
      }
      // Refresh active lookup hashes (one-time invites are now consumed).
      this.syncCodes();
      const maxAge = Math.max(1, Math.floor((redeemed.identity.expiresAt - Date.now()) / 1000));
      this.send({
        type: 'res',
        reqId: msg.reqId,
        status: 200,
        body: { ok: true, result: redeemed.identity },
        setCookieToken: redeemed.token,
        maxAge,
      });
      return;
    }
    if (msg.type === 'session_get') {
      const session = this.deps.sessions.renew(msg.token, msg.origin);
      this.send({
        type: 'res',
        reqId: msg.reqId,
        status: session ? 200 : 401,
        body: session ? { ok: true, result: session.identity } : { ok: false, error: 'Pair this device to open the dashboard.' },
        ...(session?.maxAge ? { setCookieToken: msg.token, maxAge: session.maxAge } : {}),
      });
      return;
    }
    if (msg.type === 'session_delete') {
      const identity = this.deps.sessions.authenticate(msg.token, msg.origin);
      if (identity) this.deps.sessions.revoke(identity.deviceId, false);
      this.send({
        type: 'res',
        reqId: msg.reqId,
        status: 200,
        body: { ok: true, result: null },
        clearCookie: true,
      });
      return;
    }
    if (msg.type === 'stream_auth') {
      const identity = this.deps.sessions.authenticate(msg.token, msg.origin);
      // From here, not from the relay's list that follows: nothing may be missed while the page connects.
      if (identity) this.watch([...this.watching, identity.deviceId]);
      this.send({
        type: 'res',
        reqId: msg.reqId,
        status: identity ? 200 : 401,
        body: identity ? { ok: true, deviceId: identity.deviceId } : { ok: false, error: 'Pair this device to open the dashboard.' },
      });
      return;
    }
    if (msg.type === 'rpc') {
      const identity = this.deps.sessions.authenticate(msg.token, msg.origin);
      if (!identity) {
        this.send({ type: 'res', reqId: msg.reqId, status: 401, body: { ok: false, error: 'Pair this device to open the dashboard.' } });
        return;
      }
      if (msg.deviceHeader !== undefined && msg.deviceHeader !== identity.deviceId) {
        this.send({ type: 'res', reqId: msg.reqId, status: 401, body: { ok: false, error: 'Pair this device to open the dashboard.' } });
        return;
      }
      if (!allowsDashboardRpc(msg.method, msg.params)) {
        this.send({ type: 'res', reqId: msg.reqId, status: 403, body: { ok: false, error: 'This action is unavailable to paired dashboard devices.' } });
        return;
      }
      try {
        const result = await dispatch(this.deps.methods, msg.method, msg.params);
        if (!this.deps.sessions.active(identity.deviceId)) {
          this.send({ type: 'res', reqId: msg.reqId, status: 401, body: { ok: false, error: 'Pair this device to open the dashboard.' } });
          return;
        }
        this.send({ type: 'res', reqId: msg.reqId, status: 200, body: { ok: true, result: result ?? null } });
      } catch (err) {
        this.send({ type: 'res', reqId: msg.reqId, status: 200, body: { ok: false, error: (err as Error).message } });
      }
    }
  }
}
