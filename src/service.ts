import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { selfCommand } from './connect.ts';
import { yardHome } from './paths.ts';
import { run, type RunResult } from './proc.ts';

/**
 * Process supervision for the hub, or for the worker of a joined computer: the OS service manager restarts it if it
 * crashes and starts it at login, so agents keep being supervised without anyone keeping a terminal open.
 */
export interface ServiceFiles {
  kind: 'launchd' | 'systemd';
  path: string;
  content: string;
}

export type ServiceRole = 'hub' | 'worker';
interface Named { label: string; unit: string; command: string[]; log: string; description: string }
const SERVICES: Record<ServiceRole, Named> = {
  hub: { label: 'dev.yardmaster.hub', unit: 'yardmaster-hub.service', command: ['hub', 'run'], log: 'hub.log', description: 'Yardmaster hub (coordinates coding agents)' },
  worker: { label: 'dev.yardmaster.worker', unit: 'yardmaster-worker.service', command: ['worker'], log: 'worker.log', description: 'Yardmaster worker (runs coding agents for your hub)' },
};

/** What the service code needs from the computer, so tests can stand in for the real service manager. */
export interface ServiceDeps {
  /** What the service runs. The hub, unless said otherwise. */
  role?: ServiceRole;
  platform: NodeJS.Platform;
  home: string;
  /** The account's home folder, where the service manager looks. HOME can point somewhere else. */
  accountHome: string;
  user: string;
  uid: number;
  yardHome: string;
  run: (cmd: string, args: string[]) => Promise<RunResult>;
}

export function serviceDeps(role: ServiceRole = 'hub'): ServiceDeps {
  const account = userInfo();
  return { role, platform: process.platform, home: homedir(), accountHome: account.homedir, user: account.username, uid: account.uid, yardHome: resolve(yardHome()), run: (cmd, args) => run(cmd, args) };
}

const named = (d: ServiceDeps): Named => SERVICES[d.role ?? 'hub'];

const servicePath = (d: ServiceDeps) => (d.platform === 'darwin'
  ? join(d.home, 'Library', 'LaunchAgents', `${named(d).label}.plist`)
  : join(d.home, '.config', 'systemd', 'user', named(d).unit));

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const unxml = (s: string | undefined) => s?.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export function serviceFiles(at: { host?: string; port?: string } = {}, d = serviceDeps()): ServiceFiles {
  const args = [...selfCommand(), ...named(d).command, ...(at.host ? ['--host', at.host] : []), ...(at.port ? ['--port', at.port] : [])];
  const log = join(d.yardHome, named(d).log);
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: d.home, YARDMASTER_HOME: d.yardHome };
  if (d.platform === 'darwin') {
    return {
      kind: 'launchd',
      path: servicePath(d),
      content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${named(d).label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`,
    };
  }
  const quote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, '\\$1')}"`);
  return {
    kind: 'systemd',
    path: servicePath(d),
    content: `[Unit]
Description=${named(d).description}
After=network-online.target

[Service]
ExecStart=${args.map(quote).join(' ')}
${Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`).join('\n')}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`,
  };
}

const BORROWED_HOME = 'HOME is not the home folder of this account, so the system would not find the service';

/** The service manager reads the account's own folder, so a file written under another HOME would never start again. */
function borrowedHome(d: ServiceDeps): boolean {
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  return real(d.home) !== real(d.accountHome);
}

/** Why the OS cannot keep the hub running here, or null when it can. */
export async function serviceBlocker(d = serviceDeps()): Promise<string | null> {
  if (borrowedHome(d)) return BORROWED_HOME;
  const asked = await (d.platform === 'darwin' ? d.run('launchctl', ['print', `gui/${d.uid}`]) : d.run('systemctl', ['--user', 'show-environment'])).catch(() => null);
  if (asked?.code === 0) return null;
  return d.platform === 'darwin' ? 'macOS starts services only in a signed-in desktop session' : 'there is no systemd for your user here, which is usual in containers and sandboxes';
}

/** The Yardmaster home an installed service file runs the hub for, or null when there is no file. */
function installedFor(d: ServiceDeps): string | null {
  const file = servicePath(d);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const home = d.platform === 'darwin'
    ? unxml(/<key>YARDMASTER_HOME<\/key><string>([^<]*)<\/string>/.exec(text)?.[1])
    : /^Environment="?YARDMASTER_HOME=(.*?)"?$/m.exec(text)?.[1]?.replace(/\\(.)/g, '$1');
  // Older files name the home only when it is not the default one.
  return resolve(home ?? join(d.home, '.yardmaster'));
}

const isOurs = (d: ServiceDeps) => !borrowedHome(d) && installedFor(d) === d.yardHome;

function refuseOtherHome(d: ServiceDeps): void {
  const home = installedFor(d);
  if (home && home !== d.yardHome) throw new Error(`The service on this account already runs the ${d.role ?? 'hub'} for ${home}. To change it, use that one: YARDMASTER_HOME="${home}" ym ${d.role === 'worker' ? 'leave' : 'service uninstall'}`);
}

export interface ServiceStatus {
  installed: boolean;
  running: boolean;
  pid: number | null;
  /** Set when the account's service belongs to a different Yardmaster home. */
  otherHome: string | null;
  /** On Linux, the command that keeps the service running after logout, when that is off. */
  lingerCommand: string | null;
}

/** Whether the installed file starts the program this command runs as, so an install that moved gets a new file. */
export function serviceRunsThisInstall(d = serviceDeps()): boolean {
  if (!isOurs(d)) return false;
  const text = readFileSync(servicePath(d), 'utf8');
  return selfCommand().every((part) => text.includes(d.platform === 'darwin' ? xml(part) : part));
}

/** The address the installed service was given, so no later setup moves the hub away from the machines that use it. */
export function installedAddress(d = serviceDeps()): { host?: string; port?: string } {
  if (!isOurs(d)) return {};
  const text = readFileSync(servicePath(d), 'utf8');
  const flag = (name: string) => (d.platform === 'darwin'
    ? unxml(new RegExp(`<string>--${name}</string>\\s*<string>([^<]*)</string>`).exec(text)?.[1])
    : new RegExp(`^ExecStart=.* --${name} "?([^"\\s]+)`, 'm').exec(text)?.[1]);
  const host = flag('host'), port = flag('port');
  return { ...(host ? { host } : {}), ...(port ? { port } : {}) };
}

/** The state the service manager reports. A file on disk alone proves nothing. */
export async function serviceStatus(d = serviceDeps()): Promise<ServiceStatus> {
  const home = installedFor(d);
  const none = { installed: false, running: false, pid: null, lingerCommand: null };
  if (!home) return { ...none, otherHome: null };
  if (home !== d.yardHome) return { ...none, otherHome: home };
  const { running, pid } = d.platform === 'darwin' ? await launchdState(d) : await systemdState(d);
  return { installed: true, running, pid, otherHome: null, lingerCommand: d.platform === 'darwin' ? null : await lingerCommand(d) };
}

async function launchdState(d: ServiceDeps): Promise<{ running: boolean; pid: number | null }> {
  const r = await d.run('launchctl', ['print', `gui/${d.uid}/${named(d).label}`]).catch(() => null);
  const pid = r?.code === 0 ? Number(/^\s*pid = (\d+)/m.exec(r.stdout)?.[1] ?? 0) : 0;
  return { running: pid > 0, pid: pid || null };
}

async function systemdState(d: ServiceDeps): Promise<{ running: boolean; pid: number | null }> {
  const r = await d.run('systemctl', ['--user', 'show', named(d).unit, '--property=LoadState,ActiveState,MainPID']).catch(() => null);
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(r?.stdout ?? '')?.[1];
  const running = r?.code === 0 && field('LoadState') === 'loaded' && field('ActiveState') === 'active';
  return { running, pid: running ? Number(field('MainPID')) || null : null };
}

/** Without lingering, systemd stops a user's services at logout and does not start them at boot. */
async function lingerCommand(d: ServiceDeps): Promise<string | null> {
  const r = await d.run('loginctl', ['show-user', d.user, '--property=Linger']).catch(() => null);
  const off = r !== null && (/^Linger=no$/m.test(r.stdout) || /not logged in or lingering/.test(r.stderr));
  return off ? `sudo loginctl enable-linger ${d.user}` : null;
}

async function must(d: ServiceDeps, cmd: string, args: string[]): Promise<void> {
  const r = await d.run(cmd, args);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${(r.stderr || r.stdout).trim() || `exit code ${r.code}`}`);
}

