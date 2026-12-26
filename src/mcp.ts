import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Client } from './api.ts';
import { mainRepoRoot, projectIdFor, repoRoot } from './git.ts';
import { asksPlace, isSettled, NewTaskSchema } from './types.ts';
import { clip, formatUsd } from './text.ts';
import { machineId } from './paths.ts';
import { VERSION } from './version.ts';
import { claudeSessionName, nativeSessionName } from './hookclient.ts';
import { oneHub, type HubLink, type Hubs } from './hub-connections.ts';
import { handInFromHere } from './handoff-client.ts';
import { releaseEdits } from './local-edits.ts';
import { literalPattern, scopesOverlap } from './scope.ts';
import { evidenceLine } from './device-evidence.ts';
import { describeOwned } from './leases.ts';

/**
 * The MCP server is how Yardmaster meets people inside the agent they already use. Any MCP client
 * (Claude Code, Codex, Cursor, OpenCode, Gemini CLI, T3 Code through its agents) gets a small set of
 * coordination tools. Outputs are short plain text on purpose: every token here is paid for by the user.
 */

export const INSTRUCTIONS = `Yardmaster runs other coding agents on this project in their own copies and checks their work.
- Two or more separate parts? yard_add_tasks once, listing the files each changes. Keep one part yourself. "on" picks a computer from yard_status.
- yard_wait for the rest. On a problem: yard_task, then yard_control redirect with a note.
- Tell the user what changed, ask, then run \`ym land\`. Until then it is not in their branch.
- yard_learn saves what the next agent should know.`;

type SessionRegistration = HubLink & { identity: string; cwd: string; at: number };
/** Who this connection is for a task, and where to ask about it. */
type TaskHome = HubLink & { identity: string; id?: string };
type Ctx = {
  /** The one hub for everything, or `hubs` to choose it for each project. */
  client?: Client; hubs?: Hubs; cwd: string; identity: string; agentName: string | null; profile?: 'full' | 'minimal';
  claims?: Map<string, number>; claimOwners?: Map<string, string>;
  claimSources?: Map<string, string>;
  /**
   * Present for interactive connections, whose canonical identity is registered separately for each project. A function
   * when the name depends on which client connected, which is only known once it has introduced itself.
   */
  sessionName?: string | (() => string);
  sessions?: Map<string | null, SessionRegistration>;
  /** Tasks added or taken here. Their ids alone do not say which hub they are on. */
  homes?: Map<string, TaskHome>;
};

const hubFor = (ctx: Ctx, projectId: string | null): Promise<HubLink> => (ctx.hubs ?? oneHub(ctx.client!)).for(projectId);
/** A hub behind a relay hears about a session this often, and the others every minute. */
const REGISTER_MS = 60_000;
const REGISTER_FAR_MS = 5 * REGISTER_MS;

const sessionNameOf = (ctx: Ctx): string | undefined => (typeof ctx.sessionName === 'function' ? ctx.sessionName() : ctx.sessionName);

/**
 * The identity of an interactive MCP connection. Claude Code starts its MCP servers with the id its hooks get, so both
 * can share one identity. The id is also inherited by any other client started from a Claude Code shell, so it counts
 * only when the connected client says it is Claude Code.
 */
export function mcpSessionName(fallback: string, claudeSession: string | undefined, client: string | undefined): string {
  return nativeSessionName(claudeSession && /^claude/i.test(client ?? '') ? claudeSessionName(claudeSession) : fallback);
}

/** The checkout a call is about: the folder it names, else where this server runs, else the folder Claude Code opened. */
async function checkoutFor(ctx: Ctx, repo?: string): Promise<string | null> {
  const inside = async (path: string) => (existsSync(path) ? await repoRoot(path) : null);
  if (repo) return await inside(repo);
  // The working folder comes first: in a linked worktree the project folder would be the wrong checkout. A background
  // task never falls back to it, because its own copy is the only one it may touch.
  const opened = process.env.YARDMASTER_TASK_ID ? undefined : process.env.CLAUDE_PROJECT_DIR;
  return (await inside(ctx.cwd)) ?? (opened ? await inside(opened) : null);
}

