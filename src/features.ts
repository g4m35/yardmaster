import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import * as z from 'zod/v4';
import type { Coordinator } from './coordinator.ts';
import type { Supervisor } from './supervisor.ts';
import { attentionKind, attentionReason, needsApproval, waitsOnOwner, type AttentionKind } from './attention.ts';
import { DeviceEvidenceSchema, type DeviceEvidence } from './device-evidence.ts';
import { yardHome } from './paths.ts';
import { buildReport } from './report.ts';
import { clip, taskTitle } from './text.ts';
import { tx } from './transaction.ts';
import type { TaskStatus } from './types.ts';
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
const NEEDS_YOU_KINDS = new Set<AttentionKind>(['question', 'scope', 'approval']);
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

const execFileAsync = promisify(execFile);

// ---------- request schemas ----------

const Project = z.string().min(1).nullish();
export const ListSchema = z.object({ project: Project, finishedDays: z.number().int().min(1).max(90).default(14) });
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
  finished_at: number | null; ready_at: number | null; cost_usd: number;
}
const TASK_FIELDS = `id, project_id, feature_id, title, status, attempts, race_group, retry_note, pending_rebase, conflict_rounds,
  feedback_sha, review_rounds, attention, last_error, error_fp, attention_since, landed_at, created_at, updated_at, finished_at, ready_at, cost_usd`;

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
    out.set(row.task_id, [...(out.get(row.task_id) ?? []), { evidence: parsed.data, recordedAt: row.created_at }]);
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
function imageInfo(file: string): ImageInfo | null {
  const head = Buffer.alloc(256 * 1024);
  const fd = openSync(file, 'r');
  let n = 0;
  try { n = readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
  const b = head.subarray(0, n);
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

/** A smaller copy in the hub's cache, made once per version of the file. The evidence folder is never written. */
async function downscaled(file: string, ext: string): Promise<string> {
  const st = statSync(file);
  const dir = join(yardHome(), 'cache', 'screenshots');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(`${file}\0${st.size}\0${st.mtimeMs}`).digest('hex').slice(0, 32);
  const out = join(dir, `${key}${ext}`);
  if (existsSync(out)) return out;
  const temp = join(dir, `${key}-${process.pid}.tmp${ext}`);
  try {
    await execFileAsync('sips', ['-Z', String(SCREENSHOT_WIDTH), file, '--out', temp], { timeout: 20_000 });
    renameSync(temp, out);
  } finally {
    rmSync(temp, { force: true });
  }
  return out;
}

export async function featureScreenshot(coord: Coordinator, p: { taskId: string; machineId: string }): Promise<FeatureScreenshot> {
  const found = findScreenshot(evidenceFor(coord, [p.taskId]).get(p.taskId) ?? [], p.machineId, evidenceRoot());
  if (found.state !== 'ready') return { state: 'unavailable', reason: found.state };
  const info = imageInfo(found.path);
  if (!info) return { state: 'unavailable', reason: 'missing' };
  const wide = info.width !== null && info.width > SCREENSHOT_WIDTH;
  const served = process.platform === 'darwin' && wide ? await downscaled(found.path, info.ext) : found.path;
  if (statSync(served).size > MAX_SCREENSHOT_BYTES) return { state: 'unavailable', reason: 'too-large' };
  const e = found.row.evidence;
  const completed = Date.parse(e.completedAt);
  return {
    state: 'ready',
    dataUri: `data:${info.mime};base64,${readFileSync(served).toString('base64')}`,
    capturedAt: Number.isFinite(completed) ? completed : found.row.recordedAt,
    label: e.device ? `${e.device.model}, ${e.device.runtime}` : null,
  };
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

function stepOf(t: TaskRow, phase: string | null): string | null {
  if (t.status === 'ready') return needsApproval(t) ? 'Waiting for your approval' : 'Merging soon';
  // A phase describes live work; a stopped or finished task keeps its last one only as history.
  if (t.status !== 'running' && t.status !== 'verifying') return null;
  return STEP[(phase ?? '').split(':')[0] ?? ''] ?? null;
}

function pieceOf(copies: TaskRow[], phases: Map<string, string | null>): Piece {
  const staged = copies.map(t => ({
    t, stage: pieceStage({ status: t.status, phase: phases.get(t.id) ?? null, attempts: t.attempts, needsApproval: needsApproval(t), reworked: isReworked(t) }),
  }));
  // A failed copy is behind any copy still racing; otherwise the copy that got furthest, most recently active first.
  const rank = (s: { t: TaskRow; stage: FeatureStage | 'dropped' }) => [s.t.status === 'done' ? 1 : 0, s.t.status === 'failed' ? 0 : 1, STAGE_RANK[s.stage], s.t.updated_at];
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
    step: stepOf(t, phases.get(t.id) ?? null), reworked: isReworked(t), needsApproval: needsApproval(t),
  };
}

/** One piece per task, except a best-of race, which is one piece however many copies ran. */
function piecesOf(tasks: TaskRow[], phases: Map<string, string | null>): Piece[] {
  const groups = new Map<string, TaskRow[]>();
  for (const t of tasks) groups.set(t.race_group ?? t.id, [...(groups.get(t.race_group ?? t.id) ?? []), t]);
  return [...groups.values()].map(copies => pieceOf(copies, phases)).sort((a, b) => a.task.created_at - b.task.created_at || (a.task.id < b.task.id ? -1 : 1));
}

interface Unit { key: string; projectId: string; feature: FeatureRecord | null; tasks: TaskRow[] }

interface Summary {
  row: FeatureRow;
  /** Counted pieces waiting for the owner's answer or OK. */
  needsYou: Piece[];
  /** Counted pieces that stopped or failed. */
  stopped: Piece[];
  firstTry: boolean;
}

interface Context {
  phases: Map<string, string | null>;
  slow: Map<string, 'slow_progress' | 'queue_stall'>;
  paused: (projectId: string) => boolean;
  projectNames: Map<string, string>;
  screenshots: Set<string>;
}

const quoted = (t: TaskRow) => `"${clip(taskTitle(t.title), 60)}"`;
const oldest = (pieces: Piece[]) => pieces.reduce((a, b) => ((b.waitingSince ?? Infinity) < (a.waitingSince ?? Infinity) ? b : a));

function flagsOf(unit: Unit, counted: Piece[], finished: boolean, ctx: Context) {
  const needsYou = counted.filter(p => p.needsApproval || (p.task.status === 'needs_human' && p.wait !== null && NEEDS_YOU_KINDS.has(p.wait)));
  const stopped = counted.filter(p => p.task.status === 'failed' || (p.task.status === 'needs_human' && p.wait !== null && STOP_KINDS.has(p.wait)));
  const sentBackTwice = counted.filter(p => sentBack(p.task) >= 2);
  const slowTask = unit.tasks.find(t => ctx.slow.has(t.id));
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

function summarize(unit: Unit, ctx: Context): Summary | null {
  const pieces = piecesOf(unit.tasks, ctx.phases);
  const stage = featureStage(pieces.map(p => p.stage));
  if (stage === 'dropped') return null;
  const counted = pieces.filter(p => p.stage !== 'dropped');
  const finished = stage === 'finished';
  const { flags, why, needsYou, stopped } = flagsOf(unit, counted, finished, ctx);
  const waiting = counted.flatMap(p => p.waitingSince === null ? [] : [p.waitingSince]);
  const shots = counted.filter(p => ctx.screenshots.has(p.task.id))
    .sort((a, b) => (b.task.finished_at ?? -1) - (a.task.finished_at ?? -1) || b.task.created_at - a.task.created_at);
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
    piecesDone: counted.filter(p => p.stage === 'finished').length,
    piecesTotal: counted.length,
    pieces: pieces.map((p): FeaturePiece => ({
      taskId: p.task.id, title: taskTitle(p.task.title), stage: p.stage, wait: p.wait, waitingSince: p.waitingSince, why: p.why,
      step: p.step, attempts: p.task.attempts, reworked: p.reworked, cost: p.cost, createdAt: p.task.created_at,
      finishedAt: p.stage === 'finished' ? p.task.finished_at : null, hasScreenshot: ctx.screenshots.has(p.task.id),
    })),
    startedAt: Math.min(...counted.map(p => p.task.created_at)),
    updatedAt: Math.max(unit.feature?.updated_at ?? 0, ...unit.tasks.map(t => t.updated_at)),
    finishedAt: finished ? Math.max(...counted.map(p => p.task.finished_at ?? p.task.updated_at)) : null,
    landedAt: finished && counted.every(p => p.task.landed_at !== null) ? Math.max(...counted.map(p => p.task.landed_at ?? 0)) : null,
    waitingSince: waiting.length ? Math.min(...waiting) : null,
    cost: Math.round(unit.tasks.reduce((n, t) => n + t.cost_usd, 0) * 1e6) / 1e6,
    screenshotTaskId: shots[0]?.task.id ?? null,
  };
  return { row, needsYou, stopped, firstTry: finished && counted.every(p => p.task.attempts === 1 && !p.reworked) };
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
  const screenshots = new Set<string>();
  if (opts.machineId) {
    const root = evidenceRoot();
    for (const [taskId, rows] of evidenceFor(coord, tasks.map(t => t.id))) {
      if (findScreenshot(rows, opts.machineId, root).state === 'ready') screenshots.add(taskId);
    }
  }
  const ctx: Context = {
    phases: latestPhases(coord, tasks.filter(t => PHASED.includes(t.status)).map(t => t.id)),
    slow,
    paused: (projectId) => coord.pausedState(projectId).paused,
    projectNames: new Map(coord.listProjects().map(p => [p.id, p.name])),
    screenshots,
  };
  return [...units.values()].flatMap(unit => summarize(unit, ctx) ?? []);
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

export function listFeatures(coord: Coordinator, p: { project?: string | null; finishedDays: number; supervisor?: Supervisor; machineId?: string }): FeatureList {
  const now = Date.now();
  const cutoff = now - p.finishedDays * DAY;
  const scope = scoped(p.project);
  // Open work, plus anything that ended inside the window. Old failures drop out with old finished work.
  const seed = `${seedOf(`status IN (${OPEN_STATUSES.map(() => '?').join(',')})${scope.sql}`)}
    UNION ${seedOf(`status IN ('done', 'canceled', 'failed') AND finished_at >= ?${scope.sql}`)}`;
  const tasks = unitTasks(coord, seed, [...OPEN_STATUSES, ...scope.args, cutoff, ...scope.args]);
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
  const waiting = coord.pass(() => summarizeAll(coord, unitTasks(coord, seedOf(`status IN ('ready', 'needs_human')${scope.sql}`), scope.args)))
    .filter(s => s.needsYou.length);
  const waitStarts = waiting.flatMap(s => s.needsYou.flatMap(piece => piece.waitingSince === null ? [] : [piece.waitingSince]));
  const firstTries = finished.filter(s => s.firstTry).length;
  // Spend and thrown-away work use the report's own definitions, over the same 28 days.
  const report = buildReport(coord.db, { projectId: p.project ?? null, days: 28, now, until: now });
  const spent = report.spend.total;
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
    costPerFinished: finished.length ? spent / finished.length : null,
    thrownAway: { usd: report.wasted, share: spent > 0 ? report.wasted / spent : null },
    spent,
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
    // Only the grouping changes: the request identity and fingerprint stay exactly as they were.
    coord.db.prepare('UPDATE tasks SET feature_id = ?, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))').run(targetId, now, JSON.stringify(moving.map(t => t.id)));
    if (targetId) coord.db.prepare('UPDATE features SET updated_at = ? WHERE id = ?').run(now, targetId);
    const removed = (coord.db.prepare(`DELETE FROM features WHERE id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.feature_id = features.id) RETURNING id`).all(JSON.stringify(previous)) as { id: string }[]).map(r => r.id);
    const count = `${moving.length} piece${moving.length === 1 ? '' : 's'}`;
    coord.event(projectId, null, 'info', 'feature.assigned', target ? `You moved ${count} into "${target.name}"` : `You took ${count} out of their feature`,
      { featureId: targetId, taskIds: moving.map(t => t.id), removedFeatures: removed });
    return { featureId: targetId, taskIds: moving.map(t => t.id), removedFeatures: removed };
  });
}

/**
 * `ym land` moved the owner's branch: every finished piece of the project that finished before the move is now in it.
 * `finishedBefore` is taken before the branch moved, so work that finished during the move is not claimed.
 */
export function recordLanded(coord: Coordinator, p: z.infer<typeof LandedSchema>): { landed: number } {
  if (!coord.getProject(p.projectId)) throw new Error(`Unknown project ${p.projectId}`);
  const now = Date.now();
  const r = coord.db.prepare("UPDATE tasks SET landed_at = ? WHERE project_id = ? AND status = 'done' AND landed_at IS NULL AND finished_at <= ?")
    .run(now, p.projectId, p.finishedBefore ?? now);
  const landed = Number(r.changes);
  if (landed) coord.event(p.projectId, null, 'success', 'feature.landed', `${landed} finished piece${landed === 1 ? ' is' : 's are'} now in your own branch`, { landed });
  return { landed };
}
