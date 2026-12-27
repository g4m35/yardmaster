import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isThisInstall, selfCommand, shQuote, ymCommand } from './connect.ts';
import { yardHomePath } from './paths.ts';
import { run, type RunResult } from './proc.ts';
import { isOurProgram, programOf, readContents, readServiceFile, renderService, samePath, serviceName, servicePath, type ServiceAccount, type ServiceFile, type ServiceRole } from './service-file.ts';

/**
 * Process supervision for the hub, or for the worker of a joined computer: the OS service manager restarts it if it
 * crashes and starts it at login, so agents keep being supervised without anyone keeping a terminal open.
 */
export interface ServiceFiles {
  kind: 'launchd' | 'systemd';
  path: string;
  content: string;
}

/** What the service code needs from the computer, so tests can stand in for the real service manager. */
export interface ServiceDeps extends ServiceAccount {
  /** The account's home folder, where the service manager looks. HOME can point somewhere else. */
  accountHome: string;
  yardHome: string;
  run: (cmd: string, args: string[]) => Promise<RunResult>;
}

export function serviceDeps(role: ServiceRole = 'hub'): ServiceDeps {
  const account = userInfo();
  return { role, platform: process.platform, home: homedir(), accountHome: account.homedir, user: account.username, uid: account.uid, yardHome: resolve(yardHomePath()), run: (cmd, args) => run(cmd, args) };
}

export function serviceFiles(at: { host?: string; port?: string } = {}, d = serviceDeps()): ServiceFiles {
  const args = [...selfCommand(), ...serviceName(d).command, ...(at.host ? ['--host', at.host] : []), ...(at.port ? ['--port', at.port] : [])];
  const env: [string, string][] = [['PATH', process.env.PATH ?? '/usr/bin:/bin'], ['HOME', d.home], ['YARDMASTER_HOME', d.yardHome]];
  return { kind: d.platform === 'darwin' ? 'launchd' : 'systemd', path: servicePath(d), content: renderService(d, args, env, join(d.yardHome, serviceName(d).log)) };
}

const BORROWED_HOME = 'HOME is not the home folder of this account, so the system would not find the service';

/** The service manager reads the account's own folder, so a file written under another HOME would never start again. */
const borrowedHome = (d: ServiceDeps) => !samePath(d.home, d.accountHome);

const askManager = (d: ServiceDeps) => (d.platform === 'darwin' ? d.run('launchctl', ['print', `gui/${d.uid}`]) : d.run('systemctl', ['--user', 'show-environment'])).catch((err: Error) => ({ code: 1, stdout: '', stderr: err.message }));

const roleOf = (d: ServiceDeps): ServiceRole => d.role ?? 'hub';

/** Why the OS cannot keep the hub or worker running here, or null when it can. */
export async function serviceBlocker(d = serviceDeps()): Promise<string | null> {
  if (borrowedHome(d)) return BORROWED_HOME;
  if ((await askManager(d)).code === 0) return null;
  return d.platform === 'darwin' ? 'macOS starts services only in a signed-in desktop session' : 'there is no systemd for your user here, which is usual in containers and sandboxes';
}

/** For an installed service: that its service manager does not answer here, and what to do. Null when it answers. */
async function unreachable(d: ServiceDeps): Promise<string | null> {
  const asked = await askManager(d);
  if (asked.code === 0) return null;
  const said = (asked.stderr || asked.stdout).trim().split('\n')[0]!.replace(/\.$/, '');
  const [tool, signIn] = d.platform === 'darwin' ? ['launchctl', 'Sign in to the desktop of this Mac'] : ['systemctl', `Sign in to this computer directly as ${d.user}, not through su or sudo`];
  const meanwhile = roleOf(d) === 'hub' ? 'To run the hub in this terminal until then' : 'To take tasks in this terminal until then';
  return `A ${roleOf(d)} service is installed, but ${tool} cannot be reached from here${said ? ` (${said})` : ''}. ${signIn} and try again. ${meanwhile}: ${ymCommand()} ${serviceName(d).command.join(' ')}`;
}

/** The installed file when it runs the hub for this Yardmaster home, or the worker for what this computer joined. */
function currentFile(d: ServiceDeps): ServiceFile | null {
  const file = borrowedHome(d) ? null : readServiceFile(d);
  return file && !file.otherWork && samePath(file.yardHome, d.yardHome) ? file : null;
}

