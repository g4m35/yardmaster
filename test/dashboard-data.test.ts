import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sandbox, sh, until } from './helpers.ts';
import { Hub } from '../src/hub.ts';
import { openDb } from '../src/db.ts';
import { boardSummary, buildMethods, localClient } from '../src/api.ts';
import { recordUsageDelta } from '../src/budgets.ts';
import { Supervisor } from '../src/supervisor.ts';
import { runAttempt, Semaphore, worktreePathFor } from '../src/runner.ts';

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

test('board costs follow the hub ledger day across projects and count runs once', async (t) => {
  const { coord, project } = await startHub({}, { autostart: false });
  const today = new Date(2026, 10, 7, 12).getTime();
  const yesterday = today - 86_400_000;
  t.mock.method(Date, 'now', () => today);
  const run = coord.db.prepare(`INSERT INTO runs (id,task_id,attempt,machine_id,agent,status,started_at)
    VALUES (?, 'fixture', 1, 'm', 'native', 'succeeded', ?)`);
  run.run('missing', today);
  run.run('old', yesterday);
  run.run('still-active', yesterday);
  run.run('finished-today', yesterday);
  run.run('needs-cleanup', yesterday);
  coord.db.prepare("UPDATE runs SET status = 'cleanup_failed', ended_at = ? WHERE id = 'needs-cleanup'").run(yesterday + 1);
  run.run('future', today + 1);
  coord.db.exec("UPDATE runs SET status = 'running' WHERE id = 'still-active'");
  coord.db.prepare("UPDATE runs SET ended_at = ? WHERE id = 'finished-today'").run(today);
  coord.db.prepare("UPDATE runs SET ended_at = ? WHERE id = 'old'").run(yesterday + 1);
  run.run('overnight', yesterday);
  run.run('corrected', today);
  const record = (runId: string, sequence: number, costUsd: number,
    provenance: Parameters<typeof recordUsageDelta>[1]['provenance'], at = today) =>
    recordUsageDelta(coord.db, { runId, sequence, costUsd, provenance, at, tokensIn: 0, tokensOut: 0,
      taskId: null, projectId: 'another' });
  record('still-active', 1, 4, 'actual', yesterday);
  record('overnight', 1, 7, 'estimated', yesterday);
  record('overnight', 2, 8, 'estimated');
  record('corrected', 1, 5, 'estimated');
  record('corrected', 2, 2, 'actual');
  record('mixed', 1, .5, 'mixed');
  record('local', 1, 0, 'local');
  record('unknown', 1, 0, 'unknown');
  coord.recordSpend({ projectId: project.id, agent: 'mock', model: null, costUsd: .25, tokensIn: 1, tokensOut: 1, role: 'plan', machineId: 'm' });
  const board = boardSummary(coord, project.id);
  assert.equal(board.spentToday, coord.spentToday());
  assert.equal(board.spentToday, 3.75);
  assert.deepEqual(board.usageToday, {
    reported: { runs: 1, usd: 2 }, estimated: { runs: 1, usd: 1 }, mixed: { runs: 1, usd: .5 },
    local: { runs: 1, usd: 0 }, unknown: { runs: 6, usd: .25 },
  });
  coord.db.exec("UPDATE runs SET status = 'stopped' WHERE id = 'needs-cleanup'");
  assert.deepEqual(boardSummary(coord, project.id).usageToday.unknown, { runs: 5, usd: .25 });
});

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

test('dashboard queue is paged with stable ties and immediate routing reasons', async () => {
  const s = await startHub({}, { autostart: false });
  const tasks = s.add(Array.from({ length: 23 }, (_, i) => ({ title: `Queued work ${i}`, prompt: `Implement fixture ${i}` })));
  // Deliberately tie all timestamps so a cursor must also bind to the ID.
  s.coord.db.prepare("UPDATE tasks SET created_at = 10 WHERE status = 'queued'").run();
  const client = localClient(buildMethods(s.coord, { machineId: 'm-hub' }));
  const first = await client['board.status']({ projectId: s.project.id, queueLimit: 20 });
  const next = await client['board.queue']({ projectId: s.project.id, after: first.queueAfter });
  assert.equal(first.queuedTotal, 23);
  assert.equal(first.active.length, 20);
  assert.equal(next.items.length, 3);
  assert.equal(next.next, null);
  assert.deepEqual([...first.active, ...next.items].map(t => t.id), tasks.map(t => t.id).sort());
  assert.match(first.active[0]!.waiting!, /No worker online/);
  // `ym status` reads the whole board, which must give the same reason.
  const whole = (await client['board.status']({ projectId: s.project.id })).active;
  assert.equal(whole.length, 23);
  assert.match(whole[0]!.waiting!, /No worker online/);
});

