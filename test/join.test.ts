import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { delimiter, join } from 'node:path';
import type { JoinResult } from '../src/join.ts';
import { which } from '../src/proc.ts';
import { sandbox, sh, until } from './helpers.ts';
import { serveRelay } from './relay-server.ts';

/** Two computers with their own homes, joined by real `ym` processes through a relay on a real port. */

const cliFile = join(import.meta.dirname, '../src/cli.ts');

async function freePort(): Promise<number> {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as { port: number };
  s.close();
  return port;
}

function computer(root: string, name: string, config: Record<string, unknown>) {
  const home = join(root, name), ymHome = join(home, 'ym'), bin = join(home, 'bin');
  for (const dir of [home, ymHome, bin]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(which('git')!, join(bin, 'git'));
  writeFileSync(join(ymHome, 'config.json'), JSON.stringify(config));
  const env = { HOME: home, YARDMASTER_HOME: ymHome, YARDMASTER_ENABLE_MOCK: '1', YM_GITHUB_API: 'http://127.0.0.1:9', NO_COLOR: '1', PATH: [bin, '/usr/bin', '/bin'].join(delimiter) };
  // Asynchronous, because the relay runs in this process and must keep answering.
  const ym = async (args: string[], cwd: string) => {
    const child = spawn(process.execPath, [cliFile, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const [code] = await once(child, 'close') as [number];
    return { code, out, err };
  };
  return { home, ymHome, env, ym };
}

async function world(t: TestContext) {
  const box = sandbox();
  const native = globalThis.Response;
  const { relay, url, close } = await serveRelay();
  const base = JSON.parse(readFileSync(join(box.home, 'config.json'), 'utf8')) as Record<string, unknown>;
  const settings = (name: string, port: number, more: object = {}) => ({ ...base, hub: { host: '127.0.0.1', port }, worktreeRoot: join(box.root, `${name}-worktrees`), review: { mode: 'never' }, disk: { minFreeGb: 0, maxWorktreesGb: null }, worktree: { warmStart: 'off' }, ...more });
  // The hub's own computer has no agents, so every task must go to the other one.
  const hub = computer(box.root, 'hub', settings('hub', await freePort()));
  const far = computer(box.root, 'far', settings('far', await freePort(), { maxParallel: 1 }));
  delete (hub.env as { YARDMASTER_ENABLE_MOCK?: string }).YARDMASTER_ENABLE_MOCK;
  t.after(async () => { await far.ym(['worker', 'stop'], box.root); await hub.ym(['hub', 'stop'], box.root); await close(); globalThis.Response = native; });
  const ok = async (r: Promise<{ code: number; out: string; err: string }>) => { const got = await r; assert.equal(got.code, 0, got.err + got.out); return got.out; };
  await ok(hub.ym(['cloud', 'setup', '--url', url], box.repo));
  await ok(hub.ym(['start', '--no-service', '--agent', 'cursor'], box.repo).then((r) => ({ ...r, code: 0 })));
  await until(async () => (await hub.ym(['cloud', 'status', '--json'], box.repo)).out, (s) => /"machines": true/.test(s), 15_000, 'the hub to reach the relay');
  const invite = async (...args: string[]) => JSON.parse(await ok(hub.ym(['pair', 'invite', '--json', ...args], box.repo))) as { link: string; code: string };
  const clone = join(box.root, 'far-copy');
  sh(box.root, 'git', ['clone', '-q', '--no-local', box.repo, clone]);
  return { ...box, relay, url, hub, far, ok, invite, clone };
}

test('one command joins another computer, which runs a task for the hub, shows up there, and leaves again', { timeout: 150_000 }, async (t) => {
  const w = await world(t);
  const printed = await w.ok(w.hub.ym(['pair', 'invite'], w.repo));
  const link = /start --join '([^']+)'/.exec(printed)?.[1];
  assert.ok(link?.startsWith(`${w.url}/h/hub-`), printed);
  assert.match(printed, /Paste this into a coding agent/);
  assert.match(printed, /Keep the link private/);
  assert.match(printed, /covers: repo/);

  const joined = await w.far.ym(['start', '--join', link!, '--json'], w.clone);
  assert.equal(joined.code, 0, joined.err + joined.out);
  const r = JSON.parse(joined.out) as JoinResult;
  assert.deepEqual(r.worker, { state: 'running', keepsRunning: 'background', connected: true });
  assert.deepEqual(r.projects.map((p) => [p.name, p.folder]), [['repo', w.clone]]);
  assert.ok(r.needsUser.some((s) => /cannot start by itself here/.test(s)), 'it says how it keeps running');
  assert.ok(!(joined.out + joined.err).includes('ymw_'));
  const [file] = readdirSync(join(w.far.ymHome, 'worker-credentials'));
  assert.equal(statSync(join(w.far.ymHome, 'worker-credentials', file!)).mode & 0o777, 0o600);
  const secret = JSON.parse(readFileSync(join(w.far.ymHome, 'worker-credentials', file!), 'utf8')) as { token: string; hubKey: string };
  assert.ok(link!.endsWith(secret.hubKey), 'the hub\'s key from the link is kept with the credential');

  await w.ok(w.hub.ym(['add', 'Write a greeting\n@mock write greeting/hello.txt hello', '--agent', 'mock', '--files', 'greeting/**'], w.repo));
  type Board = { counts: Record<string, number>; attention: { why: string }[]; machines: { name: string; version: string; platform: string; outdated: boolean; online: boolean; isHub: boolean; agents: string[] }[] };
  const board = await until(async () => JSON.parse(await w.ok(w.hub.ym(['status', '--json'], w.repo))) as Board, (b) => Boolean(b.counts.done || b.attention.length), 60_000, 'the task to finish');
  assert.equal(board.counts.done, 1, JSON.stringify(board.attention) + readFileSync(join(w.far.ymHome, 'worker.log'), 'utf8'));
  assert.equal(sh(w.repo, 'git', ['show', 'yardmaster/integration:greeting/hello.txt']), 'hello', 'the work reached the hub');
  const machine = board.machines.find((m) => !m.isHub)!;
  assert.deepEqual([machine.online, machine.outdated, machine.platform, machine.agents.includes('mock')], [true, false, process.platform, true]);
  assert.match(await w.ok(w.hub.ym(['machines'], w.repo)), /ready[\s\S]*Yardmaster \d+\.\d+\.\d+/);

  for (const args of [['call', 'yard_status'], ['status'], ['add', 'Something']]) {
    const refused = await w.far.ym(args, w.clone);
    assert.equal(refused.code, 1, args.join(' '));
    assert.match(refused.err, /joined to a Yardmaster hub through/);
  }
  assert.equal(existsSync(join(w.far.ymHome, 'hub.json')), false, 'no second hub');
  assert.equal(existsSync(join(w.far.ymHome, 'yardmaster.db')), false);
  const again = await w.far.ym(['start', '--json'], w.clone);
  assert.deepEqual((JSON.parse(again.out) as JoinResult).worker.connected, true, again.err);
  assert.match(await w.ok(w.far.ym(['worker', 'status'], w.clone)), /Taking tasks/);

  assert.match(await w.ok(w.far.ym(['leave'], w.clone)), /left your hub/);
  assert.deepEqual(readdirSync(join(w.far.ymHome, 'worker-credentials')), []);
  assert.match(await w.ok(w.hub.ym(['pair', 'list'], w.repo)), /revoked/);
  assert.match((await w.far.ym(['worker', 'status'], w.clone)).out, /has not joined/);
});

test('a wrong folder never uses up the link, and says what to do; --clone gets the project from the hub', { timeout: 150_000 }, async (t) => {
  const w = await world(t);
  const { link } = await w.invite();
  const refused = async (cwd: string, pattern: RegExp, ...more: string[]) => { const r = await w.far.ym(['start', '--join', link, ...more], cwd); assert.equal(r.code, 1, r.out); assert.match(r.err, pattern); assert.ok(!r.err.includes('ymi_')); };
  await refused(w.root, /not a copy of your project.*--clone ~\/code.*still works/s);
  sh(w.root, 'git', ['init', '-q', '-b', 'main', 'other']);
  writeFileSync(join(w.root, 'other', 'a'), 'a');
  sh(join(w.root, 'other'), 'git', ['add', '-A']); sh(join(w.root, 'other'), 'git', ['commit', '-qm', 'x']);
  await refused(join(w.root, 'other'), /holds "other", which is not a project your link covers. It covers "repo"/);
  writeFileSync(join(w.repo, 'more.txt'), 'x');
  sh(w.repo, 'git', ['add', '-A']); sh(w.repo, 'git', ['commit', '-qm', 'more']);
  sh(w.root, 'git', ['clone', '-q', '--depth', '1', `file://${w.repo}`, 'shallow']);
  await refused(join(w.root, 'shallow'), /git fetch --unshallow/);
  const broken = await w.far.ym(['start', '--join', link.slice(0, -3)], w.clone);
  assert.match(broken.err, /not a complete join link/);
  assert.ok(!broken.err.includes('ymi_'));
  const busy = await w.hub.ym(['start', '--join', link], w.repo);
  assert.match(busy.err, /runs its own hub/);
  assert.match((await w.far.ym(['start', '--join', link, '--dry-run'], w.root)).out, /Would join this computer/);

  const r = await w.far.ym(['pair', 'join', link, '--clone', join(w.root, 'code'), '--json'], w.root);
  assert.equal(r.code, 0, r.err + r.out);
  const copy = join(w.root, 'code', 'repo');
  assert.deepEqual((JSON.parse(r.out) as JoinResult).projects.map((p) => p.folder), [copy]);
  assert.equal(readFileSync(join(copy, 'README.md'), 'utf8'), '# demo\n');
  assert.equal(sh(copy, 'git', ['rev-list', '--max-parents=0', 'HEAD']), sh(w.repo, 'git', ['rev-list', '--max-parents=0', 'HEAD']));
  assert.equal(sh(copy, 'git', ['branch', '--show-current']), 'main');
  const used = await w.far.ym(['start', '--join', link], w.clone);
  assert.match(used.err, /already used/);
});

test('a second project is served after ym start in its copy, by the same process kind, and a link can cover just one', { timeout: 150_000 }, async (t) => {
  const w = await world(t);
  const second = join(w.root, 'second');
  sh(w.root, 'git', ['init', '-q', '-b', 'main', second]);
  writeFileSync(join(second, 'yardmaster.json'), JSON.stringify({ verify: ['true'] }));
  sh(second, 'git', ['add', '-A']); sh(second, 'git', ['commit', '-qm', 'second']);
  await w.ok(w.hub.ym(['init'], second));
  const id = /id (p-[0-9a-f]+)/.exec(await w.ok(w.hub.ym(['init'], w.repo)))![1]!;
  const only = await w.invite('--project', id);
  assert.deepEqual((only as unknown as { projects: { name: string }[] }).projects.map((p) => p.name), ['repo']);
  const { link } = await w.invite();
  const first = JSON.parse(await w.ok(w.far.ym(['start', '--join', link, '--json'], w.clone))) as JoinResult;
  assert.ok(first.next.some((s) => /no copy of "second" yet.*--clone/.test(s)), first.next.join('\n'));
  const copy = join(w.root, 'second-copy');
  sh(w.root, 'git', ['clone', '-q', '--no-local', second, copy]);
  const r = JSON.parse(await w.ok(w.far.ym(['start', '--json'], copy))) as JoinResult;
  assert.deepEqual(r.projects.map((p) => p.folder).sort(), [w.clone, copy].sort());
  assert.equal(r.worker.connected, true);
  const { serving, pid } = JSON.parse(readFileSync(join(w.far.ymHome, 'worker.json'), 'utf8')) as { serving: string[]; pid: number };
  assert.equal(serving.length, 2);
  await w.ok(w.far.ym(['start'], copy));
  assert.equal((JSON.parse(readFileSync(join(w.far.ymHome, 'worker.json'), 'utf8')) as { pid: number }).pid, pid, 'nothing new, so nothing restarts');
  await w.ok(w.far.ym(['worker', 'stop'], copy));
  assert.equal((await w.far.ym(['worker', 'status'], copy)).code, 1);
});

test('access that ended comes back with a new link, and new access is never thrown away with the old', { timeout: 170_000 }, async (t) => {
  const w = await world(t);
  const second = join(w.root, 'elsewhere', 'repo');
  mkdirSync(second, { recursive: true });
  sh(second, 'git', ['init', '-q', '-b', 'main']);
  writeFileSync(join(second, 'yardmaster.json'), JSON.stringify({ verify: ['true'] }));
  sh(second, 'git', ['add', '-A']); sh(second, 'git', ['commit', '-qm', 'a second project with the same name']);
  const id = async (dir: string) => /id (p-[0-9a-f]+)/.exec(await w.ok(w.hub.ym(['init'], dir)))![1]!;
  const [one, two] = [await id(w.repo), await id(second)];
  const copy = join(w.root, 'second-copy');
  sh(w.root, 'git', ['clone', '-q', '--no-local', second, copy]);
  await w.ok(w.far.ym(['start', '--join', (await w.invite()).link], w.clone));
  await w.ok(w.far.ym(['start'], copy));
  type State = { pid: number; serving: string[]; connected: boolean };
  const state = () => JSON.parse(readFileSync(join(w.far.ymHome, 'worker.json'), 'utf8')) as State;
  const files = (ending: string) => readdirSync(join(w.far.ymHome, 'worker-credentials')).filter((f) => f.endsWith(ending)).length;
  const revoke = async (projectId: string, which: 'oldest' | 'newest') => {
    const { credentials } = JSON.parse(await w.ok(w.hub.ym(['pair', 'list', '--json'], w.repo))) as { credentials: { id: string; projectId: string; createdAt: number; revokedAt: number | null }[] };
    const live = credentials.filter((c) => c.projectId === projectId && !c.revokedAt).sort((a, b) => a.createdAt - b.createdAt);
    await w.ok(w.hub.ym(['pair', 'revoke', live.at(which === 'oldest' ? 0 : -1)!.id], w.repo));
  };
  const runs = async (dir: string, name: string) => {
    await w.ok(w.hub.ym(['add', `Write ${name}\n@mock write ${name}/a.txt ${name}`, '--agent', 'mock', '--files', `${name}/**`], dir));
    await until(() => sh(dir, 'sh', ['-c', `git show yardmaster/integration:${name}/a.txt 2>/dev/null || true`]), (s) => s === name, 40_000, `${name} to be done: ${readFileSync(join(w.far.ymHome, 'worker.log'), 'utf8')}`);
  };
  assert.equal(state().serving.length, 2);

  await revoke(two, 'newest');
  await until(state, (s) => s.serving.length === 1, 20_000, 'the worker to stop serving it');
  assert.equal(files('.ended'), 1, 'only the project that ended, although both have the same name');
  await until(state, (s) => s.connected, 20_000, 'the worker to be back');
  assert.match(await w.ok(w.far.ym(['worker', 'status'], copy)), /Taking tasks/, 'it still works on the other project');
  await runs(w.repo, 'still');
  await w.ok(w.far.ym(['start', '--join', (await w.invite('--project', two)).link], copy));
  assert.equal(state().serving.length, 2);
  await runs(second, 'back');

  // Joined again before the old access ends, as before it expires. The worker keeps running and changes over.
  const { pid } = state();
  await w.ok(w.far.ym(['start', '--join', (await w.invite('--project', one)).link], w.clone));
  assert.equal(state().pid, pid, 'nothing is interrupted');
  await revoke(one, 'oldest');
  await new Promise((r) => setTimeout(r, 4_000));
  await runs(w.repo, 'renewed');
  assert.deepEqual([state().pid, state().serving.length, files('.ended'), files('.json')], [pid, 2, 0, 2]);
  await w.ok(w.far.ym(['worker', 'restart'], copy));
  assert.equal((JSON.parse(await w.ok(w.far.ym(['start', '--json'], copy))) as JoinResult).worker.keepsRunning, 'background');
});
