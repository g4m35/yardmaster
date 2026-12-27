import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_STREAMS, Mux, type MuxStream } from './channel-mux.ts';
import { machinePrologue, relayHubId } from './join-link.ts';
import { NoiseInitiator } from './noise.ts';
import { Traffic } from './socket-traffic.ts';

/** A joined computer's connection to its hub, through the relay. Every request to the hub shares it. */

/** The hub could not be reached at all, as opposed to refusing: trying again later is enough. */
export class HubUnreachable extends Error {
  /** Whether the hub may have received the request, and only the answer was lost. */
  readonly sent: boolean;
  /** The relay has not seen the hub for a while, so a command that waits a little longer gains nothing. */
  readonly away: boolean;
  constructor(message: string, sent = true, away = false) { super(message); this.sent = sent; this.away = away; }
}
const unsent = (err: unknown): unknown => (err instanceof HubUnreachable ? new HubUnreachable(err.message, false, err.away) : err);
/** The hub or the relay refused in a way that trying again does not change. */
export class HubRefused extends Error {}
/** The hub answered all along, but had no place for this transfer. Nothing is wrong with what was to be sent. */
export class HubBusy extends Error {}

const DAMAGED = 'The connection to your hub was damaged on the way. Trying again.';
const HUB_AWAY = 'Your hub computer is offline. Wake it up or start Yardmaster there, then try again.';
/** The hub was here a moment ago, so it is more likely between two connections than asleep. */
const BROKE = 'The connection to your hub broke. Connecting again; work here goes on.';
const BROKE_ONCE = 'The connection to your hub broke before it answered. Try again.';
const JUST_LEFT = 'Your hub computer lost its connection a moment ago and is not back yet. Try again in a minute.';
/** Only a hub that has been away this long is called offline. */
const OFFLINE_AFTER_MS = 60_000;
/** The close code of the relay for a hub that is not there. */
const CLOSE_HUB_AWAY = 4503;
/** What each close code of relay/src/worker.ts and src/machine-gateway.ts means to a person. */
const CLOSED: Record<number, [typeof HubUnreachable | typeof HubRefused, string]> = {
  4400: [HubRefused, 'The hub did not understand this computer. Update Yardmaster on both, then try again.'],
  4401: [HubUnreachable, 'This computer\'s access to a project was removed on the hub.'],
  4403: [HubRefused, 'This link does not belong to that hub. Make a new one on your hub computer with ym pair invite.'],
  4408: [HubUnreachable, 'The hub closed the connection because this computer did not sign in.'],
  4409: [HubUnreachable, DAMAGED],
  4426: [HubRefused, 'Your hub is too old for this. Update Yardmaster on your hub computer, then try again.'],
  4429: [HubUnreachable, 'Too many connections from this network. Wait five minutes, then try again.'],
  [CLOSE_HUB_AWAY]: [HubUnreachable, HUB_AWAY],
};

/** Exactly what the relay's platform answers by itself, without waking the relay. */
const PING = '{"type":"ping"}';
const TICK_MS = 5_000;
const PING_EVERY_MS = 30_000;
const PONG_WITHIN_MS = 10_000;
const CONNECT_WITHIN_MS = 10_000;
/** A hub that is there answers the first message in less. When it did not, the next try waits longer. */
const ANSWER_WITHIN_MS = 4_000;
/** A command waits this long for a hub that is between two connections. Hooks give up after eight seconds and then say nothing. */
const COMMAND_WAITS_MS = 4_000;
/** The relay sent its closing frame, but the network connection under it stays open. */
const CLOSING_WITHIN_MS = 500;
/** The clock moved this far between two ticks: this computer slept, and its old connection is gone. */
const SLEPT_MS = 20_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 2 * 60_000;
/** While tasks run here, a hub that returns must find this computer well before the claims on them end. */
const RETRY_WORKING_MS = 10_000;
/** A hub that lost its connection is usually back in seconds, so for this long after a break the waits stay short. */
const SOON_MS = 15_000;
const RETRY_SOON_MS = 2_300;
/** A command asks again and again while it waits, and the relay counts the connections of a whole network together. */
const RETRY_COMMAND_MS = 10_000;
/** A command that is done closes the connection, so it can exit. */
const IDLE_MS = 300;