type Here = HubLink & { id: string; root: string; identity: string; checkout: string };

async function projectId(ctx: Ctx, repo?: string): Promise<Here> {
  const cwd = await checkoutFor(ctx, repo);
  const root = cwd && await mainRepoRoot(cwd);
  if (!cwd || !root) throw new Error('I could not tell which project you mean. Call this again with repo set to the full path of the project folder.');
  const id = await projectIdFor(root);
  const { client, joined } = await hubFor(ctx, id);
  if (!joined) {
    try {
      await client['project.resolve']({ projectId: id });
    } catch {
      await client['project.register']({ cwd: root });
    }
  }
  return { client, joined, id, root, identity: await sessionIn(ctx, id, cwd, { client, joined }), checkout: cwd };
}

async function sessionIn(ctx: Ctx, id: string, cwd: string, link: HubLink): Promise<string> {
  const name = sessionNameOf(ctx);
  if (!name) return ctx.identity;
  const known = ctx.sessions?.get(id);
  // Every request to a hub behind a relay counts there, and this one says nothing new.
  if (link.joined && known?.client === link.client && known.cwd === cwd && Date.now() - known.at < REGISTER_FAR_MS) return known.identity;
  const identity = await link.client['session.register']({ name, agent: ctx.agentName, projectId: id, cwd, machineId: machineId() });
  (ctx.sessions ??= new Map()).set(id, { ...link, identity, cwd, at: Date.now() });
  return identity;
}

/** Where a task is: remembered when it was added or taken here, else the hub of the project folder. */
async function taskHome(ctx: Ctx, id: string, repo?: string): Promise<TaskHome> {
  const known = ctx.homes?.get(id);
  if (known && !repo) return known;
  const cwd = await checkoutFor(ctx, repo), root = cwd && await mainRepoRoot(cwd);
  const link = await hubFor(ctx, root ? await projectIdFor(root) : null);
  return link.joined ? await projectId(ctx, repo) : { ...link, identity: ctx.identity };
}

const remember = (ctx: Ctx, ids: string[], { client, joined, identity }: TaskHome): void => { for (const id of ids) (ctx.homes ??= new Map()).set(id, { client, joined, identity }); };

/**
 * Tasks of several hubs are waited for together. The first one that finishes anywhere ends it. A hub that does not
 * answer must not hide what the others say, so its tasks come back in `away` with the reason.
 */
async function waitForAny(ctx: Ctx, ids: string[], timeoutSec: number, repo?: string) {
  const at = new Map<Client, string[]>(), away: { ids: string[]; error: unknown }[] = [];
  for (const id of ids) {
    try { const { client } = await taskHome(ctx, id, repo); at.set(client, [...at.get(client) ?? [], id]); }
    catch (error) { away.push({ ids: [id], error }); }
  }
  const wait = (sec: number) => [...at].map(([client, some]) => client['task.wait']({ ids: some, timeoutSec: sec, until: 'any' }));
  if (at.size > 1) await Promise.any(wait(timeoutSec)).catch(() => undefined);
  const groups = [...at.values()], answers = await Promise.allSettled(wait(at.size > 1 ? 0 : timeoutSec));
  const tasks = answers.flatMap((a, i) => {
    if (a.status === 'fulfilled') return a.value;
    away.push({ ids: groups[i]!, error: a.reason });
    return [];
  });
  if (!tasks.length && away[0]) throw away[0].error;
  return { tasks, away };
}

/** Only the owner can settle this, so an agent that keeps retrying would never get further. */
const waitsForPlace = (ids: string) => `Waiting for the user to let it run on another computer: ${ids}. Tell them. They approve it on the hub computer or in the dashboard.`;

const inProject = (root: string, paths: string[]): string[] => paths.map((x) => (x.startsWith('/') ? relative(root, x) : x));

