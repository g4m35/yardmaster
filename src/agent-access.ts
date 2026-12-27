import * as z from 'zod/v4';
import type { Coordinator } from './coordinator.ts';
import { AccessDenied, authorizeWorkerRpc, bounded, expandedTask, fail, id, principal, project, record, task, type WorkerIdentity } from './pairing.ts';
import { needsNoOwner } from './placement.ts';
import { ScopePattern } from './run-schema.ts';
import { HIDING } from './printable.ts';
import { NewTaskSchema, type Task } from './types.ts';

/**
 * What coding agents on a joined computer may ask of the hub. Deny by default, like the list for running tasks beside
 * it (src/pairing.ts). The computer may be a sandbox, so nothing here approves, changes settings or shows another
 * project, and nobody speaks for a session of another computer.
 */

/** Patterns are printed in terminals and in the briefs of other agents, where a new line could pass for a new section. */
const PlainPattern = ScopePattern.refine((p) => !/\p{Cc}/u.test(p), 'File patterns must not contain control characters or line breaks.');
/** The owner reads these in a terminal before agreeing to the task, where such a character can hide the rest of the line. */
const readable = (s: string) => !HIDING.test(s);
/** The fields a person may set in the dashboard, and the ones that only make the work stricter. Never check commands, which are run as they are. */
const AgentTask = NewTaskSchema.pick({ key: true, title: true, prompt: true, files: true, tier: true, agent: true, after: true, feature: true, outcome: true, on: true, bestOf: true, allowNoChanges: true })
  .extend({ review: z.literal('always').optional(), files: z.array(PlainPattern).max(200).optional(),
    title: NewTaskSchema.shape.title.refine(readable, 'The title must be one line without control characters or characters that do not show.'),
    feature: NewTaskSchema.shape.feature.refine((name) => name === undefined || readable(name), 'The feature must be one line without control characters or characters that do not show.') }).strict();

/** Names and folders are shown on the board and in terminals. */
const Shown = (max: number) => z.string().min(1).max(max).regex(/^\P{Cc}+$/u);
const Session = z.object({ name: Shown(200), agent: Shown(100).nullish(), cwd: Shown(4096).nullish() });
const STEERS = ['stop', 'cancel', 'retry', 'redirect'];

function refuse(why: string): never { throw new Error(why); }

/** Whoever acts must be a session of this computer in this project, or a task running on it. */
function own(coord: Coordinator, who: WorkerIdentity, value: unknown): void {
  const name = id(value);
  if (name.startsWith('session:')) {
    const row = coord.db.prepare('SELECT project_id, machine_id FROM sessions WHERE id = ?').get(name) as { project_id: string | null; machine_id: string | null } | undefined;
    if (row?.machine_id !== who.machineId || row.project_id !== who.projectId) fail();
    return;
  }
  const t = task(coord, who, name);
  if (t.machine_id !== who.machineId || t.assignee !== `machine:${who.machineId}` || !['running', 'verifying'].includes(t.status)) fail();
}

function plain(patterns: unknown): void {
  if (patterns === undefined) return;
  const parsed = z.array(PlainPattern).safeParse(patterns);
  if (!parsed.success) refuse(z.prettifyError(parsed.error));
}

function newTasks(coord: Coordinator, who: WorkerIdentity, p: Record<string, unknown>): void {
  project(who, p.projectId); own(coord, who, p.createdBy);
  if (p.force !== undefined || !Array.isArray(p.tasks) || !p.tasks.length || p.tasks.length > 30) fail();
  const keys = new Set(p.tasks.map((t) => (record(t).key)));
  for (const raw of p.tasks) {
    const parsed = AgentTask.safeParse(raw);
    if (!parsed.success) {
      const extra = parsed.error.issues.flatMap((issue) => (issue.code === 'unrecognized_keys' ? issue.keys : issue.path[0] === 'review' ? ['review "never"'] : []));
      refuse(extra.length ? `A task from a joined computer cannot set ${extra.join(', ')}. Leave it out, or add the task on the hub computer.` : z.prettifyError(parsed.error));
    }
    for (const ref of parsed.data.after ?? []) if (!keys.has(ref)) task(coord, who, ref);
  }
}

/** Its own tasks only: a sandbox must not be able to change what an agent on another computer was told to do. */
function steered(coord: Coordinator, who: WorkerIdentity, p: Record<string, unknown>): Task {
  const t = task(coord, who, p.id);
  if (!STEERS.includes(String(p.action))) refuse('Only the owner can do this, on the hub computer or in the dashboard. Tell the user.');
  own(coord, who, p.by);
  if (p.remote !== undefined || p.expectedCommit !== undefined) fail();
  if (t.origin_machine !== who.machineId) refuse('Agents on a joined computer can change only tasks that were added from this computer. Ask the user to do it on the hub computer or in the dashboard.');
  // The owner agreed to what the task said then. New words for it would be carried out there without being asked about.
  if (p.note !== undefined && !needsNoOwner(coord, t, who.machineId)) refuse('This task may run on another computer, so only the owner can give it new instructions. Add a new task instead, or ask the user.');
  return t;
}

