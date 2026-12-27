import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import type { Client } from './api.ts';
import { mainRepoRoot, projectIdFor, repoRoot } from './git.ts';
import { paths, machineId } from './paths.ts';
import { clip, sha1 } from './text.ts';
import { claudeSessionName, nativeSessionName } from './hookclient.ts';
import { joinFor } from './hub-connections.ts';
import { relayHubId } from './join-link.ts';
import { joinedNotice } from './joined.ts';
import { editedByOther, noteEdits } from './local-edits.ts';

/**
 * Hooks are the cheapest way to coordinate an interactive agent: they run outside the model, so they cost no
 * tool calls and add context only when there is something new. One set of handlers serves Claude Code and Codex
 * (same JSON shapes). Every handler fails open: if the hub is down or anything goes wrong, the agent carries on.
 *
 * On a joined computer the hub is behind a relay. Session start and prompts ask it as they do here. Edits look at what
 * other sessions on the same computer did, and the hub hears about them once a minute.
 */

export interface HookInput {
  cwd?: string;
  session_id?: string;
  hook_event_name?: string;
  source?: string;
  tool_name?: string;
  tool_input?: { file_path?: string; notebook_path?: string; command?: string; path?: string };
}

export interface HookResult {
  code: number;
  stdout?: string;
  stderr?: string;
}

/** The hub for a project, or null when there is none for it here. */
type ClientFactory = (projectId: string | null) => Promise<Client | null>;

export function parseHookInput(stdin: string): HookInput | null {
  try {
    return JSON.parse(stdin) as HookInput;
  } catch {
    return null;
  }
}

/** Files a tool call is about to write: Claude-style file_path, or the paths in a Codex apply_patch. */
export function editedPaths(input: HookInput): string[] {
  const ti = input.tool_input ?? {};
  const out = new Set<string>();
  for (const p of [ti.file_path, ti.notebook_path, ti.path]) if (typeof p === 'string' && p) out.add(p);
  if (typeof ti.command === 'string' && /\*\*\* (Begin Patch|Update File|Add File)/.test(ti.command)) {
    for (const m of ti.command.matchAll(/^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/gm)) out.add(m[1]!.trim());
  }
  return [...out];
}

interface RepoInfo {
  checkout: string | null;
  root: string | null;
  projectId: string | null;
  managed: boolean;
  at: number;
}

/**
 * Which repo (and Yardmaster project) a folder belongs to rarely changes, but finding out costs three git
 * processes and a hub request. Hooks run on every prompt and edit, so the answer is cached per folder:
 * managed repos for 30 minutes, everything else for 2 (so a fresh `ym init` is noticed quickly).
 */
function repoCachePath(): string {
  return join(paths.tmp(), 'hook-repos.json');
}

function readRepoCache(): Record<string, RepoInfo> {
  try {
    return JSON.parse(readFileSync(repoCachePath(), 'utf8')) as Record<string, RepoInfo>;
  } catch {
    return {};
  }
}

async function repoInfo(cwd: string, client: ClientFactory): Promise<{ info: RepoInfo; c: Client | null }> {
  const cache = readRepoCache();
  const hit = cache[cwd];
  const ttl = hit?.managed ? 30 * 60_000 : 2 * 60_000;
  if (hit && Date.now() - hit.at < ttl) return { info: hit, c: hit.managed ? await client(hit.projectId) : null };
  const [checkout, root] = await Promise.all([repoRoot(cwd), mainRepoRoot(cwd)]);
  const projectId = checkout && root ? await projectIdFor(root).catch(() => null) : null;
  const c = checkout && root ? await client(projectId) : null;
  // Joining a project says that its hub manages it, so there is nothing to ask.
  const managed = c && projectId ? joinedTo(projectId) !== null || await c['project.resolve']({ projectId }).then(() => true, () => false) : false;
  const info: RepoInfo = { checkout, root, projectId, managed, at: Date.now() };
  // The hub being unreachable says nothing about the repo, so don't remember that.
  if (c || !checkout) {
    cache[cwd] = info;
    const entries = Object.entries(cache).sort((a, b) => b[1].at - a[1].at).slice(0, 200);
    writeFileSync(repoCachePath(), JSON.stringify(Object.fromEntries(entries)));
  }
  return { info, c };
}

const joinedTo = (projectId: string) => (process.env.YARDMASTER_HUB ? null : joinFor(projectId));

interface HookContext {
  c: Client; cwd: string; checkout: string; root: string; projectId: string; sessionName: string;
  /** The hub is reached through a relay, where every connection counts. */
  far: boolean;
  /** Registers this session with the hub, and returns its id there. */
  session: () => Promise<string>;
}

