import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { endWorkerCredential, SavedAccess, saveWorkerCredential } from '../src/fleet-client.ts';
import { joinedNotice } from '../src/joined.ts';
import { hookCommand } from '../src/connect.ts';
import { machineId } from '../src/paths.ts';
import { sandbox, until } from './helpers.ts';

const cli = join(import.meta.dirname, '../src/cli.ts');

test('on a joined computer the agent tools and the session hook say so, and nothing starts a second hub', { timeout: 30_000 }, async () => {
  const box = sandbox();
  chmodSync(box.home, 0o700);
  saveWorkerCredential({ version: 1, kind: 'worker', hub: 'https://relay.example/h/hub-0123456789abcdef', machineId: machineId(), projectId: 'p-1', expiresAt: Date.now() + 1e8, token: `ymw_${'a'.repeat(43)}`,
    hubKey: 'k'.repeat(43), repo: box.repo, name: 'repo' });
  const user = join(box.root, 'user');
  mkdirSync(user);
  const env = { PATH: process.env.PATH, HOME: user, YARDMASTER_HOME: box.home, YM_GITHUB_API: 'http://127.0.0.1:9' };
  const init = (id: number, method: string, params: object) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const mcp = spawn(process.execPath, [cli, 'mcp'], { cwd: box.repo, env, stdio: ['pipe', 'pipe', 'inherit'] });
  let said = '';
  mcp.stdout.on('data', (d) => { said += d; });
  mcp.stdin.write([
    init(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), init(2, 'tools/call', { name: 'yard_status', arguments: {} })].join('\n') + '\n');
  const answers = await until(() => said.split('\n').filter(Boolean), (lines) => lines.length >= 2, 15_000, 'the tool to answer');
  mcp.kill();
  for (const answer of answers) assert.match(answer, /joined to a Yardmaster hub through relay\.example/);
  writeFileSync(join(box.home, 'worker.json'), '{}');
  writeFileSync(join(box.home, 'roots'), `${box.repo}\n`);
  const hook = (event: string, cwd: string) => spawnSync('/bin/sh', ['-c', hookCommand(event)], { cwd, env, encoding: 'utf8', input: JSON.stringify({ cwd, session_id: 's' }), timeout: 20_000 });
  const started = hook('session-start', box.repo);
  assert.match((JSON.parse(started.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext, /joined to a Yardmaster hub/);
  assert.equal(hook('session-start', user).stdout, '', 'silent outside the joined projects');
  assert.equal(hook('pre-edit', box.repo).stdout, '');
  const doctor = spawnSync(process.execPath, [cli, 'doctor'], { cwd: box.repo, env, encoding: 'utf8', timeout: 20_000 }).stdout;
  assert.match(doctor, /joined a hub.*relay\.example/);
  assert.doesNotMatch(doctor, /ym hub start/);
  assert.equal(existsSync(join(box.home, 'hub.json')), false);
  assert.equal(existsSync(join(box.home, 'yardmaster.db')), false);
});

test('a computer whose access ended says so, still starts no hub, and is free again after ym leave', { timeout: 40_000 }, () => {
  const box = sandbox();
  chmodSync(box.home, 0o700);
  const user = join(box.root, 'user');
  mkdirSync(user);
  const ym = (...args: string[]) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: box.repo, encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH, HOME: user, YARDMASTER_HOME: box.home, YM_GITHUB_API: 'http://127.0.0.1:9', NO_COLOR: '1' } });
    return { code: r.status, text: r.stdout + r.stderr };
  };
  const credential = { version: 1 as const, kind: 'worker' as const, hub: 'https://relay.example/h/hub-0123456789abcdef', machineId: machineId(), projectId: 'p-1', expiresAt: Date.now() + 1e8, token: `ymw_${'a'.repeat(43)}`, repo: box.repo };
  saveWorkerCredential({ ...credential, hubKey: 'k'.repeat(43) });
  endWorkerCredential(new SavedAccess({ ...credential, hubKey: 'k'.repeat(43) }));
  for (const args of [['call', 'yard_status'], ['add', 'Something'], ['start']]) {
    const r = ym(...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.text, /access has ended.*ym leave/, args.join(' '));
  }
  const worker = ym('worker');
  assert.deepEqual([worker.code, /access has ended/.test(worker.text)], [0, true], 'a service is not restarted over and over');
  assert.equal(existsSync(join(box.home, 'yardmaster.db')), false);
  assert.equal(ym('leave').code, 0);
  assert.match(ym('leave').text, /has not joined/);
  // An old credential for a hub reached directly never keeps a computer from having its own hub.
  const file = saveWorkerCredential({ ...credential, hub: 'https://hub.example' });
  writeFileSync(file, readFileSync(file, 'utf8').replace(/"expiresAt":\d+/, '"expiresAt":1'));
  assert.equal(joinedNotice(), null);
});
