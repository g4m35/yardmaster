import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { connectAgents, inspectAgents, selfCommand } from '../src/connect.ts';
import { which } from '../src/proc.ts';
import { fakeClients } from './fake-clients.ts';
import { tempDir } from './helpers.ts';

async function inHome(clients: ('claude' | 'codex')[], run: (home: string, bin: string) => Promise<void>): Promise<void> {
  const home = tempDir('ym-connect-'), bin = join(home, 'bin');
  mkdirSync(bin);
  fakeClients(bin, clients);
  const before = { HOME: process.env.HOME, PATH: process.env.PATH }, configDir = process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, { HOME: home, PATH: [bin, '/usr/bin', '/bin'].join(delimiter) });
  delete process.env.CLAUDE_CONFIG_DIR; // Someone who runs the tests may have their real one here.
  try { await run(home, bin); } finally {
    Object.assign(process.env, before);
    if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = configDir;
  }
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

const wanted = () => [...selfCommand(), 'mcp'];
const only = { hooks: false, skill: false };
const claudeEntry = (home: string) => JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).mcpServers.yardmaster as Record<string, unknown>;
const EARLIER = { type: 'stdio', command: '/gone/ym', args: ['mcp'], env: { ANTHROPIC_API_KEY: 'fixture-secret-value' }, timeout: 9000 };

test('reconnecting Claude Code keeps env and other settings, and never puts them on a command line', async () => {
  // The second Claude Code is an older one that does not read an entry from standard input.
  for (const fails of ['', 'add-json']) await inHome(['claude'], async (home) => {
    const file = join(home, '.claude.json');
    writeFileSync(file, JSON.stringify({ projects: { a: 1 }, mcpServers: { other: { command: 'x' }, yardmaster: EARLIER } }), { mode: 0o600 });
    writeFileSync(join(home, 'claude-fails'), fails);
    assert.deepEqual(await connectAgents(['claude'], only), [{ agent: 'claude', ok: true, detail: 'Connected', changed: [file] }]);
    const [command, ...args] = wanted();
    assert.deepEqual(claudeEntry(home), { ...EARLIER, command, args });
    const all = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual([all.projects, all.mcpServers.other], [{ a: 1 }, { command: 'x' }]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(!readFileSync(join(home, 'claude-calls'), 'utf8').includes('fixture-secret-value'));
    assert.deepEqual(await connectAgents(['claude'], only), [{ agent: 'claude', ok: true, detail: 'Already connected', changed: [] }]);
  });
});

test('when Claude Code cannot add the new command, the earlier registration is put back', async () => {
  const remote = { type: 'http', url: 'https://x.example', headers: { A: 'fixture-secret-value' } };
  for (const [fails, earlier] of [['add', { command: '/gone/ym', args: ['mcp'] }], ['add add-json', EARLIER], ['add add-json', remote]] as const) {
    await inHome(['claude'], async (home) => {
      writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { yardmaster: earlier } }));
      writeFileSync(join(home, 'claude-fails'), fails);
      const [r] = await connectAgents(['claude'], only);
      assert.equal(r!.ok, false);
      assert.match(r!.detail, /^cannot add.*The earlier registration is back/);
      assert.ok(!r!.detail.includes('fixture-secret-value'));
      assert.deepEqual(claudeEntry(home), earlier);
      assert.deepEqual(readdirSync(home).filter((f) => f.startsWith('.claude')), ['.claude.json'], 'no half-written file is left');
    });
  }
});

test('Claude Code settings kept in CLAUDE_CONFIG_DIR are the ones read, changed and put back', async () => {
  for (const fails of ['', 'add-json', 'add add-json']) await inHome(['claude'], async (home) => {
    const dir = join(home, 'cfg'), file = join(dir, '.claude.json');
    mkdirSync(dir);
    process.env.CLAUDE_CONFIG_DIR = dir;
    writeFileSync(file, JSON.stringify({ mcpServers: { yardmaster: EARLIER } }));
    writeFileSync(join(home, 'claude-fails'), fails);
    const claude = () => inspectAgents({ home }).agents.find((a) => a.id === 'claude')!;
    assert.deepEqual([claude().mcpConfigured, claude().mcpCommandMissing], [true, true]);
    const [r] = await connectAgents(['claude'], only);
    const [command, ...args] = wanted();
    if (fails === 'add add-json') {
      assert.match(r!.detail, /The earlier registration is back/);
      assert.deepEqual(claudeEntry(dir), EARLIER);
    } else {
      assert.deepEqual(r, { agent: 'claude', ok: true, detail: 'Connected', changed: [file] });
      assert.deepEqual(claudeEntry(dir), { ...EARLIER, command, args });
      assert.equal(claude().mcpCommandMissing, false);
      assert.equal((await connectAgents(['claude'], only))[0]!.detail, 'Already connected');
    }
    assert.ok(!existsSync(join(home, '.claude.json')), 'the file Claude Code does not read is left alone');
  });
});