/** What the installed worker service does when it is a person's own setup for another hub (`ym worker --hub URL`), or null. */
export function otherWorkerService(d = serviceDeps('worker')): string | null {
  return (borrowedHome(d) ? null : readServiceFile(d))?.otherWork ?? null;
}

/**
 * Whether the installed file plainly runs `ym worker` for what this computer joined. A wrapper, a systemd drop-in or a
 * file of variables that cannot be read could name another hub, so with one of those it is not plain.
 */
export function runsJoinedWorker(d = serviceDeps('worker')): boolean {
  const file = currentFile(d);
  if (!file || existsSync(`${file.path}.d`)) return false;
  const program = programOf(file.args, d), [, script] = program;
  return file.args.slice(program.length).join(' ') === serviceName(d).command.join(' ')
    && isOurProgram(program) && (script === undefined || isThisInstall(script))
    && readContents(file.text, d).envFiles.every(isReadable);
}

const isReadable = (path: string): boolean => { try { accessSync(path, constants.R_OK); return true; } catch { return false; } };

/** The installed service file when a person wrote it. */
export function ownServiceFile(d = serviceDeps()): string | null {
  const file = currentFile(d);
  return file?.origin === 'own' ? file.path : null;
}

/** The home of another Yardmaster that the installed file belongs to, or null. */
function otherHome(d: ServiceDeps): string | null {
  const file = borrowedHome(d) ? null : readServiceFile(d);
  return file && !samePath(file.yardHome, d.yardHome) ? file.yardHome : null;
}

const stopOwnCommand = (d: ServiceDeps) => (d.platform === 'darwin' ? `launchctl bootout gui/${d.uid}/${serviceName(d).label};` : `systemctl --user disable --now ${serviceName(d).unit} &&`);

/** How a person stops their own service until its next start or login. */
export const stopNowCommand = (d = serviceDeps()) => (d.platform === 'darwin' ? `launchctl bootout gui/${d.uid}/${serviceName(d).label}` : `systemctl --user stop ${serviceName(d).unit}`);

/** How a person stops and deletes their own service file, which Yardmaster will not do for them. */
export const removeOwnCommand = (d = serviceDeps()) => `${stopOwnCommand(d)} rm ${shQuote(servicePath(d))}`;

/** Why Yardmaster will not write or remove the installed file, and what the person can do instead. Null when it may. */
export function ownFileNote(action: 'install' | 'uninstall', d = serviceDeps()): string | null {
  const file = borrowedHome(d) ? null : readServiceFile(d);
  if (file?.origin !== 'own') return null;
  const [use, install] = roleOf(d) === 'hub' ? ['hub start', 'service install'] : ['start', 'start'];
  const next = action === 'uninstall' ? `To remove it yourself, run: ${removeOwnCommand(d)}`
    : `To use it, run: ${ymCommand()} ${use}. To let Yardmaster manage the service instead, run: ${stopOwnCommand(d)} mv ${shQuote(file.path)} ${shQuote(`${file.path}.mine`)} && ${ymCommand()} ${install}`;
  return `Nothing was changed. ${file.path} is your own service file, and Yardmaster only changes files it wrote. ${next}`;
}

function refuseToChange(action: 'install' | 'uninstall', d: ServiceDeps): void {
  const other = otherHome(d);
  if (other) throw new Error(`The service on this account already runs the ${roleOf(d)} for ${other}. To change it, use that one: YARDMASTER_HOME="${other}" ym ${roleOf(d) === 'hub' ? 'service uninstall' : 'leave'}`);
  const own = ownFileNote(action, d);
  if (own) throw new Error(own);
  const work = otherWorkerService(d);
  if (work) throw new Error(`Nothing was changed. The service in ${servicePath(d)} is your own: it ${work}`);
}

export interface ServiceStatus {
  installed: boolean;
  running: boolean;
  pid: number | null;
  /** Set when the account's service belongs to a different Yardmaster home. */
  otherHome: string | null;
  /** The path of the service file when a person wrote it. Yardmaster uses such a file and never changes it. */
  ownFile: string | null;
  /** Set when the service manager cannot be asked from here, so nothing is known about the service. */
  unreachable: string | null;
  /** On Linux, the command that keeps the service running after logout, when that is off. */
  lingerCommand: string | null;
}

