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
/** The page waits 10 seconds for a session check or a pairing, so those must be answered before that. */
const ACCESS_TIMEOUT_MS = 8_000;
const RPC_TIMEOUT_MS = 28_000;
/** Exactly what every hub version sends, so the platform can answer it while this object sleeps. */
const PING = '{"type":"ping"}';
const PONG = '{"type":"pong"}';
/** A hub pings every 25 seconds. After one missed ping, answers are awaited only briefly; after two, it counts as offline. */
const HUB_QUIET_MS = 35_000;
const HUB_SILENT_MS = 60_000;
/** Older pages drop a stream after five seconds without bytes. */
const STREAM_KEEPALIVE_MS = 2_500;
/** Hubs from before event batches announce every change on its own; pages hear about them at most this often. */
const CHANGE_EVERY_MS = 4_000;
const MAX_EVENTS_PER_BATCH = 200;
/** Close codes a page understands. The page reads the board to learn why its hub is away. */
const CLOSE_SESSION_ENDED = 4401;
const CLOSE_HUB_AWAY = 4503;
/** A joined computer learns why it was turned away the same way. src/machine-channel.ts has the words for each. */
const CLOSE_HUB_OLD = 4426;
const CLOSE_TOO_MANY = 4429;
const CLOSE_REFUSED = 4400;
/**
 * Joined computers per hub, and per network, so nobody can use up a hub by opening connections to it. Connections that
 * the hub has not confirmed yet have their own few places, and give them up to newer ones: a computer signs in at once.
 */
const MAX_MACHINES = 64;
const MAX_WAITING_MACHINES = 16;
const MAX_MACHINES_PER_NETWORK = 16;
const MAX_KNOCKS_PER_NETWORK = 60;
/** The longest message the machines' protocol makes (src/noise.ts). */
const MAX_MACHINE_MESSAGE = 65_535;
const CHANNEL_BYTES = 8;
/**
 * A hub that was here this recently is likely between two connections. A computer that says it can wait is kept until the
 * hub is back, which costs nothing while this object sleeps, and is quicker and calmer than asking again and again.
 */
const HUB_RECENT_MS = 2 * 60_000;
/** Computers stop waiting by themselves long before this. One that does not gives its place back. */
const MAX_WAIT_MS = 60_000;
/** The first message of the machines' protocol has 48 bytes. Longer ones are not kept for the hub's return. */
const MAX_HELLO = 256;
/** Tells a page that this relay offers the socket stream; a page opened straight from a hub never sees it. */
const LIVE_HEADER = { 'x-yardmaster-live': 'socket' };
const RATE_WINDOW_MS = 5 * 60_000;
const RATE_MAX_PAIR_PER_IP = 15;
/** One access code and a few open invitations; more only helps someone reserving codes in bulk. */
const MAX_CODES_PER_HUB = 16;
const REGISTER_WINDOW_MS = 60 * 60_000;
/** New codes one address may register in an hour, over all its hubs. Codes a hub already holds are free to renew. */
const REGISTER_MAX_PER_IP = 20;
const RENEW_EVERY_MS = 24 * 60 * 60_000;
const RENEW_RETRY_MS = 60 * 60_000;
/** A code whose hub has not renewed it for this long can be taken over, so a lost hub never blocks its owner's code. */
const CODE_OWNER_TTL_MS = 30 * 24 * 60 * 60_000;

const UNKNOWN_CODE = 'That code did not work. If you just made it, try again in a minute. If not, check it or make a new one on your hub computer with ym cloud invite.';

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
  return toHex(new Uint8Array(digest));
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

/** A new or renewed session sends its cookie; the hub decides when. */
function deviceHeaders(hubId: string, out: HubRpcResponse): Record<string, string> {
  return out.setCookieToken && out.maxAge && TOKEN_RE.test(out.setCookieToken)
    ? { ...LIVE_HEADER, 'set-cookie': makeDeviceCookie(hubId, out.setCookieToken, out.maxAge) } : LIVE_HEADER;
}

const toHex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string): Uint8Array => Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));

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
  return ip.includes(':') ? ipv6Groups(ip).slice(0, 4).join(':') : ip;
}

/** Like rateKey, but for a limit on open connections, where the /56 that providers commonly hand out counts as one. */
function networkKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [a, b, c, d = '0'] = ipv6Groups(ip);
  return [a, b, c, (parseInt(d, 16) >> 8).toString(16)].join(':');
}

