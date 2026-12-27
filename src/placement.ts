import { routingFor } from './config.ts';
import type { Coordinator } from './coordinator.ts';
import { isOnline } from './machines.ts';
import { elsewhereKey, savedUses } from './machine-uses.ts';
import { ago } from './text.ts';
import type { Machine, Task } from './types.ts';

/**
 * Where a task may run. The owner may name a computer or a kind of computer. An agent on a joined computer, which can
 * be a sandbox, gets its own computer, and the owner is asked before its words are carried out anywhere else.
 */

export const PLATFORMS: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };
const KINDS = new Map([['macos', 'darwin'], ['linux', 'linux'], ['windows', 'win32']]);
/** Understood too, unless the hub computer is called that. */
const KINDS_TOO = new Map([['mac', 'darwin'], ['darwin', 'darwin'], ['win32', 'win32']]);

const here = (machineId: string) => `machine:${machineId}`;
export const machineIn = (runOn: string) => (runOn.startsWith('machine:') ? runOn.slice(8) : null);
const platformIn = (runOn: string) => (runOn.startsWith('platform:') ? runOn.slice(9) : null);
/** The hub's own entry is called "name (hub)". */
export const shortName = (m: Pick<Machine, 'name'>) => m.name.replace(/ \(hub\)$/, '');
export const nameOf = (coord: Coordinator, machineId: string) => { const m = coord.getMachine(machineId); return m ? shortName(m) : machineId; };

export function placeName(coord: Coordinator, runOn: string | null): string {
  if (runOn === null) return 'any computer';
  const id = machineIn(runOn), platform = platformIn(runOn);
  return id ? nameOf(coord, id) : `a ${PLATFORMS[platform!] ?? platform} computer`;
}

/** Whether a computer may run queued work of this project: the hub, and joined computers whose access is for that. */
export function runsWork(coord: Coordinator, machineId: string, projectId: string): boolean {
  if (coord.getMachine(machineId)?.is_hub) return true;
  const access = coord.db.prepare('SELECT project_id, may, revoked_at, expires_at FROM fleet_credentials WHERE machine_id = ?').all(machineId) as { project_id: string; may: string | null; revoked_at: number | null; expires_at: number }[];
  // A computer that works here with the owner's own token has no entry of its own.
  return !access.length || access.some((c) => c.project_id === projectId && c.revoked_at === null && c.expires_at > Date.now() && savedUses(c.may).includes('work'));
}

const readyByKey = (taskId: string) => `ready_by:${taskId}`;

/**
 * Remembers who finished a claim when that was a computer with access of its own, which it then needs to send the work.
 * One that works with the owner's own token can always send it, whatever other access it has. `way` is null for that one,
 * and otherwise says how the computer reached this hub.
 */
export const noteReady = (coord: Coordinator, taskId: string, claim: { generation?: number; assignee: string }, way: 'relay' | 'direct' | null): void =>
  coord.setMeta(readyByKey(taskId), way && `${claim.generation} ${claim.assignee} ${way}`);

function readyBy(coord: Coordinator, t: Pick<Task, 'id' | 'generation'>): { machine: string; way: string } | null {
  const [generation, assignee = '', way = ''] = (coord.getMeta(readyByKey(t.id)) ?? '').split(' ');
  const machine = Number(generation) === t.generation ? machineIn(assignee) : null;
  return machine === null ? null : { machine, way };
}

/** Whether the computer that finished this task reaches the hub only through the relay. */
export const comesOverRelay = (coord: Coordinator, t: Task): boolean => readyBy(coord, t)?.way === 'relay';

const awayKey = (taskId: string) => `work_away:${taskId}`;

/** Why finished work does not come for now, or null. It is not called missing, because its computer still has it and can send it. */
export function workAway(coord: Coordinator, t: Pick<Task, 'id' | 'generation' | 'status'>): string | null {
  if (t.status !== 'ready' || coord.getMeta(awayKey(t.id)) !== String(t.generation)) return null;
  return `Remote access is off, so the finished work is still on ${nameOf(coord, readyBy(coord, t)?.machine ?? 'its computer')}. It comes when remote access is on again: run ym cloud setup on the hub computer. Or cancel this task.`;
}

