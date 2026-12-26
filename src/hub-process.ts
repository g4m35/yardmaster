import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { selfCommand, ymCommand } from './connect.ts';
import { clearHubInfo, readHubInfo } from './hub.ts';
import { readHubEnv } from './hub-env.ts';
import { paths } from './paths.ts';
import { isAlive, run } from './proc.ts';
import { earlierService, installedAddress, installService, ownFileNote, restoreService, serviceBlocker, serviceDeps, serviceFiles, serviceLog, serviceRunsThisInstall, serviceStatus, stageService, startService, stopService, unstage, type ServiceDeps, type ServiceStatus, type StagedService } from './service.ts';

/** Finding, starting and stopping this machine's hub, as an OS service when one is installed, else as a plain process. */

export interface RunningHub { url: string; pid: number; version: string | null }

async function health(url: string): Promise<{ version: string | null } | null> {
  try {
    const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    const body = (await r.json()) as { name?: string; version?: string };
    return r.ok && body.name === 'yardmaster' ? { version: body.version ?? null } : null;
  } catch {
    return null;
  }
}

export async function runningHub(): Promise<RunningHub | null> {
  const info = readHubInfo();
  if (!info || !isAlive(info.pid)) return null;
  const answer = await health(info.url);
  return answer && { url: info.url, pid: info.pid, version: answer.version };
}

export async function runningHubUrl(): Promise<string | null> {
  return (await runningHub())?.url ?? null;
}

async function waitForHub(seconds: number): Promise<string | null> {
  for (let i = 0; i < seconds * 5; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const url = await runningHubUrl();
    if (url) return url;
  }
  return null;
}

async function startDetached(extra: string[]): Promise<string> {
  const log = openSync(paths.hubLog(), 'a');
  const [cmd, ...pre] = selfCommand();
  const child = spawn(cmd!, [...pre, 'hub', 'run', ...extra], { detached: true, stdio: ['ignore', log, log], env: process.env });
  child.unref();
  closeSync(log);
  const url = await waitForHub(10);
  if (!url) throw new Error(`The hub did not start. See ${paths.hubLog()}`);
  return url;
}

/** Where to read why the hub did not start. */
export const hubLog = (service: ServiceStatus, d = serviceDeps()) => (service.installed ? serviceLog(d) : paths.hubLog());

const didNotStart = (service: ServiceStatus, d: ServiceDeps) =>
  new Error(`${service.ownFile ? `Your own service file ${service.ownFile}` : 'The hub service'} did not start the hub. Its log: ${serviceLog(d)}`);

/** The hub that the installed service runs, started when it is not running. Throws when the service gives none. */
async function hubFromService(service: ServiceStatus, d: ServiceDeps): Promise<string> {
  if (service.unreachable) throw new Error(service.unreachable);
  if (!service.running) await startService(d);
  const url = await waitForService(d);
  if (!url) throw didNotStart(service, d);
  return url;
}

function refuseNewAddress(service: ServiceStatus, extra: string[]): void {
  if (!service.installed || !extra.length) return;
  throw new Error(service.ownFile
    ? `The hub runs from your own service file. To change its address, put ${extra.join(' ')} in ${service.ownFile} and run: ${ymCommand()} hub restart`
    : `The hub runs as a service. To change its address: ${ymCommand()} service install ${extra.join(' ')}`);
}

/** The running hub, or a new one: through the OS service when it is installed, so it stays supervised. */
export async function startHubInBackground(extra: string[] = [], d = serviceDeps()): Promise<string> {
  const existing = await runningHubUrl();
  if (existing) return existing;
  const service = await serviceStatus(d);
  refuseNewAddress(service, extra);
  readHubEnv(); // The hub refuses an unsafe file; say why here instead of only in its log.
  return service.installed ? await hubFromService(service, d) : await startDetached(extra);
}

