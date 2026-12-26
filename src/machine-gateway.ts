import type { KeyObject } from 'node:crypto';
import * as z from 'zod/v4';
import { MAX_STREAMS, Mux, type MuxStream } from './channel-mux.ts';
import { machinePrologue } from './join-link.ts';
import { answerHello } from './noise.ts';
import type { WorkerIdentity } from './pairing.ts';

/**
 * Where joined computers reach this hub without an open port. The relay hands over sealed connections; this side opens
 * them and repeats each request against the hub's own HTTP server on this computer, which checks it as if the computer
 * had called directly. The relay is not trusted: what may be asked is decided here.
 */

export interface MachineGatewayDeps {
  key: () => KeyObject;
  version: string;
  authenticate: (token: string) => WorkerIdentity | null;
  /** This hub's own HTTP server. */
  local: (path: string, init: RequestInit) => Promise<Response>;
  /** What a computer should look at now. Text that changes when there is something new, empty when there is nothing. */
  pending?: (machineId: string, projectIds: string[]) => Pending;
  onLeft?: (machineId: string) => void;
}
export interface Pending { work: string; control: string }

/** The connection to the relay, which carries every channel. */
export interface Tunnel {
  hubId: string;
  send: (channel: string, sealed: Buffer) => void;
  close: (channel: string, code: number) => void;
  /** This channel signed in, so the relay no longer counts it with the ones that have not. */
  ready: (channel: string) => void;
}

/** Why a channel was closed. src/machine-channel.ts has the words for each. */
const CLOSE_REFUSED = 4400;
const CLOSE_REVOKED = 4401;
const CLOSE_WRONG_KEY = 4403;
const CLOSE_NOT_SIGNED_IN = 4408;
/** What arrived is not what was sent, or makes no sense. The computer connects again and repeats what was not answered. */
const CLOSE_DAMAGED = 4409;
const CLOSE_TOO_MANY = 4429;

const SIGN_IN_WITHIN_MS = 10_000;
/** Joined computers, and connections that have not signed in yet. Counted apart, so strangers cannot keep computers out. */
const MAX_SIGNED_IN = 64;
const MAX_WAITING = 16;
/** Requests this hub is still working on for one channel. A canceled one needs a moment to end, so more than may be open. */
const MAX_SERVING = 2 * MAX_STREAMS;
const MAX_REFUSALS = 5;
const MAX_RPC_BYTES = 5 * 1024 * 1024;
const MAX_PAIR_BYTES = 2048;
/** Longer than the longest wait a request may ask for. */
const RPC_WITHIN_MS = 6 * 60_000;
/** The same work is announced again after this long, in case the computer could not take it then. */
const REMIND_MS = 5 * 60_000;

/** Says that a request on this computer's own address came from another computer. */
export const CHANNEL_HEADER = 'x-yardmaster-channel';
const WORKER_TOKEN = /^Bearer (ymw_[A-Za-z0-9_-]{43})$/;
const Head = z.strictObject({
  method: z.enum(['GET', 'POST']),
  path: z.string().max(2000),
  headers: z.strictObject({ authorization: z.string().max(200).optional(), 'content-type': z.string().max(100).optional(), 'content-length': z.string().regex(/^\d{1,12}$/).optional() }),
});
type Head = z.infer<typeof Head>;

