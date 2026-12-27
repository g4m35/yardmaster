import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildMethods, localClient } from '../src/api.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { Integrator } from '../src/integrator.ts';
import { recover } from '../src/janitor.ts';
import { Supervisor } from '../src/supervisor.ts';
import { runAttempt, Semaphore } from '../src/runner.ts';
import { nextUsageHold, usageLimit } from '../src/usage-limits.ts';
import { sandbox, sh } from './helpers.ts';

async function fixture(config: Record<string, unknown> = {}) {
  const box = sandbox({ review: { mode: 'never' }, worktree: { warmStart: 'off' }, ...config });
  const coord = new Coordinator(openDb(join(box.home, 'engine.sqlite')));
  const api = localClient(buildMethods(coord, { machineId: 'm' }));
  const verifySlots = new Semaphore(1);
  const project = await coord.registerProject(box.repo);
  const request = { machineId: 'm', agents: ['mock'], repos: { [project.id]: box.repo }, runningByAgent: {} };
  coord.heartbeatMachine('m', 'Test machine', { ...request, running: 0, maxParallel: 3, loadPerCpu: 0, freeMemMb: 0 }, true);
  const run = async (claim = coord.claimNext(request)) => {
    assert.ok(claim, 'expected a claim for the mock agent');
    return runAttempt({ api, task: claim.task, project, machineId: 'm', agent: claim.route.agent, model: claim.route.model,
      repoPath: box.repo, config: coord.configFor(project.id), startPoint: sh(box.repo, 'git', ['rev-parse', 'HEAD']), verifySlots });
  };
  return { ...box, coord, api, project, request, run, verifySlots };
}

test('a usage limit on a zero-tool resume parks that agent and keeps its session', async () => {
  const old = process.env.YARDMASTER_MOCK_RESUMABLE;
  process.env.YARDMASTER_MOCK_RESUMABLE = '1';
  const f = await fixture({
    agents: { mock: { resume: true }, claude: { enabled: true } },
    routing: { cheap: ['mock', 'claude'], standard: ['mock', 'claude'], strong: ['mock', 'claude'] },
  });
  try {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const task = f.coord.addTasks(f.project.id, [{ title: 'Resumed task', agent: 'mock', files: ['one.txt'],
      prompt: `@mock attempt 1 fail temporary network error\n@mock attempt 2 fail Usage limit reached. Resets at ${until}` }], 'test').created[0]!;
    assert.equal((await f.run()).status, 'queued');
    const session = f.coord.getTask(task.id)!.agent_session;
    assert.ok(session);
    assert.equal((await f.run()).status, 'queued');
    assert.equal(f.coord.latestRun(task.id)?.resumed, true);
    assert.equal(f.coord.getTask(task.id)!.agent_session, session, 'a quota response should keep the session');

    const other = f.coord.addTasks(f.project.id, [{ title: 'Other pinned task', files: ['two.txt'], agent: 'mock' }], 'test').created[0]!;
    assert.equal(f.coord.claimNext(f.request), null, 'the same machine must not start either pinned task');
    const board = await f.api['board.status']({});
    assert.deepEqual(board.machines[0]?.limited, [{ agent: 'mock', until: Date.parse(until) }]);
    assert.match(board.active.find(t => t.id === other.id)?.waiting ?? '', /has reached its usage limit. Yardmaster will try it again/);
    const flexible = f.coord.addTasks(f.project.id, [{ title: 'Flexible task', files: ['flexible.txt'] }], 'test').created[0]!;
    const fallback = f.coord.claimNext({ ...f.request, agents: ['mock', 'claude'] });
    assert.equal(fallback?.task.id, flexible.id);
    assert.equal(fallback.route.agent, 'claude');
    const claim = f.coord.claimNext({ ...f.request, machineId: 'another-machine' });
    assert.equal(claim?.task.id, task.id, 'the prior machine cannot hold onto a task it cannot run');
  } finally {
    if (old === undefined) delete process.env.YARDMASTER_MOCK_RESUMABLE;
    else process.env.YARDMASTER_MOCK_RESUMABLE = old;
    f.coord.db.close();
  }
});