/** Throws the reason a restart could not bring the hub back, so that it is found before a working hub is stopped. */
export async function checkRestart(extra: string[] = [], d = serviceDeps()): Promise<void> {
  readHubEnv();
  const service = await serviceStatus(d);
  refuseNewAddress(service, extra);
  if (service.unreachable) throw new Error(service.unreachable);
}

/** Waits up to 20 seconds, the time a hub may take to save its agents' work. */
async function ended(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 200));
  return !isAlive(pid);
}

/** Stops the hub and lets its agents save. Returns whether one was running. */
export async function stopHub(d = serviceDeps()): Promise<boolean> {
  const info = readHubInfo();
  const running = Boolean(info && isAlive(info.pid));
  const service = await serviceStatus(d);
  if (service.ownFile) await stopOwnService(service, running ? info!.pid : null, d);
  if (running && isAlive(info!.pid)) {
    process.kill(info!.pid, 'SIGTERM');
    if (!await ended(info!.pid)) throw new Error(`The hub (pid ${info!.pid}) is still saving its agents' work. Try again in a minute.`);
  }
  if (!service.ownFile) await stopService(d);
  clearHubInfo();
  return running;
}

/** A person's own service may start the hub again after any exit, so its manager has to stop it, before any signal. */
async function stopOwnService(service: ServiceStatus, hubPid: number | null, d: ServiceDeps): Promise<void> {
  if (service.unreachable) throw new Error(`The hub was not stopped, because your own service file could start it again. ${service.unreachable}`);
  await stopService(d);
  // The hub can also be a child of what the service runs. A second signal would cut its saving short.
  if (service.running && hubPid !== null && !await ended(hubPid) && hubPid === service.pid) throw new Error(`The hub (pid ${hubPid}) is still saving its agents' work. Try again in a minute.`);
  if ((await serviceStatus(d)).running) throw new Error(`Your own service file ${service.ownFile} did not stop the hub. Its log: ${serviceLog(d)}`);
}

/** The address a running hub was told to use, so moving it into the service does not change it. */
async function addressOf(pid: number): Promise<Address> {
  const args = (await run('ps', ['-p', String(pid), '-o', 'args=']).catch(() => null))?.stdout ?? '';
  const flag = (name: string) => new RegExp(`--${name}[ =](\\S+)`).exec(args)?.[1];
  const host = flag('host'), port = flag('port');
  return { ...(host ? { host } : {}), ...(port ? { port } : {}) };
}

/** How the hub is kept running after `ym start` or `ym service install`. */
export type HubKept =
  | { url: string; by: 'service'; lingerCommand: string | null; ownFile: string | null; changed: string[]; copy: string | null;
    /** Why a new service file was taken back, when that happened. The service from before runs the hub. */
    undone: string | null }
  | { url: string; by: 'background'; why: string }
  /** A hub runs and a service is installed, but nobody here can say whether one belongs to the other. */
  | { url: string; by: 'unknown'; why: string };

type Address = { host?: string; port?: string };

/** Recovery after a crash can take longer than a start, so only a service that is not running at all counts as failed. */
async function waitForService(d: ServiceDeps): Promise<string | null> {
  return await waitForHub(15) ?? ((await serviceStatus(d)).running ? await waitForHub(45) : null);
}

const byService = (url: string, service: ServiceStatus, more: Partial<Extract<HubKept, { by: 'service' }>> = {}): HubKept =>
  ({ url, by: 'service', lingerCommand: service.lingerCommand, ownFile: service.ownFile, changed: [], copy: null, undone: null, ...more });

/** A running hub, without setting up a service. One that is already installed still runs it. */
export async function ensureHub(d = serviceDeps()): Promise<HubKept> {
  const url = await startHubInBackground([], d);
  const service = await serviceStatus(d);
  return service.running ? byService(url, service) : { url, by: 'background', why: '' };
}