async function context(input: HookInput, client: ClientFactory): Promise<HookContext | null> {
  if (process.env.YARDMASTER_TASK_ID) return null; // background agents are briefed and isolated already
  const cwd = real(input.cwd ?? process.cwd());
  const { info, c } = await repoInfo(cwd, client);
  if (!info.managed || !info.checkout || !info.root || !info.projectId || !c) return null;
  const { checkout, root, projectId } = info;
  // Claude Code gives its tools the same id. A different client started from its shell inherits the variable but reports
  // its own session id here, so it keeps its own identity.
  const claude = input.session_id && process.env.CLAUDE_CODE_SESSION_ID === input.session_id;
  const sessionName = nativeSessionName(claude ? claudeSessionName(input.session_id!) : `hook-${sha1(input.session_id ?? String(process.ppid)).slice(0, 8)}`);
  const joined = joinedTo(projectId);
  return { c, cwd, checkout, root, projectId, sessionName, far: joined !== null && relayHubId(joined.hub) !== null,
    session: () => c['session.register']({ name: sessionName, agent: 'hooked-agent', projectId, cwd, machineId: machineId() }) };
}

/** Physical path, so /tmp vs /private/tmp (or any symlinked folder) can't hide a file from its repo. */
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    // A file about to be created doesn't exist yet: resolve its folder instead.
    try {
      return join(realpathSync(dirname(p)), basename(p));
    } catch {
      return p;
    }
  }
}

function relToRoot(root: string, cwd: string, f: string): string {
  return relative(root, real(isAbsolute(f) ? f : join(cwd, f)));
}

function contextOutput(event: string, text: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
}

/** Block an edit only when another agent genuinely holds the file. */
export async function preEdit(input: HookInput, client: ClientFactory): Promise<HookResult> {
  const files = editedPaths(input);
  if (!files.length) return { code: 0 };
  const ctx = await context(input, client);
  if (!ctx) return { code: 0 };
  // Separate worktrees don't share files; any overlap surfaces at merge time instead.
  if (ctx.checkout !== ctx.root) return { code: 0 };
  const rel = files.map((f) => relToRoot(ctx.root, ctx.cwd, f));
  if (ctx.far) {
    const here = editedByOther(ctx.projectId, ctx.sessionName, rel);
    if (!here) return { code: 0 };
    // Only a session whose tools share its name can release what it changed.
    const mine = here.session.startsWith('hook-') ? '' : ' If that was you (for example before /clear), call yard_release_files, then edit.';
    return { code: 2, stderr: `Yardmaster: ${here.path} was just changed by another agent session on this computer (${here.session}).${mine} ${mine ? 'If it was not you, work' : 'Work'} on something else for now, or ask the user.` };
  }
  // Registration returns the exact project/machine identity; other sessions in this folder remain independent.
  const other = await ctx.c['hook.check']({ projectId: ctx.projectId, paths: rel, cwd: ctx.cwd, sessionId: await ctx.session() });
  if (!other) return { code: 0 };
  const blocked = `Yardmaster: ${other.path} is being changed by ${other.holder} (${other.detail}).`;
  const otherwise = 'work on something else for now, or ask the user. The yard_who and yard_send tools help coordinate.';
  if (!other.toolSession) return { code: 2, stderr: `${blocked} ${otherwise[0]!.toUpperCase()}${otherwise.slice(1)}` };
  const mine = other.detail.startsWith('task ')
    ? 'A Yardmaster tool session in this folder took that task. If that is you (for example before /clear) and the work is committed, hand it in with yard_finish_task. If not, call yard_finish_task with outcome "failed", then edit, or let a background agent do it with yard_control retry.'
    : 'That is a Yardmaster tool session in this folder. If that is you (for example before /clear), call yard_release_files, then edit.';
  return { code: 2, stderr: `${blocked} ${mine} If it is not you, ${otherwise}` };
}

/** Reserve what this session just edited, so background agents leave it alone. No tool call, no tokens. */
export async function postEdit(input: HookInput, client: ClientFactory): Promise<HookResult> {
  const files = editedPaths(input);
  if (!files.length) return { code: 0 };
  const ctx = await context(input, client);
  if (!ctx || ctx.checkout !== ctx.root) return { code: 0 };
  const rel = files.map((f) => relToRoot(ctx.root, ctx.cwd, f)).filter((f) => !f.startsWith('..'));
  if (!rel.length) return { code: 0 };
  const tell = ctx.far ? noteEdits(ctx.projectId, ctx.sessionName, rel) : rel;
  const text = tell.length ? await reserve(ctx, tell) : null;
  return text ? { code: 0, stdout: contextOutput('PostToolUse', text) } : { code: 0 };
}

/** Returns what to tell the agent when someone else changes one of these files too. */
async function reserve(ctx: HookContext, paths: string[]): Promise<string | null> {
  const r = await ctx.c['hook.reserve']({ projectId: ctx.projectId, sessionName: ctx.sessionName, cwd: ctx.cwd, paths, machineId: machineId() });
  const why = (c: { reason: string | null }) => (c.reason ? ` (${c.reason})` : '');
  const [here] = r.ok ? [] : r.conflicts;
  if (here) return `Heads up from Yardmaster: ${here.pattern} is also being changed by ${here.holder}${why(here)}. Coordinate before editing it further.`;
  const [there] = r.elsewhere ?? [];
  return there ? `Heads up from Yardmaster: ${there.pattern} is also being changed on ${there.machine} by ${there.holder}${why(there)}. That is a separate copy, so you can go on, but the two changes will have to be merged. Coordinate with yard_send.` : null;
}

