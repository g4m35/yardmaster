import { watch, rmSync, type FSWatcher, type Dirent } from 'node:fs';
import { lstat, readdir, mkdtemp, writeFile, rm, mkdir, utimes } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { yardHome } from './paths.ts';
import { run, UtilityProcessError, isAlive } from './proc.ts';
import { dirBytes, dirBytesMany, invalidateSize, diskSizeRevision } from './disk.ts';
import type { CloneResult } from './fastfs.ts';

interface Source {
  path: string;
  stamp: string;
  id: number;
  dirty: boolean;
  changedAt?: bigint;
  uncertain: boolean;
  users: number;
  marker: string;
  checkedAt: number;
  ready: Promise<void>;
  stop(): void;
  invalidate(at?: bigint, uncertain?: boolean): void;
}
interface Clone {
  stamp: string;
  dirty: boolean;
  stop(): void;
  source: Source;
  shared: boolean;
  copiedAt: bigint;
  marker: string;
  checkedAt: number;
}
/** How long a change that no file notification reported can stay unnoticed before files are looked at again. */
const RECHECK_MS = 10 * 60_000;
const clones = new Map<string, Clone>();
const sources = new Map<string, Source>();
const acquisitions = new Map<string, Promise<Source>>();
const proofs = new Set<string>();
process.once('exit', () => { for (const proof of proofs) rmSync(proof, { recursive: true, force: true }); });
const sweeps = new Map<string, Promise<void>>();
let sourceEpoch = 0;
let revision = 0;
const totals = new Map<string, { at: number; bytes: number; revision: number }>();