const DENIED = 'Agents on a joined computer cannot do this. It is for the owner, or it is about another project or another computer\'s session.';

/** Asserts before dispatch, with the same rule: do not await between this check and the call. */
export function authorizeAgentRpc(coord: Coordinator, who: WorkerIdentity, method: string, params: unknown): void {
  try { check(coord, who, method, params); }
  // One answer for everything out of reach, so it does not tell what exists.
  catch (err) { throw err instanceof AccessDenied ? new Error(DENIED) : err; }
}

function check(coord: Coordinator, who: WorkerIdentity, method: string, params: unknown): void {
  principal(coord, who); bounded(params);
  if (!who.may.includes('agents')) refuse('Agents on this computer have no access to your hub. On the hub computer, run ym pair invite and use its link here.');
  const p = record(params);
  switch (method) {
    case 'project.resolve':
      project(who, p.projectId); if (p.cwd !== undefined) fail(); return;
    case 'board.text': case 'lesson.list': case 'lock.check':
      project(who, p.projectId); return;
    case 'session.register':
      project(who, p.projectId); if (p.machineId !== who.machineId || !Session.safeParse(p).success) fail(); return;
    case 'session.heartbeat':
      own(coord, who, p.sessionId); return;
    case 'session.claim':
      project(who, p.projectId); own(coord, who, p.sessionId);
      if (p.taskId !== undefined) task(coord, who, p.taskId);
      return;
    case 'session.finish':
      own(coord, who, p.sessionId); task(coord, who, p.taskId);
      // The checkout is on the other computer, so only what it uploaded can be handed in.
      if (p.sourceCwd !== undefined) fail();
      return;
    case 'task.add':
      newTasks(coord, who, p); return;
    case 'task.peek':
      task(coord, who, p.id); return;
    case 'task.get':
      expandedTask(coord, who, p.id); return;
    case 'task.wait':
      if (!Array.isArray(p.ids) || !p.ids.length || p.ids.length > 50) fail();
      for (const value of p.ids) expandedTask(coord, who, value);
      return;
    case 'task.control':
      steered(coord, who, p); return;
    case 'lock.claim': case 'lock.release':
      project(who, p.projectId); own(coord, who, p.holder); plain(p.patterns); return;
    case 'hook.check':
      project(who, p.projectId); own(coord, who, p.sessionId); return;
    case 'hook.reserve':
      project(who, p.projectId); if (p.machineId !== who.machineId || !Session.safeParse({ name: p.sessionName, cwd: p.cwd }).success) fail(); plain(p.paths); return;
    case 'msg.send':
      project(who, p.projectId); own(coord, who, p.from);
      if (p.taskId !== undefined && p.taskId !== null) task(coord, who, p.taskId);
      return;
    case 'msg.inbox':
      project(who, p.projectId); own(coord, who, p.reader);
      for (const alias of Array.isArray(p.aliases) ? p.aliases : []) own(coord, who, alias);
      return;
    case 'lesson.add':
      project(who, p.projectId);
      // The owner's own words and review findings weigh more, so an agent may not claim them.
      if (p.source !== undefined && p.source !== 'agent') fail();
      if (p.taskId !== undefined && p.taskId !== null) task(coord, who, p.taskId);
      return;
    default: fail();
  }
}

/** Work that an agent hands in from its own copy. Checked before the transfer, after it, and again when it is queued. */
export function authorizeSessionUpload(coord: Coordinator, who: WorkerIdentity, p: { sessionId: string; taskId: string; generation: number; head: string; branch: string }): Task {
  principal(coord, who);
  if (!who.may.includes('agents')) fail();
  own(coord, who, p.sessionId); task(coord, who, p.taskId);
  if (!/^[0-9a-f]{40}$/.test(p.head) || !p.branch || p.branch.startsWith('-') || p.branch.startsWith('yardmaster/')) fail();
  const t = coord.assertTaskOwner(p.taskId, { generation: p.generation, assignee: p.sessionId, statuses: ['running'] });
  if (t.control) refuse(`Task control pending: ${t.control}`);
  return t;
}

/** Only agents use these. Of the methods both lists have, either list is enough. */
const AGENT_ONLY = new Set(['project.resolve', 'board.text', 'session.register', 'session.heartbeat', 'session.claim', 'session.finish', 'task.add', 'task.control',
  'lock.claim', 'lock.release', 'hook.check', 'hook.reserve', 'msg.send', 'msg.inbox', 'lesson.add']);

/** Checks a joined computer's request against what its access is for, and says which list allowed it. */
export function authorizeMachineRpc(coord: Coordinator, who: WorkerIdentity, method: string, params: unknown): 'agents' | 'work' {
  if (AGENT_ONLY.has(method) || (!who.may.includes('work') && who.may.includes('agents'))) {
    authorizeAgentRpc(coord, who, method, params);
    return 'agents';
  }
  authorizeWorkerRpc(coord, who, method, params);
  return 'work';
}