const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] });
const fail = (err: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${(err as Error).message}` }], isError: true });

export interface Tool {
  description: string;
  schema: z.ZodObject;
  run: (args: unknown) => Promise<string>;
  readOnly: boolean;
}

/** Every tool by name. The MCP server and `ym call` both use this, so they accept and do the same things. */
export function buildTools(ctx: Ctx): Map<string, Tool> {
  const claims = ctx.claims ?? new Map<string, number>();
  const claimOwners = ctx.claimOwners ??= new Map<string, string>();
  const claimSources = ctx.claimSources ??= new Map<string, string>();
  const repoArg = { repo: z.string().optional().describe('Full path of the project folder, if a call asks for it.') };

  const handlers = new Map<string, Tool>();
  const READ_ONLY = new Set(['yard_status', 'yard_wait', 'yard_task', 'yard_who', 'yard_inbox', 'yard_devices']);
  const tool = <S extends z.ZodObject>(name: string, description: string, schema: S, run: (args: z.infer<S>) => Promise<string>) => {
    handlers.set(name, { description, schema, run: (a) => run(a as z.infer<S>), readOnly: READ_ONLY.has(name) });
  };

  tool('yard_status', 'What every agent is doing here, what is waiting and why, which computers run tasks, and what needs the user.', z.object(repoArg), async (a) => {
    const p = await projectId(ctx, a.repo);
    return await p.client['board.text']({ projectId: p.id });
  });

  tool(
    'yard_add_tasks',
    'Queue work for background agents. Use it when a request has two or more parts in different files. Each task runs in its own copy; tasks with overlapping "files" never run at once; "after" orders them; "key" names a task for "after"; "on" picks a computer from yard_status. ' +
      'The other agent cannot see this chat, so "prompt" must hold everything it needs. Give every task a "feature" (what a person will be able to do, for example "Renters can pay a deposit"; the same name for tasks that build the same thing) and an "outcome" (one sentence on what the owner will see), in plain words, never PR, CI, merge or refactor.',
    z.object({ tasks: z.array(NewTaskSchema).min(1).max(30), ...repoArg }),
    async (a) => {
      const p = await projectId(ctx, a.repo);
      const r = await p.client['task.add']({ projectId: p.id, tasks: a.tasks, createdBy: p.identity });
      remember(ctx, [...r.created.map((t) => t.id), ...r.duplicates.map((d) => d.existing)], p);
      const lines = r.created.map((t) => `+ ${t.id} ${clip(t.title, 70)} [${t.tier}${t.scope.length ? `; ${t.scope.join(', ')}` : ''}]`);
      for (const d of r.duplicates) lines.push(`= skipped "${clip(d.title, 50)}": same as ${d.existing}`);
      const asks = r.created.filter((t) => t.place_pending).map((t) => t.id);
      if (asks.length) lines.push(waitsForPlace(asks.join(', ')));
      lines.push('Do your own part, then call yard_wait with these ids.');
      return lines.join('\n');
    },
  );

  tool('yard_wait', 'Wait until any task finishes or needs help. Then call again with only the ids it lists as still working.', z.object({ ids: z.array(z.string()).min(1).max(30), timeoutSec: z.number().min(1).max(300).default(50), ...repoArg }), async (a) => {
    const { tasks: rs, away } = await waitForAny(ctx, a.ids, a.timeoutSec, a.repo);
    const lines = rs.map((t) => `${t.id} [${'label' in t ? t.label : t.status}] ${'summary' in t && t.summary ? clip(t.summary, 200) : ''}${'attention' in t && t.attention ? ` ! ${clip(t.attention, 200)}` : ''}${'waiting' in t && t.waiting ? ` (${t.waiting})` : ''}`);
    const idsWhere = (pred: (t: (typeof rs)[number]) => boolean) => rs.filter(pred).map((t) => t.id).join(', ');
    // Worked out here and not by the hub, which can still run the version before this one.
    const working = idsWhere((t) => !isSettled(t));
    const forPlace = (t: (typeof rs)[number]) => 'asksPlace' in t && t.asksPlace === true;
    const place = idsWhere(forPlace);
    const trouble = idsWhere((t) => ['needs_human', 'failed'].includes(t.status) && !forPlace(t));
    const approval = idsWhere((t) => t.status === 'ready' && isSettled(t));
    if (trouble) lines.push(`Needs a look: ${trouble}. Read yard_task, then yard_control redirect or retry with a note. If it fails again, ask the user.`);
    if (place) lines.push(waitsForPlace(place));
    if (approval) lines.push(`Waiting for the user: ${approval}. Show them the change, and approve with yard_control only if they agree.`);
    if (working) lines.push(`Still working: ${working}. Call yard_wait again with only these ids.`);
    for (const a of away) lines.push(`Not known now: ${a.ids.join(', ')}. ${(a.error as Error).message}`);
    if (rs.some((t) => t.status === 'done')) lines.push("Finished code is not in the user's branch yet. Tell them what changed, ask, then run `ym land`.");
    return lines.join('\n');
  });

  tool('yard_task', 'Details for one task: status, why it is waiting, summary, last error, branch.', z.object({ id: z.string(), ...repoArg }), async (a) => {
    const { client } = await taskHome(ctx, a.id, a.repo);
    const d = await client['task.get']({ id: a.id });
    const t = d.task;
    const run = d.runs.at(-1);
    return [
      `${t.id} "${t.title}" [${d.label}] attempt ${t.attempts}/${t.max_attempts}, ${formatUsd(t.cost_usd)}${run ? `, ${run.agent}${run.model ? `/${run.model}` : ''}` : ''}`,
      d.waiting ? `waiting: ${d.waiting}` : '',
      t.attention ? `needs: ${clip(t.attention, 400)}` : '',
      t.summary ? `summary: ${clip(t.summary, 400)}` : '',
      t.last_error && !t.attention ? `last error: ${clip(t.last_error, 400)}` : '',
      t.branch ? `branch: ${t.branch}${t.worktree ? ` (worktree ${t.worktree})` : ''}` : '',
      d.deps.length ? `after: ${d.deps.map((x) => `${x.id}[${x.status}]`).join(', ')}` : '',
    ].filter(Boolean).join('\n');
  });

  tool('yard_devices', 'Device verification for a task or this repo: simulator/build/physical-device leases on the hub machine and evidence (commit, artifact sha256, device, runtime). A simulator pass never counts as a physical-device pass.', z.object({ taskId: z.string().regex(/^t-[a-z0-9]+$/).optional(), ...repoArg }), async (a) => {
    const here: TaskHome = a.taskId ? await taskHome(ctx, a.taskId, a.repo) : await projectId(ctx, a.repo);
    if (here.joined) throw new Error('Devices are on the hub computer, so only agents there can see them. The checks of a task that uses them run there too.');
    const d = await here.client['devices.status']({ projectId: here.id, taskId: a.taskId, limit: 5 });
    const leases = d.leases.map((l) => `- ${l.pool} ${l.state}${l.position ? ` #${l.position}` : ''} ${l.holder}${l.owned.length ? ` (owns ${l.owned.map(describeOwned).join(', ')})` : ''}`);
    const evidence = d.evidence.map(({ evidence: e, receiptPath }) => `${evidenceLine(e)}\n  ${clip(e.summary, 300)}${receiptPath ? `\n  receipt ${receiptPath}` : ''}`);
    return [leases.length ? `Leases on ${d.machineId}:\n${leases.join('\n')}` : `No device leases on ${d.machineId}.`,
      evidence.length ? evidence.join('\n') : 'No device evidence recorded yet.'].join('\n');
  });

  tool('yard_claim_files', 'Reserve files before you edit them. Only needed when hooks do not reserve them for you. Says who holds them if taken.', z.object({ patterns: z.array(z.string()).min(1), reason: z.string().optional(), minutes: z.number().min(1).max(480).default(30), ...repoArg }), async (a) => {
    const p = await projectId(ctx, a.repo);
    const patterns = inProject(p.root, a.patterns);
    const r = await p.client['lock.claim']({ projectId: p.id, holder: p.identity, patterns, reason: a.reason ?? null, ttlMinutes: a.minutes });
    // A hub from before this says nothing about other computers.
    const elsewhere = (r.elsewhere ?? []).map((c) => `\nAlso being changed on ${c.machine}: ${c.pattern} by ${c.holder}. That is a separate copy, so go on, but the changes will have to be merged. Coordinate with yard_send.`).join('');
    if (r.ok) return `Reserved ${patterns.join(', ')} for ${a.minutes} min.${elsewhere}`;
    return `Not reserved. Taken:\n${r.conflicts.map((c) => `- ${c.pattern} by ${c.holder}${c.reason ? ` (${c.reason})` : ''}`).join('\n')}\nWork on something else, or coordinate with yard_send.`;
  });

  tool('yard_release_files', 'Release files you reserved (all of them if none listed).', z.object({ patterns: z.array(z.string()).optional(), ...repoArg }), async (a) => {
    const p = await projectId(ctx, a.repo);
    const patterns = a.patterns && inProject(p.root, a.patterns);
    // Between a joined computer and its hub, edits are noted here first.
    const name = p.joined ? sessionNameOf(ctx) : undefined;
    const edited = name ? releaseEdits(p.id, name, (file) => !patterns?.length || scopesOverlap(patterns, [literalPattern(file)]).length > 0) : 0;
    const n = await p.client['lock.release']({ projectId: p.id, holder: p.identity, patterns });
    return `Released ${n} reservation(s).${edited ? ` Other sessions on this computer may edit ${edited} file(s) you changed.` : ''}`;
  });

  tool('yard_who', 'Who is working on these paths right now?', z.object({ paths: z.array(z.string()).min(1), ...repoArg }), async (a) => {
    const p = await projectId(ctx, a.repo);
    const r = await p.client['lock.check']({ projectId: p.id, paths: inProject(p.root, a.paths) });
    return r.length ? r.map((h) => `${h.path}: ${h.holder} (${h.detail})`).join('\n') : 'Nobody. Free to edit.';
  });

  tool('yard_take_task', 'Do a queued task yourself in this chat (the next one if no id), or take back one of yours that needs changes.', z.object({ id: z.string().optional(), ...repoArg }), async (a) => {
    const p = await projectId(ctx, a.repo);
    const t = await p.client['session.claim']({ sessionId: p.identity, projectId: p.id, taskId: a.id });
    if (!t) return 'Nothing is ready to take right now.';
    remember(ctx, [t.id], p);
    claims.set(t.id, t.generation);
    claimOwners.set(t.id, p.identity);
    claimSources.set(t.id, p.checkout);
    if (t.scope.length) await p.client['lock.claim']({ projectId: p.id, holder: p.identity, patterns: t.scope, reason: t.title, ttlMinutes: 60 }).catch(() => undefined);
    return `You have ${t.id}: ${t.title}\n${t.prompt !== t.title ? t.prompt + '\n' : ''}${t.scope.length ? `Files: ${t.scope.join(', ')}\n` : ''}When finished call yard_finish_task with a short summary${t.allow_no_changes ? '.' : ' and the committed local branch to verify.'}`;
  });

  tool('yard_finish_task', 'Submit a task this connection took. Code work requires a committed clean local branch for full checks, review and integration without rerunning coding. Only explicit allowNoChanges report/research tasks may finish without a branch.', z.object({ id: z.string(), summary: z.string(), outcome: z.enum(['done', 'failed']).default('done'), branch: z.string().optional() }), async (a) => {
    const generation = claims.get(a.id);
    if (generation === undefined) throw new Error('This connection has no captured claim for that task. Do not finish a claim owned by another or restarted connection; retry/reclaim it through Yardmaster first.');
    const home = await taskHome(ctx, a.id);
    const identity = claimOwners.get(a.id) ?? home.identity;
    const done = { sessionId: identity, taskId: a.id, generation, summary: a.summary, outcome: a.outcome };
    const joined = [...ctx.sessions?.values() ?? []].find((x) => x.identity === identity)?.joined;
    const submit = joined ? a.branch ? handInFromHere(joined, home.client, { ...done, branch: a.branch, checkout: claimSources.get(a.id)! }) : home.client['session.finish'](done)
      : home.client['session.finish']({ ...done, branch: a.branch, sourceCwd: claimSources.get(a.id) });
    const t = await submit.catch(async (error: unknown) => {
      // A rejected capture may have durably retired this generation. Never borrow a new one on retry/restart.
      const current = await home.client['task.peek']({ id: a.id }).catch(() => null);
      if (current && (current.generation !== generation || current.assignee !== identity || current.status !== 'running')) {
        claims.delete(a.id);
        claimOwners.delete(a.id);
        claimSources.delete(a.id);
      }
      throw error;
    });
    claims.delete(a.id);
    claimOwners.delete(a.id);
    claimSources.delete(a.id);
    const artifact = ['ready', 'merging'].includes(t.status) ? 'Native artifact passed checks; integration is pending.' : t.status === 'done' ? 'Native artifact completed integration.' : 'Native artifact captured; checks/review and integration are pending.';
    return `${t.id} is now ${t.status}.${a.branch ? ` ${artifact} Source branch/worktree are preserved.` : ' Reported outcome only; no automated verification claimed.'}`;
  });

  tool('yard_send', 'Leave a short note for a task id, a session, or "*" for everyone (handoffs, warnings about shared APIs).', z.object({ to: z.string(), body: z.string().max(2000), taskId: z.string().optional(), ...repoArg }), async (a) => {
    const p = await projectId(ctx, a.repo);
    await p.client['msg.send']({ projectId: p.id, from: p.identity, to: a.to, body: a.body, taskId: a.taskId });
    return 'Sent.';
  });

  tool('yard_inbox', 'Notes other agents left for you.', z.object(repoArg), async (a) => {
    const p = await projectId(ctx, a.repo);
    const msgs = await p.client['msg.inbox']({ projectId: p.id, reader: p.identity, aliases: process.env.YARDMASTER_TASK_ID ? [process.env.YARDMASTER_TASK_ID] : [] });
    return msgs.length ? msgs.map((m) => `${m.from}${m.machine ? ` on ${m.machine}` : ''}: ${m.body}`).join('\n') : 'No new notes.';
  });

  tool('yard_control', 'Steer a task. redirect (needs a note) when it goes the wrong way; retry (optional note) when it failed; approve merges it and needs the user\'s yes; also stop, cancel, prioritize.', z.object({ id: z.string(), action: z.enum(['retry', 'cancel', 'stop', 'approve', 'prioritize', 'redirect']), note: z.string().max(2000).optional(), ...repoArg }), async (a) => {
    const { client, identity } = await taskHome(ctx, a.id, a.repo);
    const t = await client['task.control']({ id: a.id, action: a.action, by: identity || 'agent', note: a.note });
    return `${t.id} is now ${t.status}.${asksPlace(t) ? ` ${waitsForPlace(t.id)}` : ''}`;
  });

  tool('yard_learn', 'Record something future agents on this repo should know (a required build step, a convention, a trap). It is added to the briefing of related tasks.', z.object({ text: z.string().min(12).max(1000), files: z.array(z.string()).default([]), ...repoArg }), async (a) => {
    const p = await projectId(ctx, a.repo);
    const l = await p.client['lesson.add']({ projectId: p.id, text: a.text, files: a.files, source: 'agent', taskId: process.env.YARDMASTER_TASK_ID ?? null });
    return l ? 'Saved. Related tasks will be briefed with it.' : 'Too short to be useful; add a bit more detail.';
  });

  return handlers;
}

export function buildMcpServer(ctx: Ctx, instructions = INSTRUCTIONS): McpServer {
  const handlers = buildTools(ctx);
  const server = new McpServer({ name: 'yardmaster', version: VERSION }, { instructions });

  // The SDK's overloads cannot infer through a generic schema parameter; the schema still validates every call at runtime.
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: { description: string; inputSchema: z.ZodObject; annotations?: Record<string, boolean> },
    cb: (args: unknown) => Promise<unknown>,
  ) => void;

  if (ctx.profile === 'minimal') {
    // One tool for clients that load every definition up front: a few hundred tokens instead of a dozen schemas.
    const names = [...handlers.keys()].map((n) => n.replace(/^yard_/, ''));
    register('yard', {
      description: `Coordinate with other coding agents on this repo. action is one of: ${names.join(', ')}. input holds that action's fields, e.g. {"action":"add_tasks","input":{"tasks":[{"title":"...","files":["src/x/**"]}]}}, {"action":"wait","input":{"ids":["t-1"]}}, {"action":"claim_files","input":{"patterns":["src/a.ts"]}}.`,
      inputSchema: z.object({ action: z.enum(names as [string, ...string[]]), input: z.record(z.string(), z.unknown()).default({}) }),
    }, async (raw) => {
      const { action, input } = raw as { action: string; input: Record<string, unknown> };
      const h = handlers.get(`yard_${action}`)!;
      const parsed = h.schema.safeParse(input);
      if (!parsed.success) return fail(new Error(z.prettifyError(parsed.error)));
      try {
        return text(await h.run(parsed.data));
      } catch (err) {
        return fail(err);
      }
    });
  } else {
    for (const [name, h] of handlers) {
      register(name, { description: h.description, inputSchema: h.schema, annotations: { readOnlyHint: h.readOnly, destructiveHint: false, openWorldHint: false } }, async (args) => {
        try {
          return text(await h.run(args));
        } catch (err) {
          return fail(err);
        }
      });
    }
  }
  return server;
}

