import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import type { RunResult } from '../src/proc.ts';
import { readServiceFile, servicePath, type ServiceRole } from '../src/service-file.ts';
import type { ServiceDeps } from '../src/service.ts';

/**
 * launchd and systemd as far as the service code uses them: they start what the service file says, start it again when
 * the file asks for that, and never reach the real ones.
 */
export function serviceManager(platform: 'darwin' | 'linux', home: string, yardHome: string, role: ServiceRole = 'hub') {
  const calls: string[] = [];
  const state = { reachable: true, enabled: false, loaded: false, starts: 0 };
  let child: ChildProcess | null = null;
  let wanted = false;
  const alive = () => child !== null && child.exitCode === null && child.signalCode === null;
  const account = { role, platform, home, user: 'sam', uid: 501 };

  const restartMs = (text: string) => 1000 * Number(platform === 'darwin' ? 10 : /^RestartSec=(\d+)$/m.exec(text)?.[1] ?? 0.1);

  const start = () => {
    if (alive()) return;
    const file = readServiceFile(account)!;
    wanted = true;
    state.starts++;
    const [cmd, ...args] = file.args;
    const env = { YM_GITHUB_API: 'http://127.0.0.1:9', HOME: home, YARDMASTER_HOME: yardHome, ...Object.fromEntries(file.env) };
    const next = child = spawn(cmd!, args, { stdio: 'ignore', cwd: home, env });
    next.on('error', () => undefined);
    next.on('exit', (code) => {
      if (wanted && child === next && (/^Restart=always$/m.test(file.text) || (code !== 0 && state.reachable))) setTimeout(() => { if (wanted) start(); }, restartMs(file.text)).unref();
    });
  };
  const stop = async () => {
    wanted = false;
    if (alive()) { child!.kill('SIGTERM'); await once(child!, 'exit'); }
  };

  const systemctl = async ([verb]: string[]): Promise<Partial<RunResult>> => {
    if (verb === 'show') return { stdout: `LoadState=${existsSync(servicePath(account)) ? 'loaded' : 'not-found'}\nActiveState=${alive() ? 'active' : wanted ? 'activating' : 'inactive'}\nMainPID=${alive() ? child!.pid : 0}\n` };
    if (verb === 'is-enabled') return { code: state.enabled ? 0 : 1 };
    if (verb === 'enable') state.enabled = true;
    if (verb === 'disable') state.enabled = false;
    if (verb === 'stop' || verb === 'restart') await stop();
    if (verb === 'start' || verb === 'restart') start();
    return {};
  };
  const launchctl = async ([verb, target]: string[]): Promise<Partial<RunResult>> => {
    if (verb === 'print' && target === 'gui/501') return {};
    if (verb === 'print') return state.loaded ? { stdout: alive() ? `\tpid = ${child!.pid}\n` : '\tstate = waiting\n' } : { code: 113 };
    if (verb === 'bootstrap' && state.loaded) return { code: 5, stderr: 'Bootstrap failed: 5: Input/output error' };
    if (verb === 'bootstrap' || verb === 'kickstart') { state.loaded = true; start(); }
    if (verb === 'bootout') { if (!state.loaded) return { code: 3 }; state.loaded = false; await stop(); }
    return {};
  };
  const deps: ServiceDeps = {
    ...account, accountHome: home, yardHome,
    run: async (cmd, args) => {
      const words = args.filter((a) => a !== '--user');
      calls.push(words[0]!);
      if (cmd === 'loginctl') return { code: 0, stdout: 'Linger=yes\n', stderr: '' };
      if (!state.reachable) return { code: 1, stdout: '', stderr: platform === 'darwin' ? 'Could not find domain for user gui: 501\n' : 'Failed to connect to bus: No medium found\n' };
      return { code: 0, stdout: '', stderr: '', ...await (platform === 'darwin' ? launchctl(words) : systemctl(words)) };
    },
  };
  return { deps, calls, state, start: () => { state.loaded = true; start(); }, stop, path: servicePath(account) };
}
