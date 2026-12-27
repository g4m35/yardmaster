import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildMethods, localClient } from '../src/api.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { Integrator } from '../src/integrator.ts';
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
    const other = f.coord.addTasks(f.project.id, [{ title: 'Unrelated task', agent: 'mock', files: ['other.txt'] }], 'test').created[0]!;
    assert.equal(f.coord.claimNext(f.request)?.task.id, other.id);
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

for (const recoverImmediately of [false, true]) test(`integration setup retries ${recoverImmediately ? 'within the pass' : 'and holds work for a later pass'}`, async (t) => {
  const f = await fixture({
    verifyQuick: ['node -e "process.exit(0)"'],
    integration: { syncBase: false, trainSize: 1 },
    worktree: { warmStart: 'off', setup: ['node setup.mjs'] },
  });
  const integrator = new Integrator(f.coord, f.verifySlots);
  try {
    const log = join(f.root, 'setup-attempts');
    const recovered = join(f.root, 'recovered');
    const checks = join(f.root, 'integration-checks');
    writeFileSync(join(f.repo, 'setup.mjs'), `import {appendFileSync, existsSync, writeFileSync} from 'node:fs';
if (process.cwd().endsWith('/_integration') && existsSync('package-lock.json')) {
  const previous = existsSync(${JSON.stringify(log)});
  appendFileSync(${JSON.stringify(log)}, 'attempt\\n');
  if (!existsSync(${JSON.stringify(recovered)}) && !(${recoverImmediately} && previous)) {
    console.error('mirror temporarily unavailable');
    process.exit(1);
  }
  writeFileSync('.installed', 'ok');
}
`);
    writeFileSync(join(f.repo, '.gitignore'), '.installed\n');
    writeFileSync(join(f.repo, 'check.mjs'), `import {existsSync, appendFileSync} from 'node:fs';
if (process.cwd().endsWith('/_integration')) {
  appendFileSync(${JSON.stringify(checks)}, 'check\\n');
  if (!existsSync('.installed')) process.exit(1);
}
`);
    sh(f.repo, 'git', ['add', '-A']);
    sh(f.repo, 'git', ['commit', '-qm', 'Set up integration-only dependency fixture']);
    const base = await integrator.head(f.project.id);
    const key = `deps:${f.project.id}`;
    const baseHash = f.coord.getMeta(key);
    const task = f.coord.addTasks(f.project.id, [{ title: 'Change the lockfile', agent: 'mock',
      prompt: '@mock write package-lock.json {}', files: ['package-lock.json'] }], 'test').created[0]!;
    assert.equal((await f.run()).status, 'ready');
    const artifact = f.coord.getTask(task.id)!.head_sha;
    const tasks = [task.id];

    const progressed = await integrator.step(f.project.id);
    if (!recoverImmediately) {
      for (const id of tasks) assert.equal(f.coord.getTask(id)!.status, 'ready', 'setup failures must keep finished work ready');
      assert.equal(progressed, false);
      assert.match(f.coord.eventsSince(0, f.project.id, 100).find(e => e.kind === 'integration.setup_failed')?.message ?? '', /Setup.*mirror temporarily unavailable/s);
      assert.equal(f.coord.getTask(task.id)!.head_sha, artifact);
      assert.equal(f.coord.getMeta(key), baseHash, 'only the successful setup on the unchanged base may be cached');
      assert.equal(await integrator.head(f.project.id), base);
      assert.equal(existsSync(checks), false, 'combined checks must wait for setup');
      assert.equal(readFileSync(log, 'utf8'), 'attempt\nattempt\n');
      writeFileSync(recovered, '');
      assert.equal(await integrator.step(f.project.id), false, 'a busy hub must not spin on setup');
      const afterWait = Date.now() + 31_000;
      t.mock.method(Date, 'now', () => afterWait);
      assert.equal(await integrator.step(f.project.id), true);
    }
    for (const id of tasks) {
      assert.equal(f.coord.getTask(id)!.status, 'done');
      assert.equal(f.coord.getTask(id)!.attention, null);
      assert.equal(f.coord.runsFor(id).length, 1);
    }
    assert.notEqual(f.coord.getMeta(key), baseHash);
    assert.equal(readFileSync(log, 'utf8'), 'attempt\n'.repeat(recoverImmediately ? 2 : 3));
    assert.equal(readFileSync(checks, 'utf8'), 'check\n');
  } finally { await integrator.stop(); f.coord.db.close(); }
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

for (const baseBroken of [false, true]) test(`setup failure ${baseBroken ? 'on the base holds the project visibly' : 'in one artifact lets the good task merge'}`, async (t) => {
  const f = await fixture({ verifyQuick: ['node -e "process.exit(0)"'], integration: { syncBase: false, trainSize: 2 },
    worktree: { warmStart: 'off', setup: ['node setup.mjs'] } });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const integrator = new Integrator(f.coord, f.verifySlots);
  const supervisor = new Supervisor(f.coord);
  try {
    const failBase = join(f.root, 'fail-base');
    writeFileSync(join(f.repo, 'setup.mjs'), `import { existsSync } from 'node:fs';
if (process.cwd().endsWith('/_integration') && (existsSync(${JSON.stringify(failBase)}) || existsSync('package-lock.json'))) {
  console.error('dependency fixture unavailable');
  process.exit(1);
}
`);
    sh(f.repo, 'git', ['add', 'setup.mjs']);
    sh(f.repo, 'git', ['commit', '-qm', 'Add setup fixture']);
    assert.ok(await integrator.head(f.project.id));
    const bad = f.coord.addTasks(f.project.id, [{ title: 'Change the dependency lock', files: ['package-lock.json'], agent: 'mock',
      prompt: '@mock write package-lock.json bad' }], 'test').created[0]!;
    const good = f.coord.addTasks(f.project.id, [{ title: 'Save unrelated work', files: ['good.txt'], agent: 'mock',
      prompt: '@mock write good.txt accepted' }], 'test').created[0]!;
    for (const task of [bad, good]) {
      const claim = f.coord.claimNext(f.request);
      assert.equal(claim?.task.id, task.id);
      assert.equal((await f.run(claim)).status, 'ready');
    }
    if (baseBroken) writeFileSync(failBase, '');
    const passes = baseBroken ? 1 : 5;
    for (let i = 0; i < passes; i++) {
      await integrator.step(f.project.id);
      now += 31_000;
    }
    if (baseBroken) {
      assert.equal(f.coord.getTask(bad.id)!.status, 'ready');
      assert.equal(f.coord.getTask(good.id)!.status, 'ready');
      assert.match(supervisor.check().find(w => w.kind === 'integration_hold')?.message ?? '', /dependency fixture unavailable/);
      rmSync(failBase);
      await integrator.step(f.project.id);
      assert.equal(supervisor.check().some(w => w.kind === 'integration_hold'), false, 'the warning clears when setup on the base recovers');
    } else {
      assert.equal(f.coord.getTask(good.id)!.status, 'done');
      assert.equal(f.coord.getTask(bad.id)!.status, 'needs_human');
      assert.match(f.coord.getTask(bad.id)!.attention ?? '', /dependency fixture unavailable/);
      assert.ok(f.coord.getTask(bad.id)!.head_sha);
    }
    for (const task of [bad, good]) assert.equal(f.coord.runsFor(task.id).length, 1);
  } finally { await integrator.stop(); f.coord.db.close(); }
});

test('a setup command that commits on the merge base cannot move the starting point', async () => {
  const f = await fixture({ integration: { syncBase: false }, worktree: { warmStart: 'off', setup: ['node setup.mjs'] } });
  const integrator = new Integrator(f.coord, f.verifySlots);
  try {
    writeFileSync(join(f.repo, 'setup.mjs'), `import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
if (!existsSync('setup-commit.txt')) {
  writeFileSync('setup-commit.txt', 'Keep for inspection');
  execFileSync('git', ['add', 'setup-commit.txt']);
  execFileSync('git', ['commit', '-qm', 'Commit created by setup']);
}
console.error('setup failed after committing');
process.exitCode = 1;
`);
    sh(f.repo, 'git', ['add', 'setup.mjs']);
    sh(f.repo, 'git', ['commit', '-qm', 'Fixture whose setup commits']);
    const base = sh(f.repo, 'git', ['rev-parse', 'HEAD']);
    assert.equal(await integrator.head(f.project.id), base);
    assert.equal(await integrator.head(f.project.id), base, 'new tasks still start from the last known base');
    assert.equal(sh(f.repo, 'git', ['show', 'yardmaster/integration:setup-commit.txt']), 'Keep for inspection');
    const supervisor = new Supervisor(f.coord);
    assert.match(supervisor.check().find(w => w.kind === 'integration_hold')?.message ?? '', /Inspect.*setup failed after committing/s);
    const inspected = sh(f.repo, 'git', ['rev-parse', 'yardmaster/integration']);
    await integrator.adopt(f.project.id, inspected, 'you', 'Inspected the setup fixture commit');
    assert.equal(supervisor.check().some(w => w.kind === 'integration_hold'), false);
  } finally { await integrator.stop(); f.coord.db.close(); }
});

test('a ready repair can pass setup and checks while the merge base is held', async (t) => {
  const f = await fixture({ integration: { syncBase: false, trainSize: 3 }, worktree: { warmStart: 'off', setup: ['node setup.mjs'] } });
  const integrator = new Integrator(f.coord, f.verifySlots);
  try {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const calls = join(f.root, 'setup-calls');
    writeFileSync(join(f.repo, 'setup.mjs'), `import { appendFileSync, existsSync } from 'node:fs';
if (process.cwd().endsWith('/_integration')) {
  appendFileSync(${JSON.stringify(calls)}, ['other.txt', 'bad-repair.txt', 'repair.txt'].find(file => existsSync(file)) + '\\n');
  if (!existsSync('repair.txt') && !existsSync('bad-repair.txt')) process.exitCode = 1;
}
`);
    writeFileSync(join(f.repo, 'check.mjs'), `import { existsSync } from 'node:fs';
if (process.cwd().endsWith('/_integration') && existsSync('bad-repair.txt')) process.exitCode = 1;
`);
    sh(f.repo, 'git', ['add', '-A']);
    sh(f.repo, 'git', ['commit', '-qm', 'Fixture with broken base setup']);
    assert.ok(await integrator.head(f.project.id));
    const tasks = [];
    for (const [priority, file] of [[3, 'other.txt'], [2, 'bad-repair.txt'], [1, 'repair.txt']] as const) {
      tasks.push(f.coord.addTasks(f.project.id, [{ title: `Write ${file}`, priority, files: [file], agent: 'mock',
        prompt: `@mock write ${file} fixture` }], 'test').created[0]!);
      assert.equal((await f.run()).status, 'ready');
    }

    await integrator.step(f.project.id);
    await integrator.step(f.project.id);
    assert.equal(f.coord.getTask(tasks[0]!.id)!.status, 'ready');
    assert.equal(f.coord.getTask(tasks[1]!.id)!.status, 'ready', 'a failed check during a repair probe does not consume another agent run');
    assert.ok(f.coord.getMeta(`integration_setup_hold:${f.project.id}`));
    now += 31_000;
    await integrator.step(f.project.id);
    assert.equal(f.coord.getTask(tasks[2]!.id)!.status, 'done', 'the repair can unblock the project');
    assert.equal(f.coord.getMeta(`integration_setup_hold:${f.project.id}`), null);
    assert.equal(readFileSync(calls, 'utf8'), 'undefined\nundefined\nother.txt\nother.txt\nbad-repair.txt\nundefined\nundefined\nrepair.txt\n');
    assert.equal(f.coord.runsFor(tasks[1]!.id).length, 1);
  } finally { await integrator.stop(); f.coord.db.close(); }
});

for (const baseRewrite of [false, true]) test(`setup tracked rewrite ${baseRewrite ? 'on the base produces a project warning' : 'on a merged task is reset and counted'}`, async () => {
  const f = await fixture({ verifyQuick: ['node -e "process.exit(0)"'], integration: { syncBase: false },
    worktree: { warmStart: 'off', setup: ['node setup.mjs'] } });
  const integrator = new Integrator(f.coord, f.verifySlots);
  try {
    writeFileSync(join(f.repo, 'setup.mjs'), `import { existsSync, writeFileSync } from 'node:fs';
if (process.cwd().endsWith('/_integration') && (${baseRewrite} || existsSync('package-lock.json'))) {
  writeFileSync('README.md', 'Generated by setup');
  console.error('setup altered the checkout');
  process.exitCode = 1;
}
`);
    sh(f.repo, 'git', ['add', 'setup.mjs']);
    sh(f.repo, 'git', ['commit', '-qm', 'Fixture with setup edits']);
    const head = await integrator.head(f.project.id);
    const path = integrator.integrationPath(f.project, f.coord.configFor(f.project.id));
    if (baseRewrite) {
      assert.match(new Supervisor(f.coord).check().find(w => w.kind === 'integration_hold')?.message ?? '', /changed tracked files/s);
    } else {
      const task = f.coord.addTasks(f.project.id, [{ title: 'Change the lockfile', files: ['package-lock.json'], agent: 'mock',
        prompt: '@mock write package-lock.json changed' }], 'test').created[0]!;
      assert.equal((await f.run()).status, 'ready');
      await integrator.step(f.project.id);
      assert.equal(f.coord.getTask(task.id)!.status, 'ready');
      assert.match(f.coord.eventsSince(0, f.project.id, 100).find(e => e.task_id === task.id && e.kind === 'integration.setup_failed')?.message ?? '', /changed tracked files.*setup altered the checkout/s);
      assert.equal(f.coord.runsFor(task.id).length, 1);
    }
    assert.equal(sh(path, 'git', ['rev-parse', 'HEAD']), head);
    assert.equal(sh(path, 'git', ['status', '--porcelain']), '');
    assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), readFileSync(join(f.repo, 'README.md'), 'utf8'));
  } finally { await integrator.stop(); f.coord.db.close(); }
});