test('line feedback requeues only the artifact waiting for approval and fences stale approval', async () => {
  const s = await startHub({}, { autostart: false });
  const task = s.add([{ title: 'Review this change', prompt: 'Review this change', agent: 'mock' }])[0]!;
  const base = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  writeFileSync(join(s.repo, 'new.txt'), 'line one\nline two\n');
  sh(s.repo, 'git', ['add', 'new.txt']);
  sh(s.repo, 'git', ['commit', '-qm', 'Change']);
  const head = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  s.coord.updateTask(task.id, { status: 'ready', attention: 'Waiting for approval', base_sha: base, head_sha: head, needs_approval: true });
  const client = localClient(buildMethods(s.coord, { machineId: 'm-hub' }));
  const note = { id: task.id, commit: head, path: 'new.txt', line: 2, note: 'Change the second line.' };
  await assert.rejects(client['task.requestChanges']({ ...note, commit: base }), /latest change/);
  await assert.rejects(client['task.requestChanges']({ ...note, line: 3 }), /added line/);
  assert.equal(s.coord.getTask(task.id)!.status, 'ready');
  const revised = await client['task.requestChanges'](note);
  assert.equal(revised.status, 'queued');
  assert.equal(revised.head_sha, head);
  assert.equal(revised.feedback_sha, head);
  assert.equal(revised.needs_approval, true);
  assert.equal(revised.retry_note, `dashboard says: On new.txt:2 at ${head}: Change the second line.`);
  assert.throws(() => s.coord.control(task.id, 'approve', 'dashboard', undefined, { expectedCommit: head }), /change moved/);
  assert.throws(() => s.coord.control(task.id, 'approve', 'CLI'), /wait for the revised change/i);
  assert.equal(s.coord.getTask(task.id)!.approved, false);
  const claim = { machineId: 'm-worker', agents: ['mock'], repos: { [s.project.id]: s.repo } };
  assert.equal(await client['worker.claim'](claim), null);
  assert.throws(() => s.coord.claimForSession('session:fixture', s.project.id, task.id), /managed worker/);
  assert.equal((await client['worker.claim']({ ...claim, reviewFeedback: true }))?.task.feedback_sha, head);
});

test('a replacement commit requires fresh approval after verification requeues approved work', async () => {
  const s = await startHub({}, { autostart: false });
  const [task] = s.add([{ title: 'Approval binding', prompt: 'Approval binding', agent: 'mock' }]);
  const before = 'a'.repeat(40), after = 'b'.repeat(40);
  s.coord.updateTask(task!.id, { status: 'ready', head_sha: before, attention: 'Waiting for approval', needs_approval: true });
  const approved = s.coord.control(task!.id, 'approve', 'dashboard', undefined, { expectedCommit: before });
  assert.equal(approved.approved_sha, before);
  s.coord.updateTask(task!.id, { status: 'queued', pending_rebase: true });
  const claim = s.coord.claimNext({ machineId: 'm-worker', agents: ['mock'], repos: { [s.project.id]: s.repo }, runningByAgent: {} })!.task;
  const ready = s.coord.updateTaskIfOwner(task!.id, { generation: claim.generation, assignee: claim.assignee! }, { status: 'ready', head_sha: after });
  assert.equal(ready.approved, false);
  assert.equal(ready.approved_sha, null);
  assert.match(ready.attention!, /Waiting for your approval/);
});