export interface Nudge { work?: boolean; control?: boolean }
export interface ChannelListener {
  onConnected: (hub: { version: string | null }) => void;
  onLost: (err: Error) => void;
  onNudge: (nudge: Nudge) => void;
  /** Whether tasks run here now. */
  working?: () => boolean;
  /** The technical side of each connection that broke, for a log. Never anything that was sent. */
  onBroken?: (how: string) => void;
}

interface Line { ws: WebSocket; mux: Mux; pingedAt: number; answered: boolean; traffic: Traffic; served: boolean }

/** What the relay says beside the sealed messages. An older relay only answers pings. */
function fromRelay(text: string): { closed: number } | 'waiting' | null {
  try {
    const { type, code } = JSON.parse(text) as { type?: unknown; code?: unknown };
    if (type === 'closed' && typeof code === 'number') return { closed: code };
    return type === 'waiting' ? 'waiting' : null;
  } catch { return null; }
}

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
  /** Without a listener nothing connects by itself, but whoever asks waits until then. */
  private notBefore = 0;
  private lastProblem: Error | null = null;
  /** When a connection to the hub last worked, and since when none does. */
  private upAt = 0;
  private brokeAt = 0;
  private answerMs = ANSWER_WITHIN_MS;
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
    let stream: MuxStream, line: Line;
    try {
      // The next try is on its way, and asking sooner would only push the ones after it further back.
      if (this.retry && this.lastProblem) throw this.lastProblem;
      line = this.line ?? await orAborted(this.connect(), init.signal);
      stream = line.mux.request({ method: init.method ?? 'GET', path, headers: Object.fromEntries(new Headers(init.headers)) });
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
      if (head.status < 400) { this.retryMs = RETRY_MIN_MS; line.served = true; }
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
    const wait = this.listener ? 0 : this.notBefore - Date.now();
    this.connecting ??= (wait > 0 ? this.openLater(wait) : this.openLine()).then((line) => {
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

  private async openLater(wait: number): Promise<Line> {
    await delay(wait);
    if (!this.busy && !this.listener) throw new HubUnreachable('Nobody waits for this connection any more.');
    return await this.openLine();
  }

  private tryLater(err: Error): void {
    this.lastProblem = err;
    if (this.retry) return;
    const most = Date.now() - this.brokeAt < SOON_MS ? RETRY_SOON_MS : !this.listener ? RETRY_COMMAND_MS : this.listener.working?.() ? RETRY_WORKING_MS : RETRY_MAX_MS;
    // Spread out, so computers that lost the same hub do not all return in the same second.
    const wait = Math.min(this.retryMs, most) * (1 + Math.random() * 0.3);
    if (this.listener) this.retry = setTimeout(() => { this.retry = null; void this.connect().catch(() => undefined); }, wait);
    else if (err instanceof HubUnreachable) this.notBefore = Date.now() + wait;
    this.retryMs = Math.min(RETRY_MAX_MS, Math.round(this.retryMs * 1.8));
  }

  private openLine(): Promise<Line> {
    return new Promise((resolve, reject) => {
      // An older relay does not look at what follows the path.
      const ws = new WebSocket(`${this.hub.replace(/^http/, 'ws')}/connect?wait=1`);
      ws.binaryType = 'arraybuffer';
      const traffic = new Traffic();
      let agreement: NoiseInitiator | null = null;
      let line: Line | null = null;
      let settled = false;
      let hubJustLeft = false;
      const timers = new Set<NodeJS.Timeout>();
      const giveAfter = (ms: number, err: () => Error) => { const timer = setTimeout(() => give(err()), ms); timers.add(timer); return timer; };
      const settle = () => { settled = true; for (const timer of timers) clearTimeout(timer); };
      const give = (err: Error) => {
        if (settled) return;
        settle();
        try { ws.close(); } catch { /* It never opened. */ }
        reject(err);
      };
      const over = (code: number) => {
        if (line) {
          if (this.line === line) this.broke(line, `close code ${code}`);
          return this.lost(line, this.closedWith(code));
        }
        if (code in CLOSED || agreement) return give(this.closedWith(code, hubJustLeft));
        void this.whyNoRelay().then(give);
      };
      giveAfter(CONNECT_WITHIN_MS, () => (hubJustLeft ? this.closedWith(CLOSE_HUB_AWAY, true) : new HubUnreachable('The relay did not answer in time. Try again in a minute.')));
      let answer: NodeJS.Timeout | null = null;
      ws.addEventListener('open', () => {
        // Turned away at once. The close event that follows says why, but Node may hold it back for long.
        if (ws.readyState !== WebSocket.OPEN) { giveAfter(CLOSING_WITHIN_MS, () => this.closedWith(CLOSE_HUB_AWAY)); return; }
        try {
          agreement = new NoiseInitiator(this.hubKey, machinePrologue(this.hubId));
          ws.send(agreement.hello);
          answer = giveAfter(this.answerMs, () => {
            this.answerMs = Math.min(CONNECT_WITHIN_MS, this.answerMs * 2);
            return new HubUnreachable('Your hub did not answer in time. Try again in a minute.');
          });
        } catch (err) { give(err as Error); }
      });
      ws.addEventListener('message', ({ data }) => {
        traffic.got(data as string | ArrayBuffer);
        const said = typeof data === 'string' ? fromRelay(data) : null;
        if (said === 'waiting') {
          hubJustLeft = true;
          if (answer) clearTimeout(answer);
          if (!this.listener) giveAfter(COMMAND_WAITS_MS, () => this.closedWith(CLOSE_HUB_AWAY, true));
          return;
        }
        if (said) return over(said.closed);
        if (line) return this.heard(line, data as string | ArrayBuffer);
        if (settled || !agreement || typeof data === 'string') return;
        try {
          // The first thing on this connection that only the right hub can produce. Nothing private was sent before it.
          const { link, payload } = agreement.finish(Buffer.from(data as ArrayBuffer));
          this.hubVersion = versionIn(payload);
          const mux: Mux = new Mux({ link, send: (sealed) => { if (ws.readyState === WebSocket.OPEN) { ws.send(sealed); traffic.sent(sealed.length, ws.bufferedAmount); } },
            fail: () => { this.broke(line!, 'a message that does not open'); this.lost(line!, new HubUnreachable(DAMAGED)); },
            onNudge: (nudge) => this.listener?.onNudge(nudge as Nudge) });
          settle();
          this.answerMs = ANSWER_WITHIN_MS;
          line = { ws, mux, pingedAt: Date.now(), answered: true, traffic, served: false };
          this.line = line;
          this.brokeAt = 0;
          this.tickedAt = this.upAt = Date.now();
          this.ticker = setInterval(() => this.tick(), TICK_MS);
          this.closeWhenIdle();
          resolve(line);
        } catch { give(new HubRefused(CLOSED[4403]![1])); }
      });
      ws.addEventListener('close', ({ code }) => over(code));
      ws.addEventListener('error', (event) => traffic.failed(event));
    });
  }

  /** What a close code means now. A hub that worked until a moment ago is not offline. */
  private closedWith(code: number, hubJustLeft = false): Error {
    const known = CLOSED[code];
    if (known && code !== CLOSE_HUB_AWAY) return new known[0](known[1]);
    const broke = this.listener ? BROKE : BROKE_ONCE;
    if (code !== CLOSE_HUB_AWAY || (this.upAt && Date.now() - this.upAt < OFFLINE_AFTER_MS)) return new HubUnreachable(broke);
    // Whoever holds the connection waits for the hub anyway, however long that takes.
    return new HubUnreachable(hubJustLeft && !this.upAt ? JUST_LEFT : HUB_AWAY, true, !hubJustLeft && !this.listener);
  }

  private broke(line: Line, how: string): void {
    if (this.line === line) this.listener?.onBroken?.(line.traffic.describe(how));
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
    if (!slept) this.upAt = now;
    if (slept) { this.retryMs = RETRY_MIN_MS; return this.lost(line, new HubUnreachable('This computer was asleep. Connecting again.')); }
    const silent = !line.answered && now - line.pingedAt > PONG_WITHIN_MS;
    // The relay closed it, and Node has not said so yet.
    if (silent || line.ws.readyState !== WebSocket.OPEN) {
      this.broke(line, silent ? 'no answer to a ping' : 'closed by the relay');
      return this.lost(line, this.closedWith(CLOSE_HUB_AWAY));
    }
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
    if (line.served) this.brokeAt = Date.now();
    this.listener?.onLost(err);
    this.tryLater(err);
  }
}

function versionIn(payload: Buffer): string | null {
  const { version } = JSON.parse(payload.toString('utf8')) as { version?: unknown };
  return typeof version === 'string' ? version : null;
}

/** Whoever gave up on its request does not wait for the connection it shares with others. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    void work.finally(() => signal.removeEventListener('abort', abort)).then(resolve, reject);
  });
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