/** A running hub that the OS restarts and starts again at login; where that is impossible, a background one and why. */
export async function ensureService(at: Address = {}, opts: { reinstall?: boolean } = {}, d = serviceDeps()): Promise<HubKept> {
  const before = await serviceStatus(d);
  const hub = await runningHub();
  const refused = opts.reinstall ? ownFileNote('install', d) : null;
  if (refused) throw new Error(refused);
  if (before.unreachable) {
    if (!hub) throw new Error(before.unreachable);
    return { url: hub.url, by: 'unknown', why: before.unreachable };
  }
  if (before.ownFile) return await useOwnService(before, hub, d);
  const keep = !opts.reinstall && serviceRunsThisInstall(d);
  if (keep && before.running && hub?.pid === before.pid) return byService(hub!.url, before);
  const why = before.otherHome ? `the service on this account runs the hub for ${before.otherHome}` : await serviceBlocker(d);
  if (why) return { url: await startHubInBackground(addressArgs(at), d), by: 'background', why };
  // Stopped, or still recovering after a restart: the installed service is fine as it is.
  if (keep && !hub && (before.running || await startService(d).catch(() => false))) {
    const url = await waitForService(d);
    if (url) return byService(url, before);
  }
  return await replaceService(at, hub, d);
}

/** Runs the hub through a service file a person wrote. The file itself stays as it is. */
async function useOwnService(service: ServiceStatus, hub: RunningHub | null, d: ServiceDeps): Promise<HubKept> {
  if (hub && service.running) return byService(hub.url, service);
  if (!hub) return byService(await hubFromService(service, d), service);
  const address = await addressOf(hub.pid);
  await stopHub(d);
  try {
    return byService(await hubFromService(service, d), service);
  } catch (err) {
    await stopService(d); // Two hubs cannot share one home, so the service must not keep trying beside this one.
    return { url: await startDetached(addressArgs(address)), by: 'background', why: (err as Error).message };
  }
}

/** What keeps a hub running that was never stopped, because the new service file could not be written. */
async function stillRunning(hub: RunningHub, why: string, d: ServiceDeps): Promise<HubKept> {
  const service = await serviceStatus(d);
  return service.running ? byService(hub.url, service, { undone: why }) : { url: hub.url, by: 'background', why };
}

/** Installs a new service file and moves the hub to it. When that fails, what ran before runs again. */
async function replaceService(at: Address, hub: RunningHub | null, d: ServiceDeps): Promise<HubKept> {
  const current = { ...installedAddress(d), ...(hub ? await addressOf(hub.pid) : {}) };
  const earlier = await earlierService(d);
  const wanted = { host: at.host ?? current.host, port: at.port ?? current.port };
  const files = serviceFiles(wanted, d);
  let why: string;
  let staged: StagedService | undefined;
  try {
    staged = stageService(files, d);
  } catch (err) {
    if (hub) return await stillRunning(hub, (err as Error).message, d);
    // Without a hub to protect, installing meets the same problem below and what ran before is started.
  }
  if (hub) await stopHub(d).catch((err: unknown) => { if (staged) unstage(staged); throw err; });
  try {
    const copy = await installService(files, d, earlier, staged);
    const url = await waitForService(d);
    if (url) return byService(url, await serviceStatus(d), { copy, changed: [...(earlier.file?.text === files.content ? [] : [files.path]), ...(copy ? [copy] : [])] });
    why = `The new service did not start the hub. Its log: ${serviceLog(d)}`;
    await restoreService(earlier, d, copy);
  } catch (err) {
    why = (err as Error).message;
  }
  const url = earlier.active ? await waitForService(d) : null;
  if (url) return byService(url, await serviceStatus(d), { undone: why });
  await stopService(d);
  // A new address may be what failed, so it is used only when there was no hub before.
  return { url: await startDetached(addressArgs(hub || earlier.file ? current : wanted)), by: 'background', why };
}

export const addressArgs = (at: { host?: string; port?: string }) => [...(at.host ? ['--host', at.host] : []), ...(at.port ? ['--port', at.port] : [])];