/** Whether the installed file starts the program this command runs as, so an install that moved gets a new file. */
export function serviceRunsThisInstall(d = serviceDeps()): boolean {
  const file = currentFile(d);
  return file !== null && selfCommand().every((part) => file.args.includes(part));
}

/** The address the installed service was given, so no later setup moves the hub away from the machines that use it. */
export function installedAddress(d = serviceDeps()): { host?: string; port?: string } {
  const { host, port } = currentFile(d) ?? {};
  return { ...(host ? { host } : {}), ...(port ? { port } : {}) };
}

/** Where the installed service's log is: a file, or the command that shows it. */
export function serviceLog(d = serviceDeps()): string {
  return currentFile(d)?.log ?? (d.platform === 'darwin' ? join(d.yardHome, serviceName(d).log) : `journalctl --user -u ${serviceName(d).unit}`);
}

/** The state the service manager reports. A file on disk alone proves nothing. */
export async function serviceStatus(d = serviceDeps()): Promise<ServiceStatus> {
  const file = currentFile(d);
  if (!file) return { installed: false, running: false, pid: null, otherHome: otherHome(d), ownFile: null, unreachable: null, lingerCommand: null };
  const { answered, running, pid } = d.platform === 'darwin' ? await launchdState(d) : await systemdState(d);
  return {
    installed: true, running, pid, otherHome: null, ownFile: ownServiceFile(d),
    unreachable: answered ? null : await unreachable(d), lingerCommand: d.platform === 'darwin' ? null : await lingerCommand(d),
  };
}

/** `active` is true also while the manager waits to start the hub again. */
interface ManagerState { answered: boolean; active: boolean; running: boolean; pid: number | null }

async function launchdState(d: ServiceDeps): Promise<ManagerState> {
  const r = await d.run('launchctl', ['print', `gui/${d.uid}/${serviceName(d).label}`]).catch(() => null);
  const loaded = r?.code === 0;
  const pid = loaded ? Number(/^\s*pid = (\d+)/m.exec(r.stdout)?.[1] ?? 0) : 0;
  return { answered: loaded, active: loaded, running: pid > 0, pid: pid || null };
}