type Kind = 'pair' | 'rpc' | 'download' | 'upload' | 'arrived';
/** Everything a joined computer may ask for. No path here can hold a dot segment or an encoded slash before its query. */
const ROUTES: [Kind, Head['method'], RegExp][] = [
  ['pair', 'POST', /^\/api\/pair$/],
  ['rpc', 'POST', /^\/api\/rpc\/[a-zA-Z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+$/],
  ['download', 'GET', /^\/api\/projects\/[\w-]+\/base-bundle(?:\?[\w=&,]*)?$/],
  ['upload', 'POST', /^\/api\/tasks\/[\w-]+\/bundle\?[\w=&%.-]+$/],
  ['upload', 'POST', /^\/api\/sessions\/[\w-]+\/tasks\/[\w-]+\/bundle\?[\w=&%.-]+$/],
  // How much of an upload is here, to go on with it.
  ['arrived', 'GET', /^\/api\/tasks\/[\w-]+\/bundle\?[\w=&%.-]+$/],
  ['arrived', 'GET', /^\/api\/sessions\/[\w-]+\/tasks\/[\w-]+\/bundle\?[\w=&%.-]+$/],
];
export const machineRoute = (method: string, path: string): Kind | null => ROUTES.find(([, m, pattern]) => m === method && pattern.test(path))?.[0] ?? null;

const PASSED_BACK = ['content-type', 'content-length', 'retry-after', 'cache-control', 'x-yardmaster-branch', 'x-yardmaster-head',
  'x-yardmaster-transfer', 'x-yardmaster-sha256', 'x-yardmaster-size'];

interface Channel {
  id: string;
  mux: Mux | null;
  signIn: NodeJS.Timeout | null;
  /** The credentials used on it, by id. The hub ending any of them ends the channel. */
  signedIn: Map<string, { who: WorkerIdentity; token: string }>;
  /** What this hub is doing for it. All of it stops with the channel, also what the computer no longer waits for. */
  serving: Set<AbortController>;
  refusals: number;
  told: Pending & { workAt: number; problem?: string };
}

export class MachineGateway {
  private readonly deps: MachineGatewayDeps;
  private readonly channels = new Map<string, Channel>();
  private tunnel: Tunnel | null = null;

  constructor(deps: MachineGatewayDeps) { this.deps = deps; }

  attach(tunnel: Tunnel): void {
    this.detach();
    this.tunnel = tunnel;
  }

  detach(): void {
    this.tunnel = null;
    for (const channel of [...this.channels.values()]) this.forget(channel, 'The connection to the relay was lost.');
  }

  opened(id: string): void {
    const waiting = [...this.channels.values()].filter((channel) => channel.signIn).length;
    if (this.channels.has(id) || waiting >= MAX_WAITING) return this.tunnel?.close(id, CLOSE_TOO_MANY);
    const channel: Channel = { id, mux: null, signIn: null, signedIn: new Map(), serving: new Set(), refusals: 0, told: { work: '', control: '', workAt: 0 } };
    this.channels.set(id, channel);
    this.expectSignIn(channel);
  }

  /** A code that works opens nothing by itself, so it only gives a computer time to use what it got for it. */
  private expectSignIn(channel: Channel): void {
    if (channel.signedIn.size || !this.channels.has(channel.id)) return;
    if (channel.signIn) clearTimeout(channel.signIn);
    channel.signIn = setTimeout(() => this.close(channel, CLOSE_NOT_SIGNED_IN), SIGN_IN_WITHIN_MS);
  }

  closed(id: string): void {
    const channel = this.channels.get(id);
    if (channel) this.forget(channel, 'The computer disconnected.');
  }

  receive(id: string, sealed: Buffer): void {
    const channel = this.channels.get(id);
    if (!channel) return this.tunnel?.close(id, CLOSE_REFUSED);
    if (channel.mux) return channel.mux.receive(sealed);
    try {
      const { reply, link } = answerHello(this.deps.key(), machinePrologue(this.tunnel!.hubId), sealed, { payload: Buffer.from(JSON.stringify({ version: this.deps.version })) });
      this.tunnel!.send(id, reply);
      channel.mux = new Mux({
        link, send: (bytes) => this.tunnel?.send(id, bytes), fail: () => this.close(channel, CLOSE_DAMAGED),
        onRequest: (stream, head) => { void this.serve(channel, stream, Head.parse(head)); },
      });
    } catch {
      this.close(channel, CLOSE_WRONG_KEY);
    }
  }

  /** Ends every connection that used this credential, along with whatever it was downloading. */
  revoked(credentialId: string): void {
    for (const channel of [...this.channels.values()]) if (channel.signedIn.has(credentialId)) this.close(channel, CLOSE_REVOKED);
  }

  /** Tells computers that there is something for them, so they need not keep asking. */
  review(now = Date.now()): void {
    if (!this.deps.pending) return;
    for (const channel of [...this.channels.values()]) {
      // This runs on a timer, where one computer's data must never end the hub for all of them.
      try {
        if ([...channel.signedIn.values()].some(({ who }) => who.expiresAt <= now)) this.dropEnded(channel);
        this.nudge(channel, now);
      } catch (err) {
        const problem = (err as Error).message;
        if (channel.told.problem !== problem) console.error(`Could not look for work for a joined computer: ${problem}`);
        channel.told.problem = problem;
      }
    }
  }

  private nudge({ mux, signedIn, told }: Channel, now: number): void {
    const members = [...signedIn.values()].map(({ who }) => who).filter((who) => who.may.includes('work'));
    if (!mux || !members[0] || !this.deps.pending) return;
    const pending = this.deps.pending(members[0].machineId, members.map((who) => who.projectId));
    const work = pending.work !== '' && (pending.work !== told.work || now - told.workAt >= REMIND_MS);
    const control = pending.control !== '' && pending.control !== told.control;
    if (work) told.workAt = now;
    told.work = pending.work;
    told.control = pending.control;
    if (work || control) mux.nudge({ ...(work ? { work } : {}), ...(control ? { control } : {}) });
  }

  get size(): number { return this.channels.size; }

  private close(channel: Channel, code: number): void {
    if (this.channels.get(channel.id) !== channel) return;
    this.forget(channel, 'This connection was closed.');
    this.tunnel?.close(channel.id, code);
  }

  private forget(channel: Channel, why: string): void {
    this.channels.delete(channel.id);
    if (channel.signIn) clearTimeout(channel.signIn);
    channel.mux?.close(new Error(why));
    for (const abort of channel.serving) abort.abort();
    const [first] = channel.signedIn.values();
    if (first) this.left(first.who.machineId);
  }

  private left(machineId: string): void {
    const elsewhere = [...this.channels.values()].some(({ signedIn }) => [...signedIn.values()].some(({ who }) => who.machineId === machineId));
    if (!elsewhere) this.deps.onLeft?.(machineId);
  }

  /** Whether there was room for one more. */
  private admit(channel: Channel, member: { who: WorkerIdentity; token: string }): boolean {
    if (channel.signIn) {
      if ([...this.channels.values()].filter((other) => !other.signIn).length >= MAX_SIGNED_IN) { this.close(channel, CLOSE_TOO_MANY); return false; }
      clearTimeout(channel.signIn);
      channel.signIn = null;
      this.tunnel?.ready(channel.id);
    }
    channel.signedIn.set(member.who.credentialId, member);
    return true;
  }

  /** Forgets credentials that no longer work. Without any left, the channel is a stranger's again and ends. */
  private dropEnded(channel: Channel): void {
    const [first] = channel.signedIn.values();
    if (!first) return;
    for (const [id, { token }] of channel.signedIn) if (!this.deps.authenticate(token)) channel.signedIn.delete(id);
    if (channel.signedIn.size) return;
    channel.mux?.flush();
    this.close(channel, CLOSE_REVOKED);
    this.left(first.who.machineId);
  }

  private async serve(channel: Channel, stream: MuxStream, head: Head): Promise<void> {
    if (channel.serving.size >= MAX_SERVING) return stream.reset('Too many requests at once.');
    const abort = new AbortController();
    channel.serving.add(abort);
    stream.onReset = () => abort.abort();
    try {
      const kind = machineRoute(head.method, head.path);
      if (!kind) return await this.refuse(channel, stream, 404, 'A joined computer cannot use this address.');
      const token = WORKER_TOKEN.exec(head.headers.authorization ?? '')?.[1];
      // The owner's token opens everything on this hub, so it never works from the internet, not even by mistake.
      if (kind === 'pair' ? head.headers.authorization !== undefined : !token) return await this.refuse(channel, stream, 403, 'Only a joined computer\'s own credential works here.');
      const who = token ? this.deps.authenticate(token) : null;
      if (kind !== 'pair' && !who) return await this.refuse(channel, stream, 401, 'This computer\'s access has ended. Make a new join link on your hub computer with ym pair invite.', token);
      if (who && !this.admit(channel, { who, token: token! })) return;

      const small = kind === 'pair' ? MAX_PAIR_BYTES : MAX_RPC_BYTES;
      const body = head.method === 'GET' ? undefined : kind === 'upload' ? streamed(stream) : await collected(stream, small);
      const res = await this.deps.local(head.path, {
        method: head.method, headers: { ...head.headers, [CHANNEL_HEADER]: channel.id }, redirect: 'error', body, duplex: 'half',
        // The hub ends a transfer in which nothing moves. One that moves may take as long as it needs.
        signal: kind === 'download' || kind === 'upload' ? abort.signal : AbortSignal.any([abort.signal, AbortSignal.timeout(RPC_WITHIN_MS)]),
      } as RequestInit);
      if (kind === 'pair') { if (res.ok) this.expectSignIn(channel); else channel.refusals++; }
      stream.answer({ status: res.status, headers: Object.fromEntries(PASSED_BACK.flatMap((name) => { const value = res.headers.get(name); return value === null ? [] : [[name, value]]; })) });
      if (res.body) for await (const part of res.body) await stream.write(part);
      this.finish(channel, stream, token);
    } catch (err) {
      stream.reset(abort.signal.aborted ? 'The request was canceled.' : `Your hub could not do this: ${(err as Error).message}`);
    } finally {
      channel.serving.delete(abort);
    }
  }

  private async refuse(channel: Channel, stream: MuxStream, status: number, error: string, token?: string): Promise<void> {
    channel.refusals++;
    stream.answer({ status, headers: { 'content-type': 'application/json' } });
    await stream.write(Buffer.from(JSON.stringify({ ok: false, error })));
    this.finish(channel, stream, token);
  }

  private finish(channel: Channel, stream: MuxStream, token?: string): void {
    stream.end();
    // An answer that came before the whole request did: the rest is not needed.
    stream.reset('The hub already answered.');
    // A request can end the access it came with, and a refused one says that access ended some other way.
    if (token && !this.deps.authenticate(token)) this.dropEnded(channel);
    if (channel.signedIn.size || channel.refusals < MAX_REFUSALS) return;
    channel.mux?.flush();
    this.close(channel, CLOSE_NOT_SIGNED_IN);
  }
}

async function collected(stream: MuxStream, limit: number): Promise<Buffer<ArrayBuffer>> {
  const parts: Buffer[] = [];
  let size = 0;
  for (let part = await stream.read(); part; part = await stream.read()) {
    size += part.length;
    if (size > limit) throw new Error('the request is too large.');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

function streamed(stream: MuxStream): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async pull(controller) {
      const part = await stream.read();
      if (part) controller.enqueue(part); else controller.close();
    },
  }, { highWaterMark: 0 });
}
