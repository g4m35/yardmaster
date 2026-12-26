import { hostname } from 'node:os';
import { MAX_STREAMS, Mux, type MuxStream } from './channel-mux.ts';
import { machinePrologue, relayHubId } from './join-link.ts';
import { NoiseInitiator } from './noise.ts';

/** A joined computer's connection to its hub, through the relay. Every request to the hub shares it. */

/** The hub could not be reached at all, as opposed to refusing: trying again later is enough. */
export class HubUnreachable extends Error {
  /** Whether the hub may have received the request, and only the answer was lost. */
  readonly sent: boolean;
  constructor(message: string, sent = true) { super(message); this.sent = sent; }
}
const unsent = (err: unknown): unknown => (err instanceof HubUnreachable ? new HubUnreachable(err.message, false) : err);
/** The hub or the relay refused in a way that trying again does not change. */
export class HubRefused extends Error {}

const DAMAGED = 'The connection to your hub was damaged on the way. Trying again.';
const HUB_AWAY = 'Your hub computer is offline. Wake it up or start Yardmaster there, then try again.';
/** What each close code of relay/src/worker.ts and src/machine-gateway.ts means to a person. */
const CLOSED: Record<number, [typeof HubUnreachable | typeof HubRefused, string]> = {
  4400: [HubRefused, 'The hub did not understand this computer. Update Yardmaster on both, then try again.'],
  4401: [HubUnreachable, 'This computer\'s access to a project was removed on the hub.'],
  4403: [HubRefused, 'This link does not belong to that hub. Make a new one on your hub computer with ym pair invite.'],
  4408: [HubUnreachable, 'The hub closed the connection because this computer did not sign in.'],
  4409: [HubUnreachable, DAMAGED],
  4426: [HubRefused, 'Your hub is too old for this. Update Yardmaster on your hub computer, then try again.'],
  4429: [HubUnreachable, 'Too many connections from this network. Wait five minutes, then try again.'],
  4503: [HubUnreachable, HUB_AWAY],
};

/** Exactly what the relay's platform answers by itself, without waking the relay. */
const PING = '{"type":"ping"}';
const TICK_MS = 5_000;
const PING_EVERY_MS = 30_000;
const PONG_WITHIN_MS = 10_000;
const CONNECT_WITHIN_MS = 10_000;
/** The clock moved this far between two ticks: this computer slept, and its old connection is gone. */
const SLEPT_MS = 20_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 2 * 60_000;
/** While tasks run here, a hub that returns must find this computer well before the claims on them end. */
const RETRY_WORKING_MS = 10_000;
/** A command that is done closes the connection, so it can exit. */
const IDLE_MS = 300;

export interface Nudge { work?: boolean; control?: boolean }
export interface ChannelListener {
  onConnected: (hub: { version: string | null }) => void;
  onLost: (err: Error) => void;
  onNudge: (nudge: Nudge) => void;
  /** Whether tasks run here now. */
  working?: () => boolean;
}

interface Line { ws: WebSocket; mux: Mux; pingedAt: number; answered: boolean }

export class MachineChannel {
  readonly hub: string;
  /** The hub's version, once connected. */
  hubVersion: string | null = null;
  /** How long it stays open after the last request, when nobody holds it. */
  lingerMs = IDLE_MS;
  private readonly hubKey: Buffer;
  private readonly hubId: string;
  private line: Line | null = null;
  private connecting: Promise<Line> | null = null;
  private listener: ChannelListener | null = null;
  private retryMs = RETRY_MIN_MS;
  private retry: NodeJS.Timeout | null = null;
  private lastProblem: Error | null = null;
  private idle: NodeJS.Timeout | null = null;
  private ticker: NodeJS.Timeout | null = null;
  private tickedAt = 0;
  private busy = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(hub: string, hubKey: string) {
    const hubId = relayHubId(hub);
    if (!hubId) throw new Error('This hub is not reached through a relay.');
    this.hub = hub;
    this.hubId = hubId;
    this.hubKey = Buffer.from(hubKey, 'base64url');
  }

  /** Stays connected, and hears from the hub, until the returned function is called. */
  hold(listener: ChannelListener): () => void {
    this.listener = listener;
    if (this.line) listener.onConnected({ version: this.hubVersion });
    else void this.connect().catch(() => undefined);
    return () => { this.listener = null; this.close(); };
  }