test('reconnecting Codex changes only the command, in any layout of its table', async () => {
  const [program, ...args] = wanted();
  const extra = 'startup_timeout_sec = 20 # slow disk\n\n[mcp_servers.yardmaster.env]\nTOKEN = "fixture-secret-value"\n\n[tui]\ncommand = "no"\nargs = ["no"]\n';
  const command = JSON.stringify(program), list = JSON.stringify(args);
  for (const [before, after] of [
    ['command = "/gone/ym"\nargs = ["mcp"]\n', `command = ${command}\nargs = ${list}\n`],
    ["command = '/gone/ym' # mine\nargs = [\n  'mcp', # ]\n  \"a]\\\"b\",\n]\n", `command = ${command} # mine\nargs = ${list}\n`],
    ['command = "/gone/ym"\n', `command = ${command}\nargs = ${list}\n`],
  ] as const) await inHome(['codex'], async (home) => {
    const file = join(home, '.codex', 'config.toml'), head = 'model = "x"\n\n[mcp_servers.other]\ncommand = "no"\n\n[mcp_servers.yardmaster]\n';
    mkdirSync(join(home, '.codex'));
    writeFileSync(file, head + before + extra, { mode: 0o600 });
    writeFileSync(join(home, 'codex-fails'), 'add remove');
    const [r] = await connectAgents(['codex'], only);
    assert.equal(r!.ok, true, r!.detail);
    assert.equal(readFileSync(file, 'utf8'), head + after + extra);
    assert.equal(readFileSync(`${file}.yardmaster-backup`, 'utf8'), head + before + extra);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal((await connectAgents(['codex'], only))[0]!.detail, 'Already connected');
  });
});

test('a Codex entry that cannot be changed in place goes through Codex, and comes back when that fails', async () => {
  const entries = ['mcp_servers.yardmaster = { command = "/gone/ym", args = ["mcp"], env = { A = "b" } }\n\n[tui]\n',
    '[mcp_servers.yardmaster]\nurl = "https://x.example"\n', '[mcp_servers.yardmaster]\ncommand = "/gone/ym"\nargs = ["mcp", """a"b]"""]\n'];
  for (const entry of entries) for (const fails of ['', 'add']) await inHome(['codex'], async (home) => {
    const file = join(home, '.codex', 'config.toml');
    mkdirSync(join(home, '.codex'));
    writeFileSync(file, entry);
    writeFileSync(join(home, 'codex-fails'), fails);
    const [r] = await connectAgents(['codex'], only);
    assert.equal(r!.ok, !fails, r!.detail);
    if (fails) {
      assert.match(r!.detail, /The earlier registration is back/);
      assert.equal(readFileSync(file, 'utf8'), entry);
    } else {
      assert.match(r!.detail, /other settings, they are in .*config\.toml\.yardmaster-backup/);
      assert.equal((await connectAgents(['codex'], only))[0]!.detail, 'Already connected');
    }
  });
});

test('reconnecting Cursor and OpenCode keeps what a person added', async () => {
  await inHome([], async (home) => {
    const [program, ...args] = wanted();
    const cursor = join(home, '.cursor', 'mcp.json'), opencode = join(home, '.config', 'opencode', 'opencode.json');
    const save = (file: string, value: unknown) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
    save(cursor, { mcpServers: { yardmaster: { command: '/gone/ym', args: ['mcp'], env: { A: 'b' } } } });
    save(opencode, { mcp: { yardmaster: { type: 'local', command: ['/gone/ym', 'mcp'], environment: { A: 'b' }, enabled: true } } });
    assert.ok((await connectAgents(['cursor', 'opencode'], only)).every((r) => r.ok));
    assert.deepEqual(JSON.parse(readFileSync(cursor, 'utf8')).mcpServers.yardmaster, { command: program, args, env: { A: 'b' } });
    assert.deepEqual(JSON.parse(readFileSync(opencode, 'utf8')).mcp.yardmaster, { type: 'local', command: wanted(), environment: { A: 'b' }, enabled: true });
    assert.ok((await connectAgents(['cursor', 'opencode'], only)).every((r) => r.detail === 'Already connected'));
    save(cursor, { mcpServers: { yardmaster: { type: 'http', url: 'https://x.example', headers: { A: 'b' } } } });
    await connectAgents(['cursor'], only);
    assert.deepEqual(JSON.parse(readFileSync(cursor, 'utf8')).mcpServers.yardmaster, { command: program, args }, 'another kind of server is replaced whole');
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