async function stamp(path: string): Promise<string> {
  const st = await lstat(path, { bigint: true });
  if (!st.isDirectory()) throw new Error('Dependency directory was replaced');
  return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}`;
}

function changed(path: string): void {
  invalidateSize(path); totals.clear(); revision++;
}

async function monitor(path: string, since: bigint, invalidate: (at?: bigint, uncertain?: boolean) => void, inclusive = false): Promise<() => void> {
  const watchers: FSWatcher[] = [];
  let closed = false;
  const stop = () => { closed = true; for (const watcher of watchers.splice(0)) watcher.close(); };
  const fail = (at?: bigint, uncertain = false) => { if (!closed) { stop(); invalidate(at, uncertain); } };
  const observe = (dir: string, recursive: boolean) => {
    const watcher = watch(dir, { recursive }, (_, name) => {
      if (!name) { fail(undefined, true); return; }
      const file = join(dir, name);
      void lstat(file, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
        // FSEvents may name the watched root relative to its parent.
        if (process.platform === 'darwin' && name === basename(dir) && err.code === 'ENOENT') return lstat(dir, { bigint: true });
        if (err.code === 'ENOENT') return lstat(dirname(file), { bigint: true });
        throw err;
      }).then(st => {
        if (inclusive ? st.ctimeNs >= since : st.ctimeNs > since) fail(st.ctimeNs);
      }, (err: NodeJS.ErrnoException) => { fail(undefined, err.code !== 'ENOENT'); });
    });
    watcher.on('error', () => fail(undefined, true)); watcher.on('close', () => fail(undefined, true));
    watcher.unref(); watchers.push(watcher);
  };
  try {
    if (process.platform !== 'linux') observe(path, true);
    else {
      // Node 22's recursive watcher also watches every file. Directory watches already report file writes.
      const pending = [path];
      while (pending.length && !closed) {
        const dir = pending.pop()!;
        observe(dir, false);
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          if (closed) break;
          const file = join(dir, entry.name);
          if (entry.isDirectory()) pending.push(file);
        }
      }
    }
  } catch { fail(undefined, true); }
  return stop;
}

async function verifySource(source: Source): Promise<boolean> {
  if (source.dirty) return false;
  try {
    if (source.stamp !== await stamp(source.path)) { source.invalidate(); return false; }
    // Native metadata traversal closes notification startup gaps without reading dependency file contents.
    const result = await run('find', [source.path, '-cnewer', source.marker, '-print0', '-quit'], { timeoutMs: 30_000 });
    if (result.code !== 0) { source.invalidate(undefined, true); return false; }
    const path = result.stdout.split('\0')[0];
    if (path) {
      const at = await lstat(path, { bigint: true }).then(st => st.ctimeNs, () => undefined);
      source.invalidate(at); return false;
    }
    source.checkedAt = Date.now();
    return !source.dirty;
  } catch (err) {
    source.invalidate(undefined, (err as NodeJS.ErrnoException).code !== 'ENOENT');
    if (err instanceof UtilityProcessError) throw err;
    return false;
  }
}

function acquireSource(path: string): Promise<Source> {
  path = resolve(path);
  let pending = acquisitions.get(path);
  if (!pending) {
    pending = Promise.resolve().then(() => createSource(path)).finally(() => acquisitions.delete(path));
    acquisitions.set(path, pending);
  }
  return pending.then(source => { source.users++; return source; });
}

/** An empty file whose times `find` compares others with. */
async function createProof(): Promise<{ marker: string; cleanup(): void }> {
  const state = join(yardHome(), 'clone-proofs');
  await mkdir(state, { recursive: true });
  await sweepProofs(state);
  // The owner's pid in the name lets a later process remove proofs left by a crash.
  const proof = await mkdtemp(join(state, `source-${process.pid}-`));
  proofs.add(proof);
  const marker = join(proof, 'started');
  await writeFile(marker, '');
  return { marker, cleanup: () => { void rm(proof, { recursive: true, force: true }).then(() => proofs.delete(proof), () => {}); } };
}

async function createSource(path: string): Promise<Source> {
  const current = await stamp(path);
  const previous = sources.get(path);
  if (previous && previous.stamp === current && await verifySource(previous)) {
    await previous.ready; return previous;
  }
  previous?.invalidate();
  const { marker, cleanup } = await createProof();
  const since = (await lstat(marker, { bigint: true })).mtimeNs;
  // find is strict; move its reference before this tick so equal-ctime writes are included too.
  const before = Number(since / 1000n - 1n) / 1e6;
  await utimes(marker, before, before);
  if ((await lstat(marker, { bigint: true })).mtimeNs >= since) throw new Error('Cannot establish an inclusive source clock');
  const source: Source = { path, stamp: current, id: ++sourceEpoch, dirty: false, uncertain: false, users: 0, marker, checkedAt: 0,
    ready: Promise.resolve(), stop: () => {}, invalidate: (at, uncertain = false) => {
      if (source.dirty) return;
      source.dirty = true; source.changedAt = at; source.uncertain = uncertain; source.stop(); cleanup();
      if (sources.get(path) === source) sources.delete(path);
      changed(path);
    } };
  sources.set(path, source);
  source.ready = monitor(path, since, source.invalidate, true).then(stop => { source.stop = () => { stop(); cleanup(); }; });
  await source.ready;
  return source;
}

// A killed or crashed process never runs the exit handler above, so its proof directories outlive it.
function sweepProofs(state: string): Promise<void> {
  let sweep = sweeps.get(state);
  if (!sweep) {
    sweep = readdir(state).then(names => Promise.all(names.map(async name => {
      if (!name.startsWith('source-')) return;
      // Names without a pid come from releases before 0.9.6; a live owner only loses a proof and rescans.
      const owner = /^source-(\d+)-/.exec(name)?.[1];
      if (owner && isAlive(Number(owner))) return;
      // Leftovers cost only an inode; failing to remove one must not block dependency reuse.
      await rm(join(state, name), { recursive: true, force: true }).catch(() => {});
    }))).then(() => {}, err => { sweeps.delete(state); throw err; });
    sweeps.set(state, sweep);
  }
  return sweep;
}

function releaseSource(source: Source): void {
  if (--source.users) return;
  source.stop();
  if (sources.get(source.path) === source) sources.delete(source.path);
}

function discard(path: string, record: Clone): void {
  if (record.dirty) return;
  record.dirty = true; record.stop(); releaseSource(record.source);
  if (clones.get(path) === record) clones.delete(path);
  changed(path);
}

async function clock(parent: string): Promise<bigint> {
  const marker = await mkdtemp(join(parent, '.clone-proof-'));
  try {
    const file = join(marker, 'complete');
    await writeFile(file, '');
    return (await lstat(file, { bigint: true })).ctimeNs;
  } finally { await rm(marker, { recursive: true, force: true }); }
}

/**
 * macOS drops file notifications while many files are written, without a word. A copy whose files changed since then
 * would count as shared for good. A look that fails or takes too long says nothing about the copy, so it is repeated
 * later; a copy that is gone is noticed by its stamp.
 */
async function recheckClone(path: string, record: Clone): Promise<void> {
  record.checkedAt = Date.now();
  const result = await run('find', [path, '-cnewer', record.marker, '-print0', '-quit'], { timeoutMs: 30_000 });
  if (result.stdout) discard(path, record);
}

async function recordDependencyClone(path: string, source: Source, copiedAt: bigint): Promise<void> {
  let record: Clone | null = null;
  try {
    const { marker, cleanup } = await createProof();
    record = { stamp: '', dirty: false, stop: cleanup, source, shared: true, copiedAt, marker, checkedAt: Date.now() };
    // Rounded up, because find compares strictly and only changes after the copy count.
    const at = Number(copiedAt / 1000n + 2n) / 1e6;
    await utimes(marker, at, at);
    record.stamp = await stamp(path);
    const clone = record;
    const stop = await monitor(path, copiedAt, () => discard(path, clone));
    record.stop = () => { stop(); cleanup(); };
    if (!await verifySource(source) || record.stamp !== await stamp(path)) discard(path, record);
    if (!record.dirty) clones.set(path, record);
  } catch (err) {
    if (record) discard(path, record);
    else releaseSource(source);
    if (err instanceof UtilityProcessError) throw err;
  }
}

export async function cloneDependency(sourcePath: string, path: string, copy: () => Promise<CloneResult>): Promise<CloneResult> {
  path = resolve(path);
  const previous = clones.get(path);
  if (previous) discard(path, previous);
  changed(path);
  await mkdir(dirname(path), { recursive: true });
  // The source monitor must cover both copying and the target monitor's setup.
  let held: Source | null = await acquireSource(sourcePath).catch(err => {
    if (err instanceof UtilityProcessError) throw err;
    return null;
  });
  try {
    const result = await copy();
    if (result.ok && result.method !== 'cp' && held && await verifySource(held)) {
      const copiedAt = await clock(dirname(path));
      const source = held; held = null;
      await recordDependencyClone(path, source, copiedAt);
    }
    return result;
  } finally { if (held) releaseSource(held); }
}

export async function worktreeBytes(root: string, shareDirs: string[]): Promise<number> {
  root = resolve(root);
  const key = `${root}\0${shareDirs.join('\0')}`;
  const cached = totals.get(key);
  if (!cached || cached.revision !== diskSizeRevision() || Date.now() - cached.at >= 60_000) {
    const relevant = new Set([...clones].filter(([path]) => path.startsWith(root + '/')).map(([, record]) => record.source));
    for (const source of relevant) if (Date.now() - source.checkedAt >= RECHECK_MS) await verifySource(source);
    // One copy at a time: each look reads the details of every file in it.
    const [due] = [...clones].filter(([path, record]) => path.startsWith(root + '/') && Date.now() - record.checkedAt >= RECHECK_MS)
      .sort(([, a], [, b]) => a.checkedAt - b.checkedAt);
    if (due) await recheckClone(...due);
  }
  const started = revision;
  const exempt = new Set<string>();
  const orphans = new Set<number>();
  const stamps = new Map<string, Promise<string | null>>();
  const currentStamp = (path: string) => {
    let value = stamps.get(path);
    if (!value) { value = stamp(path).catch(() => null); stamps.set(path, value); }
    return value;
  };
  for (const [path, record] of [...clones].sort(([a], [b]) => a.localeCompare(b))) {
    if (!path.startsWith(root + '/')) continue;
    if (record.dirty || record.stamp !== await currentStamp(path)) {
      discard(path, record);
      continue;
    }
    if (record.source.dirty && (record.source.uncertain || (record.source.changedAt !== undefined && record.copiedAt >= record.source.changedAt))) {
      // A delayed notification can describe a write during copying; these copies cannot share an exemption cohort.
      discard(path, record); continue;
    }
    if (record.shared && (record.source.dirty || record.source.stamp !== await currentStamp(record.source.path))) {
      record.source.invalidate();
      record.shared = false; totals.clear(); revision++; invalidateSize(root);
    }
    if (!record.shared) {
      // Siblings still share the original source epoch; one survivor must pay for those blocks.
      const family = record.source.id;
      if (!orphans.has(family)) { orphans.add(family); continue; }
    }
    exempt.add(path);
  }
  if (revision !== started) return worktreeBytes(root, shareDirs);
  const hit = totals.get(key);
  if (hit && hit.revision === diskSizeRevision() && Date.now() - hit.at < 60_000) return hit.bytes;
  const measure = async (path: string, exclusions: string[]): Promise<number> => {
    if (exempt.has(path)) return 0;
    if (!exclusions.length) return dirBytes(path, 60_000);
    let entries: Dirent[];
    try { entries = await readdir(path, { withFileTypes: true }); } catch { return dirBytes(path, 60_000); }
    const charged: string[] = [];
    let bytes = 0;
    for (const entry of entries) {
      const child = join(path, entry.name);
      const nested = exclusions.filter(exclusion => exclusion === child || exclusion.startsWith(child + '/'));
      if (nested.length) bytes += await measure(child, nested);
      else charged.push(child);
    }
    return bytes + await dirBytesMany(charged, 60_000);
  };
  // Only visit ancestors of warm-start's recorded artifacts, already limited by findArtifacts' depth.
  const bytes = await measure(root, [...exempt]);
  if (revision !== started) return worktreeBytes(root, shareDirs);
  totals.set(key, { at: Date.now(), bytes, revision: diskSizeRevision() });
  return bytes;
}
