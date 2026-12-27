import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import * as z from 'zod/v4';
import type { Coordinator } from './coordinator.ts';
import type { Supervisor } from './supervisor.ts';
import { attentionKind, attentionReason, needsApproval, waitsOnOwner, type AttentionKind } from './attention.ts';
import { DeviceEvidenceSchema, type DeviceEvidence } from './device-evidence.ts';
import { yardHome } from './paths.ts';
import { workAway } from './placement.ts';
import { reportWithCosts } from './report.ts';
import { clip, taskTitle } from './text.ts';
import { tx } from './transaction.ts';
import type { TaskStatus, Task } from './types.ts';
import {
  FEATURE_FLAGS, FEATURE_NAME_MAX, FEATURE_OUTCOME_MAX, featureNameKey, featureStage, pieceStage,
  type Digest, type DigestItem, type FeatureFlag, type FeatureList, type FeaturePiece, type FeatureRow, type FeatureScreenshot,
  type FeatureStage, type Scorecard,
} from './features-types.ts';

/**
 * The Features view: what a person will be able to do, and how far along it is. A feature's stage and flags are
 * computed here from stored task state on every read (see src/features-types.ts); nothing an agent writes sets them.
 * Every read loads whole features with a few set-based queries and does the grouping in memory, so the hub's single
 * thread never runs one query per feature.
 */

const DAY = 86_400_000;
const OPEN_STATUSES: TaskStatus[] = ['queued', 'running', 'verifying', 'ready', 'merging', 'needs_human'];
/** Statuses whose latest run phase matters to a piece's stage or step. */
const PHASED: TaskStatus[] = ['running', 'verifying', 'needs_human', 'failed'];
const NEEDS_YOU_KINDS = new Set<AttentionKind>(['question', 'scope', 'approval', 'place']);
const STOP_KINDS = new Set<AttentionKind>(['stuck', 'failure', 'other']);
const STAGE_RANK: Record<FeatureStage | 'dropped', number> = { dropped: -1, planned: 0, building: 1, checking: 2, ready: 3, finished: 4 };
/** Mirrors the dashboard's phase wording (dashboard/src/lib/format.ts), so a step reads the same on every page. */
const STEP: Record<string, string> = {
  prepare: 'Setting up', setup: 'Installing dependencies', route: 'Choosing a model', agent: 'Coding',
  collect: 'Saving its work', verify: 'Running checks', review_wait: 'In review', review: 'In review',
};
const SCREENSHOT_FILE = /\.(png|jpe?g)$/i;
const MAX_SCREENSHOT_BYTES = 1.5 * 1024 * 1024;
const SCREENSHOT_WIDTH = 960;
/** Finished pieces described one by one in a feature's row; older ones are only counted. */
const FINISHED_SHOWN = 20;

const execFileAsync = promisify(execFile);

// ---------- request schemas ----------

const Project = z.string().min(1).nullish();
/** How many days finished work stays on the list unless the caller asks otherwise. */
const LIST_DAYS = 14;
export const ListSchema = z.object({ project: Project, finishedDays: z.number().int().min(1).max(90).default(LIST_DAYS) });
export const RenameSchema = z.object({ id: z.string().min(1), name: z.string().optional(), outcome: z.string().nullable().optional() });
export const AssignSchema = z.object({
  taskIds: z.array(z.string().min(1)).min(1).max(50),
  feature: z.union([z.object({ id: z.string().min(1) }), z.object({ name: z.string(), outcome: z.string().optional() }), z.null()]),
});
export const ScorecardSchema = z.object({ project: Project });
export const DigestSchema = z.object({ project: Project, since: z.number().finite() });
export const ScreenshotSchema = z.object({ taskId: z.string().regex(/^t-[a-z0-9]+$/, 'not a task id') });
export const LandedSchema = z.object({ projectId: z.string().min(1), finishedBefore: z.number().finite().optional() });

// ---------- stored rows ----------

interface TaskRow {
  id: string; project_id: string; feature_id: string | null; title: string; status: TaskStatus; attempts: number;
  race_group: string | null; retry_note: string | null; pending_rebase: number; conflict_rounds: number;
  feedback_sha: string | null; review_rounds: number; attention: string | null; last_error: string | null; error_fp: string | null;
  attention_since: number | null; landed_at: number | null; created_at: number; updated_at: number;
  finished_at: number | null; ready_at: number | null; cost_usd: number; place_pending: number; generation: number;
}
const TASK_FIELDS = `id, project_id, feature_id, title, status, attempts, race_group, retry_note, pending_rebase, conflict_rounds,
  feedback_sha, review_rounds, attention, last_error, error_fp, attention_since, landed_at, created_at, updated_at, finished_at, ready_at, cost_usd, place_pending, generation`;

interface FeatureRecord { id: string; project_id: string; name: string; name_key: string; outcome: string | null; updated_at: number }

type Param = string | number;
const scoped = (project: string | null | undefined): { sql: string; args: Param[] } =>
  project ? { sql: ' AND project_id = ?', args: [project] } : { sql: '', args: [] };
const seedOf = (where: string) => `SELECT id, feature_id, race_group FROM tasks WHERE ${where}`;

/**
 * Every task of every feature (or ungrouped race) that has a task in `seed`, which selects `id, feature_id, race_group`.
 * A feature is always read whole: its stage depends on every piece, not only the ones the seed matched.
 */
function unitTasks(coord: Coordinator, seed: string, args: Param[]): TaskRow[] {
  // Three index lookups joined by id; one combined OR would read every task that has no feature.
  return coord.db.prepare(`WITH seed AS (${seed}), picked AS (
      SELECT id FROM tasks WHERE feature_id IN (SELECT feature_id FROM seed WHERE feature_id IS NOT NULL)
      UNION SELECT id FROM seed WHERE feature_id IS NULL
      UNION SELECT id FROM tasks WHERE race_group IN (SELECT race_group FROM seed WHERE feature_id IS NULL AND race_group IS NOT NULL))
    SELECT ${TASK_FIELDS} FROM tasks WHERE id IN (SELECT id FROM picked)`)
    .all(...args) as unknown as TaskRow[];
}