test('first line feedback holds a worker whose branch has moved past the reviewed commit', async () => {
  const s = await startHub({}, { autostart: false });
  const [task] = s.add([{ title: 'Review checkout', prompt: '@mock write unexpected.txt unsafe', agent: 'mock' }]);
  const branch = `yardmaster/${task!.id}`;
  const base = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  writeFileSync(join(s.repo, 'example.txt'), 'Reviewed line\n');
  sh(s.repo, 'git', ['add', 'example.txt']);
  sh(s.repo, 'git', ['commit', '-qm', 'Reviewed work']);
  const reviewed = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  writeFileSync(join(s.repo, 'example.txt'), 'Later line\nReviewed line\n');
  sh(s.repo, 'git', ['commit', '-qam', 'Unreviewed work']);
  const moved = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  sh(s.repo, 'git', ['branch', branch, moved]);
  s.coord.updateTask(task!.id, { status: 'ready', branch, base_sha: base, head_sha: reviewed, attention: 'Waiting for approval' });
  await s.hub.client['task.requestChanges']({ id: task!.id, commit: reviewed, path: 'example.txt', line: 1, note: 'Revise the reviewed line.' });
  await s.hub.start();
  const held = await until(() => s.coord.getTask(task!.id)!, t => t.status === 'needs_human', 10_000, 'reviewed checkout hold');
  assert.match(held.attention!, /local branch is not at the reviewed version/);
  assert.equal(held.feedback_started, false);
  assert.equal(sh(s.repo, 'git', ['rev-parse', branch]), moved);
});