test('reset times handle provider clocks, dated times, structured epochs and relative waits', () => {
  const now = Date.UTC(2026, 11, 24, 20);
  const nextHour = now + 3_600_000;
  assert.deepEqual(usageLimit("You've hit your session limit (session resets 1pm (America/Los_Angeles))", now), { reset: nextHour });
  assert.deepEqual(usageLimit("You've hit your usage limit. Try again at Dec 29th, 2026 3:13 PM.", now), { reset: new Date(2026, 11, 29, 15, 13).getTime() });
  assert.deepEqual(usageLimit(JSON.stringify({ type: 'usage_limit_reached', resets_at: nextHour / 1000 }), now), { reset: nextHour });
  assert.deepEqual(usageLimit('HTTP 429: Your quota will reset after 1h10m10s.', now), { reset: now + 4_210_000 });
  assert.equal(usageLimit('HTTP 429: Your quota will reset after 0s.', now), null);

  let hold = nextUsageHold(null, null, now);
  assert.deepEqual(nextUsageHold(hold, null, now + 1000), hold, 'concurrent reports do not move the reset');
  for (const minutes of [10, 20, 40, 60, 60]) {
    const next = nextUsageHold(hold, null, hold.until);
    assert.equal(next.until - hold.until, minutes * 60_000);
    hold = next;
  }
});

test('an unknown reset backs off by machine and stops retrying at the task attempt limit', async (t) => {
  const f = await fixture({ retry: { backoffSeconds: 0, maxAttempts: 3 } });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  try {
    const task = f.coord.addTasks(f.project.id, [{ title: 'Quota exhausted', agent: 'mock', files: ['quota.txt'],
      prompt: '@mock fail HTTP 429: quota exceeded' }], 'test').created[0]!;
    for (const minutes of [5, 10, 20]) {
      assert.equal((await f.run()).status, minutes === 20 ? 'needs_human' : 'queued');
      assert.deepEqual(f.coord.limitedAgents('m'), [{ agent: 'mock', until: now + minutes * 60_000 }]);
      assert.equal(f.coord.claimNext(f.request), null);
      now += minutes * 60_000;
    }
    assert.equal(f.coord.getTask(task.id)!.attempts, 3);
    assert.match(f.coord.getTask(task.id)!.attention ?? '', /gave no usable reset time/);
    assert.equal(f.coord.claimNext(f.request), null);
  } finally { f.coord.db.close(); }
});

for (const status of [429, 529]) test(`HTTP ${status} without quota wording retries briefly and leaves other claims open`, async () => {
  const f = await fixture();
  try {
    const task = f.coord.addTasks(f.project.id, [{ title: 'Temporarily busy', agent: 'mock', files: ['busy.txt'],
      prompt: `@mock fail HTTP ${status}: rate limit, try again at 4:00 PM` }], 'test').created[0]!;
    assert.equal((await f.run()).status, 'queued');
    assert.deepEqual(f.coord.limitedAgents('m'), []);
    assert.ok(f.coord.getTask(task.id)!.not_before! - Date.now() > 0);
    assert.ok(f.coord.getTask(task.id)!.not_before! - Date.now() <= 60_000);
    assert.equal(f.coord.getTask(task.id)!.attempts, 0, 'a busy provider is no failed attempt');
    const other = f.coord.addTasks(f.project.id, [{ title: 'Unrelated task', agent: 'mock', files: ['other.txt'] }], 'test').created[0]!;
    assert.equal(f.coord.claimNext(f.request)?.task.id, other.id);
  } finally { f.coord.db.close(); }
});

