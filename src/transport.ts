import { createReadStream, rmSync, statSync, type ReadStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { renewed, tokenOf, type Access } from './fleet-client.ts';
import { hubFetch } from './hub-fetch.ts';
import { git, revParse } from './git.ts';
import { paths } from './paths.ts';
import { HubBusy, HubRefused, HubUnreachable } from './machine-channel.ts';
import { shortId } from './text.ts';
import { sha256Of } from './transfers.ts';
import { currentProcessScopeSignal, withProcessScope } from './proc.ts';
import type { BranchTransport } from './worker.ts';

/**
 * Moves commits between machines as git bundles over the hub's HTTP API, so machines do not need a
 * shared remote, SSH access to each other, or GitHub credentials.
 */

/** A transfer may take as long as it needs while it moves forward. These end one that does not. */
export interface TransferPatience {
  /** The hub packs or takes the work, or other downloads go first. */
  answerMs: number;
  /** The connection is there, but nothing comes through. */
  stallMs: number;
  /** The connection broke, and each try since then brought nothing new. */
  noProgressMs: number;
}
const PATIENCE: TransferPatience = { answerMs: 10 * 60_000, stallMs: 60_000, noProgressMs: 2 * 60_000 };
/** A hub that restarts loses what it kept. More often than this, something else is wrong. */
const MAX_STARTS = 5;

export interface TransferOptions {
  /** Hears when a transfer goes on or starts again after a break. */
  say?: (line: string) => void;
  /** The claim a download is for. The hub renews it while the download moves. */
  claim?: { taskId: string; generation: number };
  patience?: Partial<TransferPatience>;
}

export function bundleRetryDelay(retryAfter: string | null, attempt: number, now = Date.now(), random = Math.random): number {
  const backoff = Math.min(5000, 250 * 2 ** Math.min(attempt, 5));
  const advertised = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000
    : retryAfter ? Date.parse(retryAfter) - now : 0;
  // Retry-After is a lower bound. The transfer deadline cancels a longer wait instead of retrying early.
  const minimum = Number.isNaN(advertised) ? 0 : Math.max(0, advertised);
  return Math.max(minimum, backoff) + Math.floor(random() * backoff / 4);
}

// Standalone transfers still own their local Git groups. A worker's inherited scope
// supplies the durable token hooks and must never be hidden by a nested scope.
function transferScope<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  return currentProcessScopeSignal() ? work() : withProcessScope({ signal }, work);
}
function transferSignal(signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, currentProcessScopeSignal()].filter((value): value is AbortSignal => !!value));
}

const MAX_KNOWN = 8;
/** Commits here that the hub may have too, so a download holds only what is new even when this clone is ahead. */
async function knownCommits(repoPath: string): Promise<string[]> {
  const hubTips = (await git(repoPath, ['for-each-ref', '--format=%(objectname)', '--sort=-committerdate', 'refs/yardmaster/hub'], { allowFail: true })).stdout.split('\n');
  const upstream = (await git(repoPath, ['merge-base', 'HEAD', 'refs/remotes/origin/HEAD'], { allowFail: true })).stdout;
  return [...new Set([...hubTips, upstream].map((sha) => sha.trim()).filter((sha) => /^[0-9a-f]{40}$/.test(sha)))].slice(0, MAX_KNOWN);
}

export interface HubAddress { url: string; token: Access; hubKey?: string }

const mb = (bytes: number): string => (bytes / 1e6).toFixed(1);

/** One transfer over as many connections as it takes. Decides when to try again, and when to stop trying. */
class Attempts {
  readonly patience: TransferPatience;
  private readonly what: 'download' | 'upload';
  private readonly signal: AbortSignal;
  private readonly say: (line: string) => void;
  private stuckSince: number | null = null;
  /** The end of a part of which only the hub can say whether any of it arrived. */
  private unsure: { since: number; why: unknown } | null = null;
  private tries = 0;
  private starts = 1;
  private busySince = 0;
  private refusals = 0;

  constructor(what: 'download' | 'upload', signal: AbortSignal, opts: TransferOptions) {
    this.what = what;
    this.signal = signal;
    this.say = opts.say ?? (() => undefined);
    this.patience = { ...PATIENCE, ...opts.patience };
  }