/** Serves projects of this computer's own hub and of every hub it joined, each through its own access. */
export async function runMcp(hubs: Hubs, opts: { cwd?: string } = {}): Promise<void> {
  const requestedCwd = opts.cwd ?? process.cwd();
  const cwd = await repoRoot(requestedCwd).catch(() => null) ?? requestedCwd;
  const taskId = process.env.YARDMASTER_TASK_ID;
  const agentName = process.env.YARDMASTER_AGENT ?? null;
  const claudeSession = process.env.CLAUDE_CODE_SESSION_ID;
  const fallback = `mcp-${randomUUID()}`;
  const ctx: Ctx = { hubs, cwd, identity: taskId ?? '', agentName, claims: new Map(), claimOwners: new Map(),
    sessions: new Map(), homes: new Map(), profile: process.env.YARDMASTER_MCP_PROFILE === 'minimal' ? 'minimal' : 'full' };
  const root = await mainRepoRoot(cwd).catch(() => null);
  const here = root ? await projectIdFor(root).catch(() => null) : null;
  // Without a hub the tools stay connected and answer with the reason: an agent cannot see why a server failed to start.
  const link = await hubs.for(here).catch((err: Error) => ({ why: err.message }));
  const server = buildMcpServer(ctx, 'why' in link ? link.why : INSTRUCTIONS);
  if (!taskId) {
    const nameNow = () => mcpSessionName(fallback, claudeSession, server.server.getClientVersion()?.name);
    ctx.sessionName = nameNow;
    if (!('why' in link) && !link.joined) {
      const { client } = link;
      const register = async () => {
        ctx.identity = await client['session.register']({ name: nameNow(), agent: agentName, projectId: here, cwd, machineId: machineId() });
        ctx.sessions!.set(here, { ...link, identity: ctx.identity, cwd, at: Date.now() });
      };
      // Until the client has introduced itself, a Claude Code session id may belong to a different client that inherited it.
      if (claudeSession && nameNow() === fallback) server.server.oninitialized = () => void register().catch(() => undefined);
      else await register();
    }
    setInterval(() => { for (const [projectId, session] of ctx.sessions!) keepSession(ctx, projectId, session, nameNow()); }, REGISTER_MS).unref();
  }
  await server.connect(new StdioServerTransport());
}