function ipv6Groups(ip: string): string[] {
  const [head = '', tail] = ip.toLowerCase().split('::');
  const left = head.split(':').filter(Boolean);
  const right = (tail ?? '').split(':').filter(Boolean);
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.map((group) => group.replace(/^0+(?=.)/, ''));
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
        return json({ ok: false, error: 'Too many tries. Wait five minutes and try again.' }, 429);
      }
      if (!body.codeHash || !CODE_HASH_RE.test(body.codeHash)) {
        return json({ ok: false, error: UNKNOWN_CODE }, 404);
      }
      const rows = this.ctx.storage.sql.exec<{ hub_id: string }>('SELECT hub_id FROM code_routes WHERE code_hash = ? LIMIT 1', body.codeHash).toArray();
      const hubId = rows[0]?.hub_id ?? null;
      if (!hubId) {
        return json({ ok: false, error: UNKNOWN_CODE }, 404);
      }
      return json({ ok: true, hubId });
    }

    return json({ ok: false, error: 'Not found' }, 404);
  }
}

/** Why a hub could not answer. Pages get this code and a general sentence, never details: the relay cannot check a device while its hub is away. */
type HubProblem = 'hub_offline' | 'hub_timeout' | 'hub_disconnected';

const PROBLEM_TEXT: Record<HubProblem, string> = {
  hub_offline: 'Your hub computer is offline. It may be asleep, or Yardmaster is not running there.',
  hub_timeout: 'Your hub computer did not answer in time. Try again in a moment.',
  hub_disconnected: 'Your hub computer went offline before it answered. Try again when it is back.',
};

class HubUnavailable extends Error {
  readonly code: HubProblem;
  constructor(code: HubProblem) { super(PROBLEM_TEXT[code]); this.code = code; }
}

function unavailable(err: unknown): { ok: false; code: HubProblem; error: string } {
  const code = err instanceof HubUnavailable ? err.code : 'hub_disconnected';
  return { ok: false, code, error: PROBLEM_TEXT[code] };
}

/** What the relay remembers about a hub's tunnel. `authedAt` and `alarm` are missing on one accepted by an earlier relay. */
interface HubAttachment {
  authed?: boolean;
  hubId?: string;
  ip?: string;
  authedAt?: number;
  /** The last ping that reached this object instead of being answered by the platform. */
  pingedAt?: number;
  codeHashes?: string[];
  alarm?: boolean;
  /** Whether this hub's version can serve joined computers. Missing on a tunnel accepted by an earlier relay, which never asked. */
  machines?: boolean;
}

interface PageAttachment { deviceId: string }

interface MachineAttachment {
  channel: string; network: string; openedAt: number; ready: boolean;
  /** Set for a computer that can wait for a hub that is between two connections. */
  waits?: boolean;
  /** Its first message, in hex, until a hub answers it. A hub that comes back over a new tunnel is given it again. */
  hello?: string;
  /** The hub answered, so the two share keys that a new tunnel's hub does not have. */
  answered?: boolean;
}

interface PageStream { controller: ReadableStreamDefaultController<Uint8Array>; deviceId: string; end(): void }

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
 * Per-hub Durable Object on the WebSocket Hibernation API. It holds the hub's outgoing tunnel, passes browser requests
 * through it, and sends the hub's events to the pages that are open. Pages use hibernating sockets too, so the object
 * sleeps between events; only a page from before them holds it awake with an event stream.
 *
 * Joined computers each get a channel through the same tunnel. What they and the hub say is sealed between the two, so
 * the relay only moves bytes: it can see addresses, sizes and times, and nothing else.
 */
