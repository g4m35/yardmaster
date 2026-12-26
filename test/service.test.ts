import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { loadHubEnv, readHubEnv } from '../src/hub-env.ts';
import { earlierService, installedAddress, installService, ownFileNote, restoreService, otherWorkerService, serviceBlocker, serviceLog, serviceRunsThisInstall, serviceFiles, serviceStatus, startService, stopService, uninstallService, type ServiceDeps } from '../src/service.ts';
import { readServiceFile } from '../src/service-file.ts';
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
  const previous = files.content.replace('RestartSec=10', 'RestartSec=30');
  writeFileSync(files.path, previous, { mode: 0o600 });
  await assert.rejects(installService({ ...files }, f.deps), /enable/);
  assert.equal(readFileSync(files.path, 'utf8'), previous);
  assert.equal(statSync(files.path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dirname(files.path)), [basename(files.path)], 'no copy or half file is left');
});

/** What releases up to 0.12.0 wrote on a computer with the default home. */
const EARLIER_UNIT = (home: string) => `[Unit]
Description=Yardmaster hub (coordinates coding agents)
After=network-online.target

[Service]
ExecStart=${home}/.local/bin/ym hub run --port 8123
Environment="PATH=/usr/bin:/bin:/opt/my tools"
Environment=HOME=${home}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;
const EARLIER_PLIST = (home: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.yardmaster.hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/node/bin/node</string>
    <string>/opt/yardmaster/dist/cli.js</string>
    <string>hub</string>
    <string>run</string>
    <string>--port</string>
    <string>8123</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/usr/bin:/bin</string>
    <key>HOME</key><string>${home}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${home}/.yardmaster/hub.log</string>
  <key>StandardErrorPath</key><string>${home}/.yardmaster/hub.log</string>
</dict>
</plist>
`;
const OWN_UNIT = `[Unit]
Description=Yardmaster Always-On Hub
After=network-online.target

[Service]
Type=simple
WorkingDirectory=%h
Environment=PATH=%h/.local/bin:/usr/bin:/bin
ExecStart=%h/.local/bin/ym hub run
Restart=always
RestartSec=5
OOMScoreAdjust=100
StandardOutput=append:%h/.yardmaster/service.log
StandardError=append:%h/.yardmaster/service.log

[Install]
WantedBy=default.target
`;
const OWN_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key>
  <string>dev.yardmaster.hub</string>
  <key>ProgramArguments</key>
  <array><string>/usr/local/bin/ym</string><string>hub</string><string>run</string><string>--port=9001</string></array>
  <key>KeepAlive</key>
  <true/>
