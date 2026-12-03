import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, sh, until } from './helpers.ts';
import { Hub } from '../src/hub.ts';
import { openDb } from '../src/db.ts';
import { boardSummary } from '../src/api.ts';
import { Supervisor } from '../src/supervisor.ts';

/** The data the dashboard needs to tell the truth: what is paused, what kind of decision each item is, and why work stopped. */

let hub: Hub | null = null;
after(async () => {
  await hub?.stop();
});

async function startHub(globalConfig: Record<string, unknown> = {}, opts: { autostart?: boolean } = {}) {
  await hub?.stop();
  const box = sandbox(globalConfig);
  writeFileSync(join(box.repo, '.gitignore'), 'node_modules/\n');
  sh(box.repo, 'git', ['add', '-A']);
  sh(box.repo, 'git', ['commit', '-qm', 'config']);
  hub = new Hub({ db: openDb(join(box.home, 'y.db')), token: 'tok', machineId: `m-hub-${Date.now()}`, port: 0, host: '127.0.0.1', includeMock: true, tickMs: 150, quiet: true });
  const project = await hub.coord.registerProject(box.repo);
  if (opts.autostart !== false) await hub.start();
  const h = hub;
  const add = (tasks: Parameters<Hub['coord']['addTasks']>[1]) => h.coord.addTasks(project.id, tasks, 'test').created;
  return { ...box, hub: h, coord: h.coord, project, add };
}

test('the all-projects view reports which projects are paused, by whom and since when', async () => {
  const s = await startHub({}, { autostart: false });
  const before = boardSummary(s.coord, null);
  assert.deepEqual(before.pausedProjects, []);
  const at = Date.now();
  s.coord.setPaused(s.project.id, true, 'you');
  const b = boardSummary(s.coord, null);
  // The old field keeps its meaning for other clients: only a pause of all projects shows there.
  assert.equal(b.paused.paused, false);
  assert.equal(b.pausedProjects.length, 1);
  assert.equal(b.pausedProjects[0]!.id, s.project.id);
  assert.equal(b.pausedProjects[0]!.name, s.project.name);
  assert.equal(b.pausedProjects[0]!.by, 'you');
  assert.ok(b.pausedProjects[0]!.since >= at);
  // The scoped view says when its pause began; so does a pause of every project.
  assert.ok(boardSummary(s.coord, s.project.id).paused.since! >= at);
  s.coord.setPaused(s.project.id, false, 'you');
  assert.deepEqual(boardSummary(s.coord, null).pausedProjects, []);
  assert.equal(boardSummary(s.coord, null).paused.since, null);
  s.coord.setPaused(null, true, 'dashboard');
  const all = boardSummary(s.coord, null).paused;
  assert.equal(all.scope, 'all');
  assert.equal(all.by, 'dashboard');
  assert.ok(all.since! >= at);
});

test('each item waiting on the owner says what kind of decision it is, and a question carries its text', async () => {
  const s = await startHub({}, { autostart: false });
  const [approval, question, stuck, failure, scope, other] = s.add(['Approve me', 'Ask me', 'Loop me', 'Break me', 'Stray me', 'Wait on me'].map((title) => ({ title, prompt: title, agent: 'mock' })));
  s.coord.updateTask(approval!.id, { status: 'ready', attention: 'Checks and review passed. Waiting for your approval to merge.' });
  s.coord.updateTask(question!.id, { status: 'needs_human', attention: 'The agent stopped to ask a question: "Should I also update the schema? Please confirm.". Answer it by adding details to the task and retrying.',
    last_error: 'The agent stopped to ask a question: "Should I also update the schema? Please confirm.". Answer it by adding details to the task and retrying.' });
  s.coord.updateTask(stuck!.id, { status: 'needs_human', error_fp: 'stuck:loop', attention: 'It failed the same way 2 times, so it was stopped to save budget. The agent repeated the same action 4 times in a row.' });
  s.coord.updateTask(failure!.id, { status: 'failed', error_fp: 'abc', last_error: 'The agent exited with an error: TypeError: x is undefined', attention: 'Gave up after 3 attempts. The agent exited with an error: TypeError: x is undefined' });
  s.coord.updateTask(scope!.id, { status: 'needs_human', last_error: 'Changed files outside its declared scope: docs/a.md. Only change src/**.', attention: 'Changed files outside its declared scope: docs/a.md. Only change src/**.' });
  s.coord.updateTask(other!.id, { status: 'needs_human', attention: 'Process exit was explicitly attested by the owner. Work is preserved; retry when ready.' });
  const items = new Map(boardSummary(s.coord, null).attention.map((a) => [a.id, a]));
  assert.equal(items.get(approval!.id)!.kind, 'approval');
  assert.equal(items.get(question!.id)!.kind, 'question');
  assert.equal(items.get(question!.id)!.question, 'Should I also update the schema? Please confirm.');
  assert.equal(items.get(stuck!.id)!.kind, 'stuck');
  assert.equal(items.get(failure!.id)!.kind, 'failure');
  assert.equal(items.get(scope!.id)!.kind, 'scope');
  assert.equal(items.get(other!.id)!.kind, 'other');
  for (const id of [approval, stuck, failure, scope, other].map((t) => t!.id)) assert.equal(items.get(id)!.question, null);
  // The reason stays where other clients read it.
  assert.match(items.get(failure!.id)!.why, /TypeError/);
});

test('a running agent whose last word is a question is reported as asking, with the question', async () => {
  const s = await startHub();
  const [t] = s.add([{ title: 'Ask while running', prompt: '@mock ask', agent: 'mock' }]);
  const row = await until(() => boardSummary(s.coord, null).active.find((a) => a.id === t!.id), (a) => !!a?.asking, 20_000, 'asking');
  assert.equal(row!.status, 'running');
  assert.equal(row!.asking, 'Should I also update the database schema? Please confirm before I continue.');
  s.coord.control(t!.id, 'cancel', 'test');
});

test('supervisor warnings carry a kind and a shared reason so the page can group them', async () => {
  const s = await startHub({}, { autostart: false });
  s.add(['First waiting task', 'Second waiting task'].map((title) => ({ title, prompt: title, agent: 'mock' })));
  const supervisor = new Supervisor(s.coord);
  const now = Date.now();
  supervisor.check(now);
  const warnings = supervisor.check(now + 4 * 60_000);
  const stalls = warnings.filter((w) => w.kind === 'queue_stall');
  assert.equal(stalls.length, 2);
  assert.equal(stalls[0]!.detail, stalls[1]!.detail);
  assert.match(stalls[0]!.detail!, /no machine is online/);
  const board = boardSummary(s.coord, null, supervisor);
  assert.deepEqual(board.warnings.map((w) => w.kind), ['queue_stall', 'queue_stall']);
  assert.equal(board.warnings[0]!.detail, stalls[0]!.detail);
  // The sentence other clients print is unchanged.
  assert.match(board.warnings[0]!.message, /is ready but hasn't started: no machine is online/);
});

test('an agent that exits with an error reports the error it gave, not an empty reason', async () => {
  const s = await startHub({ retry: { maxAttempts: 1, backoffSeconds: 0 } });
  const [t] = s.add([{ title: 'Connect to the database', prompt: '@mock fail cannot connect to the database', agent: 'mock' }]);
  const final = await until(() => s.coord.getTask(t!.id)!, (x) => ['failed', 'needs_human'].includes(x.status), 30_000, 'stopped');
  assert.match(final.last_error!, /The agent exited with an error: cannot connect to the database/);
  assert.match(final.attention!, /cannot connect to the database/);
});