/** Remembers whether finished work waits for remote access. Each change is one line in the activity, which also refreshes open pages. */
export function noteAway(coord: Coordinator, t: Task, away: boolean): void {
  if (away === (coord.getMeta(awayKey(t.id)) === String(t.generation))) return;
  coord.setMeta(awayKey(t.id), away ? String(t.generation) : null);
  coord.event(t.project_id, t.id, away ? 'warn' : 'info', 'task.work_away', away ? `"${t.title}" waits. ${workAway(coord, t)}` : `The finished work of "${t.title}" no longer waits for remote access.`);
}

/** The computer whose access for tasks ended after it finished this one, so that it cannot send the work any more. */
export function strandedOn(coord: Coordinator, t: Task): string | null {
  const machine = readyBy(coord, t)?.machine;
  return machine && !runsWork(coord, machine, t.project_id) ? machine : null;
}

export function fits(coord: Coordinator, runOn: string | null, machineId: string | null): boolean {
  if (runOn === null) return true;
  if (machineId === null) return false;
  return runOn === here(machineId) || (platformIn(runOn) !== null && platformIn(runOn) === coord.getMachine(machineId)?.info.platform);
}

/** Whether the owner lets agents on this computer use the others without asking. */
export const mayGoElsewhere = (coord: Coordinator, machineId: string): boolean => coord.getMeta(elsewhereKey(machineId)) === '1';

/** Whether a task from this computer runs only on it, or anywhere without asking. For others the owner agreed to one start. */
export const needsNoOwner = (coord: Coordinator, t: Pick<Task, 'run_on'>, machineId: string): boolean =>
  t.run_on === here(machineId) || mayGoElsewhere(coord, machineId);

/** Whether this computer joined, now or before. The hub and a computer with the owner's own token have no entry. */
export const isJoined = (coord: Coordinator, machineId: string): boolean =>
  coord.db.prepare('SELECT 1 FROM fleet_credentials WHERE machine_id = ? LIMIT 1').get(machineId) !== undefined;

/**
 * Whether words from `origin` may be put in front of an agent that runs by itself on `machineId`. Such an agent has a
 * shell and nobody watches it, and a joined computer may be a sandbox, so they stay on that computer unless the owner
 * lets its work go elsewhere. `origin` is null for words from the hub or the owner.
 */
export const wordsReach = (coord: Coordinator, origin: string | null, machineId: string | null): boolean =>
  origin === null || origin === machineId || mayGoElsewhere(coord, origin);

/**
 * Whether a task that an agent on a joined computer kept at home is being looked at on another one, as when its work is
 * handed in there. Nobody agreed to its words being carried out here.
 */
export const isStranger = (t: Pick<Task, 'origin_machine' | 'run_on'>, machineId: string): boolean =>
  Boolean(t.origin_machine) && t.origin_machine !== machineId && t.run_on === here(t.origin_machine!);

export function setElsewhere(coord: Coordinator, nameOrId: string, allow: boolean): { id: string; name: string; elsewhere: boolean } {
  const wanted = nameOrId.toLowerCase();
  const known = [...new Map([
    ...(coord.db.prepare('SELECT DISTINCT machine_id AS id FROM fleet_credentials').all() as { id: string }[]).map((r): [string, string] => [r.id, nameOf(coord, r.id)]),
    ...coord.listMachines().map((m): [string, string] => [m.id, shortName(m)])])];
  const found = known.filter(([id]) => id === nameOrId).concat(known.filter(([id, name]) => id !== nameOrId && name.toLowerCase() === wanted));
  const [first] = found;
  if (!first) throw new Error(`No joined computer is called "${nameOrId}". See ym machines.`);
  if (first[0] !== nameOrId && found.length > 1) throw new Error(`Several computers are called "${nameOrId}". Use an id instead: ${found.map(([id]) => id).join(', ')}.`);
  if (coord.getMachine(first[0])?.is_hub) throw new Error('This is the hub computer. Its agents can already use every computer.');
  coord.setMeta(elsewhereKey(first[0]), allow ? '1' : null);
  coord.event(null, null, 'info', 'machine.elsewhere', allow ? `Tasks that agents on ${first[1]} add may run on your other computers without asking you` : `Tasks that agents on ${first[1]} add wait for you before they run on another computer`);
  return { id: first[0], name: first[1], elsewhere: allow };
}

