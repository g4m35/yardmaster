/**
 * Reads chat titles and activity from the Codex and T3 Code app databases. This file runs only inside the short-lived
 * chat reader process (see chats.ts), never in the hub: the T3 database can be many gigabytes and SQLite reads block.
 * Databases are opened read-only. Message text, prompts and previews are never selected; titles are, and Codex fills an
 * unnamed chat's title from its first prompt, so the name column is preferred and every title is clipped (chatTitle).
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { repoSlugFromUrl } from '../ci/github.ts';
import type { ChatApp, ChatState } from '../portfolio-types.ts';
import { readWatchedFile } from './stack.ts';

export const CHAT_LIMIT = 200;
/** Activity this recent counts as "working". Recent activity is all it means; it is not proof a task is running. */
export const WORKING_MS = 90_000;

export interface RawChat {
  id: string;
  app: ChatApp;
  title: string;
  state: ChatState;
  updatedAt: number | null;
  /** Real folder the chat works in; used for matching on the hub and never sent to the page. */
  cwd: string | null;
  /** GitHub "owner/name" of that folder's origin remote. */
  repo: string | null;
}

export type ReaderResult = { state: 'ready'; chats: RawChat[] } | { state: 'missing' } | { state: 'error'; message: string };

const LABEL: Record<ChatApp, string> = { codex: 'Codex', t3: 'T3 Code' };

export class ShapeError extends Error {
  constructor(app: ChatApp) {
    super(`The ${LABEL[app]} chat database changed shape; update Yardmaster.`);
  }
}

/**
 * Milliseconds since 1970 from what the apps store: seconds or milliseconds as numbers, numeric strings, or ISO text.
 * Numbers below 1e11 are seconds (1e11 milliseconds is 1973; 1e11 seconds is the year 5138).
 */
export function toMillis(value: unknown): number | null {
  if (typeof value === 'bigint') return toMillis(Number(value));
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.round(value < 1e11 ? value * 1000 : value);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^\d+(\.\d+)?$/.test(text)) return toMillis(Number(text));
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

const text = (value: SQLOutputValue | undefined): string | null => (typeof value === 'string' ? value : null);

export const TITLE_MAX = 80;

/**
 * The first candidate with text, as one line of at most 80 characters. A Codex chat nobody named keeps the start of its
 * first prompt as its title, so a title can be prompt text; clipping keeps that to a short line.
 */
