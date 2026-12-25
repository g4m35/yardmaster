/// <reference types="@cloudflare/workers-types" />
import { DurableObject } from 'cloudflare:workers';

export interface Env {
  ASSETS: Fetcher;
  HUB_RELAY: DurableObjectNamespace<HubRelayDO>;
  CODE_DIRECTORY: DurableObjectNamespace<CodeDirectoryDO>;
}

const COOKIE_NAME = '__Host-yardmaster-device';
/** Set by the entry Worker on every hub connection, so a client can never supply it. */
const CLIENT_IP_HEADER = 'x-ym-client-ip';
const HUB_ID_RE = /^[a-z0-9-]{8,64}$/;
const CODE_HASH_RE = /^[a-f0-9]{64}$/;
const TOKEN_RE = /^ymds_[A-Za-z0-9_-]{43}$/;
const RPC_TIMEOUT_MS = 28_000;
const RATE_WINDOW_MS = 5 * 60_000;
const RATE_MAX_PAIR_PER_IP = 15;
/** One access code and a few open invitations; more only helps someone reserving codes in bulk. */
const MAX_CODES_PER_HUB = 16;
const REGISTER_WINDOW_MS = 60 * 60_000;
/** New codes one address may register in an hour, over all its hubs. Codes a hub already holds are free to renew. */
const REGISTER_MAX_PER_IP = 20;
const RENEW_EVERY_MS = 24 * 60 * 60_000;
/** A code whose hub has not renewed it for this long can be taken over, so a lost hub never blocks its owner's code. */
const CODE_OWNER_TTL_MS = 30 * 24 * 60 * 60_000;

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...extraHeaders,
    },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function parseDeviceCookie(req: Request): { hubId: string; token: string } | null {
  const cookieHeader = req.headers.get('cookie') ?? '';
  const prefix = COOKIE_NAME + '=';
  const matches = cookieHeader.split(';').map((s) => s.trim()).filter((s) => s.startsWith(prefix));
  if (matches.length !== 1) return null;
  const raw = matches[0]!.slice(prefix.length);
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const hubId = raw.slice(0, dot);
  const token = raw.slice(dot + 1);
  if (!HUB_ID_RE.test(hubId) || !TOKEN_RE.test(token)) return null;
  return { hubId, token };
}

function makeDeviceCookie(hubId: string, token: string, maxAge: number): string {
  return `${COOKIE_NAME}=${hubId}.${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function clearDeviceCookie(): string {
  return `${COOKIE_NAME}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
}

function sameOriginCheck(req: Request, origin: string, requireOrigin: boolean): boolean {
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const supplied = req.headers.get('origin');
  return supplied === null ? !requireOrigin : supplied === origin;
}

/** The codes a hub sent, bounded so they fit on its socket's attachment; undefined when it sent none at all. */
function savedCodes(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((h): h is string => typeof h === 'string' && CODE_HASH_RE.test(h)).slice(0, MAX_CODES_PER_HUB) : undefined;
}

/** One household or attacker usually controls a whole IPv6 /64, so its addresses share one limit. */
function rateKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const left = head.split(':').filter(Boolean);
  const right = (tail ?? '').split(':').filter(Boolean);
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':');
}

/**
 * Global code-lookup directory (SQLite Durable Object).
 * Maps sha256("ym-cloud-code-v1:" + code) -> hubId without ever storing plaintext codes,
 * and enforces per-IP rate limiting on pairing attempts. A code belongs to the hub that registered it first, so another
 * hub that learns or guesses it cannot receive that owner's pairings. A refusal is silent and counts like a registration,
 * so registering codes neither tells a hub which ones are taken nor lets it try many.
 */