  /** More of the file is there than before, so the hub had a place for it too. */
  moved(): void { this.stuckSince = this.unsure = null; this.tries = 0; this.admitted(); }

  /** The connection broke while a part was sent. It counts as progress until the hub says how much it has. */
  sentSome(why: unknown): void { this.unsure = { since: Date.now(), why }; }

  /** The hub has no more than before. */
  stayed(): void {
    if (!this.unsure) return;
    const { since, why } = this.unsure;
    this.unsure = null;
    this.checkStuck(this.stuckSince ??= since, why);
  }

  /** Waits before the next try, or throws when there should be none. */
  async broke(err: unknown): Promise<void> {
    this.signal.throwIfAborted();
    if (err instanceof HubRefused || (err instanceof HubUnreachable && err.away)) throw err;
    this.checkStuck(this.unsure?.since ?? (this.stuckSince ??= Date.now()), err);
    await delay(Math.min(2_000, 250 * 2 ** this.tries++), undefined, { signal: this.signal });
  }

  private checkStuck(since: number, err: unknown): void {
    if (Date.now() - since < this.patience.noProgressMs) return;
    const why = err instanceof HubUnreachable ? err.message : 'The connection to your hub broke.';
    const line = `The ${this.what} stopped, because nothing came through for ${Math.round(this.patience.noProgressMs / 1000)} seconds. ${why}`;
    this.say(line);
    throw new HubUnreachable(line);
  }

  /** The hub has no place for it now. Waits as long as the hub asks, but not forever. */
  async busy(retryAfter: string | null): Promise<void> {
    const from = Date.now();
    if (!this.busySince) {
      this.busySince = from;
      this.say(`Your hub is busy with other ${this.what}s. This ${this.what} waits for its turn.`);
    }
    if (from - this.busySince >= this.patience.answerMs) throw new HubBusy(`Your hub was busy with other ${this.what}s for too long. Try again later.`);
    await delay(bundleRetryDelay(retryAfter, this.refusals++), undefined, { signal: this.signal });
    // Waiting for a place says nothing about the connection.
    if (this.stuckSince !== null) this.stuckSince += Date.now() - from;
  }
  admitted(): void { this.busySince = this.refusals = 0; }

  /** After a break. When the hub holds nothing it starts again, but the hub never said it had any, so no start is counted. */
  goesOn(at: number, size: number): void { this.say(`The connection to your hub broke. The ${this.what} ${at ? `goes on at ${mb(at)} of ${mb(size)} MB` : 'starts again'}.`); }

  startsAgain(why: string): void {
    if (++this.starts > MAX_STARTS) throw new Error(`${why} This was try ${MAX_STARTS}, so the ${this.what} stopped. Try again later.`);
    this.moved();
    this.say(`${why} The ${this.what} starts again.`);
  }
}

/** Ends one request in which nothing moves, without ending the transfer. */
class Stall {
  readonly signal: AbortSignal;
  private readonly abort = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private over = false;
  constructor(signal: AbortSignal, ms: number) { this.signal = AbortSignal.any([signal, this.abort.signal]); this.within(ms); }
  within(ms: number): void {
    // A file can still be read a little after its request ended.
    if (this.over) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.abort.abort(new HubUnreachable(`Your hub was connected, but nothing came through for ${Math.round(ms / 1000)} seconds.`)), ms);
  }
  end(): void { this.over = true; if (this.timer) clearTimeout(this.timer); }
}

/** One request, and once more with newer access when the hub no longer takes this one. */
async function ask(hub: HubAddress, path: string, init: () => RequestInit): Promise<Response> {
  const send = (token: string) => { const { headers, ...rest } = init(); return hubFetch(hub.url, path, { ...rest, headers: { authorization: `Bearer ${token}`, ...headers as Record<string, string> } }, hub.hubKey); };
  const token = tokenOf(hub.token);
  const res = await send(token);
  if (res.status !== 401 || !renewed(hub.token, token)) return res;
  await res.body?.cancel();
  return await send(tokenOf(hub.token));
}

/** What the hub prepared. Without an id it kept nothing, and without a checksum it is from before downloads could go on. */
interface Prepared { id: string | null; sha256: string | null; size: number }

