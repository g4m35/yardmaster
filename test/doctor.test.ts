import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentExecutable, detectAgents, registerAdapter } from '../src/adapters/index.ts';
import { commandAdapter } from '../src/adapters/builtin.ts';
import { resolveConfig } from '../src/config.ts';
import { which } from '../src/proc.ts';
import { describeConnection, inspectAgents } from '../src/connect.ts';
import { sandboxWarning } from '../src/start.ts';
import { sh, tempDir } from './helpers.ts';

function fixture() {
  const home = tempDir('ym-doctor-');
  const repo = join(home, 'repo'), bin = join(home, 'bin'), yard = join(home, 'yard');
  mkdirSync(repo);
  mkdirSync(bin);
  symlinkSync(which('git')!, join(bin, 'git'));
  const env = { HOME: home, PATH: bin, YARDMASTER_HOME: yard, NO_COLOR: '1' };
  const cli = (expected: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), ...args],
      { cwd: repo, env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, expected, `${args.join(' ')}: ${result.error ?? result.stderr}\n${result.stdout}`);
    return result.stdout;
  };
  const strict = (...blockers: string[]) => {
    const output = cli(blockers.length ? 1 : 0, 'doctor', '--strict', '--json');
    assert.deepEqual(JSON.parse(output), { scope: 'local-setup', ready: !blockers.length, blockers });
  };
  const init = () => sh(repo, 'git', ['init', '-q', '-b', 'main']);
  const commit = () => sh(repo, 'git', ['commit', '--allow-empty', '-qm', 'first']);
  const config = join(repo, 'yardmaster.json');
  const configure = (settings: unknown) => writeFileSync(config, JSON.stringify(settings));
  const agent = join(bin, 'codex');
  const install = () => writeFileSync(agent, '#!/bin/sh\necho ran > agent-ran\n', { mode: 0o755 });
  return { repo, yard, config, configure, cli, strict, init, commit, install, agent };
}

test('doctor distinguishes pre-init, registration and readiness without changing report access', () => {
  const f = fixture();
  f.strict('repository', 'agent');
  f.init();
  f.strict('commit', 'project_config', 'agent', 'verification');
  f.commit();
  const before = f.cli(0, 'doctor');
  assert.match(before, /run ym init/);
  assert.match(before, /^Not ready\. Fix these, then run ym doctor again:\n  ✖ /);
  assert.match(before, /install and enable/);
  assert.match(before, /add a test command/);
  assert.doesNotMatch(before, /coverage:|effort policy|Service providers/);
  const details = f.cli(0, 'doctor', '--details');
  assert.match(details, /Not ready\. Fix these[\s\S]*Service providers:[\s\S]*Cost coverage:[\s\S]*Registry coverage: unknown/);
  f.strict('project_config', 'agent', 'verification');
  assert.ok(!existsSync(f.config) && !existsSync(join(f.yard, 'yardmaster.db')));
  const init = f.cli(0, 'init');
  assert.match(init, /Registered repo/);
  assert.doesNotMatch(init, /is ready/);
  f.strict('agent', 'verification');
  assert.deepEqual(JSON.parse(f.cli(0, 'doctor', '--json')).blockers, ['agent', 'verification']);
  assert.equal(JSON.parse(f.cli(0, 'report', '--json')).tasks.done, 0);
  assert.match(f.cli(0, 'report'), /No runs recorded/);
  f.configure({ verify: ['no-such-program test'] });
  assert.match(f.cli(0, 'doctor'), /no-such-program was not found on PATH, needed by "no-such-program test"/);
  f.strict('agent', 'verification');
});

test('strict doctor requires an enabled executable, routing and meaningful checks without running them', () => {
  const f = fixture();
  f.init(); f.commit();
  const verify = ['echo ran > check-ran'];
  f.configure({ verify, agents: { codex: { command: 'missing' } } });
  f.strict('agent');
  f.configure({ verify, agents: { local: { enabled: true, endpoint: 'http://127.0.0.1:1' } }, routing: { standard: ['local'] } });
  f.strict('agent');
  f.install();
  f.configure({ verify, agents: { codex: { enabled: false } } });
  f.strict('agent');
  f.configure({ verify });
  chmodSync(f.agent, 0o644);
  f.strict('agent');
  chmodSync(f.agent, 0o755);
  f.configure({ verify: ['  '] });
  f.strict('verification');
  assert.match(f.cli(1, 'doctor', '--strict'), /ym doctor --strict/);
  f.configure({ verify, routing: { cheap: ['mock'], standard: ['mock'], strong: ['mock'] } });
  f.strict('routing');
  f.configure({ verify, agents: { codex: { minimumEffort: 'high', effort: { cheap: 'low' } } } });
  f.strict('effort_policy');
  f.configure({ verify, review: { required: true, mode: 'never' } });
  f.strict('review_policy');
  f.configure({ verify, agents: { codex: { command: 'codex' } } });
  f.strict();
  const ready = f.cli(0, 'doctor');
  assert.match(ready, /^Ready\. Worth fixing:\n  ! Codex CLI: not connected\. Run: ym connect codex\n\nChecked\n/);
  assert.match(ready, /\nSign-in was not tested: [^\n]*\nPolicies, [^\n]*: ym doctor --details\n$/);
  assert.doesNotMatch(ready, /effort policy|review policy|local model|coverage:/);
  assert.match(f.cli(0, 'doctor', '--details'), /^Ready\. Worth fixing:\n[\s\S]*\nAll checks\n[\s\S]*Codex CLI[\s\S]*\nDetails\n {2}Service providers:/);
  assert.equal(f.cli(0, 'doctor', '--details', '--json'), f.cli(0, 'doctor', '--json'));
  assert.ok(!existsSync(join(f.repo, 'agent-ran')) && !existsSync(join(f.repo, 'check-ran')));
});

