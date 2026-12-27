import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * Files on their way between this hub and other computers, kept so that a transfer whose connection broke goes on where
 * it stopped. They hold code, so they stay for a short time only, belong to the credential that started them, and never
 * outlive this hub process.
 */

/** Smaller files start again: that much may be on the way when a connection breaks anyway. */
export const KEEP_FROM_BYTES = 1024 * 1024;

export interface TransferLimits {
  files: number; filesPerComputer: number;
  /** Counted as announced, before anything arrives, so what is let in always fits. */
  bytes: number; bytesPerComputer: number;
  idleMs: number;
  /** A computer whose connection broke is back within this time, or has given up (src/transport.ts). */
  returnMs: number;
  /** An upload of which nothing arrived for this long makes way for another one for the same claim. */
  restMs: number;
  /** Finished work of which nothing arrived for this long is missing. Longer than a file waits here for its sender. */
  missingMs: number;
}
const LIMITS: TransferLimits = { files: 32, filesPerComputer: 8, bytes: 12e9, bytesPerComputer: 4e9, idleMs: 5 * 60_000, returnMs: 2 * 60_000, restMs: 10_000, missingMs: 11 * 60_000 };

export interface TransferOwner {
  /** The credential that asked. Newer access of the same computer starts again. */
  credential: string;
  computer: string;
  projectId: string;
}

export interface Transfer extends TransferOwner {
  readonly id: string;
  readonly file: string;
  /** What it is for, down to the exact content. */
  readonly purpose: string;
  readonly size: number;
  readonly sha256: string;
  usedAt: number;
  /** When more of it arrived last. */
  movedAt: number;
  /** Set while a request reads or writes it. */
  active: { stop: () => void; over: Promise<void> } | null;
  gone: boolean;
}

/** One request about a transfer, from its first byte to its answer, whether its file is kept or not. */
interface Flow { credential: string; stop: () => void; over: Promise<void> }

export class TransferStore {
  private readonly dir: () => string;
  private readonly limits: TransferLimits;
  private readonly kept = new Map<string, Transfer>();
  private readonly flows = new Set<Flow>();
  /** When work for a claim last came nearer, also once its file is gone. */
  private readonly progress = new Map<string, number>();
  /** Since when senders could reach this hub: its start, or the end of a sleep. */
  private startedAt = Date.now();
  private closed = false;

  constructor(dir: () => string, limits: Partial<TransferLimits> = {}) {
    this.dir = dir;
    this.limits = { ...LIMITS, ...limits };
  }

