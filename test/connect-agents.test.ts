import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { connectAgents, inspectAgents, selfCommand } from '../src/connect.ts';
import { which } from '../src/proc.ts';
import { tempDir } from './helpers.ts';

/** Stand-ins that record how they were called and save the registration where the real clients do. */
export function fakeClients(bin: string, clients: ('claude' | 'codex')[]): void {
  const node = process.execPath;
  if (clients.includes('claude')) writeFileSync(join(bin, 'claude'), `#!${node}
const fs = require('fs'), p = process.env.HOME + '/.claude.json', a = process.argv.slice(2);
fs.appendFileSync(process.env.HOME + '/claude-calls', a.join(' ') + '\\n');
if (a[1] === 'add') { const cmd = a.slice(a.indexOf('--') + 1); fs.writeFileSync(p, JSON.stringify({ mcpServers: { yardmaster: { type: 'stdio', command: cmd[0], args: cmd.slice(1), env: {} } } })); }
`, { mode: 0o755 });
  if (clients.includes('codex')) writeFileSync(join(bin, 'codex'), `#!${node}
const fs = require('fs'), dir = process.env.HOME + '/.codex', a = process.argv.slice(2);
fs.appendFileSync(process.env.HOME + '/codex-calls', a.join(' ') + '\\n');
if (a[1] === 'add') { const cmd = a.slice(a.indexOf('--') + 1); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + '/config.toml', 'model = "x"\\n\\n[mcp_servers.yardmaster]\\ncommand = ' + JSON.stringify(cmd[0]) + '\\nargs = ' + JSON.stringify(cmd.slice(1)) + '\\n\\n[other]\\ncommand = "no"\\n'); }
`, { mode: 0o755 });
}

async function inHome(clients: ('claude' | 'codex')[], run: (home: string, bin: string) => Promise<void>): Promise<void> {
  const home = tempDir('ym-connect-'), bin = join(home, 'bin');
  mkdirSync(bin);
  fakeClients(bin, clients);
  const before = { HOME: process.env.HOME, PATH: process.env.PATH };
  Object.assign(process.env, { HOME: home, PATH: [bin, '/usr/bin', '/bin'].join(delimiter) });
  try { await run(home, bin); } finally { Object.assign(process.env, before); }
}

test('connecting all agents touches only the installed ones and lists the files it changed', async () => {
  await inHome(['claude', 'codex'], async (home) => {
    const results = await connectAgents('all');
    assert.deepEqual(results.map((r) => [r.agent, r.ok]), [['claude', true], ['codex', true], ['skill', true], ['claude-hooks', true], ['codex-hooks', true]]);
    assert.deepEqual(results.flatMap((r) => r.changed ?? []).sort(), [
      '.agents/skills/yardmaster/SKILL.md', '.claude.json', '.claude/settings.json', '.claude/skills/yardmaster/SKILL.md', '.codex/config.toml', '.codex/hooks.json',
    ].map((f) => join(home, f)).sort());
    for (const id of ['claude', 'codex']) {
      const agent = inspectAgents({ home }).agents.find((a) => a.id === id)!;
      assert.ok(agent.mcpConfigured && agent.hooksConfigured && !agent.mcpCommandMissing, id);
    }
    assert.ok(!existsSync(join(home, '.cursor')) && !existsSync(join(home, '.gemini')));
  });
});

test('connecting again changes nothing, so the first backup and the registration stay', async () => {
  await inHome(['claude', 'codex'], async (home) => {
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ theme: 'mine' }));
    await connectAgents('all');
    const calls = readFileSync(join(home, 'claude-calls'), 'utf8') + readFileSync(join(home, 'codex-calls'), 'utf8');
    const again = await connectAgents('all');
    assert.ok(again.every((r) => r.ok && !r.changed?.length), JSON.stringify(again));
    assert.equal(readFileSync(join(home, 'claude-calls'), 'utf8') + readFileSync(join(home, 'codex-calls'), 'utf8'), calls, 'no remove and add');
    assert.deepEqual(JSON.parse(readFileSync(join(home, '.claude', 'settings.json.yardmaster-backup'), 'utf8')), { theme: 'mine' });
  });
});

test('a registration that points at a removed install is reported and replaced', async () => {
  await inHome(['claude'], async (home) => {
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { yardmaster: { command: '/gone/ym', args: ['mcp'] } } }));
    assert.equal(inspectAgents({ home }).agents[0]!.mcpCommandMissing, true);
    await connectAgents(['claude'], { hooks: false, skill: false });
    const saved = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).mcpServers.yardmaster;
    assert.deepEqual([saved.command, ...saved.args], [...selfCommand(), 'mcp']);
    assert.equal(inspectAgents({ home }).agents[0]!.mcpCommandMissing, false);
  });
});

test('ym connect fails when a named agent could not be connected, and tells an unknown agent what to do', () => {
  const home = tempDir('ym-connect-cli-'), bin = join(home, 'bin');
  mkdirSync(bin);
  symlinkSync(which('git')!, join(bin, 'git'));
  const connect = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), 'connect', ...args],
    { cwd: home, env: { HOME: home, PATH: bin, YARDMASTER_HOME: join(home, 'yard'), NO_COLOR: '1' }, encoding: 'utf8', timeout: 15_000 });
  const missing = connect('claude');
  assert.equal(missing.status, 1);
  assert.match(missing.stdout + missing.stderr, /Claude Code is not installed/);
  const unknown = connect('aider');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /"mcpServers"/);
  assert.match(unknown.stdout, /ym call/);
  assert.match(unknown.stdout, /AGENTS\.md/);
  assert.ok(!existsSync(join(home, '.claude')), 'nothing is installed for an agent we cannot connect');
  const none = connect('all');
  assert.equal(none.status, 0);
  assert.match(none.stdout, /No coding agents found/);
});