export class HubRelayDO extends DurableObject<Env> {
  private readonly pending = new Map<string, PendingRpc>();
  private readonly streams = new Set<PageStream>();
  private readonly encoder = new TextEncoder();
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private changedAt = 0;
  /** Recent connections per network. In memory: someone who keeps knocking also keeps this object awake. */
  private readonly knocks = new Map<string, number[]>();
  private syncing: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    // A sleeping tunnel survives a relay update. One accepted by an earlier relay counted on its pings to renew codes.
    const adopted = this.hubTunnels().filter(({ attachment }) => attachment.authed && !attachment.alarm);
    if (adopted.length) void this.ctx.blockConcurrencyWhile(async () => {
      for (const { ws, attachment } of adopted) ws.serializeAttachment({ ...attachment, alarm: true });
      await this.ctx.storage.setAlarm(Date.now() + RENEW_EVERY_MS);
    });
  }

  private hubTunnels(): { ws: WebSocket; attachment: HubAttachment }[] {
    return this.ctx.getWebSockets('hub').map((ws) => ({ ws, attachment: (ws.deserializeAttachment() as HubAttachment | null) ?? {} }));
  }

  /** How long a tunnel has been silent. One with no record at all came from an earlier relay and is trusted until its next ping. */
  private quietFor(ws: WebSocket, attachment: HubAttachment): number {
    const answered = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    const heard = Math.max(answered, attachment.pingedAt ?? 0, attachment.authedAt ?? 0);
    return heard ? Date.now() - heard : 0;
  }

  /**
   * The hub's tunnel, only once it has proven the hub secret. Anyone can open a socket for a hub id, so an unproven one
   * must never receive a browser's pairing code or device token. A silent one belongs to a computer that is asleep or
   * has changed networks, and would only make the browser wait.
   */
  private hubSocket(): { ws: WebSocket; quiet: number; machines: boolean | undefined } | null {
    // The newest first: the platform can go on listing an earlier tunnel that broke without a word, and sending to it
    // loses the message silently.
    const proven = this.hubTunnels().filter(({ ws, attachment }) => ws.readyState === WebSocket.OPEN && attachment.authed)
      .sort((a, b) => (b.attachment.authedAt ?? 0) - (a.attachment.authedAt ?? 0));
    for (const { ws, attachment } of proven) {
      const quiet = this.quietFor(ws, attachment);
      if (quiet < HUB_SILENT_MS) return { ws, quiet, machines: attachment.machines };
    }
    return null;
  }

  /** How long ago anything was heard from the hub, over any tunnel. */
  private async hubGoneFor(): Promise<number> {
    const quiet = this.hubTunnels().filter(({ attachment }) => attachment.authed).map(({ ws, attachment }) => this.quietFor(ws, attachment));
    return Math.min(Date.now() - ((await this.readMeta())?.lastSeenAt ?? 0), ...quiet);
  }

  /**
   * Beside the hub's messages, never before them: the platform hands over a socket's next message only once the handler of
   * the last one is done, so waiting here would hold back what the hub answers to computers and pages. In order, so an
   * earlier list never replaces a later one.
   */
  private syncSoon(hubId: string, codeHashes: string[], ip: string | undefined): void {
    this.syncing = this.syncing.then(() => this.sync(hubId, codeHashes, ip))
      .catch((err: unknown) => console.error(`Could not renew the codes of a hub: ${(err as Error).message}`));
    this.ctx.waitUntil(this.syncing);
  }

  private async sync(hubId: string, codeHashes: string[], ip: string | undefined): Promise<void> {
    const dir = this.env.CODE_DIRECTORY.get(this.env.CODE_DIRECTORY.idFromName('global'));
    await dir.fetch('https://internal/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hubId, codeHashes, ip }) });
  }

  private async readMeta(): Promise<HubMeta | null> {
    return (await this.ctx.storage.get<HubMeta>('meta')) ?? null;
  }

  private forwardToHub(payload: Record<string, unknown>): Promise<HubRpcResponse> {
    const hub = this.hubSocket();
    if (!hub) return Promise.reject(new HubUnavailable('hub_offline'));
    const reqId = crypto.randomUUID();
    return new Promise<HubRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new HubUnavailable('hub_timeout'));
      }, payload.type === 'rpc' && hub.quiet < HUB_QUIET_MS ? RPC_TIMEOUT_MS : ACCESS_TIMEOUT_MS);
      this.pending.set(reqId, { resolve, reject, timer });
      try {
        hub.ws.send(JSON.stringify({ ...payload, reqId }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(new HubUnavailable('hub_disconnected'));
      }
    });
  }

  // ---------- open pages ----------

  private pageSockets(except?: WebSocket): { ws: WebSocket; deviceId: string }[] {
    return this.ctx.getWebSockets('page').filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN)
      .flatMap((ws) => {
        const page = ws.deserializeAttachment() as PageAttachment | null;
        return page ? [{ ws, deviceId: page.deviceId }] : [];
      });
  }

  private watching(except?: WebSocket): string[] {
    return [...new Set([...this.pageSockets(except), ...this.streams].map((page) => page.deviceId))];
  }

  /** The hub sends events only while a page is open, so an unwatched relay sleeps. */
  private tellHubWhoWatches(except?: WebSocket): void {
    try { this.hubSocket()?.ws.send(JSON.stringify({ type: 'watching', devices: this.watching(except) })); } catch { /* Its close handler follows. */ }
  }

  private toPages(message: object, frames: string): void {
    const text = JSON.stringify(message);
    for (const { ws } of this.pageSockets()) try { ws.send(text); } catch { /* Its close handler follows. */ }
    if (!frames) return;
    const bytes = this.encoder.encode(frames);
    for (const stream of [...this.streams]) try { stream.controller.enqueue(bytes); } catch { stream.end(); }
  }

  /** Ends a revoked or expired device's pages at once, as the hub's own stream does. */
  private endSession(deviceId: string): void {
    for (const page of this.pageSockets()) if (page.deviceId === deviceId) page.ws.close(CLOSE_SESSION_ENDED, 'session ended');
    for (const stream of [...this.streams]) {
      if (stream.deviceId !== deviceId) continue;
      try { stream.controller.enqueue(this.encoder.encode('event: session-ended\ndata: {}\n\n')); } catch { /* Already gone. */ }
      stream.end();
    }
  }

  private announceChange(): void {
    this.changeTimer = null;
    this.changedAt = Date.now();
    // An older page reads the board on refresh and the activity feed on hello.
    this.toPages({ type: 'changed' }, 'event: refresh\ndata: {}\n\nevent: hello\ndata: {}\n\n');
  }

  private acceptPage(deviceId: string): Response {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, ['page']);
    server.serializeAttachment({ deviceId } satisfies PageAttachment);
    server.send(JSON.stringify({ type: 'hello' }));
    this.tellHubWhoWatches();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A browser cannot read the status of a refused upgrade, so the reason travels as a close code. */
  private refusePage(code: number, reason: string): Response {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, ['refused']);
    server.close(code, reason);
    return new Response(null, { status: 101, webSocket: client });
  }

  private openStream(deviceId: string): Response {
    let page: PageStream | null = null;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const keepalive = setInterval(() => {
          try { controller.enqueue(this.encoder.encode(': keepalive\n\n')); } catch { page?.end(); }
        }, STREAM_KEEPALIVE_MS);
        page = { controller, deviceId, end: () => {
          clearInterval(keepalive);
          if (!this.streams.delete(page!)) return;
          try { controller.close(); } catch { /* The browser closed it first. */ }
          this.tellHubWhoWatches();
        } };
        this.streams.add(page);
        controller.enqueue(this.encoder.encode('event: hello\ndata: {}\n\n'));
      },
      cancel: () => page?.end(),
    });
    this.tellHubWhoWatches();
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  private async openPage(request: Request, socket: boolean): Promise<Response> {
    const token = request.headers.get('x-ym-token') ?? '';
    const origin = request.headers.get('x-ym-origin') ?? '';
    let auth: HubRpcResponse;
    try {
      auth = await this.forwardToHub({ type: 'stream_auth', token, origin });
    } catch (err) {
      return socket ? this.refusePage(CLOSE_HUB_AWAY, 'hub away') : json(unavailable(err), 503);
    }
    const deviceId = (auth.body as { deviceId?: unknown } | null)?.deviceId;
    if (auth.status !== 200 || typeof deviceId !== 'string') {
      return socket ? this.refusePage(CLOSE_SESSION_ENDED, 'session ended') : json(auth.body, auth.status === 200 ? 502 : auth.status);
    }
    return socket ? this.acceptPage(deviceId) : this.openStream(deviceId);
  }

  // ---------- joined computers ----------

  private machineSockets(): { ws: WebSocket; machine: MachineAttachment }[] {
    return this.ctx.getWebSockets('machine').filter((ws) => ws.readyState === WebSocket.OPEN)
      .flatMap((ws) => {
        const machine = ws.deserializeAttachment() as MachineAttachment | null;
        return machine ? [{ ws, machine }] : [];
      });
  }

  private knocksTooOften(network: string): boolean {
    const since = Date.now() - RATE_WINDOW_MS;
    for (const [key, times] of this.knocks) if ((times.at(-1) ?? 0) <= since) this.knocks.delete(key);
    const recent = (this.knocks.get(network) ?? []).filter((at) => at > since);
    if (recent.length >= MAX_KNOCKS_PER_NETWORK) return true;
    this.knocks.set(network, [...recent, Date.now()]);
    return false;
  }

  /**
   * Turns a computer away. The reason also goes ahead as a message, because Node reports a closed socket only once the
   * network connection under it has ended, which can take many seconds after the closing frame.
   */
  private turnAway(ws: WebSocket, code: number, reason: string): void {
    try { ws.send(JSON.stringify({ type: 'closed', code })); } catch { /* It left first. */ }
    ws.close(code, reason);
  }

  private refuseMachine(code: number, reason: string): Response {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, ['refused']);
    this.turnAway(server, code, reason);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async acceptMachine(ip: string | null, waits: boolean): Promise<Response> {
    const network = networkKey(ip ?? 'unknown');
    if (this.knocksTooOften(network)) return this.refuseMachine(CLOSE_TOO_MANY, 'too many connections');
    const mayWait = waits && await this.hubGoneFor() < HUB_RECENT_MS;
    let hub = this.hubSocket();
    if (hub && hub.machines === undefined) {
      // The hub comes back within seconds, and says then what it can do.
      hub.ws.close(1012, 'relay updated');
      hub = null;
    }
    if (!hub && !mayWait) return this.refuseMachine(CLOSE_HUB_AWAY, 'hub away');
    if (hub && !hub.machines) return this.refuseMachine(CLOSE_HUB_OLD, 'hub too old');
    for (const { ws, machine } of this.machineSockets()) if (!machine.answered && machine.waits && Date.now() - machine.openedAt > MAX_WAIT_MS) this.closeMachine(ws, machine, CLOSE_HUB_AWAY, 'waited too long');
    const open = this.machineSockets();
    const waiting = open.filter(({ machine }) => !machine.ready).sort((a, b) => a.machine.openedAt - b.machine.openedAt);
    if (open.length - waiting.length >= MAX_MACHINES || open.filter(({ machine }) => machine.network === network).length >= MAX_MACHINES_PER_NETWORK) {
      return this.refuseMachine(CLOSE_TOO_MANY, 'too many connections');
    }
    if (waiting.length >= MAX_WAITING_MACHINES) this.closeMachine(waiting[0]!.ws, waiting[0]!.machine, CLOSE_TOO_MANY, 'made room');
    const channel = toHex(crypto.getRandomValues(new Uint8Array(CHANNEL_BYTES)));
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, ['machine', channel]);
    server.serializeAttachment({ channel, network, openedAt: Date.now(), ready: false, ...(waits ? { waits } : {}) } satisfies MachineAttachment);
    if (hub) hub.ws.send(JSON.stringify({ type: 'machine_open', channel }));
    else server.send(JSON.stringify({ type: 'waiting' }));
    return new Response(null, { status: 101, webSocket: client });
  }

  private fromMachine(ws: WebSocket, raw: string | ArrayBuffer): void {
    if (raw === PING) { ws.send(PONG); return; }
    const machine = ws.deserializeAttachment() as MachineAttachment | null;
    if (!machine) return;
    if (typeof raw === 'string' || !raw.byteLength || raw.byteLength > MAX_MACHINE_MESSAGE) return this.closeMachine(ws, machine, CLOSE_REFUSED, 'not a machine message');
    const first = machine.waits && !machine.answered && !machine.hello && raw.byteLength <= MAX_HELLO;
    if (first) ws.serializeAttachment({ ...machine, hello: toHex(new Uint8Array(raw)) } satisfies MachineAttachment);
    const hub = this.hubSocket();
    if (hub) this.toHub(hub.ws, machine.channel, new Uint8Array(raw));
    else if (!first) this.closeMachine(ws, machine, CLOSE_HUB_AWAY, 'hub away');
  }

  private toHub(hub: WebSocket, channel: string, content: Uint8Array): void {
    const message = new Uint8Array(CHANNEL_BYTES + content.length);
    message.set(fromHex(channel));
    message.set(content, CHANNEL_BYTES);
    try { hub.send(message); } catch { /* Its close handler ends the channels. */ }
  }

  private toMachine(raw: ArrayBuffer): void {
    if (raw.byteLength <= CHANNEL_BYTES || raw.byteLength > CHANNEL_BYTES + MAX_MACHINE_MESSAGE) return;
    const channel = toHex(new Uint8Array(raw, 0, CHANNEL_BYTES));
    const target = this.machineSockets().find(({ machine }) => machine.channel === channel);
    if (!target) return;
    const { ws, machine } = target;
    if (!machine.answered) {
      const { hello: _done, ...rest } = machine;
      ws.serializeAttachment({ ...rest, answered: true } satisfies MachineAttachment);
    }
    try { ws.send(raw.slice(CHANNEL_BYTES)); } catch { /* Its close handler tells the hub. */ }
  }

  private closeMachine(ws: WebSocket, { channel }: MachineAttachment, code: number, reason: string): void {
    this.turnAway(ws, code, reason);
    try { this.hubSocket()?.ws.send(JSON.stringify({ type: 'machine_close', channel })); } catch { /* The hub is gone. */ }
  }

  /**
   * A channel lives as long as the tunnel it was opened through: a hub that comes back does not know its keys. A computer
   * that no hub has answered yet has no keys, so it stays for the hub that returns.
   */
  private closeMachines(): void {
    for (const { ws, machine } of this.machineSockets()) if (machine.answered || !machine.waits) this.turnAway(ws, CLOSE_HUB_AWAY, 'hub away');
  }

  /** Gives a hub that is back the computers that waited for it, with what they said. */
  private offerWaiting(hub: WebSocket, serves: boolean): void {
    for (const { ws, machine } of this.machineSockets()) {
      if (!serves) { this.turnAway(ws, CLOSE_HUB_OLD, 'hub too old'); continue; }
      hub.send(JSON.stringify({ type: 'machine_open', channel: machine.channel }));
      if (machine.hello) this.toHub(hub, machine.channel, fromHex(machine.hello));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';

    // 1. Outbound WebSocket connection from the user's Yardmaster Hub
    if (url.pathname.startsWith('/relay/hub/')) {
      if (!upgrade) return json({ ok: false, error: 'WebSocket upgrade required.' }, 426);
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      // Every hub socket carries the tag; only the auth message marks it as proven, in its attachment.
      this.ctx.acceptWebSocket(server, ['hub']);
      server.serializeAttachment({ authed: false, hubId: url.pathname.slice('/relay/hub/'.length), ip: request.headers.get(CLIENT_IP_HEADER) ?? undefined } satisfies HubAttachment);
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

    // 3. Live updates for an open page: a socket, or the event stream older pages use
    if (request.method === 'GET' && url.pathname === '/live') {
      return upgrade ? this.openPage(request, true) : json({ ok: false, error: 'WebSocket upgrade required.' }, 426);
    }
    if (request.method === 'GET' && url.pathname === '/stream') return this.openPage(request, false);

    if (request.method === 'GET' && url.pathname === '/machine') {
      return upgrade ? this.acceptMachine(request.headers.get(CLIENT_IP_HEADER), url.searchParams.has('wait')) : json({ ok: false, error: 'WebSocket upgrade required.' }, 426);
    }

    // 4. Forwarded RPC / pair / session requests from Worker entrypoint
    if (request.method === 'POST' && url.pathname === '/forward') {
      const payload = await request.json() as Record<string, unknown>;
      try {
        return json(await this.forwardToHub(payload), 200);
      } catch (err) {
        return json({ status: 503, body: unavailable(err) }, 200);
      }
    }

    return json({ ok: false, error: 'Not found' }, 404);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes('machine')) return this.fromMachine(ws, raw);
    // Pages only listen. Nothing a page sends may reach the code that trusts a hub.
    if (!tags.includes('hub')) return;
    const attachment = (ws.deserializeAttachment() as HubAttachment | null) ?? {};
    if (typeof raw !== 'string') {
      if (attachment.authed) this.toMachine(raw);
      else ws.close(1008, 'unauthenticated');
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'ping') {
      // Reached only when the platform did not answer it; the time must be kept here then.
      ws.serializeAttachment({ ...attachment, pingedAt: Date.now() });
      ws.send(PONG);
      return;
    }

    if (msg.type === 'auth') return this.authenticateHub(ws, attachment, msg);

    if (!attachment.authed) {
      ws.close(1008, 'unauthenticated');
      return;
    }

    if (msg.type === 'codes' && Array.isArray(msg.codeHashes) && attachment.hubId) {
      const codeHashes = savedCodes(msg.codeHashes) ?? [];
      ws.serializeAttachment({ ...attachment, codeHashes });
      this.syncSoon(attachment.hubId, codeHashes, attachment.ip);
      return;
    }

    if (msg.type === 'events') {
      const events = Array.isArray(msg.events) ? msg.events.slice(0, MAX_EVENTS_PER_BATCH) : [];
      const activity = Array.isArray(msg.activity) ? msg.activity.slice(0, MAX_EVENTS_PER_BATCH) : [];
      const refresh = msg.refresh === true;
      this.toPages({ type: 'events', events, activity, refresh },
        (events.length ? `data: ${JSON.stringify(events)}\n\n` : '')
        // An object, because older pages read any array as events.
        + (activity.length ? `event: activity\ndata: ${JSON.stringify({ activity })}\n\n` : '')
        + (refresh ? 'event: refresh\ndata: {}\n\n' : ''));
      return;
    }

    if (msg.type === 'machine_close' && typeof msg.channel === 'string') {
      const code = typeof msg.code === 'number' && msg.code >= 4400 && msg.code < 4500 ? msg.code : CLOSE_REFUSED;
      for (const { ws: socket, machine } of this.machineSockets()) if (machine.channel === msg.channel) this.turnAway(socket, code, 'closed by the hub');
      return;
    }

    if (msg.type === 'machine_ready' && typeof msg.channel === 'string') {
      for (const { ws: socket, machine } of this.machineSockets()) if (machine.channel === msg.channel) socket.serializeAttachment({ ...machine, ready: true } satisfies MachineAttachment);
      return;
    }

    if (msg.type === 'session_end' && typeof msg.deviceId === 'string') {
      this.endSession(msg.deviceId);
      this.tellHubWhoWatches();
      return;
    }

    if (msg.type === 'event') {
      if (this.changeTimer !== null || !this.watching().length) return;
      const wait = this.changedAt + CHANGE_EVERY_MS - Date.now();
      if (wait <= 0) this.announceChange();
      else this.changeTimer = setTimeout(() => this.announceChange(), wait);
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

  private async authenticateHub(ws: WebSocket, attachment: HubAttachment, msg: Record<string, unknown>): Promise<void> {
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
    const now = Date.now();
    const meta: HubMeta = {
      hubId,
      secretHash: incomingHash,
      name: typeof msg.name === 'string' ? msg.name.slice(0, 120) : hubId,
      version: typeof msg.version === 'string' ? msg.version.slice(0, 32) : '',
      lastSeenAt: now,
    };
    await this.ctx.storage.put('meta', meta);
    // A tunnel can stay up for weeks without a new sync; its codes must not lapse meanwhile.
    await this.ctx.storage.setAlarm(now + RENEW_EVERY_MS);
    const codeHashes = savedCodes(msg.codeHashes);
    const machines = Array.isArray(msg.features) && msg.features.includes('machines');
    ws.serializeAttachment({ authed: true, hubId, ip: attachment.ip, authedAt: now, codeHashes, alarm: true, machines } satisfies HubAttachment);
    this.closeMachines();
    // Close any older socket for this hub so only one active tunnel owns the hubId. After this one is proven, so the pages
    // never hear that the hub left.
    for (const other of this.ctx.getWebSockets('hub')) {
      if (other !== ws) {
        try { other.close(1000, 'superseded'); } catch { /* ignore */ }
      }
    }
    // Answered before the sync, so the time it takes says nothing about whether a code was free. The hub checks every
    // device named here before it sends events: one may have been revoked while the hub was away.
    ws.send(JSON.stringify({ type: 'auth_ok', features: ['events', 'machines'], watching: this.watching() }));
    this.offerWaiting(ws, machines);
    this.toPages({ type: 'hub', online: true }, '');
    if (codeHashes) this.syncSoon(hubId, codeHashes, attachment.ip);
  }

  /** Renews the hub's codes once a day while its tunnel is up. The whole list, so a code the hourly limit held back is tried again. */
  async alarm(): Promise<void> {
    const tunnel = this.hubTunnels().find(({ ws, attachment }) => ws.readyState === WebSocket.OPEN && attachment.authed);
    // A hub that is away sends its codes again, and sets a new alarm, when it reconnects.
    if (!tunnel) return;
    const { ws, attachment } = tunnel;
    const alive = this.quietFor(ws, attachment) < HUB_SILENT_MS;
    await this.ctx.storage.setAlarm(Date.now() + (alive ? RENEW_EVERY_MS : RENEW_RETRY_MS));
    if (alive && attachment.hubId && attachment.codeHashes) await this.sync(attachment.hubId, attachment.codeHashes, attachment.ip);
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    // The platform wants its closing frame answered here, also for a side that closed first. A broken one has none.
    try { ws.close(); } catch { /* Nothing to answer. */ }
    const tags = this.ctx.getTags(ws);
    if (tags.includes('page')) this.tellHubWhoWatches(ws);
    if (tags.includes('machine')) {
      const machine = ws.deserializeAttachment() as MachineAttachment | null;
      try { if (machine) this.hubSocket()?.ws.send(JSON.stringify({ type: 'machine_close', channel: machine.channel })); } catch { /* The hub is gone. */ }
      return;
    }
    if (!tags.includes('hub')) return;
    const attachment = ws.deserializeAttachment() as HubAttachment | null;
    if (!attachment?.authed) return;
    const meta = await this.readMeta();
    if (meta) await this.ctx.storage.put('meta', { ...meta, lastSeenAt: Date.now() });
    if (this.hubSocket()) return;
    for (const [reqId, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new HubUnavailable('hub_disconnected'));
      this.pending.delete(reqId);
    }
    this.closeMachines();
    // Page sockets stay open: they hear about the hub's return without asking. An event stream ends, which older pages
    // read as a lost connection.
    this.toPages({ type: 'hub', online: false }, '');
    for (const stream of [...this.streams]) stream.end();
  }

  /** The platform reports some broken connections only here, and never calls webSocketClose for them. */
  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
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

    // 2. Public health check. `machines` tells a computer that cannot join whether this relay is too old for it.
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return json({ ok: true, name: 'yardmaster-cloud', relay: true, machines: true });
    }

    // A joined computer's connection. Everything on it is sealed for the hub, so there is nothing to check here except
    // that no browser is behind it: a browser always sends one of these headers, and ym never does.
    const machine = url.pathname.match(/^\/h\/([^/]+)\/connect$/);
    if (machine && HUB_ID_RE.test(machine[1]!)) {
      if (['cookie', 'origin', 'sec-fetch-site'].some((name) => request.headers.has(name))) return json({ ok: false, error: 'Only ym can open this connection.' }, 403);
      if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return json({ ok: false, error: 'WebSocket upgrade required.' }, 426);
      const ip = request.headers.get('cf-connecting-ip');
      return env.HUB_RELAY.get(env.HUB_RELAY.idFromName(machine[1]!)).fetch(`https://internal/machine${url.searchParams.has('wait') ? '?wait=1' : ''}`, {
        method: 'GET', headers: { upgrade: 'websocket', ...(ip ? { [CLIENT_IP_HEADER]: ip } : {}) },
      });
    }
    if (url.pathname.startsWith('/h/')) {
      return new Response('This link joins a computer to Yardmaster. It is not a page. On the computer you want to add, run: ym start --join, followed by the whole link in quotes.\n', {
        status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' },
      });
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
      if (!rawCode) return json({ ok: false, error: 'Enter your code.' }, 400);

      const codeHash = await sha256Hex(`ym-cloud-code-v1:${rawCode}`);
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
      const dir = env.CODE_DIRECTORY.get(env.CODE_DIRECTORY.idFromName('global'));
      const lookupRes = await dir.fetch('https://internal/lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codeHash, ip }),
      });
      if (!lookupRes.ok) {
        const err = await lookupRes.json().catch(() => ({ error: UNKNOWN_CODE })) as { error?: string };
        return json({ ok: false, error: err.error || UNKNOWN_CODE }, lookupRes.status === 429 ? 429 : 403);
      }
      const { hubId } = await lookupRes.json() as { hubId: string };
      const hub = env.HUB_RELAY.get(env.HUB_RELAY.idFromName(hubId));
      const fwdRes = await hub.fetch('https://internal/forward', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'pair', code: rawCode, label: input.label, origin }),
      });
      const out = await fwdRes.json() as HubRpcResponse;
      return json(out.body, out.status, deviceHeaders(hubId, out));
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
        return json(out.body, out.status, deviceHeaders(cookie.hubId, out));
      }
      if (request.method === 'DELETE') {
        if (cookie) {
          const hub = env.HUB_RELAY.get(env.HUB_RELAY.idFromName(cookie.hubId));
          const fwdRes = await hub.fetch('https://internal/forward', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'session_delete', token: cookie.token, origin }),
          });
          const out = await fwdRes.json() as HubRpcResponse;
          // The hub still has the device paired, so the cookie stays and the person can try again.
          if (out.status >= 500) return json(out.body, out.status);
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

    // 6. Authenticated live updates: the page's socket, or the event stream older pages use. A browser always names the
    // origin that opens a socket, and nothing else stops another site from opening one with the device's cookie.
    const socket = url.pathname === '/api/live';
    if ((socket || url.pathname === '/api/stream') && request.method === 'GET') {
      if (socket && request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return json({ ok: false, error: 'WebSocket upgrade required.' }, 426);
      if (!sameOriginCheck(request, origin, socket)) return json({ ok: false, error: 'Cross-origin requests are denied.' }, 403);
      const cookie = parseDeviceCookie(request);
      if (!cookie) return json({ ok: false, error: 'Pair this device to open the dashboard.' }, 401);
      const hub = env.HUB_RELAY.get(env.HUB_RELAY.idFromName(cookie.hubId));
      return hub.fetch(socket ? 'https://internal/live' : 'https://internal/stream', {
        method: 'GET',
        headers: {
          ...(socket ? { upgrade: 'websocket' } : {}),
          'x-ym-token': cookie.token,
          'x-ym-origin': origin,
        },
      });
    }

    // 7. Dashboard static assets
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