export class CodeDirectoryDO extends DurableObject<Env> {

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS code_routes (
          code_hash TEXT PRIMARY KEY,
          hub_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_code_routes_hub ON code_routes(hub_id);
        CREATE TABLE IF NOT EXISTS attempts (
          bucket TEXT NOT NULL,
          item TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (bucket, item)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_attempts_expiry ON attempts(expires_at);
      `);
    });
  }

  /**
   * Counts one attempt unless the bucket is full. Kept in storage because this object is unloaded after a few quiet
   * seconds, which would reset a limit held in memory. The same item counts once until it expires.
   */
  private allow(bucket: string, item: string, limit: number, windowMs: number, now: number): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM attempts WHERE expires_at <= ?', now);
    const rows = sql.exec<{ item: string }>('SELECT item FROM attempts WHERE bucket = ?', bucket).toArray();
    if (rows.some((row) => row.item === item)) return true;
    if (rows.length >= limit) return false;
    sql.exec('INSERT INTO attempts (bucket, item, expires_at) VALUES (?, ?, ?)', bucket, item, now + windowMs);
    return true;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/sync') {
      const body = await request.json() as { hubId?: string; codeHashes?: unknown; ip?: string };
      if (!body.hubId || !HUB_ID_RE.test(body.hubId) || !Array.isArray(body.codeHashes)) {
        return json({ ok: false, error: 'Invalid sync payload.' }, 400);
      }
      const { hubId } = body;
      const sql = this.ctx.storage.sql;
      const wanted = new Set(body.codeHashes.filter((h): h is string => typeof h === 'string' && CODE_HASH_RE.test(h)).slice(0, MAX_CODES_PER_HUB));
      const now = Date.now();
      const held = new Set(sql.exec<{ code_hash: string }>('SELECT code_hash FROM code_routes WHERE hub_id = ?', hubId).toArray().map((row) => row.code_hash));
      for (const h of held) if (!wanted.has(h)) sql.exec('DELETE FROM code_routes WHERE code_hash = ?', h);
      sql.exec('UPDATE code_routes SET updated_at = ? WHERE hub_id = ?', now, hubId);
      const bucket = 'register ' + (body.ip ? rateKey(body.ip) : hubId);
      for (const h of wanted) {
        if (held.has(h) || !this.allow(bucket, `${hubId} ${h}`, REGISTER_MAX_PER_IP, REGISTER_WINDOW_MS, now)) continue;
        const owner = sql.exec<{ updated_at: number }>('SELECT updated_at FROM code_routes WHERE code_hash = ? LIMIT 1', h).toArray()[0];
        if (owner && now - owner.updated_at < CODE_OWNER_TTL_MS) continue;
        sql.exec('INSERT OR REPLACE INTO code_routes (code_hash, hub_id, updated_at) VALUES (?, ?, ?)', h, hubId, now);
      }
      return json({ ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/lookup') {
      const body = await request.json() as { codeHash?: string; ip?: string };
      // Every attempt counts, found or not: a found code may belong to the caller's own hub, which would make guessing free.
      if (!this.allow('pair ' + rateKey(body.ip || 'unknown'), crypto.randomUUID(), RATE_MAX_PAIR_PER_IP, RATE_WINDOW_MS, Date.now())) {
        return json({ ok: false, error: 'Too many pairing attempts. Wait a few minutes and try again.' }, 429);
      }
      if (!body.codeHash || !CODE_HASH_RE.test(body.codeHash)) {
        return json({ ok: false, error: 'Code not recognized.' }, 404);
      }
      const rows = this.ctx.storage.sql.exec<{ hub_id: string }>('SELECT hub_id FROM code_routes WHERE code_hash = ? LIMIT 1', body.codeHash).toArray();
      const hubId = rows[0]?.hub_id ?? null;
      if (!hubId) {
        return json({ ok: false, error: 'No online hub matches that code.' }, 404);
      }
      return json({ ok: true, hubId });
    }

    return json({ ok: false, error: 'Not found' }, 404);
  }
}

interface PendingRpc {
  resolve: (value: HubRpcResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface HubRpcResponse {
  status: number;
  body: unknown;
  setCookieToken?: string;
  maxAge?: number;
  clearCookie?: boolean;
}

interface HubMeta {
  hubId: string;
  secretHash: string;
  name: string;
  version: string;
  lastSeenAt: number;
}

/**
 * Per-hub Durable Object with WebSocket Hibernation API.
 * Maintains the hub's outbound WSS tunnel, forwards authenticated browser RPCs/pairing,
 * and broadcasts real-time hub events to connected browser SSE streams.
 */
export class HubRelayDO extends DurableObject<Env> {
  private readonly pending = new Map<string, PendingRpc>();
  private readonly streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private readonly encoder = new TextEncoder();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  /**
   * The hub's tunnel, only once it has proven the hub secret. Anyone can open a socket for a hub id, so an unproven one
   * must never receive a browser's pairing code or device token.
   */
  private hubSocket(): WebSocket | null {
    for (const ws of this.ctx.getWebSockets('hub')) {
      if (ws.readyState === WebSocket.OPEN && (ws.deserializeAttachment() as { authed?: boolean } | null)?.authed) return ws;
    }
    return null;
  }

  private async sync(hubId: string, codeHashes: string[], ip: string | undefined): Promise<void> {
    const dir = this.env.CODE_DIRECTORY.get(this.env.CODE_DIRECTORY.idFromName('global'));
    await dir.fetch('https://internal/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hubId, codeHashes, ip }) });
  }

  private async readMeta(): Promise<HubMeta | null> {
    return (await this.ctx.storage.get<HubMeta>('meta')) ?? null;
  }

  private forwardToHub(payload: Record<string, unknown>): Promise<HubRpcResponse> {
    const ws = this.hubSocket();
    if (!ws) {
      return Promise.reject(new Error('Your Yardmaster hub is currently offline. Check that ym hub is running and connected to the cloud relay.'));
    }
    const reqId = crypto.randomUUID();
    return new Promise<HubRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error('Your Yardmaster hub did not respond in time.'));
      }, RPC_TIMEOUT_MS);
      this.pending.set(reqId, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ ...payload, reqId }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(err as Error);
      }
    });
  }

  private broadcastSse(chunk: string): void {
    const bytes = this.encoder.encode(chunk);
    for (const ctrl of [...this.streams]) {
      try {
        ctrl.enqueue(bytes);
      } catch {
        this.streams.delete(ctrl);
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. Outbound WebSocket connection from the user's Yardmaster Hub
    if (url.pathname.startsWith('/relay/hub/')) {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return json({ ok: false, error: 'WebSocket upgrade required.' }, 426);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      // Tag as 'unauthed' until the first auth message succeeds; then store auth metadata in attachment.
      this.ctx.acceptWebSocket(server, ['hub']);
      server.serializeAttachment({ authed: false, hubId: url.pathname.slice('/relay/hub/'.length), ip: request.headers.get(CLIENT_IP_HEADER) ?? undefined });
      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Hub online status check
    if (request.method === 'GET' && url.pathname === '/status') {
      const meta = await this.readMeta();
      return json({
        ok: true,
        online: this.hubSocket() !== null,
        name: meta?.name ?? null,
        version: meta?.version ?? null,
        lastSeenAt: meta?.lastSeenAt ?? null,
      });
    }

    // 3. Browser SSE event stream
    if (request.method === 'GET' && url.pathname === '/stream') {
      const token = request.headers.get('x-ym-token') ?? '';
      const origin = request.headers.get('x-ym-origin') ?? '';
      try {
        const auth = await this.forwardToHub({ type: 'stream_auth', token, origin });
        if (auth.status !== 200) {
          return json(auth.body, auth.status);
        }
      } catch (err) {
        return json({ ok: false, error: (err as Error).message }, 503);
      }

      let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
      let keepalive: ReturnType<typeof setInterval> | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controllerRef = controller;
          this.streams.add(controller);
          controller.enqueue(this.encoder.encode(': connected\n\n'));
          keepalive = setInterval(() => {
            try {
              controller.enqueue(this.encoder.encode(': keepalive\n\n'));
            } catch {
              if (keepalive) clearInterval(keepalive);
              if (controllerRef) this.streams.delete(controllerRef);
            }
          }, 15_000);
        },
        cancel: () => {
          if (keepalive) clearInterval(keepalive);
          if (controllerRef) this.streams.delete(controllerRef);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    }

    // 4. Forwarded RPC / pair / session requests from Worker entrypoint
    if (request.method === 'POST' && url.pathname === '/forward') {
      const payload = await request.json() as Record<string, unknown>;
      try {
        const res = await this.forwardToHub(payload);
        return json(res, 200);
      } catch (err) {
        return json({ status: 503, body: { ok: false, error: (err as Error).message } }, 200);
      }
    }

    return json({ ok: false, error: 'Not found' }, 404);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    const attachment = (ws.deserializeAttachment() as { authed?: boolean; hubId?: string; ip?: string; renewedAt?: number; codeHashes?: string[] } | null) ?? {};

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
      // A tunnel can stay up for weeks without a new sync; its codes must not lapse meanwhile.
      const now = Date.now();
      if (attachment.authed && attachment.hubId && now - (attachment.renewedAt ?? 0) >= RENEW_EVERY_MS) {
        ws.serializeAttachment({ ...attachment, renewedAt: now });
        // The whole sync, so a code the hourly limit held back is tried again. A socket accepted by an older relay has
        // no saved codes; it renews at its next sync.
        if (attachment.codeHashes) await this.sync(attachment.hubId, attachment.codeHashes, attachment.ip);
      }
      return;
    }

    if (msg.type === 'auth') {
      const hubId = typeof msg.hubId === 'string' ? msg.hubId : '';
      const hubSecret = typeof msg.hubSecret === 'string' ? msg.hubSecret : '';
      if (!HUB_ID_RE.test(hubId) || hubSecret.length < 24 || (attachment.hubId && attachment.hubId !== hubId)) {
        ws.send(JSON.stringify({ type: 'auth_err', error: 'Invalid hub identity or secret.' }));
        ws.close(1008, 'invalid auth');
        return;
      }
      const incomingHash = await sha256Hex(`ym-hub-secret-v1:${hubId}:${hubSecret}`);
      const existing = await this.readMeta();
      if (existing && !timingSafeEqualStr(existing.secretHash, incomingHash)) {
        ws.send(JSON.stringify({ type: 'auth_err', error: 'Hub secret does not match this hubId.' }));
        ws.close(1008, 'secret mismatch');
        return;
      }
      // Close any older socket for this hub so only one active tunnel owns the hubId.
      for (const other of this.ctx.getWebSockets('hub')) {
        if (other !== ws) {
          try { other.close(1000, 'superseded'); } catch { /* ignore */ }
        }
      }
      const meta: HubMeta = {
        hubId,
        secretHash: incomingHash,
        name: typeof msg.name === 'string' ? msg.name.slice(0, 120) : hubId,
        version: typeof msg.version === 'string' ? msg.version.slice(0, 32) : '',
        lastSeenAt: Date.now(),
      };
      await this.ctx.storage.put('meta', meta);
      const codeHashes = savedCodes(msg.codeHashes);
      ws.serializeAttachment({ authed: true, hubId, ip: attachment.ip, renewedAt: Date.now(), codeHashes });
      // Answered before the sync, so the time it takes says nothing about whether a code was free.
      ws.send(JSON.stringify({ type: 'auth_ok' }));
      if (codeHashes) await this.sync(hubId, codeHashes, attachment.ip);
      return;
    }

    if (!attachment.authed) {
      ws.close(1008, 'unauthenticated');
      return;
    }

    if (msg.type === 'codes' && Array.isArray(msg.codeHashes) && attachment.hubId) {
      const codeHashes = savedCodes(msg.codeHashes) ?? [];
      ws.serializeAttachment({ ...attachment, codeHashes, renewedAt: Date.now() });
      await this.sync(attachment.hubId, codeHashes, attachment.ip);
      return;
    }

    if (msg.type === 'event') {
      const id = typeof msg.id === 'number' ? msg.id : Date.now();
      this.broadcastSse(`id: ${id}\nevent: change\ndata: ${JSON.stringify({ ts: msg.ts ?? Date.now() })}\n\n`);
      return;
    }

    if (msg.type === 'res' && typeof msg.reqId === 'string') {
      const entry = this.pending.get(msg.reqId);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.reqId);
      entry.resolve({
        status: typeof msg.status === 'number' ? msg.status : 200,
        body: msg.body ?? { ok: false, error: 'Empty hub response.' },
        setCookieToken: typeof msg.setCookieToken === 'string' ? msg.setCookieToken : undefined,
        maxAge: typeof msg.maxAge === 'number' ? msg.maxAge : undefined,
        clearCookie: msg.clearCookie === true,
      });
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as { authed?: boolean; hubId?: string } | null;
    if (attachment?.authed) {
      const meta = await this.readMeta();
      if (meta) await this.ctx.storage.put('meta', { ...meta, lastSeenAt: Date.now() });
    }
    if (!this.hubSocket()) {
      for (const [reqId, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('Yardmaster hub disconnected while handling the request.'));
        this.pending.delete(reqId);
      }
    }
  }

  async webSocketError(): Promise<void> {
    // Handled by webSocketClose.
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    // 1. Outbound hub WebSocket tunnel
    if (url.pathname.startsWith('/relay/hub/')) {
      const hubId = decodeURIComponent(url.pathname.slice('/relay/hub/'.length));
      if (!HUB_ID_RE.test(hubId)) return json({ ok: false, error: 'Invalid hub id.' }, 400);
      const stub = env.HUB_RELAY.get(env.HUB_RELAY.idFromName(hubId));
      const headers = new Headers(request.headers);
      const ip = request.headers.get('cf-connecting-ip');
      if (ip) headers.set(CLIENT_IP_HEADER, ip); else headers.delete(CLIENT_IP_HEADER);
      return stub.fetch(new Request(request, { headers }));
    }

    // 2. Public health check
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return json({ ok: true, name: 'yardmaster-cloud', relay: true });
    }

    // 3. Pair browser device using user-made access code OR one-time pairing code
    if (request.method === 'POST' && url.pathname === '/api/dashboard/pair') {
      if (!sameOriginCheck(request, origin, true)) return json({ ok: false, error: 'Cross-origin requests are denied.' }, 403);
      let input: { code?: unknown; label?: unknown };
      try {
        input = await request.json() as { code?: unknown; label?: unknown };
      } catch {
        return json({ ok: false, error: 'Invalid JSON request.' }, 400);
      }
      const rawCode = typeof input.code === 'string' ? input.code.trim() : '';
      if (!rawCode) return json({ ok: false, error: 'Enter your access or pairing code.' }, 400);

      const codeHash = await sha256Hex(`ym-cloud-code-v1:${rawCode}`);
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
      const dir = env.CODE_DIRECTORY.get(env.CODE_DIRECTORY.idFromName('global'));
      const lookupRes = await dir.fetch('https://internal/lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codeHash, ip }),
      });
      if (!lookupRes.ok) {
        const err = await lookupRes.json().catch(() => ({ error: 'Code not recognized.' })) as { error?: string };
        return json({ ok: false, error: err.error || 'Code is invalid, expired, or your hub is offline.' }, lookupRes.status === 429 ? 429 : 403);
      }
      const { hubId } = await lookupRes.json() as { hubId: string };
      const hub = env.HUB_RELAY.get(env.HUB_RELAY.idFromName(hubId));
      const fwdRes = await hub.fetch('https://internal/forward', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'pair', code: rawCode, label: input.label, origin }),
      });
      const out = await fwdRes.json() as HubRpcResponse;
      const headers: Record<string, string> = {};
      if (out.setCookieToken && out.maxAge) {
        headers['set-cookie'] = makeDeviceCookie(hubId, out.setCookieToken, out.maxAge);
      }
      return json(out.body, out.status, headers);
    }

    // 4. Device session check & sign-out
    if (url.pathname === '/api/dashboard/session') {
      if (!sameOriginCheck(request, origin, request.method !== 'GET')) {
        return json({ ok: false, error: 'Cross-origin requests are denied.' }, 403);
      }
      const cookie = parseDeviceCookie(request);
      if (request.method === 'GET') {
        if (!cookie) return json({ ok: false, error: 'Pair this device to open the dashboard.' }, 401);
        const hub = env.HUB_RELAY.get(env.HUB_RELAY.idFromName(cookie.hubId));
        const fwdRes = await hub.fetch('https://internal/forward', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'session_get', token: cookie.token, origin }),
        });
        const out = await fwdRes.json() as HubRpcResponse;
        return json(out.body, out.status);
      }
      if (request.method === 'DELETE') {
        if (cookie) {
          const hub = env.HUB_RELAY.get(env.HUB_RELAY.idFromName(cookie.hubId));
          await hub.fetch('https://internal/forward', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'session_delete', token: cookie.token, origin }),
          }).catch(() => undefined);
        }
        return json({ ok: true, result: null }, 200, { 'set-cookie': clearDeviceCookie() });
      }
      return json({ ok: false, error: 'Method not allowed.' }, 405);
    }

    // 5. Authenticated RPC forwarding
    const rpcMatch = url.pathname.match(/^\/api\/rpc\/([\w.]+)$/);
    if (rpcMatch && request.method === 'POST') {
      if (!sameOriginCheck(request, origin, true)) return json({ ok: false, error: 'Cross-origin requests are denied.' }, 403);
      const cookie = parseDeviceCookie(request);
      if (!cookie) return json({ ok: false, error: 'Pair this device to open the dashboard.' }, 401);
      let params: unknown = {};
      try {
        const text = await request.text();
        if (text.trim()) params = JSON.parse(text);
      } catch {
        return json({ ok: false, error: 'Invalid JSON request.' }, 400);
      }
      const hub = env.HUB_RELAY.get(env.HUB_RELAY.idFromName(cookie.hubId));
      const fwdRes = await hub.fetch('https://internal/forward', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'rpc',
          method: rpcMatch[1],
          params,
          token: cookie.token,
          deviceHeader: request.headers.get('x-yardmaster-device') ?? undefined,
          origin,
        }),
      });
      const out = await fwdRes.json() as HubRpcResponse;
      return json(out.body, out.status);
    }

    // 6. Authenticated live SSE event stream
    if (url.pathname === '/api/stream' && request.method === 'GET') {
      if (!sameOriginCheck(request, origin, false)) return json({ ok: false, error: 'Cross-origin requests are denied.' }, 403);
      const cookie = parseDeviceCookie(request);
      if (!cookie) return json({ ok: false, error: 'Pair this device to open the dashboard.' }, 401);
      const hub = env.HUB_RELAY.get(env.HUB_RELAY.idFromName(cookie.hubId));
      return hub.fetch('https://internal/stream', {
        method: 'GET',
        headers: {
          'x-ym-token': cookie.token,
          'x-ym-origin': origin,
        },
      });
    }

    // 7. Always-On Dashboard static assets
    if (request.method === 'GET' && url.pathname === '/licenses') {
      const res = await env.ASSETS.fetch(new Request(new URL('/THIRD_PARTY_NOTICES.txt', origin), request));
      return new Response(res.body, {
        status: res.status,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
      const res = await env.ASSETS.fetch(new Request(new URL('/index.html', origin), request));
      return new Response(request.method === 'HEAD' ? null : res.body, {
        status: res.status,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        },
      });
    }

    return env.ASSETS.fetch(request);
  },
};
