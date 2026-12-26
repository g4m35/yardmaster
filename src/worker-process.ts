import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { selfCommand } from './connect.ts';
import { allows, joinedByLink, type SavedWorkerCredential } from './fleet-client.ts';
import { readHubEnv } from './hub-env.ts';
import { paths } from './paths.ts';
import { isAlive, isWithin, processStartTime } from './proc.ts';
import { earlierService, installService, removeOwnCommand, otherWorkerService, restoreService, runsJoinedWorker, serviceBlocker, serviceDeps, serviceFiles, serviceLog, serviceRunsThisInstall, serviceStatus, stageService, startService, stopNowCommand, stopService, uninstallService, unstage, type EarlierService, type ServiceDeps, type ServiceStatus, type StagedService } from './service.ts';

/** The one process that runs tasks on a joined computer, as an OS service where possible, else in the background. */

const stateFile = () => join(paths.home(), 'worker.json');
const backgroundLog = () => join(paths.home(), 'worker.log');

/** Whether this worker runs in the installed service, and not beside it. */
const inService = async (worker: WorkerState | null, service: ServiceStatus): Promise<boolean> => worker !== null && service.pid !== null && await isWithin(worker.pid, service.pid);

/** Where to read what a running worker said: a file, or the command that shows it. */
export async function workerLog(worker: WorkerState, service: ServiceStatus, d = serviceDeps('worker')): Promise<string> {
  // Without an answer from the service manager nobody can say, and a worker is most often in its service.
  return service.unreachable || await inService(worker, service) ? serviceLog(d) : backgroundLog();
}

export interface WorkerState {
  pid: number;
  /** When the process started, so another program with the same number is never taken for it. */
  startedAt: number | null;
  /** What it serves, to tell when it must start again. */
  serving: string[];
  connected: boolean;
  /** The last thing it said. */
  status: string;
}