function preparedIn(headers: Headers): Prepared {
  const [id, sha256, size] = [headers.get('x-yardmaster-transfer') ?? '', headers.get('x-yardmaster-sha256') ?? '', Number(headers.get('x-yardmaster-size'))];
  const known = /^[0-9a-f]{64}$/.test(sha256) && Number.isSafeInteger(size) && size > 0;
  return { id: known && /^[0-9a-f]{32}$/.test(id) ? id : null, sha256: known ? sha256 : null, size };
}

/** Writes what arrives behind `at` and returns how far it came, with what ended it early, if anything did. */
async function receive(body: ReadableStream<Uint8Array>, out: FileHandle, at: number, moved: (at: number) => void): Promise<{ at: number; broke?: unknown }> {
  const reader = body.getReader();
  try {
    for (;;) {
      let part: Awaited<ReturnType<typeof reader.read>>;
      try { part = await reader.read(); } catch (broke) { return { at, broke }; }
      if (part.done) return { at };
      for (let from = 0; from < part.value.length;) from += (await out.write(part.value, from, part.value.length - from, at + from)).bytesWritten;
      at += part.value.length;
      moved(at);
    }
  } finally { void reader.cancel().catch(() => undefined); }
}

/** Downloads finished work into a file. Returns its branch, and the commit alone when this copy has it already. */
async function download(hub: HubAddress, projectId: string, query: string[], file: string, signal: AbortSignal, opts: TransferOptions): Promise<{ branch: string; same: string | null }> {
  const base = `/api/projects/${projectId}/base-bundle`;
  // Without its `t-`, because earlier hubs refuse an address with a hyphen there.
  const claim = opts.claim ? [`task=${opts.claim.taskId.replace(/^t-/, '')}`, `generation=${opts.claim.generation}`] : [];
  const attempts = new Attempts('download', signal, opts), { answerMs, stallMs } = attempts.patience;
  let prepared: Prepared | null = null, branch = '', at = 0, best = 0;
  const out = await open(file, 'w', 0o600);
  const again = async () => { prepared = null; at = 0; await out.truncate(0); };
  const get = (params: string[], within: AbortSignal) => ask(hub, `${base}?${[...params, ...claim].join('&')}`, () => ({ signal: within }));
  try {
    for (;;) {
      const goingOn = prepared as Prepared | null, stall = new Stall(signal, goingOn ? stallMs : answerMs);
      try {
        let res: Response;
        try { res = await get(goingOn ? [`transfer=${goingOn.id}`, `from=${at}`] : [...query, 'resume=1'], stall.signal); }
        catch (err) { await attempts.broke(err); continue; }
        if (res.status === 429) {
          await res.body?.cancel();
          await attempts.busy(res.headers.get('retry-after'));
          continue;
        }
        if (res.status === 410 && goingOn) {
          await res.body?.cancel();
          attempts.startsAgain('Your hub no longer has the file it prepared.');
          await again();
          best = 0;
          continue;
        }
        if (!res.ok || !res.body) {
          await res.body?.cancel();
          throw new Error(`Hub refused the base bundle (${res.status}).`);
        }
        attempts.admitted();
        if (goingOn) attempts.goesOn(at, goingOn.size);
        else {
          branch = res.headers.get('x-yardmaster-branch') ?? 'yardmaster/integration';
          const same = res.headers.get('x-yardmaster-head');
          if (same !== null) {
            await res.body.cancel();
            return { branch, same };
          }
          prepared = preparedIn(res.headers);
        }
        stall.within(stallMs);
        const { id, sha256, size } = prepared as unknown as Prepared;
        const got = await receive(res.body, out, at, (now) => {
          stall.within(stallMs);
          if (now > best) { best = now; attempts.moved(); }
        });
        at = got.at;
        stall.end();
        // A hub from before this neither goes on nor says what the file should be. Git checks what it reads.
        if (!sha256) { if (got.broke) throw got.broke; return { branch, same: null }; }
        // The connection can also break after the last byte. Then the file is whole, and there is no more to ask for.
        if (at < size) {
          if (!id) await again();
          await attempts.broke(got.broke);
          continue;
        }
        const whole = at === size && await sha256Of(file, signal) === sha256;
        if (id) await get([`transfer=${id}`, `from=${size}`], AbortSignal.any([signal, AbortSignal.timeout(5_000)])).then((r) => r.body?.cancel(), () => undefined);
        if (whole) return { branch, same: null };
        attempts.startsAgain('The file did not arrive as it was sent.');
        await again();
        best = 0;
      } finally { stall.end(); }
    }
  } finally { await out.close(); }
}

