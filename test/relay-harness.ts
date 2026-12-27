import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

/**
 * The relay on a stand-in for the parts of Cloudflare it uses, so tests run its real code against a real hub client and
 * a real page. `HubObject.sleep` drops what the object keeps in memory, as the platform does to a quiet one.
 */

const runtime = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
registerHooks({ resolve: (specifier, context, next) => specifier === 'cloudflare:workers' ? { url: runtime, shortCircuit: true } : next(specifier, context) });

class AutoResponse {
  readonly request: string;
  readonly response: string;
  constructor(request: string, response: string) { this.request = request; this.response = response; }
}

/** One end of an in-memory socket. `dead` drops everything silently, like a computer that went to sleep. */
export class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  peer!: FakeSocket;
  readyState: number = FakeSocket.OPEN;
  dead = false;
  attachment: unknown = null;
  tags: string[] = [];
  repliedAt: Date | null = null;
  sent: string[] = [];
  onText: ((text: string) => void) | null = null;
  onClose: ((code: number) => void) | null = null;
  private early: string[] = [];
  private closedWith: number | null = null;

  serializeAttachment(value: unknown) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.attachment); }

  send(text: string) {
    if (this.readyState !== FakeSocket.OPEN) throw new Error('The socket is closed.');
    this.sent.push(text);
    if (!this.dead) queueMicrotask(() => this.peer.receive(text));
  }

  private receive(text: string) {
    if (this.readyState !== FakeSocket.OPEN || this.dead) return;
    if (this.onText) this.onText(text);
    else this.early.push(text);
  }

  /** Attaches the reader and hands it what arrived before. */
  listen(onText: (text: string) => void, onClose: (code: number) => void) {
    this.onText = onText;
    this.onClose = onClose;
    for (const text of this.early.splice(0)) onText(text);
    if (this.closedWith !== null) onClose(this.closedWith);
  }

  close(code = 1005, _reason?: string) {
    if (this.readyState !== FakeSocket.OPEN) return;
    this.readyState = FakeSocket.CLOSED;
    if (!this.dead) queueMicrotask(() => this.peer.closed(code));
  }

  private closed(code: number) {
    if (this.dead) return;
    if (this.readyState === FakeSocket.OPEN) this.readyState = FakeSocket.CLOSED;
    if (this.onClose) this.onClose(code);
    else this.closedWith = code;
  }

  static pair(): [FakeSocket, FakeSocket] {
    const a = new FakeSocket(), b = new FakeSocket();
    a.peer = b; b.peer = a;
    return [a, b];
  }
}

/** Node refuses to build the 101 answer that carries a socket on Cloudflare. */
class RelayResponse extends Response {
  readonly webSocket: FakeSocket | null;
  constructor(body?: BodyInit | null, init: ResponseInit & { webSocket?: FakeSocket } = {}) {
    super(body, init.webSocket ? { ...init, status: 200 } : init);
    this.webSocket = init.webSocket ?? null;
  }
}

interface RelayObject {
  fetch(request: Request): Promise<Response>;
  webSocketMessage(ws: FakeSocket, text: string): Promise<void>;
  webSocketClose(ws: FakeSocket): Promise<void>;
  alarm(): Promise<void>;
}
interface RelayModule {
  HubRelayDO: new (ctx: object, env: object) => RelayObject;
  CodeDirectoryDO: new (ctx: object, env: object) => { fetch(request: Request): Promise<Response> };
  default: { fetch(request: Request, env: object): Promise<Response> };
}

export async function relayModule(): Promise<RelayModule> {
  const path = '../relay/src/worker.ts';
  return await import(path) as RelayModule;
}

/**
 * The relay hashes codes with WebCrypto, which Node runs on its thread pool. The tests move a mocked clock after a fixed
 * number of turns, so on a busy machine the answer could come too late. Here it is ready at once.
 */
