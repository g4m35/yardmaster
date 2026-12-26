import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { basename, dirname, join } from 'node:path';
import { checkRestart, ensureService, runningHub, startHubInBackground, stopHub } from '../src/hub-process.ts';
import { serviceStatus } from '../src/service.ts';
import { serviceManager } from './fake-service-manager.ts';
import { sandbox } from './helpers.ts';

async function freePort(): Promise<number> {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as { port: number };
  s.close();
  return port;
}

test('hub status exits 1 without a hub, and the hub reads its environment file', { timeout: 60_000 }, async () => {
  const port = await freePort();
  const box = sandbox({ hub: { host: '127.0.0.1', port } });
  const env = { PATH: process.env.PATH, HOME: box.home, YARDMASTER_HOME: box.home, YM_GITHUB_API: 'http://127.0.0.1:9', NO_COLOR: '1' };
  const ym = (...args: string[]) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), ...args], { cwd: box.repo, env, encoding: 'utf8', timeout: 30_000 });
    return { code: r.status, text: r.stdout + r.stderr };
  };
  const off = ym('hub', 'status');
  assert.equal(off.code, 1);
  assert.match(off.text, /not running/);
  const envFile = join(box.home, 'env');
  writeFileSync(envFile, 'ANTHROPIC_API_KEY=fixture-secret-value\n', { mode: 0o644 });
  chmodSync(envFile, 0o644);
  const refused = ym('hub', 'run');
  assert.equal(refused.code, 1);
  assert.match(refused.text, /chmod 600/);
  assert.ok(!refused.text.includes('fixture-secret-value'));
  chmodSync(envFile, 0o600);
  try {
    assert.equal(ym('hub', 'start').code, 0);
    const on = ym('hub', 'status');
    assert.equal(on.code, 0);
    assert.match(on.text, new RegExp(`127\\.0\\.0\\.1:${port}`));
    // A scratch HOME is not this account's home: the system service must be refused, honestly, and the hub kept.
    const service = ym('service', 'install');
    assert.equal(service.code, 1);
    assert.match(service.text, /The service is not installed: HOME is not the home folder/);
    assert.doesNotMatch(service.text, /✔/);
    assert.ok(!existsSync(join(box.home, 'Library')) && !existsSync(join(box.home, '.config', 'systemd')));
    assert.match(ym('service').text, /Not installed/);
    assert.equal(ym('hub', 'status').code, 0);
    // A file the next hub would refuse is found before the working hub is stopped.
    const info = readFileSync(join(box.home, 'hub.json'), 'utf8');
    writeFileSync(envFile, 'A=1\nfixture secret-value\n');
    const kept = ym('hub', 'restart');
    assert.equal(kept.code, 1);
    assert.match(kept.text, /line 2 is not NAME=value[\s\S]*It keeps running as before/);
    assert.ok(!kept.text.includes('secret-value'));
    assert.equal(ym('hub', 'status').code, 0);
    assert.equal(readFileSync(join(box.home, 'hub.json'), 'utf8'), info);
    writeFileSync(envFile, 'A=1\n');
    const pid = (JSON.parse(readFileSync(join(box.home, 'hub.json'), 'utf8')) as { pid: number }).pid;
    assert.match(ym('hub', 'restart').text, /Hub stopped.*Hub running/s);
    assert.notEqual((JSON.parse(readFileSync(join(box.home, 'hub.json'), 'utf8')) as { pid: number }).pid, pid);
  } finally {
    assert.match(ym('hub', 'stop').text, /Hub stopped/);
  }
  assert.equal(ym('hub', 'status').code, 1);
});

/** A computer whose service manager is a stand-in, with its Yardmaster home in the default place. */
async function serviceComputer(platform: 'darwin' | 'linux') {
  const port = await freePort();
  const box = sandbox({ hub: { host: '127.0.0.1', port } });
  const home = join(box.root, 'user'), yardHome = join(home, '.yardmaster');
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  renameSync(box.home, yardHome);
  process.env.YARDMASTER_HOME = yardHome;
  writeFileSync(join(home, '.local', 'bin', 'ym'), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, '../src/cli.ts')}" "$@"\n`, { mode: 0o755 });
  const os = serviceManager(platform, home, yardHome);
  const write = (text: string) => { mkdirSync(dirname(os.path), { recursive: true }); writeFileSync(os.path, text); };
  return { os, port, home, write, url: `http://127.0.0.1:${port}`, file: () => readFileSync(os.path, 'utf8'), pid: async () => (await runningHub())?.pid ?? null,
    end: async () => { os.state.reachable = true; await stopHub(os.deps); await os.stop(); } };
}