/** Shows that this session is still here, and keeps the tasks it took. */
function keepSession(ctx: Ctx, projectId: string | null, session: SessionRegistration, name: string): void {
  const { client, joined, cwd, identity } = session;
  if (joined && Date.now() - session.at < REGISTER_FAR_MS - REGISTER_MS / 2) return;
  session.at = Date.now();
  void client['session.register']({ name, agent: ctx.agentName, projectId, cwd, machineId: machineId() }).catch(() => undefined);
  const claims = [...ctx.claims!].filter(([id]) => ctx.claimOwners!.get(id) === identity).map(([taskId, generation]) => ({ taskId, generation }));
  if (claims.length) void client['session.heartbeat']({ sessionId: identity, claims }).then((results) => {
    for (const r of results) if (!r.renewed) { ctx.claims!.delete(r.taskId); ctx.claimOwners!.delete(r.taskId); ctx.claimSources?.delete(r.taskId); }
  }).catch(() => undefined);
}

/** These keep their claim in the connection's memory, and each shell command is a new process. */
const CONNECTION_ONLY = new Set(['yard_take_task', 'yard_finish_task']);
/** A reservation belongs to a name, so the next command must be able to use the same one. */
const NEEDS_NAME = new Set(['yard_claim_files', 'yard_release_files']);