/** What someone wrote after "on" as a place, or null for any computer. Checked when the task is added, while they can still fix it. */
function resolvePlace(coord: Coordinator, projectId: string, on: string): string | null {
  const wanted = on.toLowerCase();
  const machines = coord.listMachines().filter((m) => runsWork(coord, m.id, projectId));
  const exact = machines.find((m) => m.id === on);
  const called = machines.filter((m) => (wanted === 'hub' ? m.is_hub : shortName(m).toLowerCase() === wanted));
  // A joined computer chooses its own name, so these words never mean one that calls itself that.
  if (!exact && wanted === 'any') return null;
  const kind = KINDS.get(wanted) ?? (called.some((m) => m.is_hub) ? undefined : KINDS_TOO.get(wanted));
  if (!exact && kind) return `platform:${kind}`;
  const named = exact ? [exact] : called;
  const [first] = named;
  if (named.length > 1) throw new Error(`Several computers are called "${on}". Use an id instead: ${named.map((m) => m.id).join(', ')}.`);
  if (first) {
    if (!first.is_hub && !first.info.repos[projectId]) throw new Error(`${shortName(first)} has no copy of this project. Run ym start in a copy there first.`);
    return here(first.id);
  }
  const names = machines.filter((m) => m.is_hub || m.info.repos[projectId]).map(shortName);
  throw new Error(`There is no computer called "${on}". ${names.length ? `Your computers: ${names.join(', ')}. ` : ''}You can also use macos, linux, windows or any.`);
}

export interface Placement { runOn: string | null; pending: boolean }

/** Where a new task goes. `origin` is the joined computer whose agent asks. */
export function placeTask(coord: Coordinator, projectId: string, on: string | undefined, origin: string | null): Placement {
  const asked = on === undefined ? null : resolvePlace(coord, projectId, on);
  if (origin === null) return { runOn: asked, pending: false };
  const home = here(origin), free = mayGoElsewhere(coord, origin);
  if (asked === home || (asked !== null && fits(coord, asked, origin) && runsWork(coord, origin, projectId))) return { runOn: home, pending: false };
  if (on === undefined && !free && runsWork(coord, origin, projectId)) return { runOn: home, pending: false };
  return { runOn: asked, pending: !free };
}

export const askPlace = (coord: Coordinator, t: Pick<Task, 'origin_machine' | 'run_on'>): string =>
  `An agent on ${nameOf(coord, t.origin_machine ?? '')} added this and wants it to run on ${placeName(coord, t.run_on)}. Read what it asks for. Approve it to let it run there, or cancel it.`;

/** Why the computer a task was meant for does not start it, or null when one can. */
export function placeWait(coord: Coordinator, task: Task, machines: Machine[], now: number): string | null {
  if (task.run_on === null) return null;
  const id = machineIn(task.run_on), project = task.project_id;
  if (!id) return machines.some((m) => isOnline(m, now) && fits(coord, task.run_on, m.id) && m.info.repos[project] && runsWork(coord, m.id, project)) ? null
    : `Waiting for ${placeName(coord, task.run_on)}. None is connected for this project.`;
  const m = machines.find((x) => x.id === id), name = m ? shortName(m) : id;
  if (!m || !runsWork(coord, id, project)) return `${name} no longer runs tasks for this hub. Join it again with ym pair invite, or cancel this task.`;
  if (!isOnline(m, now)) return `Waiting for ${name}, which is away (last seen ${ago(m.last_seen, now)} ago). Start Yardmaster there, or cancel this task.`;
  if (!m.info.repos[project]) return `${name} has no copy of this project. Run ym start in a copy there.`;
  const routes = task.agent ? [task.agent] : routingFor(coord.configFor(project), task.tier);
  return routes.some((a) => m.info.agents.includes(a)) ? null : `${name} has no coding agent that can take it (${routes.join(', ')}).`;
}