/** Installs and activates the service, or throws and leaves things as they were. Stop a running hub first. */
export async function installService(f: ServiceFiles, d = serviceDeps()): Promise<void> {
  if (borrowedHome(d)) throw new Error(BORROWED_HOME);
  refuseOtherHome(d);
  const previous = existsSync(f.path) ? readFileSync(f.path, 'utf8') : null;
  mkdirSync(dirname(f.path), { recursive: true });
  writeFileSync(f.path, f.content);
  try {
    if (f.kind === 'launchd') {
      await d.run('launchctl', ['bootout', `gui/${d.uid}/${named(d).label}`]).catch(() => undefined);
      await must(d, 'launchctl', ['bootstrap', `gui/${d.uid}`, f.path]);
    } else {
      await must(d, 'systemctl', ['--user', 'daemon-reload']);
      await must(d, 'systemctl', ['--user', 'enable', named(d).unit]);
      await must(d, 'systemctl', ['--user', 'restart', named(d).unit]);
    }
  } catch (err) {
    if (previous === null) rmSync(f.path, { force: true });
    else writeFileSync(f.path, previous);
    if (f.kind === 'systemd') await d.run('systemctl', ['--user', 'daemon-reload']).catch(() => undefined);
    throw err;
  }
}

/** Starts the installed service. False when none is installed for this home. */
export async function startService(d = serviceDeps()): Promise<boolean> {
  if (!isOurs(d)) return false;
  if (d.platform === 'darwin') {
    // Already loaded but not running (the hub was stopped by its own signal): bootstrap refuses, kickstart starts it.
    const r = await d.run('launchctl', ['bootstrap', `gui/${d.uid}`, servicePath(d)]);
    if (r.code !== 0) await must(d, 'launchctl', ['kickstart', `gui/${d.uid}/${named(d).label}`]);
  } else await must(d, 'systemctl', ['--user', 'start', named(d).unit]);
  return true;
}

/**
 * Stops the service until the next start or login. The hub itself is stopped first, by its own signal, so its agents
 * have time to save; this then keeps the service manager from starting another one.
 */
export async function stopService(d = serviceDeps()): Promise<void> {
  if (!isOurs(d)) return;
  await (d.platform === 'darwin' ? d.run('launchctl', ['bootout', `gui/${d.uid}/${named(d).label}`]) : d.run('systemctl', ['--user', 'stop', named(d).unit])).catch(() => undefined);
}

export async function uninstallService(d = serviceDeps()): Promise<void> {
  refuseOtherHome(d);
  if (!isOurs(d)) return;
  await stopService(d);
  if (d.platform !== 'darwin') await d.run('systemctl', ['--user', 'disable', named(d).unit]).catch(() => undefined);
  rmSync(servicePath(d), { force: true });
}