function featureRecords(coord: Coordinator, ids: string[]): Map<string, FeatureRecord> {
  if (!ids.length) return new Map();
  const rows = coord.db.prepare('SELECT id, project_id, name, name_key, outcome, updated_at FROM features WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids)) as unknown as FeatureRecord[];
  return new Map(rows.map(r => [r.id, r]));
}

function getFeature(coord: Coordinator, id: string): FeatureRecord | null {
  return (coord.db.prepare('SELECT id, project_id, name, name_key, outcome, updated_at FROM features WHERE id = ?').get(id) as FeatureRecord | undefined) ?? null;
}

/** The phase of each task's latest implementation run, the same run the board reads. */
function latestPhases(coord: Coordinator, ids: string[]): Map<string, string | null> {
  if (!ids.length) return new Map();
  const rows = coord.db.prepare(`SELECT task_id, phase FROM runs WHERE rowid IN (
      SELECT (SELECT r.rowid FROM runs r WHERE r.task_id = j.value AND r.role = 'implement' ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1)
      FROM json_each(?) j)`).all(JSON.stringify(ids)) as { task_id: string; phase: string | null }[];
  return new Map(rows.map(r => [r.task_id, r.phase]));
}

// ---------- screenshots ----------

interface EvidenceRow { evidence: DeviceEvidence; recordedAt: number }

/** Stored device evidence per task, newest first. */
function evidenceFor(coord: Coordinator, ids: string[]): Map<string, EvidenceRow[]> {
  const out = new Map<string, EvidenceRow[]>();
  if (!ids.length) return out;
  const rows = coord.db.prepare(`SELECT task_id, evidence, created_at FROM device_evidence WHERE task_id IN (SELECT value FROM json_each(?))
    ORDER BY created_at DESC, rowid DESC`).all(JSON.stringify(ids)) as { task_id: string; evidence: string; created_at: number }[];
  for (const row of rows) {
    const parsed = DeviceEvidenceSchema.safeParse(JSON.parse(row.evidence));
    if (!parsed.success) continue;
    const list = out.get(row.task_id);
    const entry = { evidence: parsed.data, recordedAt: row.created_at };
    if (list) list.push(entry); else out.set(row.task_id, [entry]);
  }
  return out;
}

/** The hub's own evidence folder after resolving links, or null before any check has written to it. */
function evidenceRoot(): string | null {
  const dir = join(yardHome(), 'service-runs');
  if (!existsSync(dir)) return null;
  return realpathSync(dir);
}

const UNREADABLE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES']);

/** The file's real path when it is a regular file inside `root`. A link that leads outside is refused. */
function containedFile(path: string, root: string | null): string | null {
  if (!root || !isAbsolute(path)) return null;
  let real: string;
  try {
    real = realpathSync(path);
  } catch (err) {
    if (UNREADABLE.has((err as NodeJS.ErrnoException).code ?? '')) return null;
    throw err;
  }
  if (!real.startsWith(root + sep)) return null;
  return lstatSync(real).isFile() ? real : null;
}

type Found = { state: 'ready'; path: string; row: EvidenceRow } | { state: 'none' | 'remote' | 'missing' };

/** The newest screenshot this hub can read from a task's evidence, or why there is none. */
function findScreenshot(rows: EvidenceRow[], machineId: string, root: string | null): Found {
  let reason: 'none' | 'remote' | 'missing' = 'none';
  for (const row of rows) {
    const files = row.evidence.files.filter(f => f.kind === 'screenshot' && SCREENSHOT_FILE.test(f.path));
    if (!files.length) continue;
    if (row.evidence.environment.machineId !== machineId) {
      if (reason === 'none') reason = 'remote';
      continue;
    }
    for (const file of files) {
      const path = containedFile(file.path, root);
      if (path) return { state: 'ready', path, row };
    }
    reason = 'missing';
  }
  return { state: reason };
}

interface ImageInfo { mime: 'image/png' | 'image/jpeg'; ext: '.png' | '.jpg'; width: number | null }

/** The image type from its first bytes, never its name, and its width when the header says. */
function imageInfo(b: Buffer): ImageInfo | null {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return { mime: 'image/png', ext: '.png', width: b.readUInt32BE(16) };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: '.jpg', width: jpegWidth(b) };
  return null;
}