test('registered plugins keep command-line discovery for their own parser', () => {
  const name = 'doctor-plugin';
  const command = 'git --version';
  registerAdapter(commandAdapter(name, command));
  const config = resolveConfig([{ agents: { [name]: { command } } }]);
  assert.equal(agentExecutable(name, config), 'git');
  assert.ok(detectAgents(config).includes(name));
});

test('strict doctor checks literal built-in overrides and parsed custom commands', () => {
  const f = fixture();
  f.init(); f.commit(); f.install();
  const verify = ['true'];
  f.configure({ verify, agents: { codex: { command: 'codex --flag' } } });
  f.strict('agent');
  assert.match(f.cli(1, 'doctor', '--strict'), /extraArgs/);
  const spaced = f.agent + ' cli';
  symlinkSync(f.agent, spaced);
  f.configure({ verify, agents: { codex: { command: spaced, extraArgs: ['--flag'] } } });
  f.strict();
  f.configure({ verify, routing: { standard: ['custom'] },
    agents: { codex: { enabled: false }, custom: { command: '"' + spaced + '" --flag' } } });
  f.strict();
  assert.ok(!existsSync(join(f.repo, 'agent-ran')));
});

test('doctor plans service-only verification and rejects invalid configuration without echoing it in JSON', () => {
  const f = fixture();
  f.init(); f.commit(); f.install();
  const verify = [{ capability: 'build.check' }];
  f.configure({ services: { verify } });
  f.strict('service_route');
  const local = { 'build.check': { service: 'build', command: ['codex'], protocol: 'command', locality: 'local', cost: 'free' } };
  f.configure({ services: { verify, local } });
  f.strict();
  assert.ok(!existsSync(join(f.repo, 'agent-ran')));
  f.configure({ verify: 'private command' });
  f.strict('invalid_config');
});

test('doctor says when Claude Code background agents on Linux have no sandbox, and only then', () => {
  const config = resolveConfig([{}]);
  const has = (...programs: string[]) => (p: string) => programs.includes(p);
  assert.match(sandboxWarning(config, 'linux', has('claude'))!, /run without a sandbox.*Install bubblewrap/);
  assert.equal(sandboxWarning(config, 'linux', has('claude', 'bwrap')), null);
  assert.equal(sandboxWarning(config, 'linux', has('codex')), null);
  assert.equal(sandboxWarning(config, 'darwin', has('claude')), null);
  assert.equal(sandboxWarning(resolveConfig([{ agents: { claude: { sandbox: { enabled: false } } } }]), 'linux', has('claude')), null, 'turned off on purpose');
});

test('each agent is described by what is missing', () => {
  const codex = inspectAgents({ home: tempDir('ym-describe-') }).agents.find((a) => a.id === 'codex')!;
  assert.match(describeConnection(codex).text, /^not connected\. Run: ym connect codex/);
  assert.match(describeConnection({ ...codex, mcpConfigured: true }).text, /hooks not installed/);
  assert.match(describeConnection({ ...codex, mcpConfigured: true, mcpCommandMissing: true }).text, /no longer there/);
  const done = describeConnection({ ...codex, mcpConfigured: true, hooksConfigured: true });
  assert.ok(done.ok);
  assert.match(done.text, /approve them with \/hooks/);
});

test('doctor holds the free disk space against the limit that new work waits for, and names advice that works here', () => {
  const f = fixture();
  f.init();
  mkdirSync(f.yard, { recursive: true, mode: 0o700 });
  const limit = (minFreeGb: number) => writeFileSync(join(f.yard, 'config.json'), JSON.stringify({ disk: { minFreeGb } }));
  limit(1e6);
  assert.match(f.cli(0, 'doctor'), /! disk space for worktrees: [\d.]+ GB free\. New work waits until 1000000 GB are free \(disk\.minFreeGb\)\. To see what can go, run: ym disk\n/);
  limit(0);
  assert.match(f.cli(0, 'doctor'), /✔ disk space for worktrees/);

  // Access that ended: this computer must not be told to start a hub of its own.
  const saved = join(f.yard, 'worker-credentials');
  mkdirSync(saved, { mode: 0o700 });
  writeFileSync(join(saved, `${'a'.repeat(64)}.ended`), JSON.stringify({ hubKey: 'x' }), { mode: 0o600 });
  limit(1e6);
  const ended = f.cli(0, 'doctor');
  assert.match(ended, /! joined a hub: .*that access has ended\. To join again, run ym pair invite/);
  assert.match(ended, /To see what can go, run: ym disk --scan\n/);
  assert.doesNotMatch(ended, /hub running|ym hub start/);
});
