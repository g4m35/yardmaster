import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { detectAgents } from './adapters/index.ts';
import { ymCommand } from './connect.ts';
import { loadConfig } from './config.ts';
import { endedJoins, fleetClient, forgetWorkerCredential, joinedByLink, joinFleet, normalizeHubUrl, previewJoin, saveWorkerCredential, type InvitedProject, type SavedWorkerCredential } from './fleet-client.ts';
import { git, mainRepoRoot, projectIdFor, requireFullHistory } from './git.ts';
import { runningHubUrl } from './hub-process.ts';
import { joinedNotice } from './joined.ts';
import { parseJoinLink } from './join-link.ts';
import { expandHome, machineId, paths } from './paths.ts';
import { serviceStatus } from './service.ts';
import { missingSignInStep, sandboxWarning } from './start.ts';
import { fetchFromHub } from './transport.ts';
import { ensureWorker, removeWorker, workerLog, type WorkerKept } from './worker-process.ts';
import { WorkerJournal } from './worker-journal.ts';

/** `ym start --join LINK`: from a pasted link to a computer that runs tasks, and keeps doing so. */

export interface JoinOptions { clone?: string; service: boolean }
export interface JoinResult {
  ok: boolean;
  relay: string;
  worker: { state: 'running' | 'failed'; keepsRunning: 'service' | 'background' | 'no'; connected: boolean };
  projects: { id: string; name: string; folder: string | null }[];
  agents: string[];
  problems: string[];
  needsUser: string[];
  next: string[];
}
type Report = Pick<JoinResult, 'problems' | 'needsUser' | 'next'>;
interface Here { root: string; id: string }

const quoted = (names: string[]) => names.map((n) => `"${n}"`).join(', ');
const nameOf = (j: SavedWorkerCredential) => j.name ?? (j.repo ? basename(j.repo) : j.projectId);

async function projectHere(): Promise<Here | null> {
  const root = await mainRepoRoot(process.cwd());
  if (!root) return null;
  await requireFullHistory(root);
  return { root, id: await projectIdFor(root) };
}

async function refuseHubHere(): Promise<void> {
  if (!await runningHubUrl() && !(await serviceStatus()).installed) return;
  throw new Error(`This computer runs its own hub, so it cannot also work for another one. To join, first run: ${ymCommand()} service uninstall && ${ymCommand()} hub stop. Your link still works.`);
}

/** Everything that can be wrong here is found before the one-time code is used. */
export async function runJoin(link: string, opts: JoinOptions): Promise<JoinResult> {
  const { hub, code, hubKey } = parseJoinLink(link);
  normalizeHubUrl(hub);
  await refuseHubHere();
  const here = await projectHere();
  if (!here && !opts.clone) throw new Error(noCopy('Your link still works.'));
  const id = machineId();
  const invited = await previewJoin({ hub, code, hubKey, machineId: id });
  if (here && !invited.some((p) => p.id === here.id) && !opts.clone) throw new Error(wrongProject(here, invited));
  const before = Object.fromEntries(joinedByLink().filter((j) => j.repo && existsSync(j.repo)).map((j) => [j.projectId, j.repo!]));
  await joinFleet({ hub, code, hubKey, machineId: id, repos: { ...before, ...(here ? { [here.id]: here.root } : {}) } });
  return await finish(opts);
}

function noCopy(end: string): string {
  return 'This folder is not a copy of your project. Go to the folder that has it and run the same command there. '
    + `If this computer has no copy yet, add --clone ~/code to the command, and Yardmaster makes one there from your hub. ${end}`;
}

function wrongProject(here: Here, invited: InvitedProject[]): string {
  return `This folder holds "${basename(here.root)}", which is not a project your link covers. It covers ${quoted(invited.map((p) => p.name))}. `
    + 'Go to your copy of one of these and run the same command there, or add --clone ~/code to get copies from your hub. Your link still works.';
}