export function writeWorkerState(state: WorkerState): void {
  const temporary = `${stateFile()}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  renameSync(temporary, stateFile());
}

export function clearWorkerState(pid = process.pid): void {
  if (readState()?.pid === pid) rmSync(stateFile(), { force: true });
}

function readState(): WorkerState | null {
  if (!existsSync(stateFile())) return null;
  try { return JSON.parse(readFileSync(stateFile(), 'utf8')) as WorkerState; } catch { return null; }
}

export async function runningWorker(): Promise<WorkerState | null> {
  const state = readState();
  if (!state || !isAlive(state.pid)) return null;
  return state.startedAt !== null && await processStartTime(state.pid) !== state.startedAt ? null : state;
}

const served = (j: Pick<SavedWorkerCredential, 'hub' | 'projectId'>) => `${j.hub} ${j.projectId} `;
/** One entry per project with a folder here. New access to a project that is served already needs no restart. */
export const servingList = (joined: SavedWorkerCredential[]): string[] => joined.filter((j) => allows(j, 'work') && j.repo && existsSync(j.repo)).map((j) => `${served(j)}${j.hubKey ?? ''} ${j.repo}`).sort();
/** Without a project whose access ended, so that joining it again starts a worker that serves it. */
export const servingWithout = (serving: string[], ended: Pick<SavedWorkerCredential, 'hub' | 'projectId'>): string[] => serving.filter((entry) => !entry.startsWith(served(ended)));

async function waitForWorker(seconds: number, ready: (state: WorkerState) => boolean = () => true): Promise<WorkerState | null> {
  let last: WorkerState | null = null;
  for (let i = 0; i < seconds * 5; i++) {
    await new Promise((r) => setTimeout(r, 200));
    last = await runningWorker();
    if (last && ready(last)) return last;
  }
  return last;
}

async function startDetached(): Promise<void> {
  const log = openSync(backgroundLog(), 'a', 0o600);
  const [cmd, ...pre] = selfCommand();
  const child = spawn(cmd!, [...pre, 'worker'], { detached: true, stdio: ['ignore', log, log], env: process.env });
  child.unref();
  closeSync(log);
  if (!await waitForWorker(10)) throw new Error(`It did not start. See ${backgroundLog()}`);
}

/**
 * Whether the service that a person wrote is running something else, such as a worker for another hub that its file does
 * not show. The worker for what this computer joined reports its process within a moment, so the one that stays unknown
 * is not it. A service that keeps failing has a new process each time.
 */
async function runsSomethingElse(service: ServiceStatus, d: ServiceDeps): Promise<boolean> {
  if (!service.ownFile || !service.running || service.pid === null) return false;
  for (let i = 0; i < 25; i++) {
    if (await inService(await runningWorker(), service)) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
  return (await serviceStatus(d)).pid === service.pid;
}

/**
 * Whether a person's own service was on without this computer's worker in it. Between two starts it has no process that
 * could show what it runs, and it can be a worker for another hub that is out of reach now. A file that plainly runs this
 * computer's worker is one that keeps failing.
 */
const wasOnForSomething = async (service: ServiceStatus, d: ServiceDeps): Promise<boolean> =>
  service.ownFile !== null && !runsJoinedWorker(d) && !await inService(await runningWorker(), service) && (await earlierService(d)).active;

export interface Stopped {
  /** Whether a worker was running. */
  worker: boolean;
  /** A person's own service that goes on, because it did not start this computer's worker. */
  left: string | null;
}

/** Stops it and lets its agents save. */
export async function stopWorker(d = serviceDeps('worker')): Promise<Stopped> {
  const service = await serviceStatus(d);
  if (await runsSomethingElse(service, d)) return { worker: await endWorker(await runningWorker()), left: service.ownFile };
  const unclear = await wasOnForSomething(service, d);
  const worker = await endWithService(service, d);
  return { worker, left: unclear && await goesOnWithoutWorker(d) ? service.ownFile : null };
}

/** What a person should know about their own service that was left running. It may still start this worker one day. */
export const leftRunning = (file: string): string => `Your own service file ${file} did not start this computer's worker just now, so it was left running.`;
export const stopLeftService = (d = serviceDeps('worker')): string => `If it starts one later, stop it with: ${stopNowCommand(d)}`;

/** Starts a person's own service again, unless that brings this computer's worker back. Returns whether it goes on. */
async function goesOnWithoutWorker(d: ServiceDeps): Promise<boolean> {
  if (!await startService(d).catch(() => false)) return false;
  if (!await waitForWorker(15)) return true;
  await endWithService(await serviceStatus(d), d);
  return false;
}

/** Ends the worker and the installed service. Returns whether a worker was running. */
async function endWithService(service: ServiceStatus, d: ServiceDeps): Promise<boolean> {
  const state = await runningWorker();
  // A person's own service may start the worker again after any exit, so its manager has to stop it, before any signal.
  if (service.ownFile) {
    if (service.unreachable) throw new Error(`The worker was not stopped, because your own service file could start it again. ${service.unreachable}`);
    await stopService(d);
  }
  await endWorker(state);
  if (!service.ownFile) await stopService(d);
  else if ((await serviceStatus(d)).running) throw new Error(`Your own service file ${service.ownFile} did not stop the worker. Its log: ${serviceLog(d)}`);
  return state !== null;
}

async function endWorker(state: WorkerState | null): Promise<boolean> {
  if (!state) return false;
  if (isAlive(state.pid)) process.kill(state.pid, 'SIGTERM');
  for (let i = 0; i < 150 && isAlive(state.pid); i++) await new Promise((r) => setTimeout(r, 200));
  if (isAlive(state.pid)) throw new Error(`The worker (pid ${state.pid}) is still saving its agents' work. Try again in a minute.`);
  clearWorkerState(state.pid);
  return true;
}

/** How this computer keeps taking tasks. */
export interface WorkerKept {
  /** `unknown`: a worker runs and a service is installed, but nobody here can say whether one belongs to the other. */
  by: 'service' | 'background' | 'unknown';
  why: string;
  lingerCommand: string | null;
  /** The service file when a person wrote it. */
  ownFile: string | null;
  changed: string[];
  /** The copy kept of a service file a person had changed. */
  copy: string | null;
  /** Where to read what the worker said. */
  log: string;
  /** Why a new service file was taken back, when that happened. The service from before runs the worker. */
  undone: string | null;
  state: WorkerState | null;
}

async function kept(d: ServiceDeps, by: WorkerKept['by'], more: Partial<WorkerKept> = {}): Promise<WorkerKept> {
  const state = await waitForWorker(15, (s) => s.connected);
  return { by, why: '', lingerCommand: null, ownFile: null, changed: [], copy: null, undone: null, log: by === 'background' ? backgroundLog() : serviceLog(d), ...more, state };
}

async function byService(d: ServiceDeps, more: Partial<WorkerKept> = {}): Promise<WorkerKept> {
  const { lingerCommand, ownFile } = await serviceStatus(d);
  return await kept(d, 'service', { lingerCommand, ownFile, ...more });
}

/** Throws the reason a restart could not bring the worker back, so that it is found before a working one is stopped. */
export async function checkWorkerRestart(d = serviceDeps('worker')): Promise<void> {
  readHubEnv();
  const { unreachable } = await serviceStatus(d);
  if (unreachable) throw new Error(unreachable);
}

/** A running worker that serves everything this computer joined, and starts again by itself where the OS allows it. */
export async function ensureWorker(opts: { service: boolean; restart?: boolean } = { service: true }, d = serviceDeps('worker')): Promise<WorkerKept> {
  readHubEnv(); // A worker refuses an unsafe file; find out before stopping the one that runs.
  const wanted = servingList(joinedByLink());
  const running = await runningWorker();
  const service = await serviceStatus(d);
  const current = running !== null && !opts.restart && JSON.stringify(running.serving) === JSON.stringify(wanted);
  if (service.unreachable) {
    if (!running || opts.restart) throw new Error(service.unreachable);
    return await kept(d, 'unknown', { why: `${current ? '' : 'The worker that runs does not know yet what just changed. '}${service.unreachable}` });
  }
  if (service.ownFile && await runsSomethingElse(service, d)) {
    if (!current) { await endWorker(running); await startDetached(); }
    return await kept(d, 'background', { why: `your own service file ${service.ownFile} runs something else, so it was left alone` });
  }
  if (service.ownFile) {
    if (current && await inService(running, service)) return await byService(d);
    // Finding out what the service runs would interrupt the tasks of a worker that serves everything.
    if (current && await wasOnForSomething(service, d)) return await kept(d, 'background', { why: `your own service file ${service.ownFile} is on but does not run it now, so it was left alone` });
    return await useOwnService(service.ownFile, service, d);
  }
  const why = await noService(opts.service || service.installed, service, d);
  if (why) {
    if (!current) { await stopWorker(d); await startDetached(); }
    return await kept(d, 'background', { why });
  }
  const earlier = await earlierService(d);
  if (serviceRunsThisInstall(d)) {
    if (current && service.running && service.pid === running?.pid) return await byService(d);
    await stopWorker(d);
    if (await startService(d).catch(() => false) && await waitForWorker(15)) return await byService(d);
  }
  return await replaceService(earlier, current && await runningWorker() !== null, d);
}

/** Why there is no service to use here, or null when there is one or one can be installed. */
async function noService(wanted: boolean, service: ServiceStatus, d: ServiceDeps): Promise<string | null> {
  if (!wanted) return 'you asked for no service';
  if (service.otherHome) return `the worker service on this account belongs to ${service.otherHome}`;
  const other = otherWorkerService(d);
  return other ? `the worker service on this account ${other}` : await serviceBlocker(d);
}

/** Runs the worker through a service file a person wrote. The file itself stays as it is. */
async function useOwnService(file: string, service: ServiceStatus, d: ServiceDeps): Promise<WorkerKept> {
  const unclear = await wasOnForSomething(service, d);
  await endWithService(service, d);
  const why = await startService(d).then(async () => (await waitForWorker(15) ? null : `your own service file ${file} did not start it, see ${serviceLog(d)}`), (err: Error) => err.message);
  if (!why) return await byService(d);
  // It must not keep trying beside the one in the background. One that was on before may do other work, so it goes on;
  // should it run this worker after all, that one ends by itself while another runs.
  const left = unclear && (await earlierService(d)).active;
  if (!left) await stopService(d);
  await startDetached();
  return await kept(d, 'background', { why: left ? `${why}. It was on before, so it was left running` : why });
}

/** Installs a new service file and moves the worker to it. When that fails, what ran before runs again. */
async function replaceService(earlier: EarlierService, serves: boolean, d: ServiceDeps): Promise<WorkerKept> {
  const files = serviceFiles({}, d);
  let why = '';
  let staged: StagedService | undefined;
  try {
    staged = stageService(files, d);
  } catch (err) {
    why = (err as Error).message;
    if (serves) return (await serviceStatus(d)).running ? await byService(d, { undone: why }) : await kept(d, 'background', { why });
  }
  await stopWorker(d).catch((err: unknown) => { if (staged) unstage(staged); throw err; });
  try {
    if (staged) {
      const copy = await installService(files, d, earlier, staged);
      if (await waitForWorker(15)) return await byService(d, { copy, changed: [...(earlier.file?.text === files.content ? [] : [files.path]), ...(copy ? [copy] : [])] });
      why = `The new service did not start the worker. Its log: ${serviceLog(d)}`;
      await restoreService(earlier, d, copy);
    } else await restoreService(earlier, d);
  } catch (err) {
    why = (err as Error).message;
  }
  if (earlier.active && await waitForWorker(15)) return await byService(d, { undone: why });
  await stopService(d);
  await startDetached();
  return await kept(d, 'background', { why });
}

/** What a person should know about the service file after `ensureWorker`. */
export function serviceNotes(worker: WorkerKept): { problems: string[]; needsUser: string[] } {
  return {
    problems: worker.undone ? [`The worker service was not updated, so the earlier one is back and runs the worker: ${worker.undone}`] : [],
    needsUser: [
      ...(worker.copy ? [`Look at ${worker.copy}. It is a copy of your worker service file, which had other settings before it was updated`] : []),
      ...(worker.lingerCommand ? [`Keep working after you log out: ${worker.lingerCommand}`] : []),
    ],
  };
}

/** Ends the worker and its service. Returns what a person should know about their service file. */
export async function removeWorker(d: ServiceDeps = serviceDeps('worker')): Promise<string[]> {
  const service = await serviceStatus(d);
  if (service.unreachable) throw new Error(`Nothing was changed. ${service.unreachable}`);
  const { left } = await stopWorker(d);
  if (left) return [`${leftRunning(left)} If you do not need it, run: ${removeOwnCommand(d)}`];
  if (service.ownFile) return [`Your own service file ${service.ownFile} was not changed, and would start a worker again at your next login. To remove it, run: ${removeOwnCommand(d)}`];
  const copy = service.installed ? await uninstallService(d) : null;
  return copy ? [`The worker service file had other settings than Yardmaster writes now. A copy is in ${copy}`] : [];
}
