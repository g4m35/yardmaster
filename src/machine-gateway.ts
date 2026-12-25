import type { KeyObject } from 'node:crypto';
import * as z from 'zod/v4';
import { Mux, type MuxStream } from './channel-mux.ts';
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
}

/** Why a channel was closed. src/machine-channel.ts has the words for each. */
const CLOSE_REFUSED = 4400;
const CLOSE_REVOKED = 4401;
const CLOSE_WRONG_KEY = 4403;
const CLOSE_NOT_SIGNED_IN = 4408;
const CLOSE_TOO_MANY = 4429;

const SIGN_IN_WITHIN_MS = 10_000;
const MAX_CHANNELS = 64;
const MAX_REFUSALS = 5;
const MAX_RPC_BYTES = 5 * 1024 * 1024;
const MAX_PAIR_BYTES = 2048;
/** Longer than the longest wait a request may ask for. */
const RPC_WITHIN_MS = 6 * 60_000;
/** A little longer than the hub's own limit for a transfer, which gives the better message. */
const BUNDLE_WITHIN_MS = 11 * 60_000;
/** The same work is announced again after this long, in case the computer could not take it then. */
const REMIND_MS = 5 * 60_000;

const WORKER_TOKEN = /^Bearer (ymw_[A-Za-z0-9_-]{43})$/;
const Head = z.strictObject({
  method: z.enum(['GET', 'POST']),
  path: z.string().max(2000),
  headers: z.strictObject({ authorization: z.string().max(200).optional(), 'content-type': z.string().max(100).optional(), 'content-length': z.string().regex(/^\d{1,12}$/).optional() }),
});
type Head = z.infer<typeof Head>;

type Kind = 'pair' | 'rpc' | 'download' | 'upload';
/** Everything a joined computer may ask for. No path here can hold a dot segment or an encoded slash before its query. */
const ROUTES: [Kind, Head['method'], RegExp][] = [
  ['pair', 'POST', /^\/api\/pair$/],
  ['rpc', 'POST', /^\/api\/rpc\/[a-zA-Z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+$/],
  ['download', 'GET', /^\/api\/projects\/[\w-]+\/base-bundle(?:\?[\w=&,]*)?$/],
  ['upload', 'POST', /^\/api\/tasks\/[\w-]+\/bundle\?[\w=&%.-]+$/],
];
export const machineRoute = (method: string, path: string): Kind | null => ROUTES.find(([, m, pattern]) => m === method && pattern.test(path))?.[0] ?? null;

const PASSED_BACK = ['content-type', 'content-length', 'retry-after', 'cache-control', 'x-yardmaster-branch'];

interface Channel {
  id: string;
  mux: Mux | null;
  signIn: NodeJS.Timeout | null;
  /** The credentials used on it, by id. Losing any of them ends the channel. */
  signedIn: Map<string, WorkerIdentity>;
  refusals: number;
  told: Pending & { workAt: number };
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
    if (this.channels.has(id) || this.channels.size >= MAX_CHANNELS) return this.tunnel?.close(id, CLOSE_TOO_MANY);
    const channel: Channel = { id, mux: null, signIn: null, signedIn: new Map(), refusals: 0, told: { work: '', control: '', workAt: 0 } };
    channel.signIn = setTimeout(() => this.close(channel, CLOSE_NOT_SIGNED_IN), SIGN_IN_WITHIN_MS);
    this.channels.set(id, channel);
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
        link, send: (bytes) => this.tunnel?.send(id, bytes), fail: () => this.close(channel, CLOSE_REFUSED),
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
    for (const { mux, signedIn, told } of this.channels.values()) {
      const [first] = signedIn.values();
      if (!mux || !first) continue;
      const pending = this.deps.pending(first.machineId, [...signedIn.values()].map((who) => who.projectId));
      const work = pending.work !== '' && (pending.work !== told.work || now - told.workAt >= REMIND_MS);
      const control = pending.control !== '' && pending.control !== told.control;
      if (work) told.workAt = now;
      told.work = pending.work;
      told.control = pending.control;
      if (work || control) mux.nudge({ ...(work ? { work } : {}), ...(control ? { control } : {}) });
    }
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
    const [first] = channel.signedIn.values();
    if (first && ![...this.channels.values()].some((other) => [...other.signedIn.values()].some((who) => who.machineId === first.machineId))) this.deps.onLeft?.(first.machineId);
  }

  private admit(channel: Channel, who?: WorkerIdentity): void {
    if (channel.signIn) { clearTimeout(channel.signIn); channel.signIn = null; }
    if (who) channel.signedIn.set(who.credentialId, who);
  }

  private async serve(channel: Channel, stream: MuxStream, head: Head): Promise<void> {
    const abort = new AbortController();
    stream.onReset = () => abort.abort();
    try {
      const kind = machineRoute(head.method, head.path);
      if (!kind) return await this.refuse(channel, stream, 404, 'A joined computer cannot use this address.');
      const token = WORKER_TOKEN.exec(head.headers.authorization ?? '')?.[1];
      // The owner's token opens everything on this hub, so it never works from the internet, not even by mistake.
      if (kind === 'pair' ? head.headers.authorization !== undefined : !token) return await this.refuse(channel, stream, 403, 'Only a joined computer\'s own credential works here.');
      const who = token ? this.deps.authenticate(token) : null;
      if (kind !== 'pair' && !who) return await this.refuse(channel, stream, 401, 'This computer\'s access has ended. Make a new join link on your hub computer with ym pair invite.');
      if (who) this.admit(channel, who);

      const small = kind === 'pair' ? MAX_PAIR_BYTES : MAX_RPC_BYTES;
      const body = kind === 'download' ? undefined : kind === 'upload' ? streamed(stream) : await collected(stream, small);
      const res = await this.deps.local(head.path, {
        method: head.method, headers: head.headers, redirect: 'error', body, duplex: 'half',
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(kind === 'rpc' || kind === 'pair' ? RPC_WITHIN_MS : BUNDLE_WITHIN_MS)]),
      } as RequestInit);
      if (kind === 'pair') { if (res.ok) this.admit(channel); else channel.refusals++; }
      stream.answer({ status: res.status, headers: Object.fromEntries(PASSED_BACK.flatMap((name) => { const value = res.headers.get(name); return value === null ? [] : [[name, value]]; })) });
      if (res.body) for await (const part of res.body) await stream.write(part);
      this.finish(channel, stream);
    } catch (err) {
      stream.reset(abort.signal.aborted ? 'The request was canceled.' : `Your hub could not do this: ${(err as Error).message}`);
    }
  }

  private async refuse(channel: Channel, stream: MuxStream, status: number, error: string): Promise<void> {
    channel.refusals++;
    stream.answer({ status, headers: { 'content-type': 'application/json' } });
    await stream.write(Buffer.from(JSON.stringify({ ok: false, error })));
    this.finish(channel, stream);
  }

  private finish(channel: Channel, stream: MuxStream): void {
    stream.end();
    // An answer that came before the whole request did: the rest is not needed.
    stream.reset('The hub already answered.');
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