  /** At hub start, once no other hub can use this folder: what an earlier process kept has no owner any more. */
  clear(): void {
    this.closed = false;
    this.startedAt = Date.now();
    const dir = this.dir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true });
  }

  /**
   * At hub stop: ends every transfer and waits until nothing works on one any more. Removes only its own files, because
   * another hub may have taken over this folder.
   */
  async close(): Promise<void> {
    this.closed = true;
    const flows = [...this.flows];
    for (const flow of flows) flow.stop();
    for (const transfer of [...this.kept.values()]) this.drop(transfer);
    await Promise.all(flows.map((flow) => flow.over));
  }

  /** Runs a request that moves a file, so that it ends with the access it came with and with the hub. False when the hub stops. */
  async during(credential: string, stop: () => void, work: () => Promise<unknown>): Promise<boolean> {
    if (this.closed) return false;
    let over = () => {};
    const flow: Flow = { credential, stop, over: new Promise((resolve) => { over = resolve; }) };
    this.flows.add(flow);
    try {
      await work();
      return true;
    } finally {
      this.flows.delete(flow);
      over();
    }
  }

  /**
   * A place for a file of this size, or null when there is none. Each computer has a share, and makes room in it only by
   * giving up its own files. Those of others go only when nobody came back for them. Nothing in use is ever removed.
   */
  keep(owner: TransferOwner, purpose: string, size: number, sha256: string, now = Date.now()): Transfer | null {
    if (this.closed) return null;
    this.sweep(now);
    const { files, filesPerComputer, bytes, bytesPerComputer, returnMs } = this.limits;
    const all = [...this.kept.values()], own = (t: Transfer) => t.computer === owner.computer;
    const mine = toMakeRoom(all.filter(own), size, filesPerComputer, bytesPerComputer, () => true);
    if (!mine) return null;
    const others = toMakeRoom(all.filter((t) => !mine.includes(t)), size, files, bytes, (t) => own(t) || now - t.usedAt >= returnMs);
    if (!others) return null;
    for (const transfer of [...mine, ...others]) this.drop(transfer);
    const id = randomBytes(16).toString('hex');
    const { credential, computer, projectId } = owner;
    const transfer: Transfer = { id, credential, computer, projectId, purpose, size, sha256, file: join(this.dir(), id), usedAt: now, movedAt: now, active: null, gone: false };
    mkdirSync(this.dir(), { recursive: true, mode: 0o700 });
    this.kept.set(id, transfer);
    return transfer;
  }

  /** The same answer for a transfer that is over and for one that belongs to someone else. */
  find(owner: TransferOwner, wanted: (transfer: Transfer) => boolean, now = Date.now()): Transfer | null {
    this.sweep(now);
    return [...this.kept.values()].find((t) => t.credential === owner.credential && t.computer === owner.computer && t.projectId === owner.projectId && wanted(t)) ?? null;
  }

  /**
   * One request at a time. A newer one replaces the one before, which may hang on a connection that is long broken.
   * False when the file went away meanwhile, and nothing was done.
   */
  async use(transfer: Transfer, stop: () => void, work: () => Promise<unknown>): Promise<boolean> {
    // Several can wait for the same one. The first to wake takes the place at once, and the others see that and wait again.
    while (transfer.active) await this.quiet(transfer);
    if (transfer.gone) return false;
    let over = () => {};
    transfer.active = { stop, over: new Promise((resolve) => { over = resolve; }) };
    try {
      await work();
      return true;
    } finally {
      transfer.active = null;
      transfer.usedAt = Date.now();
      if (transfer.gone) rmSync(transfer.file, { force: true });
      over();
    }
  }

  /** More of it arrived a moment ago, or all of it did and is being taken. */
  arriving(transfer: Transfer, now = Date.now()): boolean {
    return now - transfer.movedAt < this.limits.restMs || (transfer.active !== null && arrivedOf(transfer) === transfer.size);
  }

  /** This computer slept, so nothing could arrive. */
  awake(now = Date.now()): void { this.startedAt = now; }

  /** Some of the work for this claim arrived, all of it was looked at, or its sender was told to wait for a place. */
  cameNearer(claim: string, now = Date.now()): void { this.progress.set(claim, now); }

  /** All of the work for this claim arrived and is being taken. */
  taking(claim: string): boolean {
    return [...this.kept.values()].some((t) => t.active && t.purpose.startsWith(`${claim} `) && arrivedOf(t) === t.size);
  }

  /**
   * Whether finished work that is not here yet may still come: all of it arrived and is being taken, or it is not long
   * since it was ready or came nearer. Senders start again after this hub did or woke up, so the time starts again too.
   */
  awaited(claim: string, readyAt: number, now = Date.now()): boolean {
    if (this.taking(claim)) return true;
    return now - Math.max(readyAt, this.startedAt, this.progress.get(claim) ?? 0) < this.limits.missingMs;
  }

  /** Ends the request that uses it now, if any. */
  async quiet(transfer: Transfer): Promise<void> {
    while (transfer.active) {
      transfer.active.stop();
      await transfer.active.over;
    }
  }

  drop(transfer: Transfer): void {
    transfer.gone = true;
    this.kept.delete(transfer.id);
    transfer.active?.stop();
    rmSync(transfer.file, { force: true });
  }

  /** Access that ended takes its files with it at once, and ends what still moves with it. */
  revoked(credential: string): void {
    for (const flow of [...this.flows]) if (flow.credential === credential) flow.stop();
    for (const transfer of [...this.kept.values()]) if (transfer.credential === credential) this.drop(transfer);
  }

  sweep(now = Date.now()): void {
    for (const transfer of [...this.kept.values()]) if (!transfer.active && now - transfer.usedAt >= this.limits.idleMs) this.drop(transfer);
    for (const [claim, at] of this.progress) if (now - at >= this.limits.missingMs) this.progress.delete(claim);
  }

  get size(): number { return this.kept.size; }
}

export const arrivedOf = (file: Transfer | null): number => (file && !file.gone && existsSync(file.file) ? statSync(file.file).size : 0);

/** The files to give up, longest unused first, so that one more of this size fits. Null when it would not fit even then. */
function toMakeRoom(among: Transfer[], size: number, files: number, bytes: number, may: (transfer: Transfer) => boolean): Transfer[] | null {
  let count = among.length + 1, total = among.reduce((sum, t) => sum + t.size, size);
  const going: Transfer[] = [];
  for (const transfer of among.filter((t) => !t.active && may(t)).sort((a, b) => a.usedAt - b.usedAt)) {
    if (count <= files && total <= bytes) break;
    going.push(transfer);
    count--;
    total -= transfer.size;
  }
  return count <= files && total <= bytes ? going : null;
}

/** Read from the disk each time: this also finds what changed there. */
export async function sha256Of(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash, { signal });
  return hash.digest('hex');
}