const OWN_FILE = {
  linux: `[Unit]
Description=Yardmaster Always-On Hub

[Service]
WorkingDirectory=%h
Environment=PATH=%h/.local/bin:/usr/bin:/bin
ExecStart=%h/.local/bin/ym hub run
Restart=always
OOMScoreAdjust=100
StandardOutput=append:%h/.yardmaster/service.log
StandardError=append:%h/.yardmaster/service.log

[Install]
WantedBy=default.target
`,
  darwin: (home: string) => `<plist version="1.0"><dict>
  <key>Label</key>
  <string>dev.yardmaster.hub</string>
  <key>ProgramArguments</key>
  <array><string>${home}/.local/bin/ym</string><string>hub</string><string>run</string></array>
  <key>KeepAlive</key>
  <true/>
</dict></plist>
`,
};

for (const platform of ['linux', 'darwin'] as const) {
  test(`${platform}: the hub starts, stops and restarts through a service file a person wrote, which never changes`, { timeout: 90_000 }, async () => {
    const c = await serviceComputer(platform);
    const { os } = c;
    const text = platform === 'linux' ? OWN_FILE.linux : OWN_FILE.darwin(c.home);
    c.write(text);
    try {
      const kept = await ensureService({}, {}, os.deps);
      assert.ok(kept.by === 'service');
      assert.deepEqual([kept.url, kept.ownFile, kept.changed], [c.url, os.path, []]);
      const pid = await c.pid();
      assert.equal((await serviceStatus(os.deps)).pid, pid);

      await checkRestart([], os.deps);
      await assert.rejects(checkRestart(['--port', '1'], os.deps), /your own service file.* put --port 1 in /);
      const starts = os.state.starts;
      assert.equal(await stopHub(os.deps), true);
      await new Promise((r) => setTimeout(r, 1000));
      assert.deepEqual([await c.pid(), os.state.starts], [null, starts], 'Restart=always does not bring a stopped hub back');
      assert.equal(await startHubInBackground([], os.deps), c.url);
      assert.notEqual(await c.pid(), pid);

      await assert.rejects(ensureService({ port: '1' }, { reinstall: true }, os.deps), /your own service file/);
      assert.equal(c.file(), text);
      assert.deepEqual(readdirSync(dirname(os.path)), [basename(os.path)]);
      assert.ok(!os.calls.some((x) => x === 'enable' || x === 'disable'));
    } finally { await c.end(); }
  });

  test(`${platform}: a new service that does not start the hub gives way to the earlier one`, { timeout: 120_000 }, async () => {
    const c = await serviceComputer(platform);
    const { os } = c;
    const taken = createServer().listen(0, '127.0.0.1');
    await once(taken, 'listening');
    const busy = String((taken.address() as { port: number }).port);
    try {
      if (platform === 'linux') {
        // With nothing before it, a failed first install leaves no file. The port is taken for a background hub too.
        await assert.rejects(ensureService({ port: busy }, { reinstall: true }, os.deps), /did not start/);
        assert.deepEqual([existsSync(os.path), os.state.enabled], [false, false]);
      }
      const first = await ensureService({}, { reinstall: true }, os.deps);
      assert.ok(first.by === 'service');
      assert.deepEqual(first.changed, [os.path]);
      // A change by a person, which the failed update must bring back as it was.
      const edited = c.file().replace(platform === 'linux' ? 'RestartSec=10' : '  <key>RunAtLoad</key>', platform === 'linux' ? 'RestartSec=20' : '  <key>Nice</key><integer>1</integer>\n  <key>RunAtLoad</key>');
      assert.notEqual(edited, c.file());
      c.write(edited);
      const kept = await ensureService({ port: busy }, { reinstall: true }, os.deps);
      assert.ok(kept.by === 'service');
      assert.match(kept.undone!, /did not start the hub/);
      assert.equal(kept.url, c.url);
      assert.equal(c.file(), edited);
      assert.deepEqual(readdirSync(dirname(os.path)), [basename(os.path)]);
      const status = await serviceStatus(os.deps);
      assert.deepEqual([status.running, status.pid], [true, await c.pid()]);
      if (platform === 'linux') assert.equal(os.state.enabled, true);
    } finally { await c.end(); taken.close(); }
  });

  test(`${platform}: a service file that cannot be written leaves the running hub alone`, { timeout: 60_000 }, async () => {
    const c = await serviceComputer(platform);
    const { os } = c, folder = dirname(os.path);
    mkdirSync(folder, { recursive: true });
    try {
      await startHubInBackground([], os.deps);
      const background = await c.pid();
      chmodSync(folder, 0o555);
      const first = await ensureService({}, { reinstall: true }, os.deps);
      assert.deepEqual([first.by, first.url, await c.pid()], ['background', c.url, background]);
      assert.match(first.by === 'background' ? first.why : '', /could not be written/);
      chmodSync(folder, 0o755);

      await ensureService({}, { reinstall: true }, os.deps);
      const text = c.file().replace('/usr/bin', '/srv/added:/usr/bin');
      c.write(text);
      const pid = await c.pid();
      chmodSync(folder, 0o555);
      const kept = await ensureService({ port: '1' }, { reinstall: true }, os.deps);
      assert.ok(kept.by === 'service');
      assert.match(kept.undone!, /could not be written/);
      const status = await serviceStatus(os.deps);
      assert.deepEqual([kept.url, status.running, status.pid, await c.pid()], [c.url, true, pid, pid]);
      assert.deepEqual([c.file(), readdirSync(folder)], [text, [basename(os.path)]]);
    } finally { chmodSync(folder, 0o755); await c.end(); }
  });

  test(`${platform}: a service manager that cannot be reached is named, and no second hub starts`, { timeout: 60_000 }, async () => {
    const c = await serviceComputer(platform);
    const { os } = c;
    try {
      await ensureService({}, { reinstall: true }, os.deps);
      const pid = await c.pid();
      os.state.reachable = false;
      await assert.rejects(checkRestart([], os.deps), /cannot be reached/);
      const kept = await ensureService({}, {}, os.deps);
      assert.equal(kept.by, 'unknown');
      assert.match(kept.by === 'unknown' ? kept.why : '', /A hub service is installed, but (systemctl|launchctl) cannot be reached/);
      assert.equal(await c.pid(), pid);
      await stopHub(os.deps);
      await assert.rejects(startHubInBackground([], os.deps), /cannot be reached/);
      await assert.rejects(ensureService({}, {}, os.deps), /cannot be reached/);
      assert.equal(await c.pid(), null);
    } finally { await c.end(); }
  });
}

