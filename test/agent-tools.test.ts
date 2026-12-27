import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { buildMethods, localClient } from '../src/api.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { Hub } from '../src/hub.ts';
import { buildTools, INSTRUCTIONS } from '../src/mcp.ts';
import { machineId } from '../src/paths.ts';
import { sandbox } from './helpers.ts';
import { readFileSync } from 'node:fs';
import { runHook } from '../src/hook.ts';

async function local() {
  const box = sandbox();
  const coord = new Coordinator(openDb(':memory:'));
  const project = await coord.registerProject(box.repo);
  const client = localClient(buildMethods(coord, { machineId: machineId() }));
  const tools = buildTools({ client, cwd: box.repo, identity: 'tester', agentName: null });
  const call = (name: string, input: unknown) => { const t = tools.get(name)!; return t.run(t.schema.parse(input)); };
  return { ...box, coord, project, client, tools, call };
}

test('yard_wait returns when any task finishes and names only the unfinished ids', async () => {
  const f = await local();
  try {
    const [a, b, c] = f.coord.addTasks(f.project.id, [
      { title: 'First part', files: ['a/**'] }, { title: 'Second part', files: ['b/**'] }, { title: 'Third part', files: ['c/**'] }], 'test').created;
    const started = Date.now();
    setTimeout(() => f.coord.updateTask(a!.id, { status: 'done', summary: 'Built the first part' }), 300);
    const out = await f.call('yard_wait', { ids: [a!.id, b!.id, c!.id], timeoutSec: 20 });
    assert.ok(Date.now() - started < 10_000, 'one finished task is enough');
    assert.match(out, /\[Done\] Built the first part/);
    assert.match(out, new RegExp(`Still working: ${b!.id}, ${c!.id}\\. Call yard_wait again with only these ids`));
    assert.match(out, /not in the user's branch yet.*ym land/);
    f.coord.updateTask(b!.id, { status: 'needs_human', attention: 'Which database?' });
    const problem = await f.call('yard_wait', { ids: [b!.id, c!.id], timeoutSec: 20 });
    assert.match(problem, new RegExp(`Needs a look: ${b!.id}\\.`));
    assert.doesNotMatch(problem, /ym land/);
    f.coord.updateTask(b!.id, { status: 'ready', attention: 'Waiting for your approval' });
    const approve = await f.call('yard_wait', { ids: [b!.id, c!.id], timeoutSec: 20 });
    assert.match(approve, new RegExp(`Waiting for the user: ${b!.id}\\..*only if they agree`));
    assert.doesNotMatch(approve, /redirect or retry/);
    f.coord.updateTask(c!.id, { status: 'done' });
    assert.doesNotMatch(await f.call('yard_wait', { ids: [c!.id] }), /Still working/);
  } finally { f.coord.db.close(); }
});

test('a timed-out wait says which ids to wait on again, and other callers still wait for every task', async () => {
  const f = await local();
  try {
    const [a, b] = f.coord.addTasks(f.project.id, [{ title: 'First part', files: ['a/**'] }, { title: 'Second part', files: ['b/**'] }], 'test').created;
    assert.match(await f.call('yard_wait', { ids: [a!.id], timeoutSec: 1 }), new RegExp(`Still working: ${a!.id}\\.`));
    f.coord.updateTask(a!.id, { status: 'done' });
    const started = Date.now();
    await f.client['task.wait']({ ids: [a!.id, b!.id], timeoutSec: 1.2 });
    assert.ok(Date.now() - started >= 1000, 'without the option it returns only when all settled or time is up');
    assert.equal(f.tools.get('yard_wait')!.schema.parse({ ids: ['t-1'] }).timeoutSec, 50, 'below the 60 seconds Codex allows a tool call');
  } finally { f.coord.db.close(); }
});

test('yard_wait still tells what one hub knows when another does not answer', async () => {
  const f = await local();
  try {
    const answer = (id: string, status: string) => ({ 'task.wait': async () => [{ id, title: id, status, label: status, summary: null, attention: null, waiting: null }] });
    const asleep = { 'task.wait': async () => { throw new Error('Your hub is offline.'); } };
    const wait = (homes: Record<string, object>) => buildTools({ client: f.client, cwd: f.repo, identity: 'x', agentName: null,
      homes: new Map(Object.entries(homes).map(([id, client]) => [id, { client: client as typeof f.client, joined: null, identity: 'x' }])) }).get('yard_wait')!.run({ ids: Object.keys(homes), timeoutSec: 1 });
    const out = await wait({ 't-1': asleep, 't-2': answer('t-2', 'done') });
    assert.match(out, /t-2 \[done\]/);
    assert.match(out, /Not known now: t-1\. Your hub is offline\./);
    assert.doesNotMatch(out, /Still working/);
    await assert.rejects(wait({ 't-1': asleep }), /offline/);
    await assert.rejects(wait({ 't-1': asleep, 't-3': { ...asleep } }), /offline/);
  } finally { f.coord.db.close(); }
});

test('yard_wait knows a finished task on a hub that still runs the version before', async () => {
  const f = await local();
  try {
    // The 0.13.0 reply: the same fields, and nothing that says whether a task has settled.
    const reply = (id: string, status: string, label: string, attention: string | null = null) => ({ id, title: id, status, label, summary: null, attention, waiting: null });
    const older = { ...f.client, 'task.wait': async () => [reply('t-1', 'done', 'Done'), reply('t-2', 'needs_human', 'Needs you', 'Which one?'), reply('t-3', 'failed', 'Failed'),
      reply('t-4', 'ready', 'Ready to merge', 'Waiting for your approval'), reply('t-5', 'ready', 'Ready to merge'), reply('t-6', 'running', 'Working'), { id: 't-7', status: 'missing' }] } as unknown as typeof f.client;
    const out = await buildTools({ client: older, cwd: f.repo, identity: 'tester', agentName: null }).get('yard_wait')!.run({ ids: ['t-1'], timeoutSec: 1 });
    assert.match(out, /Still working: t-5, t-6\./);
    assert.match(out, /Needs a look: t-2, t-3\./);
    assert.match(out, /Waiting for the user: t-4\./);
  } finally { f.coord.db.close(); }
});

test('the guidance agents load covers the whole loop and stays small', async () => {
  const f = await local();
  try {
    // Measured sizes. Every connected session pays for these. They grew by 9, 1 and 3 percent for choosing a computer.
    assert.ok(INSTRUCTIONS.length <= 477, `instructions: ${INSTRUCTIONS.length}`);
    const definitions = [...f.tools].reduce((n, [, t]) => n + t.description.length, 0);
    assert.ok(definitions <= 2137, `tool descriptions: ${definitions}`);
    const skill = readFileSync(join(import.meta.dirname, '../skills/yardmaster/SKILL.md'), 'utf8');
    assert.ok(Buffer.byteLength(skill) <= 3723, `skill: ${Buffer.byteLength(skill)}`);
    const start = await runHook('session-start', JSON.stringify({ cwd: f.repo, session_id: 's' }), async () => f.client);
    const intro = (JSON.parse(start.stdout!).hookSpecificOutput.additionalContext as string).split('\n\n')[0]!;
    assert.ok(intro.length <= 245, `briefing: ${intro.length}`);
    for (const text of [INSTRUCTIONS, skill]) for (const word of [/yard_add_tasks/, /keep one part/i, /yard_wait/, /redirect/, /\bask\b/i, /ym land/, /yard_learn/]) assert.match(text, word);
    for (const text of [INSTRUCTIONS, skill, f.tools.get('yard_add_tasks')!.description]) assert.match(text, /["`]on["`]/);
    for (const word of [/tier/, /review/, /bestOf/, /ym call/, /If it fails again, ask the user/]) assert.match(skill, word);
    for (const word of [/yard_add_tasks/, /ym land/, /ym call/]) assert.match(intro, word);
    assert.doesNotMatch(`${INSTRUCTIONS}${skill}${intro}`, /\u2014/);
  } finally { f.coord.db.close(); }
});

test('ym call runs the same tools from the shell against the running hub', { timeout: 60_000 }, async () => {
  const box = sandbox();
  const hub = new Hub({ db: openDb(join(box.home, 'y.db')), token: 'tok', machineId: 'm-hub', port: 0, host: '127.0.0.1', includeMock: true, tickMs: 150, quiet: true });
  const url = await hub.start();
  try {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: box.home, YARDMASTER_HOME: box.home, YARDMASTER_HUB: url, YARDMASTER_TOKEN: 'tok', NO_COLOR: '1' };
    const ym = (args: string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), 'call', ...args], { cwd: box.repo, env: { ...env, ...opts.env } });
      let out = '', err = '';
      child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => resolve({ code, out, err }));
      child.stdin.end(opts.input ?? '');
    });
    const listed = await ym([]);
    assert.equal(listed.code, 0, listed.err);
    assert.match(listed.out, /yard_add_tasks \{ tasks: \[\{ \[key\], title, \[prompt\]/);
    assert.doesNotMatch(listed.out, /yard_take_task/);
    const added = await ym(['yard_add_tasks', '-'], { input: JSON.stringify({ tasks: [{ title: 'Write notes', prompt: '@mock write notes.md hello', files: ['notes.md'], agent: 'mock' }] }) });
    assert.equal(added.code, 0, added.err);
    const id = /\+ (t-[a-z0-9]+)/.exec(added.out)![1]!;
    const waited = await ym(['wait', JSON.stringify({ ids: [id], timeoutSec: 40 })]);
    assert.match(waited.out, /\[Done\]/, waited.err);

    const wrong = await ym(['yard_wait', '{"ids":"nope"}']);
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /ids/);
    assert.match((await ym(['yard_wait', 'ids'])).err, /not valid JSON/);
    assert.match((await ym(['yard_nothing'])).err, /No tool called yard_nothing/);
    for (const tool of ['yard_take_task', 'yard_finish_task']) {
      const r = await ym([tool, '{}']);
      assert.equal(r.code, 1);
      assert.match(r.err, /restart your agent/i);
    }
    // Reservations need a name that lasts between commands.
    const claim = JSON.stringify({ patterns: ['src/a.ts'] });
    assert.match((await ym(['yard_claim_files', claim])).err, /--session/);
    assert.match((await ym(['yard_claim_files', claim, '--session', 'aider-1'])).out, /Reserved/);
    assert.match((await ym(['yard_claim_files', claim], { env: { CLAUDE_CODE_SESSION_ID: 'c1' } })).out, /Not reserved/);
    assert.match((await ym(['yard_release_files', '--session', 'aider-1'])).out, /Released 1/);
    assert.match((await ym(['yard_claim_files', claim], { env: { CLAUDE_CODE_SESSION_ID: 'c1' } })).out, /Reserved/);
  } finally { await hub.stop(); }
});