test('a provider that stays busy is tried for over an hour, each time later, and then needs the owner', async (t) => {
  const f = await fixture({ retry: { backoffSeconds: 0, maxAttempts: 1 } });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  try {
    const task = f.coord.addTasks(f.project.id, [{ title: 'Overloaded', agent: 'mock', files: ['busy.txt'],
      prompt: '@mock fail HTTP 529: overloaded' }], 'test').created[0]!;
    for (const minutes of [1, 2, 4, 8, 15, 15, 15, 15]) {
      assert.equal((await f.run()).status, 'queued');
      assert.equal(f.coord.getTask(task.id)!.not_before, now + minutes * 60_000);
      now += minutes * 60_000 + 1;
    }
    assert.equal((await f.run()).status, 'needs_human');
    assert.match(f.coord.getTask(task.id)!.attention ?? '', /too busy after more than an hour/);
    await f.api['task.control']({ id: task.id, action: 'retry' });
    assert.equal((await f.run()).status, 'queued', 'the owner’s retry starts the count again');
  } finally { f.coord.db.close(); }
});

test('a claim already in preparation cannot launch after its agent is parked', async () => {
  const f = await fixture();
  try {
    const limited = f.coord.addTasks(f.project.id, [{ title: 'Find the quota limit', agent: 'mock', files: ['quota.txt'],
      prompt: "@mock fail You've hit your limit · resets 4pm (America/Los_Angeles)" }], 'test').created[0]!;
    const preparing = f.coord.addTasks(f.project.id, [{ title: 'Preparing', agent: 'mock', files: ['prepared.txt'],
      prompt: '@mock write prepared.txt should not run' }], 'test').created[0]!;
    const reportingClaim = f.coord.claimNext(f.request);
    const preparingClaim = f.coord.claimNext(f.request);
    assert.equal(reportingClaim?.task.id, limited.id);
    assert.equal(preparingClaim?.task.id, preparing.id);
    assert.equal((await f.run(reportingClaim)).status, 'queued');
    assert.equal(f.coord.getTask(limited.id)!.attempts, 0, 'the agent gave a reset time');
    assert.equal((await f.run(preparingClaim)).status, 'queued');
    assert.equal(f.coord.getTask(preparing.id)!.attempts, 0);
    assert.equal(f.coord.latestRun(preparing.id)?.stop_reason, 'usage_hold');
    assert.equal(existsSync(join(f.coord.getTask(preparing.id)!.worktree!, 'prepared.txt')), false);
    const reopened = new Coordinator(openDb(join(f.home, 'engine.sqlite')));
    try { assert.deepEqual(reopened.limitedAgents('m'), f.coord.limitedAgents('m')); }
    finally { reopened.db.close(); }
  } finally { f.coord.db.close(); }
});

test('a successful Codex turn with a metadata warning keeps its work', async () => {
  const f = await fixture({ agents: { codex: { enabled: true } } });
  try {
    const command = join(f.root, 'fake-codex');
    writeFileSync(command, `#!${process.execPath}
const fs = require('node:fs');
process.stdin.resume();
process.stdin.once('end', () => {
  fs.writeFileSync('banner.txt', 'Banner');
  for (const event of [
    { type: 'error', message: 'Could not read optional metadata' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Added a banner that shows when the usage limit is reached.' } },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 10 } },
  ]) console.log(JSON.stringify(event));
});
`, { mode: 0o755 });
    writeFileSync(join(f.repo, 'yardmaster.json'), JSON.stringify({ verify: ['node check.mjs'], agents: { codex: { command } } }));
    sh(f.repo, 'git', ['add', 'yardmaster.json']);
    sh(f.repo, 'git', ['commit', '-qm', 'Use local Codex fixture']);
    const task = f.coord.addTasks(f.project.id, [{ title: 'Add the banner', agent: 'codex', files: ['banner.txt'] }], 'test').created[0]!;
    assert.equal((await f.run(f.coord.claimNext({ ...f.request, agents: ['codex'] }))).status, 'ready');
    assert.deepEqual(f.coord.limitedAgents('m'), []);
    assert.equal(f.coord.latestRun(task.id)?.status, 'succeeded');
  } finally { f.coord.db.close(); }
});

