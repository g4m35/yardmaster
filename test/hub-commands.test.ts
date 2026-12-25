import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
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
