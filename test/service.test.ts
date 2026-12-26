import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadHubEnv, readHubEnv } from '../src/hub-env.ts';
import { installedAddress, installService, serviceBlocker, serviceFiles, serviceStatus, startService, stopService, uninstallService, type ServiceDeps } from '../src/service.ts';
import { signInVariables } from '../src/proc.ts';
import { tempDir } from './helpers.ts';

type Reply = { code?: number; stdout?: string; stderr?: string } | 'missing';

/** A stand-in for launchctl, systemctl and loginctl: no test may reach the real ones. */
function fake(platform: 'darwin' | 'linux', reply: (command: string) => Reply | undefined, over: Partial<ServiceDeps> = {}) {
  const home = tempDir('ym-service-');
  const calls: string[] = [];
  const deps: ServiceDeps = {
    platform, home, accountHome: home, user: 'sam', uid: 501, yardHome: join(home, '.yardmaster'),
    run: async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      calls.push(line);
      const r = reply(line) ?? {};
      if (r === 'missing') throw new Error(`Command not found: ${cmd}`);
      return { code: r.code ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    ...over,
  };
  return { deps, calls, home };
}

test('a failed activation throws, removes the new file and is not reported as installed', async () => {
  for (const [platform, failing] of [['linux', 'systemctl --user enable'], ['darwin', 'launchctl bootstrap']] as const) {
    const f = fake(platform, (line) => line.startsWith(failing) ? { code: 1, stderr: 'it broke' }
      : line.includes(' show yardmaster-hub.service') ? { stdout: 'LoadState=not-found\nActiveState=inactive\nMainPID=0\n' }
        : line.startsWith('launchctl print gui/501/') ? { code: 113 } : undefined);
    const files = serviceFiles({}, f.deps);
    await assert.rejects(installService(files, f.deps), /it broke/);
    assert.ok(!existsSync(files.path), platform);
    assert.equal((await serviceStatus(f.deps)).installed, false);
  }
});

test('a failed update puts the previous service file back', async () => {
  const f = fake('linux', (line) => line.includes(' enable') ? { code: 1, stderr: 'no' } : undefined);
  const files = serviceFiles({}, f.deps);
  mkdirSync(dirname(files.path), { recursive: true });
  writeFileSync(files.path, 'previous');
  await assert.rejects(installService({ ...files }, f.deps));
  assert.equal(readFileSync(files.path, 'utf8'), 'previous');
});

test('status reports what the service manager says, not that a file exists', async () => {
  let active = 'active', load = 'loaded';
  const linux = fake('linux', (line) => line.includes(' show ') ? { stdout: `LoadState=${load}\nActiveState=${active}\nMainPID=${active === 'active' ? 42 : 0}\n` }
    : line.startsWith('loginctl') ? { stdout: 'Linger=no\n' } : undefined);
  const unit = serviceFiles({}, linux.deps);
  await installService(unit, linux.deps);
  assert.deepEqual(await serviceStatus(linux.deps), { installed: true, running: true, pid: 42, otherHome: null, lingerCommand: 'sudo loginctl enable-linger sam' });
  active = 'failed';
  assert.equal((await serviceStatus(linux.deps)).running, false);
  load = 'not-found';
  assert.equal((await serviceStatus(linux.deps)).running, false);

  let printed: Reply = { stdout: 'gui/501/dev.yardmaster.hub = {\n\tstate = running\n\tpid = 77\n}\n' };
  const mac = fake('darwin', (line) => line.startsWith('launchctl print gui/501/dev') ? printed : undefined);
  await installService(serviceFiles({}, mac.deps), mac.deps);
  assert.deepEqual(await serviceStatus(mac.deps), { installed: true, running: true, pid: 77, otherHome: null, lingerCommand: null });
  printed = { code: 113 };
  assert.equal((await serviceStatus(mac.deps)).running, false);
});

test('lingering that is on, or cannot be read, prints no command', async () => {
  for (const reply of [{ stdout: 'Linger=yes\n' }, 'missing'] as const) {
    const f = fake('linux', (line) => line.startsWith('loginctl') ? reply : line.includes(' show ') ? { stdout: 'LoadState=loaded\nActiveState=active\nMainPID=1\n' } : undefined);
    await installService(serviceFiles({}, f.deps), f.deps);
    assert.equal((await serviceStatus(f.deps)).lingerCommand, null);
  }
  // Over plain su there is no session yet, which loginctl reports as an error: the service would not survive.
  const f = fake('linux', (line) => line.startsWith('loginctl') ? { code: 1, stderr: 'Failed to get user: User ID 0 is not logged in or lingering' } : undefined);
  await installService(serviceFiles({}, f.deps), f.deps);
  assert.match((await serviceStatus(f.deps)).lingerCommand!, /enable-linger/);
});

test('the service is refused where it cannot work', async () => {
  assert.equal(await serviceBlocker(fake('linux', () => undefined).deps), null);
  assert.match((await serviceBlocker(fake('linux', () => 'missing').deps))!, /no systemd/);
  assert.match((await serviceBlocker(fake('linux', () => ({ code: 1, stderr: 'Failed to connect to bus' })).deps))!, /no systemd/);
  assert.match((await serviceBlocker(fake('darwin', () => ({ code: 125 })).deps))!, /signed-in desktop/);
  const other = fake('darwin', () => undefined, { accountHome: '/Users/someone' });
  assert.match((await serviceBlocker(other.deps))!, /HOME/);
  assert.deepEqual(other.calls, [], 'a borrowed HOME never reaches the service manager');
});

test('a service that belongs to another Yardmaster home is never replaced, started, stopped or removed', async () => {
  const f = fake('linux', () => undefined);
  await installService(serviceFiles({}, f.deps), f.deps);
  const second = { ...f.deps, yardHome: join(f.home, 'second') };
  f.calls.length = 0;
  assert.equal((await serviceStatus(second)).otherHome, f.deps.yardHome);
  assert.equal((await serviceStatus(second)).installed, false);
  await assert.rejects(installService(serviceFiles({}, second), second), /already runs the hub for/);
  await assert.rejects(uninstallService(second), /already runs the hub for/);
  assert.equal(await startService(second), false);
  await stopService(second);
  assert.ok(existsSync(serviceFiles({}, second).path));
  assert.ok(!f.calls.some((c) => /enable|start|stop|disable|reload/.test(c)), f.calls.join('\n'));
});

test('starting and stopping go through the service manager, so the hub stays supervised', async () => {
  const linux = fake('linux', () => undefined);
  assert.equal(await startService(linux.deps), false, 'nothing installed');
  await installService(serviceFiles({}, linux.deps), linux.deps);
  linux.calls.length = 0;
  await stopService(linux.deps);
  assert.equal(await startService(linux.deps), true);
  assert.deepEqual(linux.calls.filter((c) => /yardmaster-hub/.test(c)), ['systemctl --user stop yardmaster-hub.service', 'systemctl --user start yardmaster-hub.service']);
  const mac = fake('darwin', () => undefined);
  const plist = serviceFiles({}, mac.deps);
  await installService(plist, mac.deps);
  mac.calls.length = 0;
  await stopService(mac.deps);
  assert.equal(await startService(mac.deps), true);
  assert.deepEqual(mac.calls, ['launchctl bootout gui/501/dev.yardmaster.hub', `launchctl bootstrap gui/501 ${plist.path}`]);
});

test('the address in the installed file can be read back', async () => {
  for (const platform of ['linux', 'darwin'] as const) for (const at of [{ host: '0.0.0.0', port: '8123' }, { host: '::1' }, { port: '9' }, {}]) {
    const f = fake(platform, () => undefined);
    assert.deepEqual(installedAddress(f.deps), {}, 'nothing installed');
    await installService(serviceFiles(at, f.deps), f.deps);
    assert.deepEqual(installedAddress(f.deps), at);
    assert.deepEqual(installedAddress({ ...f.deps, yardHome: join(f.home, 'second') }), {}, 'not the address of another Yardmaster home');
  }
});

test('the service file never holds a sign-in value', () => {
  process.env.ANTHROPIC_API_KEY = 'fixture-secret-value';
  try {
    for (const platform of ['linux', 'darwin'] as const) assert.doesNotMatch(serviceFiles({}, fake(platform, () => undefined).deps).content, /fixture-secret-value|ANTHROPIC/);
  } finally { delete process.env.ANTHROPIC_API_KEY; }
});

test('the hub reads its own environment file only when nobody else can', () => {
  const home = tempDir('ym-env-'), file = join(home, 'env');
  assert.deepEqual(readHubEnv(file), {});
  writeFileSync(file, '# sign-in\nexport A_TOKEN="one two"\nB_KEY=plain=value\n\nC_KEY=\'x\'\n', { mode: 0o600 });
  assert.deepEqual(readHubEnv(file), { A_TOKEN: 'one two', B_KEY: 'plain=value', C_KEY: 'x' });
  const env: NodeJS.ProcessEnv = { B_KEY: 'already set' };
  assert.deepEqual(loadHubEnv(file, env), ['A_TOKEN', 'C_KEY']);
  assert.equal(env.B_KEY, 'already set');
  for (const mode of [0o644, 0o640, 0o602]) { chmodSync(file, mode); assert.throws(() => readHubEnv(file), /chmod 600/); }
  chmodSync(file, 0o600);
  const link = join(home, 'link');
  symlinkSync(file, link);
  assert.throws(() => readHubEnv(link), /regular file/);
  writeFileSync(file, 'A=1\nsecret words here\n');
  assert.throws(() => readHubEnv(file), (err: Error) => /line 2/.test(err.message) && !err.message.includes('secret words'));
  writeFileSync(file, 'YARDMASTER_HOME=/elsewhere\n');
  assert.throws(() => readHubEnv(file), /YARDMASTER_HOME/);
});

test('sign-in variables are found by name for the installed agents only', () => {
  const env = { ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'y', AWS_ACCESS_KEY_ID: 'z', EMPTY: '', GEMINI_API_KEY: '', PATH: '/bin' };
  assert.deepEqual(signInVariables(['claude'], env), ['ANTHROPIC_API_KEY']);
  assert.deepEqual(signInVariables(['claude', 'codex', 'gemini'], env), ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
  assert.deepEqual(signInVariables(['claude'], { ...env, CLAUDE_CODE_USE_BEDROCK: '1' }), ['ANTHROPIC_API_KEY', 'AWS_ACCESS_KEY_ID', 'CLAUDE_CODE_USE_BEDROCK']);
});

test('a joined computer\'s worker gets its own service, beside the hub\'s and never mixed up with it', async () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const f = fake(platform, (line) => line.includes(' show yardmaster-worker.service') ? { stdout: 'LoadState=loaded\nActiveState=active\nMainPID=7\n' } : line.includes('dev.yardmaster.worker') && line.startsWith('launchctl print') ? { stdout: '\tpid = 7\n' } : { stdout: '' });
    const worker: ServiceDeps = { ...f.deps, role: 'worker' };
    const files = serviceFiles({}, worker);
    assert.notEqual(files.path, serviceFiles({}, f.deps).path);
    assert.match(files.content, platform === 'linux' ? /^ExecStart=.* worker$/m : /<string>worker<\/string>\n  <\/array>/);
    assert.doesNotMatch(files.content, /hub run|<string>hub<|hub\.log/);
    await installService(files, worker);
    assert.deepEqual([(await serviceStatus(worker)).running, (await serviceStatus(f.deps)).installed], [true, false]);
    await uninstallService(worker);
    assert.ok(!existsSync(files.path));
  }
});
