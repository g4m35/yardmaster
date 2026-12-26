import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { delimiter, join } from 'node:path';
import { which } from '../src/proc.ts';
import { sandbox, sh, until } from './helpers.ts';
import { serveRelay } from './relay-server.ts';

/** Computers with their own homes, joined by real `ym` processes through a relay on a real port. */

export const cliFile = join(import.meta.dirname, '../src/cli.ts');

async function freePort(): Promise<number> {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as { port: number };
  s.close();
  return port;
}

export function computer(root: string, name: string, config: Record<string, unknown>) {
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

export async function world(t: TestContext) {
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
  /** Another computer with a hub of its own, on the same relay. */
  const anotherHub = async (name: string, repo: string) => {
    const other = computer(box.root, name, settings(name, await freePort()));
    delete (other.env as { YARDMASTER_ENABLE_MOCK?: string }).YARDMASTER_ENABLE_MOCK;
    t.after(() => other.ym(['hub', 'stop'], box.root));
    await ok(other.ym(['cloud', 'setup', '--url', url], repo));
    await ok(other.ym(['start', '--no-service', '--agent', 'cursor'], repo).then((r) => ({ ...r, code: 0 })));
    await until(async () => (await other.ym(['cloud', 'status', '--json'], repo)).out, (s) => /"machines": true/.test(s), 15_000, 'the other hub to reach the relay');
    return other;
  };
  return { ...box, relay, url, hub, far, ok, invite, clone, anotherHub };
}
