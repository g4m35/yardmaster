import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from './paths.ts';

/**
 * What agents on a joined computer edited lately. Asking the hub around every edit would open a connection through the
 * relay each time, so sessions on this computer look here first, and the hub hears about edits together.
 */

const KEEP_MS = 20 * 60_000;
const TELL_EVERY_MS = 60_000;
/** What the hub takes in one request. */
const TELL_AT_ONCE = 50;

interface Edit { session: string; at: number; told: boolean }
interface Raw { edits?: Record<string, Partial<Edit> | null>; toldAt?: Record<string, unknown> }
interface Stored { edits: Record<string, Edit>; toldAt: Record<string, number> }

const fileFor = (projectId: string) => join(paths.tmp(), `edits-${projectId.replace(/[^\w-]/g, '')}.json`);

function readRaw(projectId: string): Raw | null {
  try { return JSON.parse(readFileSync(fileFor(projectId), 'utf8')) as Raw | null; } catch { return null; }
}

/** Read on every edit, so without the validation library, whose loading would hold the agent up. What makes no sense is left out. */
function read(projectId: string, now: number): Stored {
  const stored = readRaw(projectId);
  const fresh = (at: unknown) => typeof at === 'number' && at <= now && now - at < KEEP_MS;
  return {
    edits: Object.fromEntries(Object.entries(stored?.edits ?? {}).flatMap(([path, e]) => (typeof e?.session === 'string' && fresh(e.at) ? [[path, { session: e.session, at: e.at!, told: e.told === true }]] : []))),
    toldAt: Object.fromEntries(Object.entries(stored?.toldAt ?? {}).flatMap(([session, at]) => (fresh(at) ? [[session, at as number]] : []))),
  };
}

/** The first of these files that another session on this computer changed lately. */
export function editedByOther(projectId: string, session: string, files: string[], now = Date.now()): { path: string; session: string } | null {
  const { edits } = read(projectId, now);
  const path = files.find((f) => Object.hasOwn(edits, f) && edits[f]!.session !== session);
  return path === undefined ? null : { path, session: edits[path]!.session };
}

/** Remembers an edit. Returns the files to tell the hub about now, or none when it heard from this session just before. */
export function noteEdits(projectId: string, session: string, files: string[], now = Date.now()): string[] {
  const stored = read(projectId, now);
  for (const f of files) stored.edits[f] = { session, at: now, told: false };
  const due = now - (stored.toldAt[session] ?? 0) >= TELL_EVERY_MS;
  const tell = due ? Object.entries(stored.edits).filter(([, e]) => e.session === session && !e.told).map(([f]) => f).slice(0, TELL_AT_ONCE) : [];
  for (const f of tell) stored.edits[f]!.told = true;
  if (tell.length) stored.toldAt[session] = now;
  if (files.length || tell.length) write(projectId, stored);
  return tell;
}

/** Forgets what a session changed, so that others here may edit it. Returns how many files that were. */
export function releaseEdits(projectId: string, session: string, which: (file: string) => boolean, now = Date.now()): number {
  const stored = read(projectId, now);
  const mine = Object.entries(stored.edits).filter(([file, e]) => e.session === session && which(file)).map(([file]) => file);
  for (const file of mine) delete stored.edits[file];
  if (mine.length) write(projectId, stored);
  return mine.length;
}

function write(projectId: string, stored: Stored): void {
  const temporary = `${fileFor(projectId)}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporary, JSON.stringify(stored), { mode: 0o600 });
  renameSync(temporary, fileFor(projectId));
}
