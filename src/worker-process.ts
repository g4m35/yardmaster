import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { selfCommand } from './connect.ts';
import { allows, joinedByLink, type SavedWorkerCredential } from './fleet-client.ts';
import { paths } from './paths.ts';
import { isAlive, processStartTime } from './proc.ts';
import { installService, serviceBlocker, serviceDeps, serviceFiles, serviceRunsThisInstall, serviceStatus, stopService, uninstallService, type ServiceDeps } from './service.ts';

/** The one process that runs tasks on a joined computer, as an OS service where possible, else in the background. */

const stateFile = () => join(paths.home(), 'worker.json');
export const workerLog = () => join(paths.home(), 'worker.log');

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
  const log = openSync(workerLog(), 'a', 0o600);
  const [cmd, ...pre] = selfCommand();
  const child = spawn(cmd!, [...pre, 'worker'], { detached: true, stdio: ['ignore', log, log], env: process.env });
  child.unref();
  closeSync(log);
  if (!await waitForWorker(10)) throw new Error(`It did not start. See ${workerLog()}`);
}

/** Stops it and lets its agents save. Returns whether one was running. */
export async function stopWorker(d = serviceDeps('worker')): Promise<boolean> {
  const state = await runningWorker();
  if (state) {
    process.kill(state.pid, 'SIGTERM');
    for (let i = 0; i < 150 && isAlive(state.pid); i++) await new Promise((r) => setTimeout(r, 200));
    if (isAlive(state.pid)) throw new Error(`The worker (pid ${state.pid}) is still saving its agents' work. Try again in a minute.`);
    clearWorkerState(state.pid);
  }
  await stopService(d);
  return state !== null;
}

export interface WorkerKept { by: 'service' | 'background'; why: string; lingerCommand: string | null; state: WorkerState | null }

/** A running worker that serves everything this computer joined, and starts again by itself where the OS allows it. */
export async function ensureWorker(opts: { service: boolean; restart?: boolean } = { service: true }, d = serviceDeps('worker')): Promise<WorkerKept> {
  const wanted = servingList(joinedByLink());
  const running = await runningWorker();
  const status = await serviceStatus(d);
  const current = running && !opts.restart && JSON.stringify(running.serving) === JSON.stringify(wanted);
  const connected = (by: WorkerKept['by'], why = '', lingerCommand: string | null = null) => waitForWorker(15, (state) => state.connected).then((state): WorkerKept => ({ by, why, lingerCommand, state }));
  const why = !opts.service ? 'you asked for no service' : status.otherHome ? `the worker service on this account belongs to ${status.otherHome}` : await serviceBlocker(d);
  if (why) {
    if (!current) { await stopWorker(d); await startDetached(); }
    return await connected('background', why);
  }
  if (current && status.running && status.pid === running?.pid && serviceRunsThisInstall(d)) return await connected('service', '', status.lingerCommand);
  await stopWorker(d);
  try {
    await installService(serviceFiles({}, d), d);
    if (!await waitForWorker(15)) throw new Error(`the service did not start it, see ${workerLog()}`);
    return await connected('service', '', (await serviceStatus(d)).lingerCommand);
  } catch (err) {
    await uninstallService(d);
    await startDetached();
    return await connected('background', (err as Error).message);
  }
}

export async function removeWorker(d: ServiceDeps = serviceDeps('worker')): Promise<void> {
  await stopWorker(d);
  if (!(await serviceStatus(d)).otherHome) await uninstallService(d);
}
