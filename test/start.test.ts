import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { delimiter, join } from 'node:path';
import { agentPrompt } from '../src/onboarding-text.ts';
import { readHubEnv } from '../src/hub-env.ts';
import { missingSignInStep, pathStep, renderStart, type StartResult } from '../src/start.ts';
import { which } from '../src/proc.ts';
import { VERSION } from '../src/version.ts';
import { fakeClients } from './fake-clients.ts';
import { sandbox, sh } from './helpers.ts';

const root = join(import.meta.dirname, '..');
const cliFile = join(root, 'src/cli.ts');

/** A clean computer: its own home, port and PATH, no real agents, and the mock agent for background work. */
async function computer(clients: ('claude' | 'codex')[] = ['claude', 'codex']) {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as { port: number };
  s.close();
  const box = sandbox({ hub: { host: '127.0.0.1', port } });
  const home = join(box.root, 'user'), bin = join(box.root, 'bin');
  mkdirSync(home); mkdirSync(bin);
  // Links, not their folders: real coding agents are often installed beside node, and no test may reach those.
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(which('git')!, join(bin, 'git'));
  fakeClients(bin, clients);
  const env: NodeJS.ProcessEnv = { HOME: home, YARDMASTER_HOME: box.home, YARDMASTER_ENABLE_MOCK: '1', YM_GITHUB_API: 'http://127.0.0.1:9', NO_COLOR: '1',
    PATH: [bin, '/usr/bin', '/bin'].join(delimiter) };
  const run = (cmd: string, args: string[], cwd = box.repo) => {
    const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 60_000, input: '' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const ym = (args: string[], cwd?: string) => run(process.execPath, [cliFile, ...args], cwd);
  return { ...box, user: home, bin, env, port, run, ym, stop: () => { ym(['hub', 'stop']); } };
}

test('ym start sets up the hub, the project and the agents, says what is left, and can be repeated', { timeout: 120_000 }, async () => {
  const c = await computer();
  try {
    unlinkSync(join(c.repo, 'yardmaster.json'));
    writeFileSync(join(c.repo, 'package.json'), JSON.stringify({ scripts: { test: 'node check.mjs' } }));
    const first = c.ym(['start', '--json']);
    assert.equal(first.code, 0, first.err);
    const r = JSON.parse(first.out) as StartResult;
    assert.equal(r.ok, true);
    assert.deepEqual([r.hub.state, r.hub.keepsRunning], ['running', 'background']);
    assert.equal(r.project?.name, 'repo');
    assert.deepEqual(r.project?.checks, ['npm test']);
    assert.deepEqual(r.agents.filter((a) => ['claude', 'codex'].includes(a.id)).map((a) => [a.id, a.connected, a.hooks, a.restartNeeded]), [['claude', true, 'on', true], ['codex', true, 'needs_approval', true]]);
    for (const f of [join(c.user, '.claude.json'), join(c.user, '.claude/settings.json'), join(c.user, '.codex/hooks.json'), join(c.repo, 'yardmaster.json')]) assert.ok(r.changed.includes(f), f);
    assert.ok(r.needsUser.some((s) => /\/hooks/.test(s)));
    assert.ok(r.needsUser.some((s) => /Restart Claude Code.*claude --continue/.test(s)));
    assert.ok(r.next.some((s) => /ym.* call yard_status|call yard_status/.test(s)));
    const token = readFileSync(join(c.home, 'token'), 'utf8').trim();

    const again = c.ym(['start']);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /^Ready\n[\s\S]*\nYou still need to\n[\s\S]*\nNext\n/);
    assert.match(again.out, /Hub: running in the background/);
    const ready = again.out.slice(0, again.out.indexOf('You still need to'));
    assert.match(ready, /^  Agent sign-ins were not tested\. To check Claude Code, run: claude auth status$/m);
    assert.doesNotMatch(again.out, /Changed files/);
    assert.doesNotMatch(again.out, /Restart Claude Code/);
    assert.ok(!(first.out + first.err + again.out + again.err).includes(token), 'never the owner token');
    assert.equal(c.ym(['hub', 'status']).code, 0);
  } finally { c.stop(); }
});