/**
 * Brings the hub's finished work, with whatever history this copy lacks, into a private ref. Returns that ref. A download
 * whose connection breaks goes on where it stopped.
 */
export async function fetchFromHub(hub: HubAddress, projectId: string, repoPath: string, signal: AbortSignal, opts: TransferOptions = {}): Promise<string> {
  signal.throwIfAborted();
  const have = await revParse(repoPath, 'HEAD');
  const known = have ? await knownCommits(repoPath) : [];
  // `same`: this version understands the answer that there is nothing new.
  const query = [...(have ? [`have=${have}`, 'same=1'] : []), ...(known.length ? [`known=${known.join(',')}`] : [])];
  const file = join(paths.tmp(), `${shortId('b')}.bundle`);
  try {
    const { branch, same } = await download(hub, projectId, query, file, signal, opts);
    const ref = `refs/yardmaster/hub/${branch}`;
    if (same !== null) {
      if (!/^[0-9a-f]{40}$/.test(same) || !(await revParse(repoPath, same))) throw new Error('The hub named finished work that is not here. Try again.');
      await git(repoPath, ['update-ref', ref, same]);
      return ref;
    }
    signal.throwIfAborted();
    // Into a private ref namespace: never overwrites the user's local branches.
    await git(repoPath, ['fetch', '--no-tags', file, `+refs/heads/${branch}:${ref}`]);
    return ref;
  } finally {
    rmSync(file, { force: true });
  }
}

interface UploadAnswer { ok: boolean; error?: string; code?: string; result?: { head?: string; have?: number } }

interface Answered { status: number; body: UploadAnswer; retryAfter: string | null }
const answered = async (res: Response): Promise<Answered> => ({ status: res.status, retryAfter: res.headers.get('retry-after'), body: (await res.json()) as UploadAnswer });

/**
 * A file as the body of a request, read part by part. Readable.toWeb of Node 22 throws where nothing can catch it when
 * the request ends while the file is still being read, and that would end the whole worker.
 */
function partsOf(source: ReadStream, moved: () => void, done: () => void): ReadableStream<Uint8Array> {
  const parts = source[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const part = await parts.next();
      if (part.done) { done(); controller.close(); return; }
      moved();
      controller.enqueue(part.value);
    },
    cancel() { source.destroy(); },
  });
}