const INTRO = 'Yardmaster coordinates the coding agents on this project and reserves files you edit. Separate parts? yard_add_tasks, keep one part, yard_wait, tell the user, ask, then run `ym land`. No yard_ tools? Use `ym call`.';

/** Session start: a short briefing (board + the repo's most useful lessons). Re-sent after compaction. */
export async function sessionStart(input: HookInput, client: ClientFactory): Promise<HookResult> {
  const say = (text: string) => ({ code: 0, stdout: contextOutput('SessionStart', text) });
  const ctx = await context(input, client);
  if (!ctx) {
    const { info, c } = await repoInfo(real(input.cwd ?? process.cwd()), client);
    const notice = c || !info.projectId || process.env.YARDMASTER_TASK_ID ? null : joinedNotice(info.projectId);
    return notice ? say(notice) : { code: 0 };
  }
  try {
    const [board, all] = await Promise.all([ctx.c['board.text']({ projectId: ctx.projectId }), ctx.c['lesson.list']({ projectId: ctx.projectId }), ctx.session()]);
    const lessons = all.filter((l) => l.source === 'you' || l.source === 'review').slice(0, 3);
    remember(input, board);
    const parts = [INTRO, `Now: ${clip(board, 900)}`];
    if (lessons.length) parts.push(`Lessons for this project:\n${lessons.map((l) => `- ${clip(l.text, 200)}`).join('\n')}`);
    return say(parts.join('\n\n'));
  } catch (err) {
    if (!ctx.far) throw err;
    return say(`Yardmaster's hub is on another computer and does not answer now: ${(err as Error).message} Work as usual. The yard_ tools work again when it is back.`);
  }
}

/** Before each prompt: only what changed on the board since this session last heard, and nothing if nothing did. */
export async function promptSubmit(input: HookInput, client: ClientFactory): Promise<HookResult> {
  const ctx = await context(input, client);
  if (!ctx) return { code: 0 };
  // Edits that the hub has not heard about yet travel on the same connection.
  const untold = ctx.far ? noteEdits(ctx.projectId, ctx.sessionName, []) : [];
  const [board] = await Promise.all([ctx.c['board.text']({ projectId: ctx.projectId }), untold.length ? reserve(ctx, untold) : ctx.session()]);
  const prev = recall(input);
  remember(input, board);
  if (prev === null) return { code: 0 };
  const before = new Set(prev.split('\n'));
  const fresh = board.split('\n').filter((l) => !before.has(l) && !/^(?:Tasks|Machines):/.test(l));
  if (!fresh.length) return { code: 0 };
  return { code: 0, stdout: contextOutput('UserPromptSubmit', `Yardmaster update:\n${clip(fresh.join('\n'), 800)}`) };
}

function stateFile(input: HookInput): string {
  return join(paths.tmp(), `hook-${sha1(input.session_id ?? String(process.ppid)).slice(0, 12)}.txt`);
}

function remember(input: HookInput, board: string): void {
  writeFileSync(stateFile(input), board);
}

function recall(input: HookInput): string | null {
  const f = stateFile(input);
  return existsSync(f) ? readFileSync(f, 'utf8') : null;
}

/** Shorter than the time the agent gives each hook (src/connect.ts), so a slow hub costs a moment and never an error. */
const WITHIN_MS: Record<string, number> = { 'session-start': 8_000, prompt: 3_500, 'pre-edit': 4_000, 'claude-pretool': 4_000, 'post-edit': 8_000 };

export const HOOK_EVENTS = ['session-start', 'prompt', 'pre-edit', 'post-edit'] as const;

export async function runHook(event: string, stdin: string, client: ClientFactory): Promise<HookResult> {
  const input = parseHookInput(stdin);
  if (!input) return { code: 0 };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<HookResult>((resolve) => { timer = setTimeout(() => resolve({ code: 0 }), WITHIN_MS[event] ?? 8_000); });
  try { return await Promise.race([answer(event, input, client), late]); }
  finally { clearTimeout(timer); }
}

async function answer(event: string, input: HookInput, client: ClientFactory): Promise<HookResult> {
  try {
    switch (event) {
      case 'pre-edit':
      case 'claude-pretool':
        return await preEdit(input, client);
      case 'post-edit':
        return await postEdit(input, client);
      case 'session-start':
        return await sessionStart(input, client);
      case 'prompt':
        return await promptSubmit(input, client);
      default:
        return { code: 0 };
    }
  } catch (err) {
    if (process.env.YARDMASTER_DEBUG) console.error('hook error', err);
    return { code: 0 };
  }
}

/** Kept for older settings files that call `ym hook claude-pretool`. */
export async function claudePreTool(stdin: string, client: ClientFactory): Promise<{ code: number; message?: string }> {
  const r = await runHook('pre-edit', stdin, client);
  return { code: r.code, message: r.stderr };
}