for (const kind of ['sibling branch', 'detached HEAD', 'branch switched before launch'] as const) test(`line feedback holds a ${kind} at the reviewed commit`, async () => {
  const s = await startHub({}, { autostart: false });
  const [task] = s.add([{ title: 'Review isolated checkout', prompt: '@mock write unexpected.txt unsafe', agent: 'mock' }]);
  const base = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  writeFileSync(join(s.repo, 'isolated.txt'), 'Review this line\n');
  sh(s.repo, 'git', ['add', 'isolated.txt']);
  sh(s.repo, 'git', ['commit', '-qm', 'Reviewed work']);
  const reviewed = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  const branch = `yardmaster/${task!.id}`;
  sh(s.repo, 'git', ['branch', branch, reviewed]);
  const config = s.coord.configFor(s.project.id);
  const worktree = worktreePathFor(config, s.project, task!.id);
  mkdirSync(dirname(worktree), { recursive: true });
  if (kind === 'branch switched before launch') {
    sh(s.repo, 'git', ['branch', 'sibling', reviewed]);
    sh(s.repo, 'git', ['worktree', 'add', worktree, branch]);
  } else {
    sh(s.repo, 'git', ['worktree', 'add', ...(kind === 'sibling branch' ? ['-b', 'sibling'] : ['--detach']), worktree, reviewed]);
  }
  s.coord.updateTask(task!.id, { status: 'ready', branch, worktree, base_sha: base, head_sha: reviewed, attention: 'Waiting for approval' });
  await s.hub.client['task.requestChanges']({ id: task!.id, commit: reviewed, path: 'isolated.txt', line: 1, note: 'Revise this line.' });
  if (kind === 'branch switched before launch') {
    const machineId = 'm-fixture';
    const claim = s.coord.claimNext({ machineId, agents: ['mock'], repos: { [s.project.id]: s.repo }, runningByAgent: {}, reviewFeedback: true })!;
    let reserved = false;
    const outcome = await runAttempt({ api: s.hub.client, task: claim.task, project: s.project, machineId, repoPath: s.repo,
      agent: 'mock', model: null, config, startPoint: base, verifySlots: new Semaphore(1), reserveAgent: async () => {
        reserved = true;
        sh(worktree, 'git', ['switch', 'sibling']);
        return () => undefined;
      } });
    assert.equal(reserved, true);
    assert.equal(outcome.status, 'needs_human');
  } else await s.hub.start();
  const held = await until(() => s.coord.getTask(task!.id)!, t => t.status === 'needs_human', 10_000, 'wrong worktree hold');
  assert.match(held.attention!, /needs the task branch/);
  assert.equal(held.feedback_started, false);
  assert.equal(existsSync(join(worktree, 'unexpected.txt')), false);
  assert.equal(sh(s.repo, 'git', ['rev-parse', branch]), reviewed);
  assert.equal(sh(worktree, 'git', ['rev-parse', '--abbrev-ref', 'HEAD']), kind === 'detached HEAD' ? 'HEAD' : 'sibling');
  if (kind !== 'detached HEAD') assert.equal(sh(s.repo, 'git', ['rev-parse', 'sibling']), reviewed);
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

test('a question at the end of a long message is reported as asking at once, with the question, while the activity line keeps its meaning', async () => {
  const s = await startHub();
  // The mock agent says "unknown directive <word>" for a word it does not know: one message over 240 characters
  // whose question comes last, like an explanation followed by "Should I go ahead?".
  const word = 'Explained-the-whole-change-in-detail-' + 'and-then-some-more-detail-'.repeat(9) + 'shall-I-go-ahead?';
  const [t] = s.add([{ title: 'Ask after explaining', prompt: `@mock ${word}\n@mock sleep 600000`, agent: 'mock' }]);
  const row = await until(() => boardSummary(s.coord, null).active.find((a) => a.id === t!.id), (a) => !!a?.asking, 20_000, 'asking');
  assert.equal(row!.status, 'running');
  assert.match(row!.asking!, /shall-I-go-ahead\?$/);
  assert.ok(row!.asking!.length <= 301, 'a bounded tail of the message');
  // Other readers still get the start of the message, as before.
  assert.equal(row!.lastActivity, `says ${`unknown directive ${word}`.slice(0, 239)}…`);
  s.coord.control(t!.id, 'cancel', 'test');
});

test('a running agent that keeps working after a long message is not reported as asking', async () => {
  const s = await startHub();
  const word = 'Asked-you-to-approve-the-plan-earlier-' + 'kept-working-on-the-change-'.repeat(14) + 'done.';
  const [t] = s.add([{ title: 'Talk then work', prompt: `@mock ${word}\n@mock sleep 600000`, agent: 'mock' }]);
  await until(() => s.coord.latestRun(t!.id), (r) => !!r?.last_activity?.startsWith('says unknown directive'), 20_000, 'spoke');
  // The start of the message reads like a question ("approve"); its end does not, so the agent is not waiting on the owner.
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(boardSummary(s.coord, null).active.find((a) => a.id === t!.id)!.asking, null);
  s.coord.control(t!.id, 'cancel', 'test');
});

test('a run that ends any way, through its worker or the coordinator, stops asking, and an ended run never starts asking again', async () => {
  const s = await startHub({}, { autostart: false });
  const [t] = s.add([{ title: 'Ask, then end', prompt: 'Ask, then end', agent: 'mock' }]);
  const machineId = 'm-asking';
  const claim = s.coord.claimNext({ machineId, agents: ['mock'], repos: { [s.project.id]: s.repo }, runningByAgent: {} })!;
  const run = s.coord.startRun(claim.task, machineId, 'mock', null, '');
  const owner = { generation: claim.task.generation, assignee: claim.task.assignee! };
  const asking = () => boardSummary(s.coord, null).active.find((a) => a.id === t!.id)?.asking ?? null;
  await s.hub.client['run.update']({ runId: run.id, owner, patch: { last_activity: 'says Should I also update the schema?' }, asking: 'Should I also update the schema?' });
  assert.equal(asking(), 'Should I also update the schema?');
  // The worker's exit is acknowledged by the coordinator, which ends the run itself. The task is still running.
  s.coord.confirmRunExit(run.id, t!.id, owner);
  assert.equal(s.coord.getTask(t!.id)!.status, 'running');
  assert.ok(s.coord.getRun(run.id)!.ended_at);
  assert.equal(asking(), null);
  // A late report from the ended run's worker does not bring the question back, and neither does an old worker's activity line.
  await s.hub.client['run.update']({ runId: run.id, owner, patch: { last_activity: 'says Should I also update the schema?' }, asking: 'Should I also update the schema?' });
  assert.equal(asking(), null);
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
  // The sentence other clients print uses plain waiting wording.
  assert.match(board.warnings[0]!.message, /is waiting to start: no machine is online/);
});

test('attention matchers handle both current and older hub sentences', async () => {
  const s = await startHub({}, { autostart: false });
  const [qNew, qOld, tNew, tOld, sNew, sOld, scNew, scOld] = s.add(
    ['Q new', 'Q old', 'T new', 'T old', 'S new', 'S old', 'Sc new', 'Sc old'].map((title) => ({ title, prompt: title, agent: 'mock' })),
  );
  s.coord.updateTask(qNew!.id, { status: 'needs_human', attention: 'The agent stopped to ask a question: "Keep going?". Answer it by adding details and trying again, in the dashboard or with ym retry <id> --note "your answer".' });
  s.coord.updateTask(qOld!.id, { status: 'needs_human', attention: 'The agent stopped to ask a question: "Keep going?". Answer it by adding details to the task and retrying.' });
  s.coord.updateTask(tNew!.id, { status: 'needs_human', attention: 'The coding agent reached the 1.5-minute time limit and stopped. Its copy of your code was not deleted. Check its activity, then try again or split the task.' });
  s.coord.updateTask(tOld!.id, { status: 'needs_human', attention: 'The agent ran longer than the 15-minute limit.' });
  s.coord.updateTask(sNew!.id, { status: 'needs_human', attention: 'The coding agent stopped responding for 10 minutes, so this attempt was stopped.' });
  s.coord.updateTask(sOld!.id, { status: 'needs_human', attention: 'The agent has been silent for 10 minutes.' });
  s.coord.updateTask(scNew!.id, { status: 'needs_human', last_error: 'Changed files outside its allowed list: docs/a.md. Only change src/**.', attention: 'Changed files outside its allowed list: docs/a.md. Only change src/**.' });
  s.coord.updateTask(scOld!.id, { status: 'needs_human', last_error: 'Changed files outside its declared scope: docs/a.md. Only change src/**.', attention: 'Changed files outside its declared scope: docs/a.md. Only change src/**.' });
  const items = new Map(boardSummary(s.coord, null).attention.map((a) => [a.id, a]));
  for (const id of [qNew!.id, qOld!.id]) {
    assert.equal(items.get(id)!.kind, 'question');
    assert.equal(items.get(id)!.question, 'Keep going?');
  }
  for (const id of [tNew!.id, tOld!.id, sNew!.id, sOld!.id]) assert.equal(items.get(id)!.kind, 'stuck');
  for (const id of [scNew!.id, scOld!.id]) assert.equal(items.get(id)!.kind, 'scope');
});

test('an agent that exits with an error reports the error it gave, not an empty reason', async () => {
  const s = await startHub({ retry: { maxAttempts: 1, backoffSeconds: 0 } });
  const [t] = s.add([{ title: 'Connect to the database', prompt: '@mock fail cannot connect to the database', agent: 'mock' }]);
  const final = await until(() => s.coord.getTask(t!.id)!, (x) => ['failed', 'needs_human'].includes(x.status), 30_000, 'stopped');
  assert.match(final.last_error!, /The agent exited with an error: cannot connect to the database/);
  assert.match(final.attention!, /cannot connect to the database/);
});

test('a change is asked for in plain words, without naming a line of code', async () => {
  const s = await startHub({}, { autostart: false });
  const task = s.add([{ title: 'Review this change', agent: 'mock' }])[0]!, head = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  s.coord.updateTask(task.id, { status: 'ready', attention: 'Waiting for approval', base_sha: head, head_sha: head, needs_approval: true });
  const client = localClient(buildMethods(s.coord, { machineId: 'm-hub' }));
  await assert.rejects(client['task.requestChanges']({ id: task.id, commit: head, path: 'README.md', note: 'Half a place.' }), /Name the file and the line, or neither/);
  const revised = await client['task.requestChanges']({ id: task.id, commit: head, note: 'Show it only below 3.' });
  assert.deepEqual([revised.status, revised.feedback_sha, revised.needs_approval], ['queued', head, true]);
  assert.equal(revised.retry_note, `dashboard says: On the finished change at ${head}: Show it only below 3.`);
});

test('the board says what was checked on finished work, how long it waits and what it holds up', async () => {
  const s = await startHub({}, { autostart: false });
  const [first] = s.add([{ title: 'First', agent: 'mock' }]);
  s.add([{ title: 'Second', agent: 'mock', after: [first!.id] }]);
  const head = 'a'.repeat(40), client = localClient(buildMethods(s.coord, { machineId: 'm-hub' }));
  s.coord.updateTask(first!.id, { status: 'ready', attention: 'Waiting for approval', head_sha: head, summary: 'Stock shows on every page.' });
  const item = async () => (await client['board.status']({ projectId: null })).attention[0]!;
  const seen = await item();
  assert.deepEqual([seen.proof, seen.blocks, seen.summary], [{ checks: true, review: false }, 1, 'Stock shows on every page.']);
  assert.ok(seen.since! <= Date.now());
  const review = (id: string, sha: string) => s.coord.db.prepare("INSERT INTO runs (id, task_id, attempt, machine_id, agent, status, started_at, role, generation, verdict, verdict_sha) VALUES (?, ?, 1, 'm-hub', 'mock', 'succeeded', ?, 'review', 1, ?, ?)").run(id, first!.id, Date.now(), JSON.stringify({ verdict: 'approve' }), sha);
  review('r-old', 'b'.repeat(40));
  assert.equal((await item()).proof!.review, false, 'a review of an earlier version proves nothing about this one');
  review('r-now', head);
  assert.equal((await item()).proof!.review, true);
  s.coord.updateTask(first!.id, { status: 'failed' });
  assert.equal((await item()).proof, null);
});