function hashAtOnce(): void {
  const digest = (_algorithm: AlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer> => {
    const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
    return Promise.resolve(new Uint8Array(createHash('sha256').update(bytes).digest()).buffer);
  };
  Object.defineProperty(globalThis.crypto.subtle, 'digest', { configurable: true, value: digest });
}

export function installRuntime(): void {
  hashAtOnce();
  Object.assign(globalThis, {
    WebSocketPair: class { constructor() { return Object.fromEntries(FakeSocket.pair().entries()); } },
    WebSocketRequestResponsePair: AutoResponse,
    Response: RelayResponse,
  });
}

export class HubObject {
  sockets: FakeSocket[] = [];
  readonly storage = new Map<string, unknown>();
  alarmAt: number | null = null;
  auto: AutoResponse | null = null;
  /** Times a message or a request reached the object; answers the platform gives itself are not here. */
  woken = 0;
  messages = 0;
  private readonly module: RelayModule;
  private readonly env: object;
  private live: RelayObject | null = null;
  private busy = 0;

  constructor(module: RelayModule, env: object) { this.module = module; this.env = env; }

  readonly ctx = {
    acceptWebSocket: (ws: FakeSocket, tags: string[]) => {
      ws.tags = tags;
      this.sockets.push(ws);
      ws.listen((text) => this.message(ws, text), () => {
        ws.readyState = FakeSocket.CLOSED;
        this.sockets = this.sockets.filter((s) => s !== ws);
        void this.run((object) => object.webSocketClose(ws));
      });
    },
    getWebSockets: (tag?: string) => this.sockets.filter((ws) => !tag || ws.tags.includes(tag)),
    getTags: (ws: FakeSocket) => ws.tags,
    setWebSocketAutoResponse: (pair: AutoResponse) => { this.auto = pair; },
    getWebSocketAutoResponseTimestamp: (ws: FakeSocket) => ws.repliedAt,
    blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
    storage: {
      get: async (key: string) => structuredClone(this.storage.get(key)),
      put: async (key: string, value: unknown) => { this.storage.set(key, structuredClone(value)); },
      setAlarm: async (at: number) => { this.alarmAt = at; },
    },
  };

  private message(ws: FakeSocket, text: string) {
    if (this.auto?.request === text) {
      ws.repliedAt = new Date();
      ws.send(this.auto.response);
      return;
    }
    this.messages++;
    void this.run((object) => object.webSocketMessage(ws, text));
  }

  /** Forgets what is in memory, as sleeping does. Never while something is still being answered. */
  sleep() { if (!this.busy) this.live = null; }

  async run<T>(use: (object: RelayObject) => Promise<T>): Promise<T> {
    this.woken++;
    this.busy++;
    this.live ??= new this.module.HubRelayDO(this.ctx, this.env);
    try { return await use(this.live); } finally { this.busy--; }
  }
}

export interface Relay {
  hub: HubObject;
  requests: string[];
  fetch(path: string, init?: RequestInit): Promise<RelayResponse>;
  /** Opens the hub's tunnel, as `new WebSocket(url)` does. */
  openHub(url: string): WebSocket;
  /** The browser's `WebSocket`, with the page's cookie and origin. */
  openPage(url: string): WebSocket;
  cookie: string;
}

export const RELAY_ORIGIN = 'https://relay.example';

/** Gives an in-memory socket the events of a browser's WebSocket. */
function browserSocket(connect: () => Promise<FakeSocket | null>, name: string, opened: (socket: FakeSocket) => void = () => undefined): WebSocket {
  const facade = new EventTarget() as EventTarget & Record<string, unknown>;
  let inner: FakeSocket | null = null;
  let state: number = FakeSocket.CONNECTING;
  Object.defineProperty(facade, 'readyState', { get: () => inner?.readyState ?? state });
  const closed = (code: number) => {
    state = FakeSocket.CLOSED;
    facade.dispatchEvent(Object.assign(new Event('close'), { code }));
  };
  facade.send = (text: string) => inner!.send(text);
  facade.close = (code?: number) => {
    if (inner) { const socket = inner; socket.close(code); if (!socket.dead) queueMicrotask(() => closed(code ?? 1005)); }
    else state = FakeSocket.CLOSED;
  };
  void connect().then((socket) => {
    if (state === FakeSocket.CLOSED) { socket?.close(); return; }
    if (!socket) { facade.dispatchEvent(new Event('error')); closed(1006); return; }
    inner = socket;
    opened(socket);
    facade.dispatchEvent(new Event('open'));
    socket.listen((text) => facade.dispatchEvent(Object.assign(new Event('message'), { data: text })), closed);
  }, () => { facade.dispatchEvent(new Event('error')); closed(1006); });
  facade.toString = () => name;
  return facade as unknown as WebSocket;
}

export async function startRelay(): Promise<Relay> {
  installRuntime();
  const module = await relayModule();
  const db = new DatabaseSync(':memory:');
  const exec = (sql: string, ...params: (string | number)[]) => {
    if (!params.length) { db.exec(sql); return { toArray: () => [] }; }
    const rows = db.prepare(sql).all(...params);
    return { toArray: () => rows };
  };
  const directory = new module.CodeDirectoryDO({ blockConcurrencyWhile: (fn: () => Promise<void>) => fn(), storage: { sql: { exec } } }, {});
  const toRequest = (url: string | Request, init?: RequestInit) => url instanceof Request ? url : new Request(url, init);
  const env = {
    CODE_DIRECTORY: { idFromName: () => 'global', get: () => ({ fetch: (url: string, init: RequestInit) => directory.fetch(toRequest(url, init)) }) },
    HUB_RELAY: { idFromName: () => 'hub', get: () => ({ fetch: (url: string | Request, init?: RequestInit) => hub.run((object) => object.fetch(toRequest(url, init))) }) },
    ASSETS: { fetch: async () => new Response('asset') },
  };
  const hub: HubObject = new HubObject(module, env);
  const relay: Relay = {
    hub, requests: [], cookie: '',
    fetch: async (path, init = {}) => {
      relay.requests.push(path);
      const headers = new Headers(init.headers);
      if (relay.cookie) headers.set('cookie', relay.cookie);
      headers.set('sec-fetch-site', 'same-origin');
      if (init.method && init.method !== 'GET') headers.set('origin', RELAY_ORIGIN);
      headers.set('cf-connecting-ip', '192.0.2.10');
      const request = new Request(new URL(path, RELAY_ORIGIN), { method: init.method, body: init.body, headers });
      const res = await module.default.fetch(request, env) as RelayResponse;
      const cookie = res.headers.get('set-cookie');
      if (cookie) relay.cookie = /Max-Age=0$/.test(cookie) ? '' : cookie.split(';')[0]!;
      return res;
    },
    openHub: (url) => browserSocket(async () => {
      const res = await module.default.fetch(new Request(url.replace(/^ws/, 'http'), { headers: { upgrade: 'websocket', 'cf-connecting-ip': '192.0.2.1' } }), env) as RelayResponse;
      return res.webSocket;
    }, 'hub'),
    openPage: (url) => browserSocket(async () => {
      relay.requests.push(new URL(url, RELAY_ORIGIN).pathname);
      const headers = { upgrade: 'websocket', origin: RELAY_ORIGIN, 'sec-fetch-site': 'same-origin', cookie: relay.cookie };
      const res = await module.default.fetch(new Request(new URL(url, RELAY_ORIGIN).href.replace(/^ws/, 'http'), { headers }), env) as RelayResponse;
      return res.webSocket;
    }, 'page'),
  };
  return relay;
}
