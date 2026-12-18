import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openDb } from '../src/db.ts';
import { Coordinator } from '../src/coordinator.ts';
import { buildReport } from '../src/report.ts';
import type { CostProvenance } from '../src/usage.ts';
import { tempDir } from './helpers.ts';

const DAY = 86_400_000;

function fixture(t: TestContext, path = ':memory:') {
  const db = openDb(path);
  t.after(() => db.close());
  const now = Date.now();
  const since = now - DAY;
  const task = (id: string, finish = now, project = 'p-one') => {
    db.prepare(`INSERT INTO tasks (id, project_id, title, prompt, fingerprint, status, tier, max_attempts,
      created_by, created_at, updated_at, finished_at, ready_at, allow_no_changes)
      VALUES (?, ?, ?, '', '', 'done', 'standard', 3, 'test', ?, ?, ?, ?, 1)`)
      .run(id, project, id, since - DAY, finish, finish, finish - 2000);
  };
  const event = (id: string, message: string, at = now) =>
    db.prepare("INSERT INTO events (task_id, level, kind, message, ts) VALUES (?, 'success', 'task.done', ?, ?)").run(id, message, at);
  let sequence = 0;
  const run = (id: string, provenance: CostProvenance, usd: number, opts: {
    start?: number; end?: number; role?: string; input?: number; output?: number; attempt?: number; status?: string;
  } = {}) => db.prepare(`INSERT INTO runs (id, task_id, attempt, machine_id, agent, status, cost_usd, usage_provenance,
      tokens_in, tokens_out, started_at, ended_at, role, generation) VALUES (?, ?, ?, 'm', 'mock', ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
    .run(`run-${++sequence}`, id, opts.attempt ?? 1, opts.status ?? 'succeeded', usd, provenance, opts.input ?? 0,
      opts.output ?? 0, opts.start ?? now, opts.end ?? opts.start ?? now, opts.role ?? 'implement');
  const report = () => buildReport(db, { projectId: 'p-one', days: 1, now });
  return { db, now, since, task, event, run, report };
}

test('all roles share coverage, project scope and totals, including retained usage of unknown provenance', t => {
  const { db, task, run, report, now } = fixture(t);
  task('t-one');
  task('t-two', now, 'p-two');
  run('t-one', 'actual', 2, { input: 100 });
  run('t-one', 'mixed', 3, { role: 'review', output: 20 });
  run('t-one', 'unknown', 1, { attempt: 2 });
  run('t-one', 'local', 0, { input: 4, output: 5 });
  run('plan:p-one', 'estimated', 4, { role: 'plan', input: 10, output: 2 });
  run('plan:p-two', 'actual', 8, { role: 'plan', input: 9 });
  run('t-two', 'actual', 7);
  db.exec('PRAGMA query_only = ON');
  const r = report();
  assert.deepEqual(r.spend, { total: 10, implement: 3, review: 3, plan: 4, estimated: true, partial: true });
  assert.equal(r.coverage.runs, 5);
  assert.deepEqual(r.coverage.cost, {
    reported: { runs: 1, usd: 2 }, estimated: { runs: 1, usd: 4 }, mixed: { runs: 1, usd: 3 },
    local: { runs: 1, usd: 0 }, unknown: { runs: 1, usd: 1 },
  });
  assert.deepEqual(r.coverage.tokens, { withInput: 3, withOutput: 3, withBoth: 2 });
  assert.deepEqual(r.tokens, { in: 114, out: 27 });
  assert.equal(r.byAgent.reduce((n, a) => n + a.cost, 0), r.spend.total);
  assert.equal(r.byAgent.find(a => a.agent === 'mock (plan)')?.cost, 4);
  assert.equal(r.retries.avgFresh, null);
  assert.equal(r.savings.usd, null);
  assert.equal(buildReport(db, { now, days: 1 }).spend.total, 25);
});

test('legacy plans cannot recover their source from a ledger label and modern unknown plans stay unknown', t => {
  const { db, run, now } = fixture(t);
  new Coordinator(db).recordSpend({ projectId: 'p-one', agent: 'mock', model: null, costUsd: 2,
    tokensIn: 5, tokensOut: 8, role: 'plan', machineId: 'm' });
  run('plan:p-one', 'unknown', 3, { role: 'plan', attempt: 0 });
  // Migrated legacy rows can have 'actual' on the run and in the ledger alike.
  db.exec("UPDATE runs SET usage_provenance = 'actual' WHERE generation = 0");
  assert.equal(db.prepare('SELECT generation FROM runs WHERE id = ?').get('run-1')?.generation, 1);
  db.prepare(`INSERT INTO usage_ledger (run_id, sequence, day, cost_delta_micros, day_cost_micros,
    tokens_in_delta, tokens_out_delta, provenance, recorded_at)
    VALUES ('run-1', 1, '2026-01-01', 3000000, 3000000, 0, 0, 'actual', ?)`).run(now);
  const r = buildReport(db, { days: 1 });
  assert.deepEqual(r.coverage.cost.reported, { runs: 0, usd: 0 });
  assert.deepEqual(r.coverage.cost.unknown, { runs: 2, usd: 5 });
  assert.equal(r.spend.partial, true);
  assert.equal(r.spend.total, 5);
  assert.equal(r.spend.estimated, false);
  assert.deepEqual(r.tokens, { in: 5, out: 8 });
});

test('only integration events prove merges, even when a task permitted an unchanged report', t => {
  const { task, event, run, report } = fixture(t);
  for (const id of ['single', 'batch', 'branch', 'expired']) task(id);
  event('single', 'Merged "single" into yardmaster/integration');
  event('batch', 'Merged "batch" into yardmaster/integration (batch of 2)');
  event('branch', '"branch" is done on branch experiment');
  run('single', 'actual', 2, { status: 'failed' });
  run('single', 'actual', 3, { attempt: 2 });
  run('single', 'estimated', 1, { role: 'review' });
  run('batch', 'local', 0);
  run('branch', 'actual', 10);
  run('expired', 'actual', 7);
  const r = report();
  assert.equal(r.tasks.done, 4);
  assert.equal(r.tasks.merged, 2);
  assert.equal(r.tasks.unknown, 1);
  assert.equal(r.tasks.branchOnly, 1);
  assert.equal(r.perMergedTask, 3);
  assert.equal(r.perMergedTaskEstimated, true);
  assert.equal(r.wasted, 2);
  assert.equal(r.waits.toMerge, 2);
  run('batch', 'unknown', 0, { role: 'review' });
  assert.equal(report().perMergedTask, null);
  assert.equal(report().perMergedTaskEstimated, false);
});

test('task.done evidence can precede the finish under skew, but must exist by the cutoff', t => {
  const { db, task, event, run, report, now, since } = fixture(t);
  for (const id of ['skew', 'native', 'late', 'expired', 'invalid', 'future']) {
    task(id, id === 'future' ? now + 1 : now);
    run(id, 'actual', 1);
  }
  db.exec("UPDATE tasks SET assignee = 'session:owner', ready_at = NULL WHERE id IN ('native', 'expired', 'late')");
  event('skew', 'Merged "skew" into integration', now - 1);
  event('native', 'owner finished "native": report', now - 2);
  event('late', 'owner finished "late": report', now + 1);
  event('future', 'Merged "future" into integration', now - 1);
  event('invalid', 'Merged "invalid" into integration', since - DAY - 1);
  event('skew', '"skew" is done on branch later', now + 1);
  run('skew', 'actual', 20, { start: now + 1, role: 'review' });
  const r = report();
  assert.equal(r.tasks.done, 5);
  assert.equal(r.tasks.merged, 1);
  assert.equal(r.tasks.reports, 1);
  assert.equal(r.tasks.branchOnly, 0);
  assert.equal(r.tasks.unknown, 3);
  assert.equal(r.perMergedTask, 1);
  assert.equal(r.spend.partial, false);
  const later = buildReport(db, { days: 1, until: now + 1 });
  assert.equal(later.tasks.reports, 2);
  assert.equal(later.tasks.branchOnly, 1);
  assert.equal(later.tasks.merged, 1);
});

test('an explicit cutoff anchors both endpoints even when the clock is later', t => {
  const { db, task, event, run, now, since } = fixture(t);
  task('first', since);
  event('first', 'Merged "first" into integration', since);
  run('first', 'actual', 1, { start: since });
  run('plan:p-one', 'actual', 2, { role: 'plan', start: now });
  run('plan:p-one', 'actual', 4, { role: 'plan', start: now + 1 });
  const r = buildReport(db, { days: 1, now: now + 3 * DAY, until: now });
  assert.deepEqual(r.window, { since, until: now });
  assert.equal(r.spend.total, 3);
  assert.equal(r.perMergedTask, 1);
  assert.equal(r.tasks.merged, 1);
});

test('a missing attempt or a late ledger update makes the cost comparison unknown', t => {
  const { db, task, event, run, report, now } = fixture(t);
  task('gap');
  event('gap', 'Merged "gap" into integration');
  run('gap', 'actual', 2, { attempt: 2 });
  db.exec("UPDATE tasks SET attempts = 2 WHERE id = 'gap'");
  assert.equal(report().perMergedTask, null);
  assert.equal(report().coverage.incompleteTasks, 1);
  run('gap', 'actual', 0, { attempt: 2, status: 'failed' });
  assert.equal(report().perMergedTask, null, 'a second run numbered 2 cannot fill attempt 1');
  run('gap', 'actual', 1, { status: 'failed' });
  assert.equal(report().perMergedTask, 3);
  db.prepare(`INSERT INTO usage_ledger (run_id, sequence, day, cost_delta_micros, day_cost_micros,
    tokens_in_delta, tokens_out_delta, provenance, recorded_at)
    VALUES ('run-1', 1, '2026-01-01', 2000000, 2000000, 0, 0, 'actual', ?)`).run(now + 1);
  const r = report();
  assert.equal(r.spend.total, 1);
  assert.equal(r.coverage.cost.unknown.runs, 1);
  assert.equal(r.perMergedTask, null);
});

test('window includes both endpoints, excludes later outcomes and never prices a merge from a partial history', t => {
  const { db, task, event, run, report, since, now } = fixture(t);
  task('old', since - 1);
  db.prepare("UPDATE tasks SET updated_at = ? WHERE id = 'old'").run(now);
  task('carry');
  event('carry', 'Merged "carry" into integration');
  run('carry', 'actual', 20, { start: since - 1 });
  run('carry', 'actual', 3, { start: since, attempt: 2 });
  task('later', now + 1);
  event('later', 'Merged "later" into integration', now + 1);
  run('later', 'actual', 7, { end: now + 1, input: 99 });
  run('plan:p-one', 'estimated', 2, { role: 'plan', input: 5 });
  run('plan:p-one', 'actual', 8, { role: 'plan', start: now + 1 });
  const r = report();
  assert.deepEqual(r.window, { since, until: now });
  assert.equal(r.tasks.done, 1);
  assert.equal(r.tasks.merged, 1);
  assert.equal(r.coverage.incompleteTasks, 1);
  assert.equal(r.coverage.unfinished, 1);
  assert.equal(r.coverage.cost.unknown.runs, 1);
  assert.equal(r.perMergedTask, null);
  assert.equal(r.spend.total, 5);
  assert.equal(r.spend.estimated, true);
  assert.equal(r.tokens.in, 5);
  assert.equal(buildReport(db, { days: 1, until: now }).spend.total, 5);
});

test('CLI and JSON distinguish no activity from runs with missing usage in a disposable home', t => {
  const home = tempDir('ym-report-');
  const { run, report } = fixture(t, join(home, 'yardmaster.db'));
  const cli = (...args: string[]) => execFileSync(process.execPath, ['src/cli.ts', 'report', '--all', ...args], {
    encoding: 'utf8', env: { ...process.env, HOME: home, YARDMASTER_HOME: home, YARDMASTER_HUB: '', YARDMASTER_TOKEN: '' },
  });
  assert.equal(report().coverage.runs, 0);
  assert.equal(report().perMergedTask, null);
  assert.equal(report().savings.usd, null);
  assert.match(cli(), /No runs recorded/);
  run('plan:p-one', 'unknown', 0, { role: 'plan' });
  const text = cli();
  assert.match(text, /Recorded spend \(partial\): unknown/);
  assert.doesNotMatch(text, /\$0/);
  assert.match(text, /1 unknown/);
  assert.match(text, /input unknown \(0\/1 runs\)/);
  assert.match(text, /Savings unknown/);
  assert.equal(JSON.parse(cli('--json')).coverage.cost.unknown.runs, 1);
  run('plan:p-one', 'estimated', 2, { role: 'plan' });
  const partial = cli('--days', '1');
  assert.match(partial, /Recorded spend \(partial\): \$2.00 \(includes estimates\)/);
  assert.match(partial, /partial est\./);
  for (const args of [['--days'], ['--days', '1.5'], ['--project', 'p-one']]) {
    assert.throws(() => cli(...args), /--days requires|Choose either --all or --project/);
  }
});