/** `ym start` again on a joined computer: adds the project in this folder, or missing copies, and keeps the worker up. */
export async function startJoined(opts: JoinOptions): Promise<JoinResult> {
  const here = await projectHere();
  const joined = joinedByLink();
  if (!joined.length) throw new Error(joinedNotice() ?? 'This computer has not joined a hub.');
  const mine = here && joined.find((j) => j.projectId === here.id);
  if (mine && mine.repo !== here.root) saveWorkerCredential({ ...mine, repo: here.root });
  const result = await finish(opts);
  if (here && !mine) result.next.unshift(`"${basename(here.root)}" is not one of the projects this computer joined. To add it, run ${ymCommand()} start there on your hub computer, then ym pair invite, and use the new link here`);
  return result;
}

async function finish(opts: JoinOptions): Promise<JoinResult> {
  const report: Report = { problems: [], needsUser: [], next: [] };
  if (opts.clone) for (const missing of joinedByLink().filter((j) => !j.repo || !existsSync(j.repo))) {
    try { saveWorkerCredential({ ...missing, repo: await cloneFromHub(missing, opts.clone) }); }
    catch (err) { report.problems.push(`No copy of "${nameOf(missing)}" was made: ${(err as Error).message}`); }
  }
  const joined = joinedByLink();
  const projects = joined.map((j) => ({ id: j.projectId, name: nameOf(j), folder: j.repo && existsSync(j.repo) ? j.repo : null }));
  const config = loadConfig();
  const agents = detectAgents(config, process.env.YARDMASTER_ENABLE_MOCK === '1');
  if (!agents.length) report.needsUser.push('Install a coding agent such as Claude Code or Codex here, and sign in to it. This computer takes no tasks until then');
  const warning = sandboxWarning(config);
  if (warning) report.needsUser.push(warning);
  const waiting = projects.filter((p) => !p.folder).map((p) => p.name);
  if (waiting.length) report.next.push(`This computer has no copy of ${quoted(waiting)} yet. To work on them here, run ${ymCommand()} start in a copy, or get copies from your hub: ${ymCommand()} start --clone ~/code`);
  const worker = await workerStep(opts, projects.some((p) => p.folder), report);
  report.next.push('To see this computer, open the dashboard and go to System, or run ym machines on your hub computer');
  report.next.push(`To stop working for this hub: ${ymCommand()} leave`);
  return { ok: !report.problems.length, relay: new URL(joined[0]!.hub).host, worker, projects, agents, ...report };
}

async function workerStep(opts: JoinOptions, anything: boolean, report: Report): Promise<JoinResult['worker']> {
  if (!anything) return { state: 'failed', keepsRunning: 'no', connected: false };
  let kept: WorkerKept;
  try { kept = await ensureWorker({ service: opts.service }); }
  catch (err) {
    report.problems.push(`This computer is not taking tasks yet: ${(err as Error).message}`);
    return { state: 'failed', keepsRunning: 'no', connected: false };
  }
  if (kept.by === 'service') {
    if (kept.lingerCommand) report.needsUser.push(`Keep working after you log out: ${kept.lingerCommand}`);
    const step = missingSignInStep('worker');
    if (step) report.needsUser.push(step);
  } else if (opts.service) {
    report.needsUser.push(`This cannot start by itself here (${kept.why}). After this computer or container restarts, run: ${ymCommand()} start`);
  }
  const connected = kept.state?.connected === true;
  if (!connected) report.needsUser.push(`This computer has not reached your hub yet. ${kept.state?.status || `See ${workerLog()}`} It keeps trying`);
  return { state: 'running', keepsRunning: kept.by, connected };
}