test('ym start says when the hub runs through a service file the person wrote', () => {
  const file = '/home/sam/.config/systemd/user/yardmaster-hub.service';
  const out = renderStart({ ok: true, hub: { state: 'running', keepsRunning: 'service', url: 'http://127.0.0.1:7777', ownServiceFile: file }, project: null, agents: [], changed: [], problems: [], needsUser: [], next: [] });
  assert.equal(out, `Ready\n  Hub: running through your own service file ${file}, which was not changed`);
});

test('ym start outside a project skips it with a note; a named agent that is missing fails', { timeout: 60_000 }, async () => {
  const c = await computer([]);
  try {
    const plain = c.ym(['start', '--json', '--agent', 'claude'], c.root);
    const r = JSON.parse(plain.out) as StartResult;
    assert.equal(r.project, null);
    assert.ok(r.next.some((s) => /project folder/.test(s)));
    assert.equal(plain.code, 1);
    assert.match(r.problems.join('\n'), /Claude Code is not installed/);
    assert.equal(r.hub.state, 'running', 'one failure does not undo the rest');
  } finally { c.stop(); }
});

test('ym start reports a repository it cannot register and exits 1', { timeout: 60_000 }, async () => {
  const c = await computer([]);
  try {
    writeFileSync(join(c.repo, 'more.txt'), 'x');
    sh(c.repo, 'git', ['add', '-A']); sh(c.repo, 'git', ['commit', '-qm', 'more']);
    sh(c.root, 'git', ['clone', '-q', '--depth', '1', `file://${c.repo}`, 'shallow']);
    const r = c.ym(['start', '--no-service'], join(c.root, 'shallow'));
    assert.equal(r.code, 1);
    assert.match(r.out, /git fetch --unshallow/);
  } finally { c.stop(); }
});