</dict></plist>
`;

function withFile(platform: 'darwin' | 'linux', text: (home: string) => string, reply: Parameters<typeof fake>[1] = () => undefined) {
  const f = fake(platform, reply);
  const { path } = serviceFiles({}, f.deps);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text(f.home));
  return { ...f, path, read: () => readServiceFile(f.deps)! };
}

test('files of this and earlier releases are recognised as written by Yardmaster', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const old = withFile(platform, platform === 'linux' ? EARLIER_UNIT : EARLIER_PLIST).read();
    assert.deepEqual([old.origin, old.port, old.yardHome.endsWith('/.yardmaster')], ['yardmaster', '8123', true], platform);
    for (const at of [{}, { host: '::1', port: '8123' }]) {
      const f = fake(platform, () => undefined, { yardHome: '/srv/a 100% "odd" $HOME & <home>' });
      assert.equal(withFile(platform, (home) => serviceFiles(at, { ...f.deps, home }).content).read().origin, 'yardmaster', platform);
    }
  }
});

test('a changed Yardmaster file is told apart from one a person wrote', () => {
  const change = (platform: 'darwin' | 'linux', from: string, to: string) => withFile(platform, (home) => {
    const text = (platform === 'linux' ? EARLIER_UNIT : EARLIER_PLIST)(home);
    assert.ok(text.includes(from));
    return text.replace(from, to);
  }).read().origin;
  assert.equal(change('linux', 'Restart=on-failure', 'Restart=always\nOOMScoreAdjust=100'), 'edited');
  assert.equal(change('linux', 'ExecStart=', 'ExecStart=/usr/bin/nice -n 5 '), 'edited');
  assert.equal(change('linux', '/.local/bin/ym hub', '/.local/bin/hub-with-secrets.sh hub'), 'edited');
  assert.equal(change('darwin', '    <string>/opt/yardmaster/dist/cli.js</string>\n', ''), 'edited');
  assert.equal(change('darwin', '/opt/node/bin/node', '/srv/bin/traced-node'), 'edited');
  assert.equal(change('linux', '/.local/bin/ym hub', '/bin/yardmaster-linux-x64 hub'), 'yardmaster');
  assert.equal(change('linux', 'Environment=HOME', 'Environment=EXTRA=1\nEnvironment=HOME'), 'edited');
  assert.equal(change('linux', 'Yardmaster hub (coordinates coding agents)', 'My hub'), 'own');
  assert.equal(change('darwin', '  <key>RunAtLoad</key>', '  <key>Nice</key><integer>5</integer>\n  <key>RunAtLoad</key>'), 'edited');
  assert.equal(change('darwin', '<dict><key>SuccessfulExit</key><false/></dict>', '<true/>'), 'own');
  assert.equal(withFile('linux', () => OWN_UNIT).read().origin, 'own');
  assert.equal(withFile('darwin', () => OWN_PLIST).read().origin, 'own');
});

test('a linked service file is kept elsewhere by a person, also when the link leads nowhere', async () => {
  for (const target of ['/dev/null', '/nowhere/yardmaster-hub.service']) {
    const f = fake('linux', () => undefined);
    const { path } = serviceFiles({}, f.deps);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
    assert.equal((await serviceStatus(f.deps)).ownFile, path);
    await assert.rejects(installService(serviceFiles({}, f.deps), f.deps), /your own service file/);
    assert.equal(readlinkSync(path), target);
  }
});

test('a service file a person wrote is used and never changed', async () => {
  for (const [platform, text] of [['linux', OWN_UNIT], ['darwin', OWN_PLIST]] as const) {
    const f = withFile(platform, () => text);
    const files = serviceFiles({}, f.deps);
    const status = await serviceStatus(f.deps);
    assert.deepEqual([status.installed, status.ownFile, status.otherHome], [true, f.path, null]);
    f.calls.length = 0;
    await assert.rejects(installService(files, f.deps), /Nothing was changed\. .* is your own service file.* hub start.* service install/);
    await assert.rejects(uninstallService(f.deps), /Nothing was changed\. .* is your own service file.*To remove it yourself, run:/);
    assert.deepEqual(f.calls, []);
    assert.equal(await startService(f.deps), true);
    await stopService(f.deps);
    assert.ok(!f.calls.some((c) => /enable|disable/.test(c)), f.calls.join('\n'));
    assert.equal(readFileSync(f.path, 'utf8'), text);
    assert.deepEqual(readdirSync(dirname(f.path)), [basename(f.path)]);
  }
  const f = withFile('linux', () => OWN_UNIT);
  assert.equal(serviceLog(f.deps), join(f.home, '.yardmaster/service.log'));
  assert.match(ownFileNote('install', f.deps)!, /systemctl --user disable --now yardmaster-hub\.service && mv .*\.service\.mine && .* service install$/);
});

test('units are read the way systemd reads them', () => {
  const unit = (lines: string) => { const f = withFile('linux', () => `[Unit]\nDescription=Mine\n[Service]\n${lines}\n`); return { ...f.read(), home: f.home }; };
  const run = 'ExecStart=%h/bin/ym hub run';
  for (const line of ['Environment=YARDMASTER_HOME=%h/.yardmaster', 'Environment="YARDMASTER_HOME=%h/.yardmaster"', "Environment='A=b c' YARDMASTER_HOME=%h/.yardmaster",
    'Environment=YARDMASTER_HOME="%h/.yardmaster"', 'Environment = A=1 \\\n# a comment\n  YARDMASTER_HOME=%h/.yardmaster', 'Environment=YARDMASTER_HOME=/x\nEnvironment=\n', '# Environment=YARDMASTER_HOME=/x']) {
    const u = unit(`${line}\n${run}`);
    assert.equal(u.yardHome, join(u.home, '.yardmaster'), line);
  }
  assert.equal(unit(`Environment="YARDMASTER_HOME=/srv/my %u\\x 100%%"\n${run}`).yardHome, '/srv/my samx 100%');
  assert.equal(unit(`Environment=YARDMASTER_HOME=%S/ym-%U\n${run}`).yardHome.endsWith('/.local/state/ym-501'), true);
  assert.equal(unit('ExecStart=/usr/bin/env YARDMASTER_HOME=/srv/ym ym hub run').yardHome, '/srv/ym');
  assert.equal(unit(run).args[0]!.endsWith('/bin/ym'), true);
  for (const [args, host, port] of [['--host=0.0.0.0 --port=9001', '0.0.0.0', '9001'], ['--host 0.0.0.0 --port 9001', '0.0.0.0', '9001'], ['--port="9001" --host \'::1\'', '::1', '9001'], ['', undefined, undefined]] as const) {
    const u = unit(`${run} ${args}`);
    assert.deepEqual([u.host, u.port], [host, port], args);
  }
  assert.equal(unit("ExecStart=-/bin/sh -c 'exec ym hub run --port=9001'").port, '9001');
});

test('a unit for this home written with %h belongs to it, and one for another home does not', async () => {
  const mine = withFile('linux', () => OWN_UNIT.replace('WorkingDirectory=%h', 'Environment=YARDMASTER_HOME=%h/.yardmaster').replace('hub run', 'hub run --port=9001'));
  assert.equal((await serviceStatus(mine.deps)).otherHome, null);
  assert.deepEqual(installedAddress(mine.deps), { port: '9001' });
  const other = withFile('linux', () => OWN_UNIT.replace('WorkingDirectory=%h', 'Environment=YARDMASTER_HOME=%h/second'));
  assert.equal((await serviceStatus(other.deps)).otherHome, join(other.home, 'second'));
});

test('a changed file is copied before it is replaced or removed, and an unchanged one is not', async () => {
  const f = withFile('linux', (home) => EARLIER_UNIT(home).replace('Restart=on-failure', 'Restart=always'));
  const edited = readFileSync(f.path, 'utf8');
  const copy = await installService(serviceFiles({}, f.deps), f.deps);
  assert.equal(copy, `${f.path}.yardmaster-backup`);
  assert.equal(readFileSync(copy!, 'utf8'), edited);
  assert.equal(await installService(serviceFiles({ port: '9' }, f.deps), f.deps), null, 'nothing of a person is lost');
  writeFileSync(f.path, edited);
  assert.equal(await uninstallService(f.deps), `${f.path}.yardmaster-backup-2`, 'an earlier copy is never overwritten');
  assert.ok(!existsSync(f.path));
  // Its form cannot show a folder added to PATH, so losing one keeps a copy too.
  const path = withFile('darwin', (home) => EARLIER_PLIST(home).replace('/usr/bin:/bin', '/usr/bin:/bin:/srv/added'));
  assert.ok(await installService(serviceFiles({}, path.deps), path.deps));
});

test('a changed command or PATH is copied before the file is replaced or removed', async () => {
  for (const platform of ['linux', 'darwin'] as const) for (const act of ['install', 'uninstall'] as const) {
    const changed = async (edit: (text: string, home: string) => string) => {
      const f = fake(platform, () => undefined);
      const files = serviceFiles({ port: '8123' }, f.deps);
      await installService(files, f.deps);
      const text = edit(files.content, f.home);
      writeFileSync(files.path, text);
      const copy = act === 'install' ? await installService(files, f.deps) : await uninstallService(f.deps);
      if (copy) assert.equal(readFileSync(copy, 'utf8'), text);
      assert.equal(readdirSync(dirname(files.path)).length, (act === 'install' ? 1 : 0) + (copy ? 1 : 0));
      return copy !== null;
    };
    const command = (text: string, to: string) => (platform === 'linux' ? text.replace(/ExecStart=.* hub run/, `ExecStart=${to} hub run`)
      : text.replace(/<array>[\s\S]*<string>hub</, `<array>\n    <string>${to}</string>\n    <string>hub<`));
    const path = process.env.PATH!, about = `${platform} ${act}`;
    assert.equal(await changed((text) => text), false, about);
    assert.equal(await changed((text) => command(text, '/srv/bin/hub-with-secrets.sh')), true, about);
    assert.equal(await changed((text) => text.replace(path, `${path}:/srv/added`)), true, about);
    assert.equal(await changed((text) => text.replace(path, `${dirname(path.split(':')[0]!)}:${path}`)), true, `${about}: part of another entry`);
    // A wrapper can have the name of the real program. One that is gone was an install that moved.
    assert.equal(await changed((text, home) => { writeFileSync(join(home, 'ym'), ''); return command(text, join(home, 'ym')); }), true, about);
    assert.equal(await changed((text) => command(text, '/gone/ym')), false, about);
    // Removing the service gives up its address too, and that one can be the address it was installed with.
    assert.equal(await changed((text) => text.replace('8123', '9001')), act === 'install', about);
  }
});

test('a failed update of a changed file leaves that file and no copy, also when the earlier service cannot start', async () => {
  for (const [platform, failing] of [['linux', 'systemctl --user restart'], ['darwin', 'launchctl bootstrap']] as const) {
    const f = fake(platform, (line) => line.startsWith(failing) ? { code: 1, stderr: 'it broke' }
      : line.includes(' show ') ? { stdout: 'LoadState=loaded\nActiveState=active\nMainPID=1\n' } : undefined);
    const files = serviceFiles({}, f.deps);
    mkdirSync(dirname(files.path), { recursive: true });
    const text = files.content.replace(process.env.PATH!, `/srv/added:${process.env.PATH}`);
    writeFileSync(files.path, text, { mode: 0o600 });
    await assert.rejects(installService(files, f.deps), /it broke/);
    assert.deepEqual([readFileSync(files.path, 'utf8'), statSync(files.path).mode & 0o777, readdirSync(dirname(files.path))], [text, 0o600, [basename(files.path)]]);
  }
});

test('the earlier service starts again also when its folder cannot be written', async () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const f = fake(platform, (line) => line.includes(' show ') ? { stdout: 'LoadState=loaded\nActiveState=active\nMainPID=1\n' } : undefined);
    const files = serviceFiles({}, f.deps), folder = dirname(files.path);
    await installService(files, f.deps);
    const earlier = await earlierService(f.deps);
    chmodSync(folder, 0o555);
    try {
      f.calls.length = 0;
      await assert.rejects(installService(serviceFiles({ port: '9' }, f.deps), f.deps, earlier), /could not be written.*EACCES/);
      assert.deepEqual(f.calls, [], 'nothing was stopped, so there is nothing to take back');
      await restoreService(earlier, f.deps);
      assert.ok(f.calls.includes(platform === 'linux' ? 'systemctl --user restart yardmaster-hub.service' : `launchctl bootstrap gui/501 ${files.path}`), f.calls.join('\n'));
    } finally { chmodSync(folder, 0o755); }
    assert.deepEqual([readFileSync(files.path, 'utf8'), readdirSync(folder)], [files.content, [basename(files.path)]]);
  }
});

test('taking a change back restores the file, whether it starts at login, and whether it ran', async () => {
  for (const enabled of [true, false]) for (const active of [true, false]) {
    const f = withFile('linux', EARLIER_UNIT, (line) => line.includes('is-enabled') ? { code: enabled ? 0 : 1 }
      : line.includes(' show ') ? { stdout: `LoadState=loaded\nActiveState=${active ? 'active' : 'inactive'}\nMainPID=1\n` } : undefined);
    const text = readFileSync(f.path, 'utf8');
    const earlier = await earlierService(f.deps);
    await installService(serviceFiles({}, f.deps), f.deps, earlier);
    f.calls.length = 0;
    await restoreService(earlier, f.deps);
    assert.equal(readFileSync(f.path, 'utf8'), text);
    const did = (verb: string) => f.calls.includes(`systemctl --user ${verb} yardmaster-hub.service`);
    assert.deepEqual([did('enable'), did('disable'), did('restart'), did('stop')], [enabled, !enabled, active, !active]);
    assert.ok(f.calls.indexOf('systemctl --user daemon-reload') >= 0);
  }
});

test('an installed service whose manager does not answer is said to be unknown, and is not removed', async () => {
  for (const [platform, said] of [['linux', 'Failed to connect to bus: No medium found'], ['darwin', 'Could not find domain for user gui: 501']] as const) {
    let reachable = true;
    const f = fake(platform, () => reachable ? undefined : { code: 1, stderr: `${said}\n` });
    const { path } = serviceFiles({}, f.deps);
    await installService(serviceFiles({}, f.deps), f.deps);
    assert.equal((await serviceStatus(f.deps)).unreachable, null);
    reachable = false;
    const status = await serviceStatus(f.deps);
    assert.deepEqual([status.installed, status.running], [true, false]);
    assert.ok(status.unreachable!.includes(`cannot be reached from here (${said})`), status.unreachable!);
    assert.match(status.unreachable!, /ym.* hub run$|cli\.ts hub run$/);
    await assert.rejects(uninstallService(f.deps), /Nothing was changed/);
    assert.ok(existsSync(path));
  }
});

test('an install that moved is noticed from the command in the file', async () => {
  const f = fake('linux', () => undefined);
  await installService(serviceFiles({}, f.deps), f.deps);
  assert.equal(serviceRunsThisInstall(f.deps), true);
  assert.equal(serviceRunsThisInstall(withFile('linux', EARLIER_UNIT).deps), false);
});

test('status reports what the service manager says, not that a file exists', async () => {
  let active = 'active', load = 'loaded';
  const linux = fake('linux', (line) => line.includes(' show ') ? { stdout: `LoadState=${load}\nActiveState=${active}\nMainPID=${active === 'active' ? 42 : 0}\n` }
    : line.startsWith('loginctl') ? { stdout: 'Linger=no\n' } : undefined);
  const unit = serviceFiles({}, linux.deps);
  await installService(unit, linux.deps);
  assert.deepEqual(await serviceStatus(linux.deps), { installed: true, running: true, pid: 42, otherHome: null, ownFile: null, unreachable: null, lingerCommand: 'sudo loginctl enable-linger sam' });
  active = 'failed';
  assert.equal((await serviceStatus(linux.deps)).running, false);
  load = 'not-found';
  assert.equal((await serviceStatus(linux.deps)).running, false);

  let printed: Reply = { stdout: 'gui/501/dev.yardmaster.hub = {\n\tstate = running\n\tpid = 77\n}\n' };
  const mac = fake('darwin', (line) => line.startsWith('launchctl print gui/501/dev') ? printed : undefined);
  await installService(serviceFiles({}, mac.deps), mac.deps);
  assert.deepEqual(await serviceStatus(mac.deps), { installed: true, running: true, pid: 77, otherHome: null, ownFile: null, unreachable: null, lingerCommand: null });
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
  writeFileSync(file, 'A=1\n\nYARDMASTER_HOME=/elsewhere\n');
  assert.throws(() => readHubEnv(file), (err: Error) => /line 3 .*YARDMASTER_HOME/.test(err.message) && !err.message.includes('elsewhere'));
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

test('a worker service file is told apart like the hub\'s: Yardmaster\'s own, a changed one, a person\'s, and one for another hub', async () => {
  for (const [platform, own] of [['linux', OWN_UNIT.replace('ym hub run', 'ym worker')], ['darwin', OWN_PLIST.replace('yardmaster.hub', 'yardmaster.worker').replace(/<string>hub<.*9001</, '<string>worker<')]] as const) {
    const f = fake(platform, () => undefined);
    const worker: ServiceDeps = { ...f.deps, role: 'worker' };
    const files = serviceFiles({}, worker);
    mkdirSync(dirname(files.path), { recursive: true });
    const origin = (text: string) => { writeFileSync(files.path, text); return readServiceFile(worker)!.origin; };
    assert.equal(origin(files.content), 'yardmaster');
    assert.equal(origin(files.content.replace(process.env.PATH!, '/srv/added')), 'yardmaster');
    assert.equal(origin(platform === 'linux' ? files.content.replace('RestartSec=10', 'RestartSec=20') : files.content.replace('  <key>RunAtLoad', '  <key>Nice</key><integer>5</integer>\n  <key>RunAtLoad')), 'edited');
    const withHub = platform === 'linux' ? files.content.replace(' worker\n', ' worker --hub https://hub.example\n') : files.content.replace('<string>worker</string>', '<string>worker</string>\n    <string>--hub=https://hub.example</string>');
    assert.equal(origin(withHub), 'edited');
    assert.deepEqual([otherWorkerService(worker), (await serviceStatus(worker)).installed], ['takes tasks for https://hub.example', false]);
    await assert.rejects(installService(files, worker), /Nothing was changed.* tasks for https:\/\/hub\.example/);
    assert.equal(readFileSync(files.path, 'utf8'), withHub);
    assert.equal(origin(own), 'own');
    assert.equal((await serviceStatus(worker)).ownFile, files.path);
    await assert.rejects(installService(files, worker), /your own service file.* start\. To let Yardmaster manage.*yardmaster[.-]worker/);
    await assert.rejects(uninstallService(worker), /your own service file/);
    assert.equal(readFileSync(files.path, 'utf8'), own);
    assert.ok(!f.calls.some((c) => /enable|disable|bootout/.test(c)), f.calls.join('\n'));
  }
});