/** A new folder with the project's whole history, straight from the hub. Never touches a folder that holds something. */
async function cloneFromHub(joined: SavedWorkerCredential, into: string): Promise<string> {
  const name = nameOf(joined).replace(/[^\w.-]+/g, '-').replace(/^[.-]+/, '') || joined.projectId;
  const target = join(expandHome(into), name);
  if (existsSync(target) && readdirSync(target).length) {
    const root = await mainRepoRoot(target);
    if (root && await projectIdFor(root).catch(() => null) === joined.projectId) return root;
    throw new Error(`${target} already holds something else. Choose another folder after --clone.`);
  }
  const { base_branch: base } = await fleetClient(joined.hub, joined.token, { hubKey: joined.hubKey })['worker.project']({ projectId: joined.projectId });
  mkdirSync(target, { recursive: true });
  try {
    await git(target, ['init', '-q', '-b', base]);
    const ref = await fetchFromHub({ url: joined.hub, token: joined.token, hubKey: joined.hubKey }, joined.projectId, target, AbortSignal.timeout(10 * 60_000));
    await git(target, ['reset', '-q', '--hard', ref]);
    if (await projectIdFor(target) !== joined.projectId) throw new Error('The hub sent a different project.');
    return target;
  } catch (err) {
    rmSync(target, { recursive: true, force: true });
    throw err;
  }
}

/** `ym leave`: stops the worker, ends this computer's access and forgets it. Folders and finished work stay. */
export async function runLeave(opts: { force: boolean }): Promise<string[]> {
  const joined = joinedByLink();
  const ended = endedJoins();
  if (!joined.length && !ended.length) return ['This computer has not joined a hub.'];
  const stuck = joined.filter((j) => Object.values(new WorkerJournal(j.machineId, { hub: j.hub, projectIds: [j.projectId] }).artifacts).some((a) => !a.uploaded && !a.retired));
  if (stuck.length && !opts.force) {
    throw new Error(`Finished work for ${quoted(stuck.map(nameOf))} has not reached your hub yet. Wait until it has, or leave anyway: ${ymCommand()} leave --force. The work stays in its folder on this computer.`);
  }
  await removeWorker();
  const told = await Promise.allSettled(joined.map((j) => Promise.race([
    fleetClient(j.hub, j.token, { hubKey: j.hubKey })['fleet.leave']({}),
    new Promise((_, reject) => { setTimeout(() => reject(new Error('No answer.')), 10_000).unref(); }),
  ])));
  for (const j of joined) forgetWorkerCredential(j);
  for (const file of ended) rmSync(file, { force: true });
  if (!existsSync(paths.db())) rmSync(paths.managedRoots(), { force: true });
  return [
    'This computer left your hub and takes no more tasks. Your project folders are unchanged.',
    ...(told.some((t) => t.status === 'rejected') ? ['Your hub could not be told. To end this computer\'s access there too, run ym pair list and ym pair revoke on the hub computer.'] : []),
  ];
}

export function previewJoinSteps(link: string | null, opts: JoinOptions): string[] {
  const host = link ? new URL(parseJoinLink(link).hub).host : null;
  return [
    host ? `Would join this computer to your hub through ${host}, using the one-time code in the link` : 'Would keep this computer joined to its hub',
    opts.clone ? `Would get a copy of each project that has none here, in ${expandHome(opts.clone)}` : 'Would use the project in this folder',
    opts.service ? 'Would start taking tasks, as a system service where possible' : 'Would start taking tasks in the background',
  ];
}

export function renderJoin(r: JoinResult): string {
  const group = (title: string, lines: string[]) => (lines.length ? [title, ...lines.map((l) => `  ${l}`)] : []);
  const short = (path: string) => (path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);
  const kept = r.worker.keepsRunning === 'service' ? 'yes, as a system service that starts again after a restart' : 'yes, in the background until this computer restarts';
  return [
    ...group('Ready', [
      `Joined your hub through ${r.relay}${r.worker.connected ? ', and connected' : ''}. What is sent through it is encrypted between this computer and your hub`,
      ...r.projects.filter((p) => p.folder).map((p) => `Project: ${p.name}, in ${short(p.folder!)}`),
      ...(r.agents.length ? [`Coding agents found: ${r.agents.join(', ')} (sign-in was not tested)`] : []),
      ...(r.worker.state === 'running' ? [`Takes tasks: ${kept}`] : []),
    ]),
    ...group('Did not work', r.problems),
    ...group('You still need to', r.needsUser),
    ...group('Next', r.next),
  ].join('\n');
}