test('an earlier service that cannot run either stays in place, and the hub runs in the background', { timeout: 120_000 }, async () => {
  const c = await serviceComputer('linux');
  const { os } = c;
  try {
    await ensureService({}, { reinstall: true }, os.deps);
    await stopHub(os.deps);
    const gone = c.file().replace('src/cli.ts', 'gone/cli.ts');
    c.write(gone);
    const failing = { ...os.deps, run: async (cmd: string, args: string[]) => (args.includes('restart') ? { code: 1, stdout: '', stderr: 'Job failed' } : os.deps.run(cmd, args)) };
    const kept = await ensureService({}, {}, failing);
    assert.deepEqual([kept.by, kept.url], ['background', c.url]);
    assert.match(kept.by === 'background' ? kept.why : '', /Job failed/);
    assert.equal(c.file(), gone);
  } finally { await c.end(); }
});

test('a background hub moves into a person\'s own service, and comes back when that does not work', { timeout: 120_000 }, async () => {
  const c = await serviceComputer('linux');
  const { os } = c;
  try {
    await startHubInBackground([], os.deps);
    c.write(OWN_FILE.linux.replace('.local/bin/ym', '.local/bin/missing'));
    const failed = await ensureService({}, {}, os.deps);
    assert.deepEqual([failed.by, failed.url], ['background', c.url]);
    assert.match(failed.by === 'background' ? failed.why : '', /Your own service file .* did not start the hub\. Its log: .*service\.log/);
    c.write(OWN_FILE.linux);
    const moved = await ensureService({}, {}, os.deps);
    assert.deepEqual([moved.by, moved.url], ['service', c.url]);
    assert.equal((await serviceStatus(os.deps)).pid, await c.pid());
  } finally { await c.end(); }
});

test('setting up again keeps the address the service was installed with, and waits for a hub that is still starting', { timeout: 90_000 }, async () => {
  const [normal, chosen] = [await freePort(), await freePort()];
  const box = sandbox({ hub: { host: '127.0.0.1', port: normal } });
  const home = join(box.root, 'user');
  mkdirSync(home);
  const os = serviceManager('darwin', home, box.home);
  const { path } = os;
  try {
    const installed = await ensureService({ port: String(chosen) }, { reinstall: true }, os.deps);
    assert.deepEqual([installed.by, installed.url], ['service', `http://127.0.0.1:${chosen}`]);
    const file = readFileSync(path, 'utf8');

    await stopHub(os.deps);
    const again = await ensureService({}, {}, os.deps);
    assert.deepEqual([again.by, again.url], ['service', `http://127.0.0.1:${chosen}`]);
    assert.equal(readFileSync(path, 'utf8'), file);

    await stopHub(os.deps);
    os.start();
    os.calls.length = 0;
    assert.equal((await ensureService({}, {}, os.deps)).url, `http://127.0.0.1:${chosen}`);
    assert.deepEqual(os.calls.filter((c) => c !== 'print'), [], 'a service that is already starting is left to finish');

    // An install that moved gets a new file, still with the address it had.
    await stopHub(os.deps);
    writeFileSync(path, file.replace('src/cli.ts', 'gone/cli.ts'));
    assert.equal((await ensureService({}, {}, os.deps)).url, `http://127.0.0.1:${chosen}`);
    assert.equal(readFileSync(path, 'utf8'), file);
  } finally { await stopHub(os.deps); await os.stop(); }
});
