import { hostname } from 'node:os';
import { allowsDashboardRpc, DashboardPairInput } from './dashboard-auth.ts';
import type { DashboardSessions } from './dashboard-session.ts';
import { readCloudConfig, type CloudConfig, type CloudStatus } from './cloud-config.ts';
import { dispatch, type Methods } from './api.ts';
import { VERSION } from './version.ts';

type InboundMessage =
  | { type: 'auth_ok'; url?: string }
  | { type: 'auth_err'; error?: string }
  | { type: 'pong' }
  | { type: 'pair'; reqId: string; code: unknown; label: unknown; origin: string }
  | { type: 'session_get'; reqId: string; token: string; origin: string }
  | { type: 'session_delete'; reqId: string; token: string; origin: string }
  | { type: 'stream_auth'; reqId: string; token: string; origin: string }
  | { type: 'rpc'; reqId: string; method: string; params: unknown; token: string; deviceHeader?: string; origin: string };

export interface RelayClientDeps {
  sessions: DashboardSessions;
  methods: Methods;
  onLog?: (level: 'info' | 'warn', message: string) => void;
}

/**
 * Maintains an outbound WebSocket tunnel from this Yardmaster Hub to the Always-On Cloud Relay.
 * Zero open ports, zero firewall rules, and every browser RPC still passes through this hub's
 * own DashboardSessions + allowsDashboardRpc + dispatch security boundaries.
 */
export class CloudRelayClient {
  private readonly deps: RelayClientDeps;
  private cfg: CloudConfig | null = null;
  private ws: WebSocket | null = null;
  private stopped = false;
  private connected = false;
  private lastConnectedAt: number | null = null;
  private lastError: string | null = null;
  private retryMs = 1500;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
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
    this.retryMs = 1500;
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
      url: cfg?.url ?? null,
      hubId: cfg?.hubId ?? null,
      hasAccessCode: this.deps.sessions.hasAccessCode(),
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
    };
  }

  /** Push active code lookup hashes (user-made code + active invites) to the relay immediately. */
  syncCodes(): void {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.send({ type: 'codes', codeHashes: this.deps.sessions.activeLookupHashes() });
  }

  /** Notify remote browsers watching /api/stream that hub state changed. */
  notifyChange(): void {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.send({ type: 'event', id: ++this.eventSeq, ts: Date.now() });
  }

  private send(payload: object): void {
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(payload));
      }
    } catch { /* socket close handler schedules reconnect */ }
  }

  private disconnectSocket(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.connected = false;
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try { old.close(); } catch { /* ignore */ }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || !this.cfg?.enabled || this.reconnectTimer) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(15_000, Math.round(this.retryMs * 1.8));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && this.cfg?.enabled) this.connect();
    }, wait);
  }

  private connect(): void {
    const cfg = this.cfg;
    if (!cfg?.enabled || this.stopped) return;
    this.disconnectSocket();
    const wsBase = cfg.url.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
    const endpoint = `${wsBase}/relay/hub/${encodeURIComponent(cfg.hubId)}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(endpoint);
    } catch (err) {
      this.lastError = (err as Error).message;
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.send({
        type: 'auth',
        hubId: cfg.hubId,
        hubSecret: cfg.hubSecret,
        name: hostname(),
        version: VERSION,
        codeHashes: this.deps.sessions.activeLookupHashes(),
      });
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      let msg: InboundMessage;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')) as InboundMessage;
      } catch {
        return;
      }
      void this.handleMessage(msg);
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      if (!this.stopped && ev.code !== 1000 && !this.lastError) {
        this.lastError = `Disconnected (code ${ev.code})`;
      }
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.lastError = 'Cloud relay connection error; retrying.';
    });
  }

  private async handleMessage(msg: InboundMessage): Promise<void> {
    if (msg.type === 'pong') return;
    if (msg.type === 'auth_ok') {
      this.connected = true;
      this.lastConnectedAt = Date.now();
      this.lastError = null;
      this.retryMs = 1500;
      this.deps.onLog?.('info', `Connected to Yardmaster Cloud relay (${this.cfg?.url ?? ''}).`);
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.send({ type: 'ping' }), 25_000);
      return;
    }
    if (msg.type === 'auth_err') {
      this.connected = false;
      this.lastError = msg.error || 'Cloud relay rejected hub credentials.';
      this.deps.onLog?.('warn', `Cloud relay auth failed: ${this.lastError}`);
      return;
    }
    if (msg.type === 'pair') {
      const parsed = DashboardPairInput.safeParse({ code: msg.code, label: msg.label });
      if (!parsed.success) {
        this.send({ type: 'res', reqId: msg.reqId, status: 400, body: { ok: false, error: 'Enter a device name and a valid access or pairing code.' } });
        return;
      }
      const redeemed = this.deps.sessions.redeem(parsed.data.code, parsed.data.label, msg.origin);
      if (!redeemed) {
        this.send({ type: 'res', reqId: msg.reqId, status: 403, body: { ok: false, error: 'Code is invalid, expired, revoked, or already used.' } });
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
      const identity = this.deps.sessions.authenticate(msg.token, msg.origin);
      this.send({
        type: 'res',
        reqId: msg.reqId,
        status: identity ? 200 : 401,
        body: identity ? { ok: true, result: identity } : { ok: false, error: 'Pair this device to open the dashboard.' },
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