test('quota warnings are ignored and explicit holds stay between one minute and eight days', () => {
  const now = Date.UTC(2026, 11, 24, 20);
  assert.equal(usageLimit('Approaching usage limit · resets at 7pm\nCould not load metadata', now), null);
  const past = now - 3_600_000;
  const far = now + 30 * 86_400_000;
  assert.equal(nextUsageHold(null, past, now).until, now + 60_000);
  assert.equal(nextUsageHold(null, far, now).until, now + 8 * 86_400_000);
  assert.equal(nextUsageHold(null, now + 1000, now).until, now + 60_000);
});

test('repeated short quota resets stop refunding and need the owner', async (t) => {
  const f = await fixture();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  try {
    const task = f.coord.addTasks(f.project.id, [{ title: 'Repeated quota limit', files: ['quota.txt'], agent: 'mock',
      prompt: '@mock fail Quota exceeded. Please retry in 1s' }], 'test').created[0]!;
    for (let i = 0; i < 4; i++) {
      const result = await f.run();
      if (i === 3) assert.equal(result.status, 'needs_human');
      else assert.equal(result.status, 'queued');
      now += 60_001;
    }
    assert.match(f.coord.getTask(task.id)!.attention ?? '', /usage limit.*automatic retries/i);
  } finally { f.coord.db.close(); }
});

for (const action of ['retry', 'prioritize'] as const) test(`owner ${action} clears the active hold only where the task can run`, async () => {
  const f = await fixture();
  try {
    const task = f.coord.addTasks(f.project.id, [{ title: 'Run on this machine', files: ['quota.txt'], agent: 'mock', on: 'm',
      prompt: '@mock fail Quota exceeded. Please retry in 1h' }], 'test').created[0]!;
    assert.equal((await f.run()).status, 'queued');
    const hold = f.coord.getMeta('agent_usage:m');
    assert.ok(hold);
    f.coord.setMeta('agent_usage:other', hold);
    f.coord.heartbeatMachine('other', 'Other machine', { ...f.request, running: 0, maxParallel: 3, loadPerCpu: 0, freeMemMb: 0 });
    await f.api['task.control']({ id: task.id, action, by: 'session:fixture' });
    assert.equal(f.coord.getMeta('agent_usage:m'), hold, 'agent steering cannot lift the hold');
    await f.api['task.control']({ id: task.id, action });
    assert.deepEqual(f.coord.limitedAgents('m'), []);
    assert.equal(f.coord.getMeta('agent_usage:other'), hold);
    assert.equal((await f.run()).status, 'queued');
    assert.equal(f.coord.claimNext(f.request), null, 'a new quota response parks the agent again');
  } finally { f.coord.db.close(); }
});

for (const [failure, auth] of [
  ['Disk quota exceeded', false],
  ['EDQUOT: storage quota exceeded', false],
  ['GitHub API rate limit exceeded', false],
  ['npm error registry returned 429: quota exceeded', false],
  ['401 unauthorized. Check your quota and billing', true],
  ['Quota exceeded. Please retry in 1h. 401 unauthorized.', true],
] as const) test(`non-provider limit evidence: ${failure}`, async () => {
  const f = await fixture();
  try {
    const task = f.coord.addTasks(f.project.id, [{ title: 'Run fixture', files: ['quota.txt'], agent: 'mock',
      prompt: `@mock fail ${failure}` }], 'test').created[0]!;
    assert.equal((await f.run()).status, auth ? 'needs_human' : 'queued');
    assert.deepEqual(f.coord.limitedAgents('m'), []);
    assert.notEqual(f.coord.latestRun(task.id)?.stop_reason, 'overloaded');
    if (auth) assert.match(f.coord.getTask(task.id)!.attention ?? '', /not signed in/);
  } finally { f.coord.db.close(); }
});