  close(): void {
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    if (this.line) this.lost(this.line, new HubUnreachable('This computer closed the connection.'), true);
  }

  async fetch(path: string, init: RequestInit): Promise<Response> {
    await this.place(init.signal);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next(); else this.busy--;
      this.closeWhenIdle();
    };
    let stream: MuxStream;
    try {
      // The next try is on its way, and asking sooner would only push the ones after it further back.
      if (this.retry && this.lastProblem) throw this.lastProblem;
      const { mux } = this.line ?? await this.connect();
      init.signal?.throwIfAborted();
      stream = mux.request({ method: init.method ?? 'GET', path, headers: Object.fromEntries(new Headers(init.headers)) });
    } catch (err) {
      release();
      throw unsent(err);
    }
    const abort = () => stream.reset('The request was canceled.');
    init.signal?.addEventListener('abort', abort, { once: true });
    // Whoever asked may never read the answer, such as one that refused it.
    stream.onOver = () => { init.signal?.removeEventListener('abort', abort); release(); };
    void send(stream, init.body).catch((err: Error) => stream.reset(err.message));
    try {
      const head = await stream.head as { status: number; headers: Record<string, string> };
      // Only being served counts as recovery, so a connection that is refused each time is not tried every second.
      if (head.status < 400) this.retryMs = RETRY_MIN_MS;
      return new Response(bodyOf(stream, init.signal), { status: head.status, headers: head.headers });
    } catch (err) {
      stream.reset('The answer made no sense.');
      throw init.signal?.aborted ? init.signal.reason : err;
    }
  }

  /** Waits until fewer requests are open than the hub allows. */
  private async place(signal: AbortSignal | null | undefined): Promise<void> {
    signal?.throwIfAborted();
    if (this.busy < MAX_STREAMS) { this.busy++; return; }
    await new Promise<void>((resolve, reject) => {
      const giveUp = () => { this.waiting.splice(this.waiting.indexOf(next), 1); reject(signal!.reason); };
      const next = () => { signal?.removeEventListener('abort', giveUp); resolve(); };
      this.waiting.push(next);
      signal?.addEventListener('abort', giveUp, { once: true });
    });
  }

  private closeWhenIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => { this.idle = null; if (!this.busy && !this.listener) this.close(); }, this.lingerMs);
  }

  private connect(): Promise<Line> {
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    this.connecting ??= this.openLine().then((line) => {
      this.connecting = null;
      this.listener?.onConnected({ version: this.hubVersion });
      return line;
    }, (err: Error) => {
      this.connecting = null;
      this.listener?.onLost(err);
      this.tryLater(err);
      throw err;
    });
    return this.connecting;
  }

  private tryLater(err: Error): void {
    this.lastProblem = err;
    if (!this.listener || this.retry) return;
    // Spread out, so computers that lost the same hub do not all return in the same second.
    const wait = Math.min(this.retryMs, this.listener.working?.() ? RETRY_WORKING_MS : RETRY_MAX_MS);
    this.retry = setTimeout(() => { this.retry = null; void this.connect().catch(() => undefined); }, wait * (1 + Math.random() * 0.3));
    this.retryMs = Math.min(RETRY_MAX_MS, Math.round(this.retryMs * 1.8));
  }

  private openLine(): Promise<Line> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${this.hub.replace(/^http/, 'ws')}/connect`);
      ws.binaryType = 'arraybuffer';
      let agreement: NoiseInitiator | null = null;
      let line: Line | null = null;
      let settled = false;
      const give = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* It never opened. */ }
        reject(err);
      };
      const timer = setTimeout(() => give(new HubUnreachable('The relay did not answer in time. Try again in a minute.')), CONNECT_WITHIN_MS);
      ws.addEventListener('open', () => {
        // Turned away at once: the close event that follows says why.
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          agreement = new NoiseInitiator(this.hubKey, machinePrologue(this.hubId));
          ws.send(agreement.hello);
        } catch (err) { give(err as Error); }
      });
      ws.addEventListener('message', ({ data }) => {
        if (line) return this.heard(line, data as string | ArrayBuffer);
        if (settled || !agreement || typeof data === 'string') return;
        try {
          // The first thing on this connection that only the right hub can produce. Nothing private was sent before it.
          const { link, payload } = agreement.finish(Buffer.from(data as ArrayBuffer));
          this.hubVersion = versionIn(payload);
          const mux: Mux = new Mux({ link, send: (sealed) => { if (ws.readyState === WebSocket.OPEN) ws.send(sealed); },
            fail: () => this.lost(line!, new HubUnreachable(DAMAGED)),
            onNudge: (nudge) => this.listener?.onNudge(nudge as Nudge) });
          settled = true;
          clearTimeout(timer);
          line = { ws, mux, pingedAt: Date.now(), answered: true };
          this.line = line;
          this.tickedAt = Date.now();
          this.ticker = setInterval(() => this.tick(), TICK_MS);
          this.closeWhenIdle();
          resolve(line);
        } catch { give(new HubRefused(CLOSED[4403]![1])); }
      });
      ws.addEventListener('close', ({ code }) => {
        const known = CLOSED[code];
        const err = known ? new known[0](known[1]) : null;
        if (line) return this.lost(line, err ?? new HubUnreachable('The connection to your hub was lost.'));
        if (err || agreement) return give(err ?? new HubUnreachable('The connection to your hub was lost.'));
        void this.whyNoRelay().then(give);
      });
      ws.addEventListener('error', () => undefined);
    });
  }

  /** A failed connection does not say why, so ask the relay's health page. */
  private async whyNoRelay(): Promise<Error> {
    const { origin, host } = new URL(this.hub);
    const health = await fetch(`${origin}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(5_000) }).then((r) => r.json()).catch(() => null) as { name?: unknown; machines?: unknown } | null;
    if (health?.name === 'yardmaster-cloud' && health.machines !== true) {
      return new HubRefused('Your relay is too old for this. Update it from your copy of the Yardmaster repository: git pull, npm ci, npm run relay:deploy. Then try again.');
    }
    return new HubUnreachable(`${hostname()} could not reach your relay at ${host}. Check the internet connection, and that this network allows that address.`);
  }

  private heard(line: Line, data: string | ArrayBuffer): void {
    line.answered = true;
    if (typeof data !== 'string') line.mux.receive(Buffer.from(data));
  }

  private tick(): void {
    const line = this.line, now = Date.now();
    if (!line) return;
    const slept = Math.abs(now - this.tickedAt) > SLEPT_MS;
    this.tickedAt = now;
    if (slept) { this.retryMs = RETRY_MIN_MS; return this.lost(line, new HubUnreachable('This computer was asleep. Connecting again.')); }
    if (!line.answered && now - line.pingedAt > PONG_WITHIN_MS) return this.lost(line, new HubUnreachable('The connection to your hub was lost.'));
    if (now - line.pingedAt < PING_EVERY_MS) return;
    line.pingedAt = now;
    line.answered = false;
    if (line.ws.readyState === WebSocket.OPEN) line.ws.send(PING);
  }

  private lost(line: Line, err: Error, wanted = false): void {
    if (this.line !== line) return;
    this.line = null;
    if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
    line.mux.close(err);
    try { line.ws.close(); } catch { /* Already closed. */ }
    if (wanted) return;
    this.listener?.onLost(err);
    this.tryLater(err);
  }
}

function versionIn(payload: Buffer): string | null {
  const { version } = JSON.parse(payload.toString('utf8')) as { version?: unknown };
  return typeof version === 'string' ? version : null;
}

async function send(stream: MuxStream, body: RequestInit['body']): Promise<void> {
  if (typeof body === 'string') await stream.write(Buffer.from(body));
  else if (body) for await (const part of body as unknown as AsyncIterable<Uint8Array>) await stream.write(part);
  stream.end();
}

function bodyOf(stream: MuxStream, signal: AbortSignal | null | undefined): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async pull(controller) {
      try {
        const part = await stream.read();
        if (part) controller.enqueue(part); else controller.close();
      } catch (err) { controller.error(signal?.aborted ? signal.reason : err); }
    },
    cancel() { stream.reset('The request was canceled.'); },
  }, { highWaterMark: 0 });
}

const channels = new Map<string, MachineChannel>();

/** This process's one connection to that hub. */
export function machineChannel(hub: string, hubKey: string): MachineChannel {
  const name = `${hub}#${hubKey}`;
  let channel = channels.get(name);
  if (!channel) channels.set(name, channel = new MachineChannel(hub, hubKey));
  return channel;
}
