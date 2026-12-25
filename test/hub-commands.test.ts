import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { ensureService, stopHub } from '../src/hub-process.ts';
import { serviceFiles, type ServiceDeps } from '../src/service.ts';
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
    const pid = (JSON.parse(readFileSync(join(box.home, 'hub.json'), 'utf8')) as { pid: number }).pid;
    assert.match(ym('hub', 'restart').text, /Hub stopped.*Hub running/s);
    assert.notEqual((JSON.parse(readFileSync(join(box.home, 'hub.json'), 'utf8')) as { pid: number }).pid, pid);
  } finally {
    assert.match(ym('hub', 'stop').text, /Hub stopped/);
  }
  assert.equal(ym('hub', 'status').code, 1);
});

/** launchd as far as the service code uses it: it starts what the service file says, and never touches the real one. */
function launchd(home: string, yardHome: string) {
  let child: ChildProcess | null = null;
  const calls: string[] = [];
  const alive = () => child !== null && child.exitCode === null && child.signalCode === null;
  const start = (file: string) => {
    const text = readFileSync(file, 'utf8');
    const [cmd, ...args] = [...text.slice(text.indexOf('<array>'), text.indexOf('</array>')).matchAll(/<string>(.*)<\/string>/g)].map((m) => m[1]!);
    child = spawn(cmd!, args, { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: home, YARDMASTER_HOME: yardHome, YM_GITHUB_API: 'http://127.0.0.1:9' } });
  };
  const stop = async () => { if (alive()) { child!.kill('SIGTERM'); await once(child!, 'exit'); } };
  const deps: ServiceDeps = {
    platform: 'darwin', home, accountHome: home, user: 'sam', uid: 501, yardHome,
    run: async (_cmd, args) => {
      calls.push(args[0]!);
      if (args[0] === 'print' && args[1] !== 'gui/501') return alive() ? { code: 0, stdout: `\tpid = ${child!.pid}\n`, stderr: '' } : { code: 113, stdout: '', stderr: '' };
      if (args[0] === 'bootstrap') start(args[2]!);
      if (args[0] === 'bootout') await stop();
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { deps, calls, start, stop };
}

test('setting up again keeps the address the service was installed with, and waits for a hub that is still starting', { timeout: 90_000 }, async () => {
  const [normal, chosen] = [await freePort(), await freePort()];
  const box = sandbox({ hub: { host: '127.0.0.1', port: normal } });
  const home = join(box.root, 'user');
  mkdirSync(home);
  const os = launchd(home, box.home);
  const { path } = serviceFiles({}, os.deps);
  try {
    const installed = await ensureService({ port: String(chosen) }, { reinstall: true }, os.deps);
    assert.deepEqual([installed.by, installed.url], ['service', `http://127.0.0.1:${chosen}`]);
    const file = readFileSync(path, 'utf8');

    await stopHub(os.deps);
    const again = await ensureService({}, {}, os.deps);
    assert.deepEqual([again.by, again.url], ['service', `http://127.0.0.1:${chosen}`]);
    assert.equal(readFileSync(path, 'utf8'), file);

    await stopHub(os.deps);
    os.start(path);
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