test('Claude dated weekly reset keeps its day, year and time zone', () => {
  const now = Date.UTC(2026, 11, 27, 18);
  assert.deepEqual(usageLimit("You've hit your weekly limit · resets Dec 30 at 5pm (America/Los_Angeles)", now),
    { reset: Date.UTC(2026, 11, 31, 1) });
  assert.deepEqual(usageLimit("You've hit your weekly limit · resets Jan 2 at 5pm (America/Los_Angeles)", now),
    { reset: Date.UTC(2027, 0, 3, 1) });
});

test('Claude extra usage exhaustion is a provider quota response', () => {
  const now = Date.UTC(2026, 11, 27, 7);
  assert.deepEqual(usageLimit("You're out of extra usage · resets 4am (America/Chicago)", now),
    { reset: Date.UTC(2026, 11, 27, 10) });
});

async function setupFixture(script: string, trainSize = 1) {
  const f = await fixture({ verifyQuick: ['node -e "process.exit(0)"'], integration: { syncBase: false, trainSize },
    worktree: { warmStart: 'off', setup: ['node setup.mjs'] } });
  writeFileSync(join(f.repo, 'setup.mjs'), `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
if (process.cwd().endsWith('/_integration')) {
  ${script}
}
`);
  sh(f.repo, 'git', ['add', 'setup.mjs']);
  sh(f.repo, 'git', ['commit', '-qm', 'Install setup fixture']);
  const integrator = new Integrator(f.coord, f.verifySlots);
  const addReady = async (file: string, priority: number, lock?: string) => {
    const files = lock ? [file, lock] : [file];
    const task = f.coord.addTasks(f.project.id, [{ title: `Write ${file}`, files, priority, agent: 'mock',
      prompt: files.map(path => `@mock write ${path} accepted`).join('\n') }], 'test').created[0]!;
    const claim = f.coord.claimNext(f.request);
    assert.equal(claim?.task.id, task.id);
    assert.equal((await f.run(claim)).status, 'ready');
    return f.coord.getTask(task.id)!;
  };
  return { ...f, integrator, addReady, key: `deps:${f.project.id}`, path: integrator.integrationPath(f.project, f.coord.configFor(f.project.id)) };
}

test('setup retries immediately and caches the stamp only after success', async () => {
  const f = await setupFixture(`if (existsSync('package-lock.json')) {
    if (!existsSync('setup-retry.log')) process.exitCode = 1;
    appendFileSync('setup-retry.log', 'x');
  }`);
  try {
    writeFileSync(join(f.repo, '.gitignore'), 'setup-retry.log\n');
    sh(f.repo, 'git', ['add', '.gitignore']);
    sh(f.repo, 'git', ['commit', '-qm', 'Ignore the setup counter']);
    await f.integrator.head(f.project.id);
    const oldStamp = f.coord.getMeta(f.key);
    const task = await f.addReady('package-lock.json', 0);
    assert.equal(await f.integrator.step(f.project.id), true);
    assert.equal(f.coord.getTask(task.id)!.status, 'done');
    assert.notEqual(f.coord.getMeta(f.key), oldStamp);
    assert.match(f.coord.getMeta(f.key) ?? '', /node setup.mjs/);
    assert.equal(readFileSync(join(f.path, 'setup-retry.log'), 'utf8'), 'xx');
    assert.equal(f.coord.runsFor(task.id).length, 1);
  } finally { await f.integrator.stop(); f.coord.db.close(); }
});