/** Sends a file from this byte on, and hears what the hub made of the whole. */
async function sendFrom(hub: HubAddress, path: string, file: string, from: number, signal: AbortSignal, { answerMs, stallMs }: TransferPatience, allSent: () => void): Promise<Answered> {
  const stall = new Stall(signal, stallMs), left = statSync(file).size - from, sources: ReadStream[] = [];
  try {
    const res = await ask(hub, path, () => {
      const over = () => { allSent(); stall.within(answerMs); };
      if (!left) { over(); return { method: 'POST', signal: stall.signal }; }
      const source = createReadStream(file, { start: from });
      sources.push(source);
      const body = partsOf(source, () => stall.within(stallMs), over);
      return { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': String(left) }, body: body as unknown as BodyInit, duplex: 'half', signal: stall.signal } as RequestInit;
    });
    return await answered(res);
  } finally {
    stall.end();
    // A request that never got a connection leaves its file open.
    for (const source of sources) source.destroy();
  }
}

/**
 * Sends a bundle file, going on with what already arrived whenever the connection breaks. Returns the commit the hub says
 * it has.
 */
export async function sendBundle(hub: HubAddress, path: string, file: string, signal: AbortSignal, opts: TransferOptions = {}): Promise<string | undefined> {
  const attempts = new Attempts('upload', signal, opts), { patience } = attempts;
  const { size } = statSync(file), whole = `${path}&sha256=${await sha256Of(file, signal)}&size=${size}`;
  // What the hub had when it last said so. Only that shows whether the part sent after it moved anything.
  let had = 0, broke = false;
  // From then on the hub may be taking the work, which can last.
  let allSent = false;
  const howMuch = async () => {
    const stall = new Stall(signal, allSent ? patience.answerMs : patience.stallMs);
    try { return await answered(await ask(hub, whole, () => ({ signal: stall.signal }))); } finally { stall.end(); }
  };
  const send = (to: string, from: number) => sendFrom(hub, to, file, from, signal, patience, () => { allSent = true; });
  const sendRest = async (from: number) => {
    try { return await send(`${whole}&from=${from}`, from); }
    catch (err) { attempts.sentSome(err); throw err; }
  };
  /** Null after a break, once it is time to try again. */
  const tried = async (request: Promise<Answered>): Promise<Answered | null> => {
    try { return await request; }
    catch (err) { await attempts.broke(err); broke = true; return null; }
  };
  for (;;) {
    let answer = await tried(howMuch());
    if (!answer) continue;
    // A hub from before this does not know the question, and takes the file whole.
    if (answer.status === 404) answer = await tried(send(path, 0));
    else if (answer.body.ok) {
      const { have = 0, head } = answer.body.result ?? {};
      if (head) return head;
      if (have < had) attempts.startsAgain('Your hub no longer has what arrived before.');
      else {
        if (have > had) attempts.moved(); else attempts.stayed();
        if (broke) attempts.goesOn(have, size);
      }
      broke = false;
      had = have;
      answer = await tried(sendRest(have));
    }
    if (!answer) continue;
    const { ok, code, error, result } = answer.body;
    if (ok) return result?.head;
    if (answer.status === 429) {
      await attempts.busy(answer.retryAfter);
      continue;
    }
    attempts.admitted();
    if (code === 'ask') { await attempts.broke(new Error(error)); continue; }
    if (code !== 'damaged') throw new Error(error ?? `upload failed (${answer.status})`);
    attempts.startsAgain('The file did not arrive as it was sent.');
    had = 0;
  }
}

export function httpTransport(baseUrl: string, access: Access, machineId: string, hubKey?: string, say?: (line: string) => void): BranchTransport {
  const url = baseUrl.replace(/\/$/, '');
  return {
    hub: url,
    fetchBase(project, repoPath, sha, signal, claim) {
      return transferScope(signal, async () => {
        await fetchFromHub({ url, token: access, hubKey }, project.id, repoPath, transferSignal(signal), { say, claim });
        if (!(await revParse(repoPath, sha))) throw new Error(`Commit ${sha.slice(0, 10)} from the hub is still missing after fetching.`);
      });
    },
    uploadBranch(task, repoPath, branch, base, signal) {
      return transferScope(signal, async () => {
        const ownedSignal = transferSignal(signal);
        if (!Number.isSafeInteger(task.generation) || task.generation < 1) throw new Error('Upload requires a valid claim generation. Upgrade the worker and reclaim the task.');
        if (task.assignee !== `machine:${machineId}` || task.status !== 'ready' || !task.head_sha) throw new Error('Upload requires the current ready claim and its accepted commit.');
        ownedSignal.throwIfAborted();
        const file = join(paths.tmp(), `${shortId('u')}.bundle`);
        try {
          const withBase = await git(repoPath, ['bundle', 'create', file, `refs/heads/${branch}`, `^${base}`], { allowFail: true });
          if (withBase.code !== 0) await git(repoPath, ['bundle', 'create', file, `refs/heads/${branch}`]);
          const head = (await revParse(repoPath, `refs/heads/${branch}`)) ?? '';
          if (head !== task.head_sha || branch !== task.branch) throw new Error('Local branch moved since verification; upload refused.');
          const q = new URLSearchParams({ branch, machine: machineId, head, generation: String(task.generation) });
          const accepted = await sendBundle({ url, token: access, hubKey }, `/api/tasks/${task.id}/bundle?${q}`, file, ownedSignal, { say });
          if (accepted !== task.head_sha) throw new Error('Hub did not acknowledge the accepted commit.');
          return { head: accepted };
        } finally {
          rmSync(file, { force: true });
        }
      });
    },
  };
}