interface FieldSchema { properties?: Record<string, FieldSchema>; required?: string[]; items?: FieldSchema }

function fieldsOf(tool: Tool): string {
  const fields = (s: FieldSchema): string => Object.entries(s.properties ?? {}).map(([name, field]) => {
    const inside = field.items?.properties ? `${name}: [{ ${fields(field.items)} }]` : name;
    return s.required?.includes(name) ? inside : `[${inside}]`;
  }).join(', ');
  return fields(z.toJSONSchema(tool.schema, { io: 'input', unrepresentable: 'any' }) as unknown as FieldSchema);
}

/** The tools `ym call` offers, one line each with their fields (optional ones in brackets). */
export function describeTools(): string {
  const tools = buildTools({ client: {} as Client, cwd: '', identity: '', agentName: null });
  return [...tools].filter(([name]) => !CONNECTION_ONLY.has(name))
    .map(([name, t]) => `${name} { ${fieldsOf(t)} }\n    ${t.description}`).join('\n');
}

/** Run one tool for a shell command, with the schemas and handlers the MCP server uses. */
export async function callTool(hubs: Hubs, tool: string, json: string, opts: { cwd: string; session?: string }): Promise<string> {
  const name = tool.startsWith('yard_') ? tool : `yard_${tool}`;
  const taskId = process.env.YARDMASTER_TASK_ID;
  // Codex started from a Claude Code shell inherits that session's id; it must not act as that session.
  const claude = process.env.CODEX_THREAD_ID ? undefined : process.env.CLAUDE_CODE_SESSION_ID;
  const own = process.env.YARDMASTER_SESSION || opts.session || (claude && claudeSessionName(claude));
  const ctx: Ctx = { hubs, cwd: opts.cwd, identity: taskId ?? '', agentName: process.env.YARDMASTER_AGENT ?? null,
    sessionName: taskId ? undefined : own || 'ym-call' };
  const handler = buildTools(ctx).get(name);
  if (!handler) throw new Error(`No tool called ${name}. Run "ym call" to list them.`);
  if (CONNECTION_ONLY.has(name)) throw new Error(`${name} works only through the connected tools, because the claim belongs to that connection. Restart your agent to load them. To give work to a background agent now, use yard_add_tasks.`);
  if (NEEDS_NAME.has(name) && !own && !taskId) throw new Error(`Pick a name for yourself and use it every time, so the reservation stays yours: ym call ${name} '...' --session my-name`);
  let input: unknown;
  try { input = json.trim() ? JSON.parse(json) : {}; }
  catch (err) { throw new Error(`The input is not valid JSON: ${(err as Error).message}`); }
  const parsed = handler.schema.safeParse(input);
  if (!parsed.success) throw new Error(`${z.prettifyError(parsed.error)}\n${name} takes { ${fieldsOf(handler)} }`);
  if (ctx.sessionName) {
    const root = await mainRepoRoot(opts.cwd).catch(() => null);
    // A joined project's hub knows a session only inside its project, where each tool registers it.
    const link = await hubs.for(root ? await projectIdFor(root).catch(() => null) : null).catch(() => null);
    if (link && !link.joined) ctx.identity = await link.client['session.register']({ name: sessionNameOf(ctx)!, agent: ctx.agentName, projectId: null, cwd: opts.cwd, machineId: machineId() });
  }
  return await handler.run(parsed.data);
}