for (const rewrites of [false, true]) test(`a repair merges while another task ${rewrites ? 'rewrites the lockfile' : 'fails setup'}`, async (t) => {
  const f = await setupFixture(`if (existsSync('package-lock.json')) {
    console.error('setup output for this change');
    ${rewrites ? "writeFileSync('package-lock.json', 'rewritten');" : 'process.exitCode = 1;'}
  } else if (!existsSync('repair.txt')) {
    console.error('base needs the repair');
    process.exitCode = 1;
  }`);
  try {
    const base = await f.integrator.head(f.project.id);
    assert.equal(f.coord.getMeta(f.key), null, 'failed setup on the fresh checkout has no stamp');
    assert.equal(f.coord.eventsSince(0, f.project.id, 100).filter(e => e.kind === 'integration.setup_failed').length, 1);
    assert.equal(new Supervisor(f.coord).check().some(w => w.kind === 'integration_hold'), false);
    const bad = await f.addReady('package-lock.json', 2);
    const good = await f.addReady('repair.txt', 1);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    assert.equal(await f.integrator.step(f.project.id), false);
    assert.equal(f.coord.getTask(bad.id)!.status, 'ready');
    assert.equal(f.coord.getTask(bad.id)!.head_sha, bad.head_sha);
    assert.equal(f.coord.getMeta(f.key), null, 'failed setup after merging has no stamp');
    assert.equal(sh(f.path, 'git', ['rev-parse', 'HEAD']), base);
    assert.equal(sh(f.path, 'git', ['status', '--porcelain']), '');
    assert.equal(await f.integrator.step(f.project.id), true);
    assert.equal(f.coord.getTask(good.id)!.status, 'done');

    now += 30_000;
    assert.equal(await f.integrator.step(f.project.id), false);
    assert.equal(f.coord.eventsSince(0, f.project.id, 100).filter(e => e.task_id === bad.id && e.kind === 'integration.setup_failed').length, 1);
    now += 31_000;
    await f.integrator.step(f.project.id);
    assert.equal(f.coord.getTask(bad.id)!.status, 'ready');
    now += 61_000;
    await f.integrator.step(f.project.id);
    const held = f.coord.getTask(bad.id)!;
    assert.equal(held.status, 'needs_human');
    assert.match(held.attention ?? '', /Setup failed three times when this change was merged\. That can also have a cause outside this change\. Its work is saved\..*setup output for this change/s);
    assert.equal(held.head_sha, bad.head_sha);
    assert.equal(sh(f.path, 'git', ['status', '--porcelain']), '');
    assert.equal(sh(f.path, 'git', ['show', 'HEAD:repair.txt']), 'accepted');
    assert.equal(f.coord.runsFor(bad.id).length, 1);
    assert.equal(f.coord.runsFor(good.id).length, 1);
  } finally { await f.integrator.stop(); f.coord.db.close(); }
});

test('setup failure splits a merge train without counting a single-task failure', async () => {
  const f = await setupFixture(`if (existsSync('one.txt') && existsSync('two.txt')) {
    console.error('the batch cannot install');
    process.exitCode = 1;
  }`, 2);
  try {
    await f.integrator.head(f.project.id);
    const one = await f.addReady('one.txt', 2, 'package-lock.json');
    const two = await f.addReady('two.txt', 1, 'yarn.lock');
    assert.equal(await f.integrator.step(f.project.id), false);
    assert.ok(f.coord.eventsSince(0, f.project.id, 100).some(e => e.kind === 'integration.train'));
    assert.equal(f.coord.getTask(one.id)!.status, 'ready');
    assert.equal(f.coord.getTask(two.id)!.status, 'ready');
    assert.equal(await f.integrator.step(f.project.id), true);
    assert.equal(f.coord.getTask(one.id)!.status, 'done', 'the train did not impose a sixty-second delay');
    assert.equal(f.coord.getTask(two.id)!.status, 'ready');
    assert.equal(f.coord.runsFor(one.id).length, 1);
  } finally { await f.integrator.stop(); f.coord.db.close(); }
});