function jpegWidth(b: Buffer): number | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    if (marker === 0xff) { i++; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
    // Start-of-frame markers carry the size; C4, C8 and CC share the range but are tables, not frames.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return b.readUInt16BE(i + 7);
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

function readAt(fd: number, length: number, position: number): Buffer {
  const out = Buffer.alloc(length);
  let n = 0;
  while (n < length) {
    const read = readSync(fd, out, n, length - n, position + n);
    if (!read) break;
    n += read;
  }
  return out.subarray(0, n);
}

/** A wide original is read whole before it is made smaller; past this it is not worth the hub's memory. */
const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;

type Opened = { state: 'ready'; info: ImageInfo; bytes: Buffer; wide: boolean } | { state: 'unavailable'; reason: 'missing' | 'too-large' };

/**
 * The evidence file read through one descriptor, so what is checked is what is read. A link put in its place after
 * the path was resolved is refused rather than followed.
 */
export function openScreenshot(path: string, canShrink: boolean): Opened {
  let fd: number;
  try {
    // A pipe put in its place would otherwise hold the hub's only thread until something writes to it.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (UNREADABLE.has((err as NodeJS.ErrnoException).code ?? '')) return { state: 'unavailable', reason: 'missing' };
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { state: 'unavailable', reason: 'missing' };
    const head = readAt(fd, Math.min(HEAD_BYTES, st.size), 0);
    const info = imageInfo(head);
    if (!info) return { state: 'unavailable', reason: 'missing' };
    const wide = canShrink && info.width !== null && info.width > SCREENSHOT_WIDTH;
    if (st.size > (wide ? MAX_SOURCE_BYTES : MAX_SCREENSHOT_BYTES)) return { state: 'unavailable', reason: 'too-large' };
    const bytes = st.size > head.length ? Buffer.concat([head, readAt(fd, st.size - head.length, head.length)]) : head;
    return { state: 'ready', info, bytes, wide };
  } finally {
    closeSync(fd);
  }
}

const CACHE_KEEP = 200;
const TEMP_FILE = /\.(src|tmp)\./;
const TEMP_MAX_AGE = 3_600_000;

/** Keeps the newest smaller copies, and clears temporary files a stopped hub left behind. */
function pruneCache(dir: string, keep: string) {
  const now = Date.now();
  const kept: { name: string; at: number }[] = [];
  for (const name of readdirSync(dir)) {
    let at: number;
    try { at = statSync(join(dir, name)).mtimeMs; } catch (err) {
      // Another request finished or pruned it in the meantime.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (TEMP_FILE.test(name)) { if (now - at > TEMP_MAX_AGE) rmSync(join(dir, name), { force: true }); continue; }
    if (name !== keep) kept.push({ name, at });
  }
  kept.sort((a, b) => b.at - a.at);
  for (const old of kept.slice(CACHE_KEEP - 1)) rmSync(join(dir, old.name), { force: true });
}

/** One smaller copy per original being made at a time, shared by every request that asks for it meanwhile. */
const shrinking = new Map<string, Promise<Buffer>>();

/**
 * A smaller copy in the hub's cache, made once per original. sips reads a private copy written from the bytes already
 * read, never the evidence path, and the evidence folder is never written.
 */
function downscaled(bytes: Buffer, ext: string): Promise<Buffer> {
  const key = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  const running = shrinking.get(key);
  if (running) return running;
  const made = (async () => {
    const dir = join(yardHome(), 'cache', 'screenshots');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const out = join(dir, `${key}${ext}`);
    try { return readFileSync(out); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const tag = randomBytes(8).toString('hex');
    const source = join(dir, `${key}-${tag}.src${ext}`);
    const temp = join(dir, `${key}-${tag}.tmp${ext}`);
    try {
      writeFileSync(source, bytes, { mode: 0o600, flag: 'wx' });
      await execFileAsync('sips', ['-Z', String(SCREENSHOT_WIDTH), source, '--out', temp], { timeout: 20_000 });
      const small = readFileSync(temp);
      renameSync(temp, out);
      pruneCache(dir, `${key}${ext}`);
      return small;
    } finally {
      rmSync(source, { force: true });
      rmSync(temp, { force: true });
    }
  })().finally(() => shrinking.delete(key));
  shrinking.set(key, made);
  return made;
}

/** Errors reach the page, which must never see where the hub keeps its files. */
function screenshotError(err: unknown): Error {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return new Error(`The screenshot could not be read on the hub${typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ''}. Try again, or run ym doctor.`, { cause: err });
}

export async function featureScreenshot(coord: Coordinator, p: { taskId: string; machineId: string }): Promise<FeatureScreenshot> {
  try {
    const found = findScreenshot(evidenceFor(coord, [p.taskId]).get(p.taskId) ?? [], p.machineId, evidenceRoot());
    if (found.state !== 'ready') return { state: 'unavailable', reason: found.state };
    const opened = openScreenshot(found.path, process.platform === 'darwin');
    if (opened.state !== 'ready') return opened;
    const served = opened.wide ? await downscaled(opened.bytes, opened.info.ext) : opened.bytes;
    if (served.length > MAX_SCREENSHOT_BYTES) return { state: 'unavailable', reason: 'too-large' };
    const e = found.row.evidence;
    const completed = Date.parse(e.completedAt);
    return {
      state: 'ready',
      dataUri: `data:${opened.info.mime};base64,${served.toString('base64')}`,
      capturedAt: Number.isFinite(completed) ? completed : found.row.recordedAt,
      label: e.device ? `${e.device.model}, ${e.device.runtime}` : null,
    };
  } catch (err) {
    throw screenshotError(err);
  }
}

// ---------- pieces and features ----------

interface Piece {
  /** The copy that stands for the piece: the race winner, or its furthest-along copy. */
  task: TaskRow;
  stage: FeatureStage | 'dropped';
  /** Every copy's cost. */
  cost: number;
  wait: AttentionKind | null;
  waitingSince: number | null;
  why: string | null;
  step: string | null;
  reworked: boolean;
  needsApproval: boolean;
}

/** A finished attempt was sent back: a retry note, a rebase, a conflict round, review feedback or another attempt. */
function isReworked(t: TaskRow): boolean {
  return !!t.retry_note || !!t.pending_rebase || t.conflict_rounds > 0 || !!t.feedback_sha || t.review_rounds > 0 || t.attempts > 1;
}

/** How many times the work was sent back. A review round gives its attempt back, so both are counted. */
function sentBack(t: TaskRow): number {
  return Math.max(0, t.attempts - 1) + t.review_rounds;
}

function waitStart(t: TaskRow): number {
  // Rows written before attention_since existed fall back to the closest moment their own columns record.
  return t.attention_since ?? (t.status === 'ready' ? t.ready_at : t.status === 'failed' ? t.finished_at : null) ?? t.updated_at;
}

function stepOf(t: TaskRow, phase: string | null, away: boolean): string | null {
  if (away) return 'Waiting for remote access';
  if (t.status === 'ready') return needsApproval(t) ? 'Waiting for your approval' : 'Merging soon';
  // A phase describes live work; a stopped or finished task keeps its last one only as history.
  if (t.status !== 'running' && t.status !== 'verifying') return null;
  return STEP[(phase ?? '').split(':')[0] ?? ''] ?? null;
}

function pieceOf(copies: TaskRow[], { phases, away }: Pick<Context, 'phases' | 'away'>): Piece {
  const staged = copies.map(t => ({
    t, stage: pieceStage({ status: t.status, phase: phases.get(t.id) ?? null, attempts: t.attempts, needsApproval: needsApproval(t), reworked: isReworked(t) }),
  }));
  // A finished copy first; then live copies, then failed ones, each by how far it got, most recently active first.
  // Canceled copies come last: rivals are canceled before the winner merges, and a winner that later fails is still
  // the piece, so it must not read as dropped.
  const tier = (t: TaskRow) => t.status === 'done' ? 3 : t.status === 'canceled' ? 0 : t.status === 'failed' ? 1 : 2;
  const rank = (s: { t: TaskRow; stage: FeatureStage | 'dropped' }) => [tier(s.t), STAGE_RANK[s.stage], s.t.updated_at];
  const better = (a: number[], b: number[]) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!; return false; };
  let chosen = staged[0]!;
  for (const s of staged.slice(1)) if (better(rank(s), rank(chosen))) chosen = s;
  const t = chosen.t;
  const wait = waitsOnOwner(t) ? attentionKind(t) : null;
  const reason = attentionReason(t);
  return {
    task: t, stage: chosen.stage, cost: copies.reduce((n, c) => n + c.cost_usd, 0), wait,
    waitingSince: wait ? waitStart(t) : null,
    why: wait && wait !== 'approval' ? reason.question ?? reason.why : null,
    step: stepOf(t, phases.get(t.id) ?? null, away(t)), reworked: isReworked(t), needsApproval: needsApproval(t),
  };
}

/** Every copy of each piece: one task, except a best-of race, which is one piece however many copies ran. */
function copiesOf(tasks: TaskRow[]): TaskRow[][] {
  const groups = new Map<string, TaskRow[]>();
  for (const t of tasks) {
    const key = t.race_group ?? t.id;
    const group = groups.get(key);
    if (group) group.push(t); else groups.set(key, [t]);
  }
  return [...groups.values()];
}

/** When a piece's copy stopped counting as current work: finished, failed or canceled. */
const endedAt = (t: TaskRow) => t.finished_at ?? t.updated_at;
const byCreated = (a: Piece, b: Piece) => a.task.created_at - b.task.created_at || (a.task.id < b.task.id ? -1 : 1);

interface Unit { key: string; projectId: string; feature: FeatureRecord | null; tasks: TaskRow[] }

interface Summary {
  row: FeatureRow;
  /** Counted pieces waiting for the owner's answer or OK. */
  needsYou: Piece[];
  /** Counted pieces that stopped or failed. */
  stopped: Piece[];
  /** Includes older pieces omitted from the display and only the winning copy of a race. */
  finishedTaskIds: string[];
  firstTry: boolean;
  /** The returned pieces that may hold the feature's screenshot, the one to prefer first. */
  shotCandidates: TaskRow[];
}

interface Context {
  phases: Map<string, string | null>;
  slow: Map<string, 'slow_progress' | 'queue_stall'>;
  /** Its finished work cannot come here until remote access is on again. */
  away: (t: TaskRow) => boolean;
  paused: (projectId: string) => boolean;
  projectNames: Map<string, string>;
}

const quoted = (t: TaskRow) => `"${clip(taskTitle(t.title), 60)}"`;
const oldest = (pieces: Piece[]) => pieces.reduce((a, b) => ((b.waitingSince ?? Infinity) < (a.waitingSince ?? Infinity) ? b : a));

function flagsOf(unit: Unit, counted: Piece[], finished: boolean, ctx: Context) {
  // Flags describe work still to do: a finished or dropped piece never raises one, and a finished feature has none.
  const open = finished ? [] : counted.filter(p => p.stage !== 'finished' && p.stage !== 'dropped');
  const needsYou = open.filter(p => p.needsApproval || (p.task.status === 'needs_human' && p.wait !== null && NEEDS_YOU_KINDS.has(p.wait)));
  const stopped = open.filter(p => p.task.status === 'failed' || (p.task.status === 'needs_human' && p.wait !== null && STOP_KINDS.has(p.wait)));
  // Sent back twice is stuck only while the piece is stopped or waits on the owner; queued or running again, it is
  // rework in progress, so the owner's "Try again" takes it out of Needs you.
  const sentBackTwice = open.filter(p => sentBack(p.task) >= 2 && p.wait !== null);
  const slowTask = finished ? undefined : unit.tasks.find(t => OPEN_STATUSES.includes(t.status) && ctx.slow.has(t.id));
  const paused = !finished && ctx.paused(unit.projectId);
  const on: Record<FeatureFlag, boolean> = { needs_you: needsYou.length > 0, stuck: stopped.length + sentBackTwice.length > 0, slow: !!slowTask, paused };
  const flags = FEATURE_FLAGS.filter(f => on[f]);
  const why = (flag: FeatureFlag | undefined): string | null => {
    switch (flag) {
      case undefined: return null;
      case 'needs_you': {
        const p = oldest(needsYou);
        if (p.needsApproval) return `${quoted(p.task)} is finished and waits for your OK.`;
        if (p.wait === 'question') return `The agent working on ${quoted(p.task)} has a question for you.`;
        if (p.wait === 'place') return `${quoted(p.task)} came from an agent on another computer. Decide whether it may run where it asks to.`;
        return `${quoted(p.task)} changed files it was not meant to and needs your decision.`;
      }
      case 'stuck': {
        if (!stopped.length) {
          const p = sentBackTwice[0]!;
          return `${quoted(p.task)} has been sent back ${sentBack(p.task)} times.`;
        }
        const p = oldest(stopped);
        if (p.wait === 'stuck') return `${quoted(p.task)} stopped making progress.`;
        return p.task.status === 'failed' ? `${quoted(p.task)} stopped after a problem it could not fix.` : `${quoted(p.task)} stopped and needs a look.`;
      }
      case 'slow':
        return ctx.slow.get(slowTask!.id) === 'slow_progress'
          ? `${quoted(slowTask!)} is taking a long time without changing anything.`
          : `${quoted(slowTask!)} is ready to start but has not started yet.`;
      case 'paused': return 'Work is paused, so nothing new starts.';
    }
  };
  return { flags, why: why(flags[0]), needsYou, stopped };
}

function toPiece(p: Piece): FeaturePiece {
  return {
    taskId: p.task.id, title: taskTitle(p.task.title), stage: p.stage, wait: p.wait, waitingSince: p.waitingSince, why: p.why,
    step: p.step, attempts: p.task.attempts, reworked: p.reworked, cost: p.cost, createdAt: p.task.created_at,
    finishedAt: p.stage === 'finished' ? p.task.finished_at : null, hasScreenshot: false,
  };
}

/**
 * One feature from its tasks. A long-lived feature keeps gaining finished pieces, so those are counted from their
 * stored rows and only the most recent FINISHED_SHOWN are described piece by piece; unfinished pieces are always all
 * there. Dropped pieces do not count toward the feature, and only the most recent few are listed.
 */
function summarize(unit: Unit, ctx: Context): Summary | null {
  const current: Piece[] = [];
  const dropped: Piece[] = [];
  const finished: { copies: TaskRow[]; task: TaskRow }[] = [];
  for (const copies of copiesOf(unit.tasks)) {
    // A finished copy always stands for its piece; the most recently changed one when a race finished twice.
    const done = copies.filter(t => t.status === 'done');
    if (done.length) { finished.push({ copies, task: done.reduce((a, b) => (b.updated_at > a.updated_at ? b : a)) }); continue; }
    const piece = pieceOf(copies, ctx);
    (piece.stage === 'dropped' ? dropped : current).push(piece);
  }
  const stage = featureStage([...current.map(p => p.stage), ...(finished.length ? ['finished' as const] : [])]);
  if (stage === 'dropped') return null;
  const isFinished = stage === 'finished';
  const { flags, why, needsYou, stopped } = flagsOf(unit, current, isFinished, ctx);
  finished.sort((a, b) => endedAt(b.task) - endedAt(a.task) || b.task.created_at - a.task.created_at);
  const recent = finished.slice(0, FINISHED_SHOWN).map(f => pieceOf(f.copies, ctx));
  const shown = [...current, ...recent, ...dropped.sort((a, b) => endedAt(b.task) - endedAt(a.task)).slice(0, FINISHED_SHOWN)].sort(byCreated);
  const counted = [...current.map(p => p.task), ...finished.map(f => f.task)];
  const waiting = current.flatMap(p => p.waitingSince === null ? [] : [p.waitingSince]);
  const omitted = finished.length - recent.length;
  // An ungrouped race is named after the request it raced, not after one copy's "(try 2)" title.
  const original = unit.tasks.find(t => !t.race_group || t.race_group === t.id) ?? unit.tasks[0]!;
  const row: FeatureRow = {
    id: unit.feature?.id ?? unit.key,
    projectId: unit.projectId,
    projectName: ctx.projectNames.get(unit.projectId) ?? unit.projectId,
    name: unit.feature?.name ?? taskTitle(original.title),
    outcome: unit.feature?.outcome ?? null,
    named: !!unit.feature,
    stage,
    flags,
    why,
    piecesDone: finished.length,
    piecesTotal: current.length + finished.length,
    pieces: shown.map(toPiece),
    ...(omitted > 0 ? { piecesOmitted: omitted } : {}),
    startedAt: counted.reduce((n, t) => Math.min(n, t.created_at), Infinity),
    updatedAt: unit.tasks.reduce((n, t) => Math.max(n, t.updated_at), unit.feature?.updated_at ?? 0),
    finishedAt: isFinished ? endedAt(finished[0]!.task) : null,
    landedAt: isFinished && finished.every(f => f.task.landed_at !== null) ? finished.reduce((n, f) => Math.max(n, f.task.landed_at ?? 0), 0) : null,
    waitingSince: waiting.length ? Math.min(...waiting) : null,
    cost: Math.round(unit.tasks.reduce((n, t) => n + t.cost_usd, 0) * 1e6) / 1e6,
    screenshotTaskId: null,
  };
  const shotCandidates = [...current, ...recent].map(p => p.task)
    .sort((a, b) => (b.status === 'done' ? endedAt(b) : -1) - (a.status === 'done' ? endedAt(a) : -1) || b.created_at - a.created_at);
  return { row, needsYou, stopped, finishedTaskIds: finished.map(f => f.task.id), firstTry: isFinished && finished.every(f => f.task.attempts === 1 && !isReworked(f.task)), shotCandidates };
}

/** The latest stored evidence row per task, which changes whenever evidence is recorded or replaced. */
function evidenceVersions(coord: Coordinator, ids: string[]): Map<string, number> {
  if (!ids.length) return new Map();
  const rows = coord.db.prepare(`SELECT task_id, MAX(rowid) AS version FROM device_evidence WHERE task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id`)
    .all(JSON.stringify(ids)) as unknown as { task_id: string; version: number }[];
  return new Map(rows.map(r => [r.task_id, r.version]));
}

const SHOT_CACHE_MAX = 2000;
/** Whether a task has a readable screenshot, kept until the task or its evidence changes, so a list reads evidence once. */
const shotCache = new Map<string, { key: string; ready: boolean }>();

function hasReadableShot(coord: Coordinator, t: TaskRow, version: number, machineId: string, root: string | null): boolean {
  const key = `${t.updated_at}\0${version}\0${machineId}\0${root ?? ''}`;
  const known = shotCache.get(t.id);
  if (known?.key === key) return known.ready;
  const ready = findScreenshot(evidenceFor(coord, [t.id]).get(t.id) ?? [], machineId, root).state === 'ready';
  shotCache.delete(t.id);
  shotCache.set(t.id, { key, ready });
  if (shotCache.size > SHOT_CACHE_MAX) {
    const first = shotCache.keys().next();
    if (!first.done) shotCache.delete(first.value);
  }
  return ready;
}

/** Each feature's screenshot: the newest finished piece with one, looked for only among the pieces returned. */
function attachScreenshots(coord: Coordinator, summaries: Summary[], machineId: string) {
  const versions = evidenceVersions(coord, summaries.flatMap(s => s.shotCandidates.map(t => t.id)));
  if (!versions.size) return;
  const root = evidenceRoot();
  for (const s of summaries) {
    const hit = s.shotCandidates.find(t => {
      const version = versions.get(t.id);
      return version !== undefined && hasReadableShot(coord, t, version, machineId, root);
    });
    if (!hit) continue;
    s.row.screenshotTaskId = hit.id;
    const piece = s.row.pieces.find(p => p.taskId === hit.id);
    if (piece) piece.hasScreenshot = true;
  }
}

/** Groups tasks into features (and ungrouped tasks or races) and computes each one. */
function summarizeAll(coord: Coordinator, tasks: TaskRow[], opts: { supervisor?: Supervisor; machineId?: string } = {}): Summary[] {
  const features = featureRecords(coord, [...new Set(tasks.flatMap(t => t.feature_id ? [t.feature_id] : []))]);
  const units = new Map<string, Unit>();
  for (const t of tasks) {
    // A task whose feature row is gone reads as ungrouped rather than vanishing.
    const feature = t.feature_id ? features.get(t.feature_id) ?? null : null;
    const key = feature ? feature.id : `task:${t.race_group ?? t.id}`;
    const unit: Unit = units.get(key) ?? { key, projectId: t.project_id, feature, tasks: [] };
    unit.tasks.push(t);
    units.set(key, unit);
  }
  const slow = new Map<string, 'slow_progress' | 'queue_stall'>();
  for (const w of opts.supervisor?.current() ?? []) {
    if (w.taskId && (w.kind === 'slow_progress' || w.kind === 'queue_stall') && !slow.has(w.taskId)) slow.set(w.taskId, w.kind);
  }
  const ctx: Context = {
    phases: latestPhases(coord, tasks.filter(t => PHASED.includes(t.status)).map(t => t.id)),
    slow,
    away: (t) => workAway(coord, t) !== null,
    paused: (projectId) => coord.pausedState(projectId).paused,
    projectNames: new Map(coord.listProjects().map(p => [p.id, p.name])),
  };
  const summaries = [...units.values()].flatMap(unit => summarize(unit, ctx) ?? []);
  if (opts.machineId) attachScreenshots(coord, summaries, opts.machineId);
  return summaries;
}

/** Needs you (longest waiting first), then stuck, then unfinished by how close to finished, then planned, then finished. */
function orderKey(r: FeatureRow): number[] {
  if (r.flags.includes('needs_you')) return [0, r.waitingSince ?? Infinity, 0];
  if (r.flags.includes('stuck')) return [1, r.waitingSince ?? r.updatedAt, 0];
  if (r.stage === 'finished') return [4, -(r.finishedAt ?? 0), 0];
  if (r.stage === 'planned') return [3, r.startedAt, 0];
  return [2, -STAGE_RANK[r.stage], -r.updatedAt];
}

function compareRows(a: FeatureRow, b: FeatureRow): number {
  const ka = orderKey(a), kb = orderKey(b);
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Open work, plus anything that ended inside the window. Old failures drop out with old finished work. */
function listedTasks(coord: Coordinator, project: string | null | undefined, cutoff: number): TaskRow[] {
  const scope = scoped(project);
  const seed = `${seedOf(`status IN (${OPEN_STATUSES.map(() => '?').join(',')})${scope.sql}`)}
    UNION ${seedOf(`status IN ('done', 'canceled', 'failed') AND finished_at >= ?${scope.sql}`)}`;
  return unitTasks(coord, seed, [...OPEN_STATUSES, ...scope.args, cutoff, ...scope.args]);
}


export function listFeatures(coord: Coordinator, p: { project?: string | null; finishedDays: number; supervisor?: Supervisor; machineId?: string }): FeatureList {
  const now = Date.now();
  const cutoff = now - p.finishedDays * DAY;
  const tasks = listedTasks(coord, p.project, cutoff);
  const rows = coord.pass(() => summarizeAll(coord, tasks, p))
    .map(s => s.row)
    .filter(r => r.stage !== 'finished' || (r.finishedAt ?? 0) >= cutoff)
    .sort(compareRows);
  return { generatedAt: now, features: rows, finishedDays: p.finishedDays };
}

// ---------- scorecard and digest ----------

/** Linear interpolation between the nearest ranks of a sorted list. */
function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * The same features the page lists under "Needs you": anything unfinished that waits on the owner or is stuck, failed
 * work included, read from the same window as the list.
 */
function waitingSummaries(coord: Coordinator, project: string | null | undefined, now: number): Summary[] {
  return coord.pass(() => summarizeAll(coord, listedTasks(coord, project, now - LIST_DAYS * DAY)))
    .filter(s => s.row.stage !== 'finished' && (s.row.flags.includes('needs_you') || s.row.flags.includes('stuck')));
}

/** How many features of each Yardmaster project wait on the owner, read once for every project together. */
export function waitingFeatureCounts(coord: Coordinator, now = Date.now()): Map<string, number> {
  const counts = new Map<string, number>();
  for (const s of waitingSummaries(coord, null, now)) counts.set(s.row.projectId, (counts.get(s.row.projectId) ?? 0) + 1);
  return counts;
}

export function featureScorecard(coord: Coordinator, p: { project?: string | null }): Scorecard {
  const now = Date.now();
  const since = now - 28 * DAY;
  const scope = scoped(p.project);
  // Only a feature with a piece finished in the window can have finished in it.
  const finished = summarizeAll(coord, unitTasks(coord, seedOf(`status = 'done' AND finished_at >= ?${scope.sql}`), [since, ...scope.args]))
    .flatMap(s => s.row.finishedAt !== null && s.row.finishedAt >= since && s.row.finishedAt <= now ? [{ ...s, finishedAt: s.row.finishedAt }] : []);
  const weeks = [0, 1, 2, 3].map(i => {
    const start = since + i * 7 * DAY, end = start + 7 * DAY;
    return { start, end, finished: finished.filter(s => s.finishedAt >= start && (i === 3 ? s.finishedAt <= end : s.finishedAt < end)).length };
  });
  const durations = finished.map(s => s.finishedAt - s.row.startedAt).sort((a, b) => a - b);
  const waiting = waitingSummaries(coord, p.project, now);
  const waitStarts = waiting.flatMap(s => s.row.waitingSince === null ? [] : [s.row.waitingSince]);
  const firstTries = finished.filter(s => s.firstTry).length;
  // Spend and thrown-away work use the report's own definitions, over the same 28 days.
  const { report, costFor } = reportWithCosts(coord.db, { projectId: p.project, days: 28, now });
  const cost = costFor(new Set(finished.flatMap(s => s.finishedTaskIds)));
  const spent = report.spend.total;
  const { coverage } = report;
  return {
    generatedAt: now,
    weeks,
    startToFinish: {
      median: durations.length ? quantile(durations, 0.5) : null,
      low: durations.length >= 3 ? quantile(durations, 0.25) : null,
      high: durations.length >= 3 ? quantile(durations, 0.75) : null,
      sample: durations.length,
    },
    waitingOnYou: { count: waiting.length, oldestSince: waitStarts.length ? Math.min(...waitStarts) : null },
    firstTry: { rate: finished.length ? firstTries / finished.length : null, sample: finished.length },
    costPerFinished: cost ? cost.usd / finished.length : null,
    costPerFinishedEstimated: cost?.estimated ?? false,
    thrownAway: { usd: report.wasted, share: !report.spend.partial && spent > 0 ? report.wasted / spent : null },
    spent,
    coverage,
    estimated: report.spend.estimated,
  };
}

const DIGEST_DAYS = 30;
const DIGEST_LIMIT = 20;

export function featureDigest(coord: Coordinator, p: { project?: string | null; since: number }): Digest {
  const now = Date.now();
  // Older stored times are still there, but the digest answers "what happened lately", like the events it replaces.
  const since = Math.max(p.since, now - DIGEST_DAYS * DAY);
  const scope = scoped(p.project);
  const seed = [
    seedOf(`status = 'done' AND finished_at > ?${scope.sql}`),
    seedOf(`status IN ('ready', 'needs_human')${scope.sql}`),
    seedOf(`status = 'failed' AND finished_at > ?${scope.sql}`),
    seedOf(`created_at > ?${scope.sql}`),
  ].join(' UNION ');
  const tasks = unitTasks(coord, seed, [since, ...scope.args, ...scope.args, since, ...scope.args, since, ...scope.args]);
  const summaries = coord.pass(() => summarizeAll(coord, tasks));
  const item = (s: Summary, at: number, why?: string | null): DigestItem => ({ featureId: s.row.id, name: s.row.name, projectName: s.row.projectName, at, ...(why !== undefined ? { why } : {}) });
  const latest = (s: Summary, pieces: Piece[]): DigestItem[] => {
    const fresh = pieces.filter(piece => (piece.waitingSince ?? 0) > since);
    if (!fresh.length) return [];
    const newest = fresh.reduce((a, b) => ((b.waitingSince ?? 0) > (a.waitingSince ?? 0) ? b : a));
    return [item(s, newest.waitingSince ?? 0, newest.why)];
  };
  const top = (items: DigestItem[]) => items.sort((a, b) => b.at - a.at).slice(0, DIGEST_LIMIT);
  return {
    since,
    generatedAt: now,
    finished: top(summaries.flatMap(s => s.row.finishedAt !== null && s.row.finishedAt > since ? [item(s, s.row.finishedAt)] : [])),
    needsYou: top(summaries.flatMap(s => latest(s, s.needsYou))),
    stuck: top(summaries.flatMap(s => latest(s, s.stopped))),
    started: top(summaries.flatMap(s => s.row.startedAt > since ? [item(s, s.row.startedAt)] : [])),
  };
}

// ---------- changes ----------

function cleanName(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name.length < 3) throw new Error('A feature name needs at least 3 characters.');
  if (name.length > FEATURE_NAME_MAX) throw new Error(`Keep a feature name to ${FEATURE_NAME_MAX} characters or fewer.`);
  return name;
}

function cleanOutcome(raw: string | null): string | null {
  const text = raw?.replace(/\s+/g, ' ').trim() || null;
  if (text && text.length > FEATURE_OUTCOME_MAX) throw new Error(`Keep the outcome to ${FEATURE_OUTCOME_MAX} characters or fewer.`);
  return text;
}

export function renameFeature(coord: Coordinator, p: z.infer<typeof RenameSchema>): { id: string; projectId: string; name: string; outcome: string | null } {
  return tx(coord.db, () => {
    if (p.id.startsWith('task:')) throw new Error('This work is not part of a feature yet. Put it in a feature first, then rename the feature.');
    const feature = getFeature(coord, p.id);
    if (!feature) throw new Error('That feature no longer exists.');
    const name = p.name === undefined ? feature.name : cleanName(p.name);
    const outcome = p.outcome === undefined ? feature.outcome : cleanOutcome(p.outcome);
    const key = featureNameKey(name);
    const clash = coord.db.prepare('SELECT name FROM features WHERE project_id = ? AND name_key = ? AND id <> ?').get(feature.project_id, key, feature.id) as { name: string } | undefined;
    if (clash) throw new Error(`Another feature in this project is already called "${clash.name}". Choose a different name, or move these pieces into that feature.`);
    coord.db.prepare('UPDATE features SET name = ?, name_key = ?, outcome = ?, updated_at = ? WHERE id = ?').run(name, key, outcome, Date.now(), feature.id);
    coord.event(feature.project_id, null, 'info', 'feature.renamed',
      name === feature.name ? `You updated the feature "${name}"` : `You renamed the feature "${feature.name}" to "${name}"`, { featureId: feature.id });
    return { id: feature.id, projectId: feature.project_id, name, outcome };
  });
}

export function assignFeature(coord: Coordinator, p: z.infer<typeof AssignSchema>): { featureId: string | null; taskIds: string[]; removedFeatures: string[] } {
  return tx(coord.db, () => {
    const ids = [...new Set(p.taskIds)];
    const picked = coord.db.prepare('SELECT id, project_id, feature_id, race_group FROM tasks WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(ids)) as { id: string; project_id: string; feature_id: string | null; race_group: string | null }[];
    const missing = ids.find(id => !picked.some(t => t.id === id));
    if (missing) throw new Error(`No task ${missing}`);
    const projectId = picked[0]!.project_id;
    if (picked.some(t => t.project_id !== projectId)) throw new Error('These pieces belong to different projects. Move pieces of one project at a time.');
    // Every copy of a best-of race is one piece, so the copies move together.
    const groups = [...new Set(picked.flatMap(t => t.race_group ? [t.race_group] : []))];
    const moving = groups.length
      ? coord.db.prepare('SELECT id, feature_id FROM tasks WHERE id IN (SELECT value FROM json_each(?)) OR race_group IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(ids), JSON.stringify(groups)) as { id: string; feature_id: string | null }[]
      : picked;
    const now = Date.now();
    const ref = p.feature;
    let target: FeatureRecord | null = null;
    if (ref !== null && 'id' in ref) {
      target = getFeature(coord, ref.id);
      if (!target) throw new Error('That feature no longer exists.');
      if (target.project_id !== projectId) throw new Error('That feature belongs to another project.');
    } else if (ref !== null) {
      target = getFeature(coord, coord.featureFor(projectId, cleanName(ref.name), cleanOutcome(ref.outcome ?? null), 'you', now));
    }
    const targetId = target?.id ?? null;
    const previous = [...new Set(moving.flatMap(t => t.feature_id && t.feature_id !== targetId ? [t.feature_id] : []))];
    // Only the grouping changes: the request identity, the fingerprint and the task's own updated_at stay as they were.
    // Reports read a task's updated_at as "worked on lately", and regrouping old finished work is not work on it.
    coord.db.prepare('UPDATE tasks SET feature_id = ? WHERE id IN (SELECT value FROM json_each(?))').run(targetId, JSON.stringify(moving.map(t => t.id)));
    coord.db.prepare('UPDATE features SET updated_at = ? WHERE id IN (SELECT value FROM json_each(?))').run(now, JSON.stringify([...previous, ...(targetId ? [targetId] : [])]));
    const removed = (coord.db.prepare(`DELETE FROM features WHERE id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.feature_id = features.id) RETURNING id`).all(JSON.stringify(previous)) as { id: string }[]).map(r => r.id);
    const count = `${moving.length} piece${moving.length === 1 ? '' : 's'}`;
    coord.event(projectId, null, 'info', 'feature.assigned', target ? `You moved ${count} into "${target.name}"` : `You took ${count} out of their feature`,
      { featureId: targetId, taskIds: moving.map(t => t.id), removedFeatures: removed });
    return { featureId: targetId, taskIds: moving.map(t => t.id), removedFeatures: removed };
  });
}

interface SentWork { at: number; url: string }
const sentKey = (projectId: string) => `work_sent:${projectId}`;
/** The pull request a finished task went out with, while it is the project's latest. */
export function sentUrl(coord: Coordinator, task: Pick<Task, 'project_id' | 'landed_at'>): string | null {
  const raw = task.landed_at ? coord.getMeta(sentKey(task.project_id)) : null;
  const sent = raw ? JSON.parse(raw) as SentWork : null;
  return sent?.at === task.landed_at ? sent!.url : null;
}

/**
 * `ym land` moved the owner's branch: every finished piece of the project that finished before the move is now in it.
 * `finishedBefore` is taken before the branch moved, so work that finished during the move is not claimed.
 */
export function recordLanded(coord: Coordinator, p: z.infer<typeof LandedSchema>, where = 'now in your own branch', url: string | null = null): { landed: number } {
  if (!coord.getProject(p.projectId)) throw new Error(`Unknown project ${p.projectId}`);
  const now = Date.now();
  const r = coord.db.prepare("UPDATE tasks SET landed_at = ? WHERE project_id = ? AND status = 'done' AND landed_at IS NULL AND finished_at <= ?")
    .run(now, p.projectId, p.finishedBefore ?? now);
  const landed = Number(r.changes);
  if (landed) coord.setMeta(sentKey(p.projectId), url && JSON.stringify({ at: now, url } satisfies SentWork));
  if (landed) coord.event(p.projectId, null, 'success', 'feature.landed', `${landed} finished piece${landed === 1 ? ' is' : 's are'} ${where}`, { landed });
  return { landed };
}

/**
 * After `ym land` has moved the branch, records the landing on the hub. The landing already happened, so a hub that
 * is stopped or older than this command only costs the record: the warning says so instead of failing the command.
 */
export async function noteLanded(record: (p: { projectId: string; finishedBefore: number }) => Promise<unknown>, p: { projectId: string; finishedBefore: number }): Promise<string | null> {
  try {
    await record(p);
    return null;
  } catch (err) {
    return `The hub could not record this landing, so Features may not show the work as in your branch yet (${clip((err as Error).message, 160)}).`;
  }
}
