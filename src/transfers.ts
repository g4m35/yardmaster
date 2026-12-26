import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * Files on their way between this hub and other computers, kept so that a transfer whose connection broke goes on where
 * it stopped. They hold code, so they stay for a short time only, belong to the credential that started them, and never
 * outlive this hub process.
 */

/** Smaller files start again: that much may be on the way when a connection breaks anyway. */
export const KEEP_FROM_BYTES = 1024 * 1024;

export interface TransferLimits { files: number; filesPerComputer: number; bytes: number; idleMs: number }
const LIMITS: TransferLimits = { files: 16, filesPerComputer: 4, bytes: 4e9, idleMs: 5 * 60_000 };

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
  /** Set while a request reads or writes it. */
  active: { stop: () => void; over: Promise<void> } | null;
  gone: boolean;
}

export class TransferStore {
  private readonly dir: () => string;
  private readonly limits: TransferLimits;
  private readonly kept = new Map<string, Transfer>();

  constructor(dir: () => string, limits: Partial<TransferLimits> = {}) {
    this.dir = dir;
    this.limits = { ...LIMITS, ...limits };
  }

  /** At hub start, once no other hub can use this folder: what an earlier process kept has no owner any more. */
  clear(): void {
    const dir = this.dir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true });
  }

  /** At hub stop. Only its own files, because another hub may have taken over this folder. */
  close(): void { for (const transfer of [...this.kept.values()]) this.drop(transfer); }

  /** A place for a file of this size, or null when there is none. Makes room only by removing files nobody uses now. */
  keep(owner: TransferOwner, purpose: string, size: number, sha256: string, now = Date.now()): Transfer | null {
    this.sweep(now);
    const all = () => [...this.kept.values()];
    const own = () => all().filter((t) => t.computer === owner.computer);
    const full = () => own().length >= this.limits.filesPerComputer ? own()
      : all().length >= this.limits.files || all().reduce((n, t) => n + t.size, size) > this.limits.bytes ? all() : null;
    if (size > this.limits.bytes) return null;
    for (let among = full(); among; among = full()) {
      const idle = among.filter((t) => !t.active).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!idle) return null;
      this.drop(idle);
    }
    const id = randomBytes(16).toString('hex');
    const { credential, computer, projectId } = owner;
    const transfer: Transfer = { id, credential, computer, projectId, purpose, size, sha256, file: join(this.dir(), id), usedAt: now, active: null, gone: false };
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
    await this.quiet(transfer);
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

  /** Access that ended takes its files with it at once. */
  revoked(credential: string): void {
    for (const transfer of [...this.kept.values()]) if (transfer.credential === credential) this.drop(transfer);
  }

  sweep(now = Date.now()): void {
    for (const transfer of [...this.kept.values()]) if (!transfer.active && now - transfer.usedAt >= this.limits.idleMs) this.drop(transfer);
  }

  get size(): number { return this.kept.size; }
}

/** Read from the disk each time: this also finds what changed there. */
export async function sha256Of(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash, { signal });
  return hash.digest('hex');
}