test('setup that rewrites a tracked file in a new merge worktree does not pause merging', async () => {
  const f = await setupFixture(`if (!existsSync('repair.txt')) writeFileSync('README.md', 'rewritten by setup');`);
  try {
    const base = await f.integrator.head(f.project.id);
    assert.ok(base);
    assert.equal(sh(f.path, 'git', ['status', '--porcelain']), '');
    assert.equal(f.coord.getMeta(f.key), null, 'a setup that failed has no stamp');
    const repair = await f.addReady('repair.txt', 0);
    assert.equal(await f.integrator.step(f.project.id), true);
    assert.equal(f.coord.getTask(repair.id)!.status, 'done');
  } finally { await f.integrator.stop(); f.coord.db.close(); }
});

for (const after of ['restart', 'cancel'] as const) test(`a setup hold stays visible after a ${after} and ends once its worktree is in order`, async () => {
  const f = await setupFixture(`if (existsSync('package-lock.json')) { writeFileSync('left-behind.txt', 'by setup'); process.exitCode = 1; }`);
  try {
    const base = await f.integrator.head(f.project.id);
    const task = await f.addReady('package-lock.json', 0);
    assert.equal(await f.integrator.step(f.project.id), false);
    const held = () => new Supervisor(f.coord).check().some(w => w.kind === 'integration_hold');
    assert.ok(held());
    if (after === 'restart') await recover(f.coord, 'm', new Set(), { startup: true });
    else await f.api['task.control']({ id: task.id, action: 'cancel' });
    assert.ok(held());
    assert.equal(f.coord.getTask(task.id)!.attention, null, 'the task itself asks for nothing');
    assert.equal(await f.integrator.step(f.project.id), false);
    assert.ok(existsSync(join(f.path, 'left-behind.txt')));

    rmSync(join(f.path, 'left-behind.txt'));
    if (after === 'restart') f.coord.updateTask(task.id, { status: 'canceled' });
    await f.integrator.step(f.project.id);
    assert.equal(held(), false);
    assert.equal(f.coord.getMeta(`integrating:${f.project.id}`), null);
    assert.equal(sh(f.path, 'git', ['rev-parse', 'HEAD']), base);
  } finally { await f.integrator.stop(); f.coord.db.close(); }
});

test('setup edits on a switched branch stay visible for inspection', async () => {
  const f = await setupFixture(`if (existsSync('package-lock.json')) {
    execFileSync('git', ['switch', '-c', 'setup-switched']);
    writeFileSync('README.md', 'Preserve this edit');
    process.exitCode = 1;
  }`);
  try {
    const base = await f.integrator.head(f.project.id);
    const task = await f.addReady('package-lock.json', 0);
    assert.equal(await f.integrator.step(f.project.id), false);
    assert.equal(f.coord.getTask(task.id)!.status, 'merging');
    assert.equal(await f.integrator.head(f.project.id), base);
    assert.equal(sh(f.path, 'git', ['branch', '--show-current']), 'setup-switched');
    assert.equal(readFileSync(join(f.path, 'README.md'), 'utf8'), 'Preserve this edit');
    assert.match(new Supervisor(f.coord).check().find(w => w.kind === 'integration_hold')?.message ?? '', /Setup left files or commits of its own/);
    sh(f.path, 'git', ['commit', '-qam', 'Commit on the wrong branch']);
    await assert.rejects(f.integrator.adopt(f.project.id, sh(f.path, 'git', ['rev-parse', 'HEAD']), 'you', 'looked at the setup changes'), /on yardmaster\/integration/);
    sh(f.path, 'git', ['switch', '-q', 'yardmaster/integration']);
    await f.integrator.step(f.project.id);
    assert.equal(new Supervisor(f.coord).check().some(w => w.kind === 'integration_hold'), false);
    assert.equal(sh(f.path, 'git', ['rev-parse', 'HEAD']), base, 'the merge whose setup failed is undone');
  } finally { await f.integrator.stop(); f.coord.db.close(); }
});
