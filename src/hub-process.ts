import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { selfCommand } from './connect.ts';
import { clearHubInfo, readHubInfo } from './hub.ts';
import { paths } from './paths.ts';
import { isAlive, run } from './proc.ts';
import { installedAddress, installService, serviceBlocker, serviceDeps, serviceFiles, serviceRunsThisInstall, serviceStatus, startService, stopService, uninstallService, type ServiceDeps } from './service.ts';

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

/** The running hub, or a new one: through the OS service when it is installed, so it stays supervised. */
export async function startHubInBackground(extra: string[] = [], d = serviceDeps()): Promise<string> {
  const existing = await runningHubUrl();
  if (existing) return existing;
  const service = await serviceStatus(d);
  if (service.installed) {
    if (extra.length) throw new Error(`The hub runs as a service. To change its address: ym service install ${extra.join(' ')}`);
    // An unusable service manager (a login without a desktop session) must not leave the machine without a hub.
    const asked = service.running || await startService(d).catch(() => false);
    const url = asked ? await waitForHub(15) : null;
    if (url) return url;
    if (asked) throw new Error(`The hub service did not start the hub. See ${paths.hubLog()}`);
    return await startDetached(addressArgs(installedAddress(d)));
  }
  return await startDetached(extra);
}

/** Stops the hub and lets its agents save. Returns whether one was running. */
export async function stopHub(d = serviceDeps()): Promise<boolean> {
  const info = readHubInfo();
  const running = Boolean(info && isAlive(info.pid));
  if (running) {
    process.kill(info!.pid, 'SIGTERM');
    for (let i = 0; i < 100 && isAlive(info!.pid); i++) await new Promise((r) => setTimeout(r, 200));
    if (isAlive(info!.pid)) throw new Error(`The hub (pid ${info!.pid}) is still saving its agents' work. Try again in a minute.`);
  }
  await stopService(d);
  clearHubInfo();
  return running;
}

/** The address a running hub was told to use, so moving it into the service does not change it. */
async function addressOf(pid: number): Promise<{ host?: string; port?: string }> {
  const args = (await run('ps', ['-p', String(pid), '-o', 'args=']).catch(() => null))?.stdout ?? '';
  const flag = (name: string) => new RegExp(`--${name}[ =](\\S+)`).exec(args)?.[1];
  return { host: flag('host'), port: flag('port') };
}

export type HubKept = { url: string; by: 'service'; lingerCommand: string | null } | { url: string; by: 'background'; why: string };

/** Recovery after a crash can take longer than a start, so only a service that is not running at all counts as failed. */
async function waitForService(d: ServiceDeps): Promise<string | null> {
  return await waitForHub(15) ?? ((await serviceStatus(d)).running ? await waitForHub(45) : null);
}

/** A running hub that the OS restarts and starts again at login; where that is impossible, a background one and why. */
export async function ensureService(at: { host?: string; port?: string } = {}, opts: { reinstall?: boolean } = {}, d = serviceDeps()): Promise<HubKept> {
  const before = await serviceStatus(d);
  const hub = await runningHub();
  const keep = !opts.reinstall && serviceRunsThisInstall(d);
  if (keep && before.running && hub?.pid === before.pid) return { url: hub!.url, by: 'service', lingerCommand: before.lingerCommand };
  const why = before.otherHome ? `the service on this account runs the hub for ${before.otherHome}` : await serviceBlocker(d);
  if (why) return { url: await startHubInBackground(addressArgs(at), d), by: 'background', why };
  // Stopped, or still recovering after a restart: the installed service is fine as it is.
  if (keep && !hub && (before.running || await startService(d).catch(() => false))) {
    const url = await waitForService(d);
    if (url) return { url, by: 'service', lingerCommand: before.lingerCommand };
  }
  const current = hub ? await addressOf(hub.pid) : {};
  const installed = installedAddress(d);
  const address = { host: at.host ?? current.host ?? installed.host, port: at.port ?? current.port ?? installed.port };
  if (hub) await stopHub(d);
  try {
    await installService(serviceFiles(address, d), d);
    const url = await waitForService(d);
    if (url) return { url, by: 'service', lingerCommand: (await serviceStatus(d)).lingerCommand };
    await uninstallService(d);
    throw new Error(`the service did not start the hub, see ${paths.hubLog()}`);
  } catch (err) {
    return { url: await startDetached(addressArgs(address)), by: 'background', why: (err as Error).message };
  }
}

export const addressArgs = (at: { host?: string; port?: string }) => [...(at.host ? ['--host', at.host] : []), ...(at.port ? ['--port', at.port] : [])];