test('a dry run changes nothing, and options it does not know are refused', async () => {
  const c = await computer();
  const before = readdirSync(c.home).sort();
  const dry = c.ym(['start', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /Would/);
  assert.match(dry.out, /claude mcp add/);
  assert.deepEqual(readdirSync(c.home).sort(), before);
  assert.deepEqual(readdirSync(c.user), []);
  const env = { ...c.env, YARDMASTER_HOME: undefined };
  assert.equal(spawnSync(process.execPath, [cliFile, 'start', '--dry-run'], { cwd: c.root, env, encoding: 'utf8' }).status, 0);
  assert.deepEqual(readdirSync(c.user), [], 'also not the folder Yardmaster would use');
  assert.equal(c.ym(['hub', 'status']).code, 1);
  for (const args of [['start', '--join', 'x'], ['start', '--agent', 'aider'], ['start', 'extra']]) {
    const r = c.ym(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(c.ym(['hub', 'status']).code, 1);
  }
});

test('printed commands run this install, also when another program called ym comes first', { timeout: 60_000 }, async () => {
  const c = await computer([]);
  try {
    writeFileSync(join(c.bin, 'ym'), '#!/bin/sh\necho "yaml manager: $*"\n', { mode: 0o755 });
    const r = JSON.parse(c.ym(['start', '--json']).out) as StartResult;
    const next = r.next.map((l) => /: (.* call yard_status)$/.exec(l)?.[1]).find(Boolean);
    assert.ok(next, r.next.join('\n'));
    assert.match(c.run('/bin/sh', ['-c', next]).out, /Tasks:/);
    assert.ok(r.needsUser.some((l) => l.includes(`The ym on your PATH is ${join(c.bin, 'ym')}, not this install.`)), r.needsUser.join('\n'));
    // A link to this install, which is what npm makes, is typed as ym and needs no advice.
    unlinkSync(join(c.bin, 'ym'));
    symlinkSync(cliFile, join(c.bin, 'ym'));
    const own = JSON.parse(c.ym(['start', '--json']).out) as StartResult;
    assert.ok(own.next.some((l) => / ym call yard_status$/.test(l)), own.next.join('\n'));
    assert.doesNotMatch(own.needsUser.join('\n'), /PATH/);
  } finally { c.stop(); }
});

test('the PATH advice fits what the shell finds', () => {
  assert.equal(pathStep('/home/sam/.local/bin/ym', null), 'Put ym on your PATH: add export PATH="/home/sam/.local/bin:$PATH" to your shell profile');
  assert.match(pathStep('/home/sam/.local/bin/ym', '/usr/bin/ym')!, /^The ym on your PATH is \/usr\/bin\/ym, not this install\. .*add export PATH="\/home\/sam\/\.local\/bin:\$PATH"/);
  assert.equal(pathStep(null, null), null);
});

test('the printed command for sign-in variables keeps what the file already holds', async () => {
  const c = await computer(['claude']);
  const file = join(c.home, 'env');
  writeFileSync(file, 'A_KEY=1', { mode: 0o600 });
  const before = { ...process.env };
  Object.assign(process.env, { PATH: c.env.PATH, HOME: c.user, YARDMASTER_HOME: c.home, ANTHROPIC_API_KEY: 'fixture value=2' });
  try {
    const step = missingSignInStep()!;
    assert.ok(!step.includes('fixture value'));
    const save = /only you can read: (.*) && [^&]* hub restart$/.exec(step)?.[1];
    assert.ok(save, step);
    const r = spawnSync('/bin/sh', ['-c', save], { env: process.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readHubEnv(file), { A_KEY: '1', ANTHROPIC_API_KEY: 'fixture value=2' });
    assert.equal(missingSignInStep(), null);
  } finally {
    for (const k of ['PATH', 'HOME', 'YARDMASTER_HOME', 'ANTHROPIC_API_KEY']) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
  }
});

test('the prompt a person pastes works on a clean computer, up to finished background work', { timeout: 180_000 }, async () => {
  assert.equal(agentPrompt().split('\n').filter((l) => /^\d\./.test(l)).length, 4);
  assert.ok(readFileSync(join(root, 'README.md'), 'utf8').slice(0, 2500).includes(agentPrompt()), 'the README shows the same prompt near its top');
  const command = /run: (.+)$/m.exec(agentPrompt())![1]!;
  const c = await computer(['claude']);
  // Stand in for the network only: the installer and the program are the real ones.
  const program = `#!/bin/sh\nexec "${process.execPath}" "${cliFile}" "$@"\n`;
  const sum = createHash('sha256').update(program).digest('hex');
  writeFileSync(join(c.bin, 'program'), program);
  writeFileSync(join(c.bin, 'curl'), `#!/bin/sh
out=; url=
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; -w) shift ;; http*) url="$1" ;; esac; shift; done
case "$url" in
  */main/install.sh) cat "${join(root, 'install.sh')}" ;;
  */releases/latest) printf %s "https://github.com/g4m35/yardmaster/releases/tag/v${VERSION}" ;;
  *.sha256) echo "${sum}  x" > "$out" ;;
  */releases/latest/download/yardmaster-*) cp "${join(c.bin, 'program')}" "$out" ;;
  *) echo "unexpected $url" >&2; exit 22 ;;
esac
`);
  chmodSync(join(c.bin, 'curl'), 0o755);
  try {
    const r = c.run('/bin/sh', ['-c', command]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Installed /);
    assert.match(r.out, /\nReady\n[\s\S]*Claude Code: connected[\s\S]*\nNext\n/);
    // The "Next" line works as printed, before any restart and before PATH is set.
    const next = /: (.* call yard_status)$/m.exec(r.out)?.[1];
    assert.ok(next, r.out);
    assert.match(c.run('/bin/sh', ['-c', next]).out, /Tasks:/);
    const call = (tool: string, input: unknown) => c.run(join(c.user, '.local/bin/ym'), ['call', tool, JSON.stringify(input)]);
    const added = call('yard_add_tasks', { tasks: [{ title: 'Write notes', prompt: '@mock write notes.md hello', files: ['notes.md'], agent: 'mock' }] });
    const id = /\+ (t-[a-z0-9]+)/.exec(added.out)?.[1];
    assert.ok(id, added.err);
    assert.match(call('yard_wait', { ids: [id], timeoutSec: 50 }).out, /\[Done\]/);
    assert.equal(c.run('/bin/sh', ['-c', 'ls "$HOME/.local/bin"']).out, 'yardmaster\nym\n', 'no temporary files left');
  } finally { c.stop(); }
});