test('a base setup hold rechecks once and clears even when no tasks are ready', async (t) => {
  const f = await fixture({ integration: { syncBase: false }, worktree: { warmStart: 'off', setup: ['node setup.mjs'] } });
  const integrator = new Integrator(f.coord, f.verifySlots);
  try {
    const marker = join(f.root, 'outage');
    const calls = join(f.root, 'setup-calls');
    writeFileSync(marker, '');
    writeFileSync(join(f.repo, 'setup.mjs'), `import { existsSync, appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, 'setup\\n');
if (existsSync(${JSON.stringify(marker)})) process.exitCode = 1;
`);
    sh(f.repo, 'git', ['add', 'setup.mjs']);
    sh(f.repo, 'git', ['commit', '-qm', 'Fixture with temporary setup outage']);
    await integrator.head(f.project.id);
    const supervisor = new Supervisor(f.coord);
    assert.equal(supervisor.check().some(w => w.kind === 'integration_hold'), true);
    rmSync(marker);
    await integrator.step(f.project.id);
    assert.equal(readFileSync(calls, 'utf8'), 'setup\nsetup\n');
    const later = Date.now() + 31_000;
    t.mock.method(Date, 'now', () => later);
    await integrator.step(f.project.id);
    await integrator.step(f.project.id);
    assert.equal(supervisor.check().some(w => w.kind === 'integration_hold'), false);
    assert.equal(readFileSync(calls, 'utf8'), 'setup\nsetup\nsetup\n');
  } finally { await integrator.stop(); f.coord.db.close(); }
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

test('setup edits are preserved if setup switched branches without moving HEAD', async () => {
  const f = await fixture({ integration: { syncBase: false }, worktree: { warmStart: 'off', setup: ['node setup.mjs'] } });
  const integrator = new Integrator(f.coord, f.verifySlots);
  try {
    writeFileSync(join(f.repo, 'setup.mjs'), `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
execFileSync('git', ['switch', '-c', 'setup-switched']);
writeFileSync('README.md', 'Preserve this edit');
process.exitCode = 1;
`);
    sh(f.repo, 'git', ['add', 'setup.mjs']);
    sh(f.repo, 'git', ['commit', '-qm', 'Fixture whose setup switches branches']);
    const base = sh(f.repo, 'git', ['rev-parse', 'HEAD']);
    assert.equal(await integrator.head(f.project.id), base);
    const path = integrator.integrationPath(f.project, f.coord.configFor(f.project.id));
    assert.equal(sh(path, 'git', ['branch', '--show-current']), 'setup-switched');
    assert.equal(sh(path, 'git', ['rev-parse', 'HEAD']), base);
    assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), 'Preserve this edit');
    assert.match(new Supervisor(f.coord).check().find(w => w.kind === 'integration_hold')?.message ?? '', /different branch/);
  } finally { await integrator.stop(); f.coord.db.close(); }
});