export function chatTitle(...candidates: (string | null)[]): string {
  for (const candidate of candidates) {
    const line = candidate?.split(/\r?\n/).find((l) => l.trim())?.trim().replace(/\s+/g, ' ');
    if (line) return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1).trimEnd()}…` : line;
  }
  return 'Untitled chat';
}

function openReadOnly(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 1500; PRAGMA query_only = 1;');
  return db;
}

/** Table names come from the constants in this file, never from input. */
function columnsOf(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
}

function need(db: DatabaseSync, app: ChatApp, table: string, columns: readonly string[]): Set<string> {
  const have = columnsOf(db, table);
  if (columns.some((c) => !have.has(c))) throw new ShapeError(app);
  return have;
}

function tableNames(db: DatabaseSync): Set<string> {
  return new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
}

// ---------------- folders and repositories ----------------

const MISSING = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR']);
const missing = (err: unknown) => MISSING.has((err as NodeJS.ErrnoException).code ?? '');

function realFolder(path: string | null): string | null {
  if (!path || !isAbsolute(path)) return null;
  try {
    return realpathSync(path);
  } catch (err) {
    // A chat's folder may have been deleted since; its recorded path still matches a project folder.
    if (missing(err)) return resolve(path);
    throw err;
  }
}

const GIT_FILE_BYTES = 256 * 1024;

/** The git config of the repository at `dir`, following a worktree's pointer files. Each file is read safely, as the stack scan reads them. */
function gitConfigAt(dir: string): string | null {
  let gitDir = join(dir, '.git');
  // A plain .git folder is not a regular file, so only a worktree's pointer file reads as one here.
  const pointer = readWatchedFile(gitDir, GIT_FILE_BYTES);
  if (pointer.state === 'ok') gitDir = resolve(dir, pointer.text.replace(/^gitdir:\s*/, '').trim());
  const common = readWatchedFile(join(gitDir, 'commondir'), GIT_FILE_BYTES);
  if (common.state === 'ok') gitDir = resolve(gitDir, common.text.trim());
  const config = readWatchedFile(join(gitDir, 'config'), GIT_FILE_BYTES);
  return config.state === 'ok' ? config.text : null;
}

/** The origin remote of the repository holding `folder`, read from git's config files (worktrees included). */
export function originOf(folder: string): string | null {
  let dir = folder;
  for (let i = 0; i < 5; i++, dir = dirname(dir)) {
    const config = gitConfigAt(dir);
    if (config !== null) return config.match(/\[remote "origin"\]([^[]*)/)?.[1]?.match(/url\s*=\s*(.*)/)?.[1]?.trim() ?? null;
    if (dirname(dir) === dir) break;
  }
  return null;
}

class RepoLookup {
  private readonly seen = new Map<string, string | null>();
  repoFor(url: string | null, folder: string | null): string | null {
    if (url) return repoSlugFromUrl(url);
    if (!folder) return null;
    if (!this.seen.has(folder)) {
      const origin = originOf(folder);
      this.seen.set(folder, origin ? repoSlugFromUrl(origin) : null);
    }
    return this.seen.get(folder) ?? null;
  }
}

// ---------------- Codex ----------------

const CODEX_REQUIRED = ['id', 'title', 'cwd', 'updated_at', 'archived'] as const;

export function codexQuery(columns: Set<string>): string {
  const optional = (c: string) => (columns.has(c) ? c : `NULL AS ${c}`);
  // Codex records helper agents as threads too; they belong to the chat that started them.
  const notChild = columns.has('source') ? " AND source NOT LIKE '%subagent%'" : '';
  // The unary plus keeps SQLite off the low-value archived index, so it walks updated_at newest first and stops at the limit.
  return `SELECT id, title, ${optional('name')}, cwd, ${optional('git_origin_url')}, updated_at, ${optional('rollout_path')}
    FROM threads WHERE +archived = 0${notChild} ORDER BY updated_at DESC LIMIT ?`;
}

/** Last write to the chat's log file, by file metadata only; the file itself is never opened. */
function logTouchedAt(path: string | null, codexHome: string): number | null {
  if (!path || !isAbsolute(path)) return null;
  const full = resolve(path);
  if (!full.startsWith(codexHome + sep)) return null;
  return statSync(full, { throwIfNoEntry: false })?.mtimeMs ?? null;
}

export function readCodexChats(file: string, now: number, limit = CHAT_LIMIT): ReaderResult {
  if (!existsSync(file)) return { state: 'missing' };
  const db = openReadOnly(file);
  try {
    const columns = need(db, 'codex', 'threads', CODEX_REQUIRED);
    const rows = db.prepare(codexQuery(columns)).all(limit);
    const repos = new RepoLookup();
    const home = resolve(dirname(file));
    return {
      state: 'ready',
      chats: rows.map((r): RawChat => {
        const updatedAt = toMillis(r.updated_at);
        const touched = logTouchedAt(text(r.rollout_path), home);
        const activity = Math.max(updatedAt ?? 0, touched ?? 0);
        const cwd = realFolder(text(r.cwd));
        return {
          id: String(r.id), app: 'codex', title: chatTitle(text(r.name), text(r.title)),
          state: activity && now - activity < WORKING_MS ? 'working' : 'idle',
          updatedAt: activity || null, cwd, repo: repos.repoFor(text(r.git_origin_url), cwd),
        };
      }),
    };
  } finally {
    db.close();
  }
}

// ---------------- T3 Code ----------------

const T3_WORKING = new Set(['running', 'active', 'starting', 'preparing']);
const T3_FAILED = new Set(['failed', 'error']);

const SUBAGENT = "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END";

/**
 * The 200 newest threads first, then two indexed lookups for each of those only: the latest run's status
 * (thread_id, ordinal index) and whether a request is waiting (thread_id, status index). The subagent filter uses
 * the same expression as T3's partial index on recent threads so the newest-first scan stays on that index.
 */
export const T3_V2_QUERY = `WITH recent AS (
    SELECT thread_id, project_id, title, updated_at,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END AS worktree_path
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL AND thread_id NOT LIKE 'thread:provider:%'
      AND (${SUBAGENT}) IS NOT 'subagent'
    ORDER BY updated_at DESC LIMIT ?)
  SELECT recent.thread_id, recent.title, recent.updated_at, recent.worktree_path, p.workspace_root,
    (SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id = recent.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS run_status,
    EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests q WHERE q.thread_id = recent.thread_id AND q.status = 'pending') AS pending
  FROM recent LEFT JOIN projection_projects p ON p.project_id = recent.project_id
  ORDER BY recent.updated_at DESC`;

export const T3_LEGACY_QUERY = `WITH recent AS (
    SELECT thread_id, project_id, title, updated_at, worktree_path, pending_approval_count + pending_user_input_count AS pending
    FROM projection_threads WHERE archived_at IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?)
  SELECT recent.thread_id, recent.title, recent.updated_at, recent.worktree_path, p.workspace_root, s.status AS run_status, recent.pending
  FROM recent LEFT JOIN projection_projects p ON p.project_id = recent.project_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id = recent.thread_id
  ORDER BY recent.updated_at DESC`;

function t3Shape(db: DatabaseSync): 'v2' | 'legacy' {
  const tables = tableNames(db);
  const projects = ['project_id', 'workspace_root'];
  if (tables.has('orchestration_v2_projection_threads')) {
    need(db, 't3', 'orchestration_v2_projection_threads', ['thread_id', 'project_id', 'title', 'updated_at', 'archived_at', 'deleted_at', 'payload_json']);
    need(db, 't3', 'projection_projects', projects);
    need(db, 't3', 'orchestration_v2_projection_runs', ['thread_id', 'ordinal', 'status']);
    need(db, 't3', 'orchestration_v2_projection_runtime_requests', ['thread_id', 'status']);
    return 'v2';
  }
  if (tables.has('projection_threads')) {
    need(db, 't3', 'projection_threads', ['thread_id', 'project_id', 'title', 'updated_at', 'archived_at', 'deleted_at', 'worktree_path',
      'pending_approval_count', 'pending_user_input_count']);
    need(db, 't3', 'projection_projects', projects);
    need(db, 't3', 'projection_thread_sessions', ['thread_id', 'status']);
    return 'legacy';
  }
  throw new ShapeError('t3');
}

function t3State(pending: SQLOutputValue | undefined, status: string | null, updatedAt: number | null, now: number): ChatState {
  if (Number(pending ?? 0) > 0) return 'needs_you';
  if (status && T3_FAILED.has(status)) return 'error';
  if ((status && T3_WORKING.has(status)) || (updatedAt !== null && now - updatedAt < WORKING_MS)) return 'working';
  return 'idle';
}

export function readT3Chats(file: string, now: number, limit = CHAT_LIMIT): ReaderResult {
  if (!existsSync(file)) return { state: 'missing' };
  const db = openReadOnly(file);
  try {
    const rows = db.prepare(t3Shape(db) === 'v2' ? T3_V2_QUERY : T3_LEGACY_QUERY).all(limit);
    const repos = new RepoLookup();
    return {
      state: 'ready',
      chats: rows.map((r): RawChat => {
        const updatedAt = toMillis(r.updated_at);
        const cwd = realFolder(text(r.worktree_path) ?? text(r.workspace_root));
        return {
          id: String(r.thread_id), app: 't3', title: chatTitle(text(r.title)),
          state: t3State(r.pending, text(r.run_status), updatedAt, now), updatedAt, cwd, repo: repos.repoFor(null, cwd),
        };
      }),
    };
  } finally {
    db.close();
  }
}

export function readChats(app: ChatApp, file: string, now: number, limit = CHAT_LIMIT): ReaderResult {
  try {
    return app === 'codex' ? readCodexChats(file, now, limit) : readT3Chats(file, now, limit);
  } catch (err) {
    if (err instanceof ShapeError) return { state: 'error', message: err.message };
    // SQLite's own wording, with any path removed: the page must not see where files live.
    const reason = (err as Error).message.replace(/\/[^\s'"]+/g, '…').slice(0, 160);
    return { state: 'error', message: `The ${LABEL[app]} chat database could not be read (${reason}).` };
  }
}