async function systemdState(d: ServiceDeps): Promise<ManagerState> {
  const r = await d.run('systemctl', ['--user', 'show', serviceName(d).unit, '--property=LoadState,ActiveState,MainPID']).catch(() => null);
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(r?.stdout ?? '')?.[1];
  const state = r?.code === 0 && field('LoadState') === 'loaded' ? field('ActiveState') : undefined;
  const running = state === 'active';
  return { answered: r?.code === 0, active: running || state === 'activating' || state === 'reloading', running, pid: running ? Number(field('MainPID')) || null : null };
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

const attempt = (d: ServiceDeps, cmd: string, args: string[]) => d.run(cmd, args).catch(() => undefined);

const nextTo = (path: string) => `${path}.new`;

/** Removes a file nothing uses. One that cannot be removed is not worth losing the hub over. */
function removeSpare(path: string): void {
  try { rmSync(path, { force: true }); } catch { /* It stays, beside the file. */ }
}

/** Writes the text beside the file. Renaming it into place is one step, so a full disk or a crash cannot leave half a file. */
function writeNext(path: string, text: string, mode: number): void {
  writeFileSync(nextTo(path), text, { mode });
  chmodSync(nextTo(path), mode);
}

/** Copies a file a person had changed to a name that is still free, and returns that name. */
function keepCopy(path: string): string {
  let copy = `${path}.yardmaster-backup`;
  for (let i = 2; existsSync(copy); i++) copy = `${path}.yardmaster-backup-${i}`;
  try {
    copyFileSync(path, copy);
  } catch (err) {
    removeSpare(copy); // A full disk can leave half of it.
    throw err;
  }
  return copy;
}

/** Whether a file runs a program that is there and is not the one in `next`. One that is gone was an install that moved. */
function runsOtherProgram(file: ServiceFile, next: string[], d: ServiceDeps): boolean {
  const program = programOf(file.args, d);
  return program.every((part) => existsSync(part)) && !(program.length === next.length && program.every((part, i) => samePath(part, next[i]!)));
}

/**
 * Whether a person may have put something in the file that is not in what this install writes. A changed PATH,
 * program or address does not show in the file's form, so any difference there counts.
 */
function holdsChanges(file: ServiceFile, content: string, d: ServiceDeps): boolean {
  if (file.text === content) return false;
  const next = readContents(content, d);
  const path = (env: [string, string][]) => env.find(([name]) => name === 'PATH')?.[1];
  const address = (args: string[]) => args.slice(programOf(args, d).length + serviceName(d).command.length).join(' ');
  return file.origin === 'edited' || path(file.env) !== path(next.env) || runsOtherProgram(file, programOf(next.args, d), d)
    || (address(file.args) !== '' && address(file.args) !== address(next.args));
}

const modeOf = (file: ServiceFile) => statSync(file.path).mode & 0o777;

/** The service as it was before a change, so that a change that fails can be taken back. */
export interface EarlierService { file: { text: string; mode: number } | null; enabled: boolean; active: boolean }

export async function earlierService(d = serviceDeps()): Promise<EarlierService> {
  const file = currentFile(d);
  if (!file) return { file: null, enabled: false, active: false };
  const { active } = d.platform === 'darwin' ? await launchdState(d) : await systemdState(d);
  const enabled = d.platform === 'darwin' || (await attempt(d, 'systemctl', ['--user', 'is-enabled', serviceName(d).unit]))?.code === 0;
  return { file: { text: file.text, mode: modeOf(file) }, enabled, active };
}

/** Puts the earlier service back: its file, whether it starts at login, and whether it runs now. */
export async function restoreService(earlier: EarlierService, d = serviceDeps(), copy: string | null = null): Promise<void> {
  const path = servicePath(d);
  // The file first: whatever the service manager says next, the earlier service is what starts at the next login.
  const problem = earlier.file ? putBack(path, earlier.file, copy) : null;
  const failed = await reactivate(earlier, path, d).then(() => null, (err: Error) => err);
  if (problem) throw new Error(`The earlier service file could not be put back: ${problem}${copy ? `. A copy is in ${copy}` : ''}`);
  if (failed) throw failed;
}

/** Puts the earlier file in place, unless it still is. Returns why it could not, because the service has to start again anyway. */
function putBack(path: string, file: { text: string; mode: number }, copy: string | null): string | null {
  try {
    if (existsSync(path) && readFileSync(path, 'utf8') === file.text) {
      if (copy) removeSpare(copy);
      return null;
    }
    if (!copy) writeNext(path, file.text, file.mode);
    renameSync(copy ?? nextTo(path), path); // Moving the copy works on a full disk too.
    return null;
  } catch (err) {
    removeSpare(nextTo(path));
    return (err as Error).message;
  }
}

async function reactivate(earlier: EarlierService, path: string, d: ServiceDeps): Promise<void> {
  if (d.platform === 'darwin') {
    await attempt(d, 'launchctl', ['bootout', `gui/${d.uid}/${serviceName(d).label}`]);
    if (!earlier.file) rmSync(path, { force: true });
    else if (earlier.active) await must(d, 'launchctl', ['bootstrap', `gui/${d.uid}`, path]);
    return;
  }
  if (!earlier.active) await attempt(d, 'systemctl', ['--user', 'stop', serviceName(d).unit]);
  if (!earlier.enabled) await attempt(d, 'systemctl', ['--user', 'disable', serviceName(d).unit]);
  if (!earlier.file) rmSync(path, { force: true });
  await attempt(d, 'systemctl', ['--user', 'daemon-reload']);
  if (earlier.enabled) await attempt(d, 'systemctl', ['--user', 'enable', serviceName(d).unit]);
  if (earlier.active) await must(d, 'systemctl', ['--user', 'restart', serviceName(d).unit]);
}

/** A new service file that waits beside the installed one, and the copy kept of a file a person had changed. */
export interface StagedService { next: string; copy: string | null }

/** Everything about a new service that needs room on the disk or a writable folder, done while the earlier hub still runs. */
export function stageService(f: ServiceFiles, d = serviceDeps()): StagedService {
  if (borrowedHome(d)) throw new Error(BORROWED_HOME);
  refuseToChange('install', d);
  const file = currentFile(d);
  try {
    mkdirSync(dirname(f.path), { recursive: true });
    writeNext(f.path, f.content, file ? modeOf(file) : 0o644);
    return { next: nextTo(f.path), copy: file && holdsChanges(file, f.content, d) ? keepCopy(f.path) : null };
  } catch (err) {
    removeSpare(nextTo(f.path));
    throw new Error(`The service file could not be written: ${(err as Error).message}`);
  }
}

export function unstage({ next, copy }: StagedService): void {
  removeSpare(next);
  if (copy) removeSpare(copy);
}

/**
 * Installs and activates the service, or throws and leaves things as they were. To replace a running hub, stage the
 * file first, then stop the hub, and pass what `earlierService` said before that. Returns the copy it kept of a file
 * a person had changed.
 */
export async function installService(f: ServiceFiles, d = serviceDeps(), before?: EarlierService, staged?: StagedService): Promise<string | null> {
  const { next, copy } = staged ?? stageService(f, d);
  const earlier = before ?? await earlierService(d);
  try {
    renameSync(next, f.path);
    if (f.kind === 'launchd') {
      await attempt(d, 'launchctl', ['bootout', `gui/${d.uid}/${serviceName(d).label}`]);
      await must(d, 'launchctl', ['bootstrap', `gui/${d.uid}`, f.path]);
    } else {
      await must(d, 'systemctl', ['--user', 'daemon-reload']);
      await must(d, 'systemctl', ['--user', 'enable', serviceName(d).unit]);
      await must(d, 'systemctl', ['--user', 'restart', serviceName(d).unit]);
    }
  } catch (err) {
    removeSpare(next);
    await restoreService(earlier, d, copy).catch(() => undefined); // The reason the install failed is the one to report.
    throw err;
  }
  return copy;
}

/** Starts the installed service. False when none is installed for this home. */
export async function startService(d = serviceDeps()): Promise<boolean> {
  const file = currentFile(d);
  if (!file) return false;
  if (d.platform !== 'darwin') {
    // A person's own unit may be new or changed since systemd last read it.
    if (file.origin === 'own') await attempt(d, 'systemctl', ['--user', 'daemon-reload']);
    await must(d, 'systemctl', ['--user', 'start', serviceName(d).unit]);
    return true;
  }
  // Already loaded but not running (it was stopped by its own signal): bootstrap refuses, kickstart starts it.
  const r = await d.run('launchctl', ['bootstrap', `gui/${d.uid}`, file.path]);
  if (r.code !== 0) await must(d, 'launchctl', ['kickstart', `gui/${d.uid}/${serviceName(d).label}`]);
  // A person's own file may load without starting anything.
  else if (file.origin === 'own' && !(await launchdState(d)).running) await attempt(d, 'launchctl', ['kickstart', `gui/${d.uid}/${serviceName(d).label}`]);
  return true;
}

/**
 * Stops the service until the next start or login. For Yardmaster's own file the hub or worker is stopped first, by its own
 * signal, so its agents have time to save; this then keeps the service manager from starting another one.
 */
export async function stopService(d = serviceDeps()): Promise<void> {
  if (!currentFile(d)) return;
  await (d.platform === 'darwin' ? attempt(d, 'launchctl', ['bootout', `gui/${d.uid}/${serviceName(d).label}`]) : attempt(d, 'systemctl', ['--user', 'stop', serviceName(d).unit]));
}

/** Removes the service. Returns the copy it kept of a file a person had changed. */
export async function uninstallService(d = serviceDeps()): Promise<string | null> {
  refuseToChange('uninstall', d);
  const file = currentFile(d);
  if (!file) return null;
  const problem = await unreachable(d);
  if (problem) throw new Error(`Nothing was changed. ${problem}`);
  const copy = holdsChanges(file, serviceFiles(installedAddress(d), d).content, d) ? keepCopy(file.path) : null;
  await stopService(d);
  if (d.platform !== 'darwin') await attempt(d, 'systemctl', ['--user', 'disable', serviceName(d).unit]);
  rmSync(file.path, { force: true });
  if (d.platform !== 'darwin') await attempt(d, 'systemctl', ['--user', 'daemon-reload']);
  return copy;
}
