import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { crc32, deflateSync } from 'node:zlib';
import { openDb, SCHEMA_VERSION } from '../src/db.ts';
import { Coordinator } from '../src/coordinator.ts';
import { buildMethods, localClient } from '../src/api.ts';
import { PairingStore, authorizeWorkerRpc } from '../src/pairing.ts';
import { recordDeviceEvidence, type DeviceEvidence } from '../src/device-evidence.ts';
import { PlanSchema, planTasks } from '../src/planner.ts';
import { noteLanded } from '../src/features.ts';
import type { NewTask } from '../src/types.ts';
import { featureStage, pieceStage, type FeatureRow, type PieceFacts } from '../src/features-types.ts';
import { sandbox } from './helpers.ts';

const DAY = 86_400_000;
const HUB = 'm-hub';

async function fixture() {
  const box = sandbox();
  const db = openDb(join(box.home, 'features.db'));
  const coord = new Coordinator(db);
  const project = await coord.registerProject(box.repo);
  const api = localClient(buildMethods(coord, { machineId: HUB }));
  const add = (tasks: NewTask[]) => coord.addTasks(project.id, tasks, 'test').created;
  const one = (title: string, extra: Partial<NewTask> = {}) => add([{ title, ...extra }])[0]!;
  /** Stored columns written directly, the way old rows or the passage of time would leave them. */
  const set = (id: string, cols: Record<string, string | number | null>) =>
    db.prepare(`UPDATE tasks SET ${Object.keys(cols).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(cols), id);
  const run = (taskId: string, fields: { phase?: string | null; cost?: number; status?: string; startedAt?: number; attempt?: number; role?: string; provenance?: string } = {}) =>
    db.prepare(`INSERT INTO runs (id, task_id, attempt, machine_id, agent, status, cost_usd, started_at, role, phase, usage_provenance, generation) VALUES (?, ?, ?, ?, 'mock', ?, ?, ?, ?, ?, ?, 1)`)
      .run(`r-${randomUUID().replaceAll('-', '').slice(0, 16)}`, taskId, fields.attempt ?? 1, HUB, fields.status ?? 'running', fields.cost ?? 0, fields.startedAt ?? Date.now(),
        fields.role ?? 'implement', fields.phase ?? null, fields.provenance ?? (fields.cost === undefined ? 'unknown' : 'actual'));
  const close = () => { db.close(); rmSync(box.root, { recursive: true, force: true }); };
  return { box, db, coord, project, api, add, one, set, run, close };
}

const rowNamed = (rows: FeatureRow[], name: string) => {
  const row = rows.find((r) => r.name === name);
  assert.ok(row, `no row named ${name} in ${rows.map((r) => r.name).join(', ')}`);
  return row;
};

test('pieceStage and featureStage follow the contract', () => {
  const facts = (f: Partial<PieceFacts>): PieceFacts => ({ status: 'queued', phase: null, attempts: 0, needsApproval: false, reworked: false, ...f });
  assert.equal(pieceStage(facts({})), 'planned');
  assert.equal(pieceStage(facts({ reworked: true })), 'building');
  assert.equal(pieceStage(facts({ attempts: 1 })), 'building');
  assert.equal(pieceStage(facts({ status: 'running', phase: 'agent' })), 'building');
  assert.equal(pieceStage(facts({ status: 'running', phase: 'verify:spawning' })), 'checking');
  assert.equal(pieceStage(facts({ status: 'verifying' })), 'checking');
  assert.equal(pieceStage(facts({ status: 'ready', needsApproval: true })), 'ready');
  assert.equal(pieceStage(facts({ status: 'ready' })), 'checking');
  assert.equal(pieceStage(facts({ status: 'merging' })), 'checking');
  assert.equal(pieceStage(facts({ status: 'needs_human', phase: 'review' })), 'checking');
  assert.equal(pieceStage(facts({ status: 'failed', phase: 'collect' })), 'building');
  assert.equal(pieceStage(facts({ status: 'done' })), 'finished');
  assert.equal(pieceStage(facts({ status: 'canceled' })), 'dropped');

  assert.equal(featureStage([]), 'dropped');
  assert.equal(featureStage(['dropped', 'dropped']), 'dropped');
  assert.equal(featureStage(['finished', 'dropped']), 'finished');
  assert.equal(featureStage(['ready', 'finished']), 'ready');
  assert.equal(featureStage(['planned', 'checking', 'building']), 'building');
  assert.equal(featureStage(['planned', 'checking']), 'checking');
  assert.equal(featureStage(['planned', 'planned']), 'planned');
  assert.equal(featureStage(['planned', 'finished']), 'building', 'some finished work is never shown as only planned');
  assert.equal(featureStage(['planned', 'ready']), 'building');
});

test('a database from before features upgrades in place, and waiting work keeps when it began waiting', () => {
  const box = sandbox();
  const path = join(box.root, 'old.db');
  let db = openDb(path);
  db.exec(`DROP TABLE portfolio_renewals; DROP TABLE portfolio_projects;
    DROP TABLE dashboard_devices; DROP TABLE dashboard_invitations;
    DROP TABLE features;
    DROP INDEX tasks_feature; DROP INDEX tasks_created;
    ALTER TABLE fleet_invitations DROP COLUMN project_ids;
    ALTER TABLE fleet_invitations DROP COLUMN may; ALTER TABLE fleet_credentials DROP COLUMN may;
    ALTER TABLE tasks DROP COLUMN run_on; ALTER TABLE tasks DROP COLUMN place_pending; ALTER TABLE tasks DROP COLUMN origin_machine; ALTER TABLE tasks DROP COLUMN summary_machine; ALTER TABLE tasks DROP COLUMN joined_by;
    ALTER TABLE messages DROP COLUMN origin_machine; ALTER TABLE lessons DROP COLUMN origin_machine;
    ALTER TABLE tasks DROP COLUMN feature_id;
    ALTER TABLE tasks DROP COLUMN attention_since;
    ALTER TABLE tasks DROP COLUMN landed_at;
    UPDATE meta SET value = '15' WHERE key = 'schema_version';
    INSERT INTO projects VALUES ('p-old', 'Old', '/repo', 'main', 1)`);
  const insert = db.prepare(`INSERT INTO tasks (id, project_id, title, prompt, fingerprint, status, tier, max_attempts, created_by, created_at, updated_at, attention, ready_at, finished_at)
    VALUES (?, 'p-old', ?, ?, '', ?, 'standard', 3, 'test', 1, ?, ?, ?, ?)`);
  insert.run('t-asked', 'Asked', 'Asked', 'needs_human', 5000, 'A question', null, null);
  insert.run('t-ready', 'Ready', 'Ready', 'ready', 6000, 'Waiting for your approval to merge', 4000, null);
  insert.run('t-failed', 'Failed', 'Failed', 'failed', 9000, null, null, 7000);
  insert.run('t-running', 'Running', 'Running', 'running', 8000, null, null, null);
  db.close();
  db = openDb(path);
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, String(SCHEMA_VERSION));
    const since = (id: string) => (db.prepare('SELECT attention_since FROM tasks WHERE id = ?').get(id) as { attention_since: number | null }).attention_since;
    assert.equal(since('t-asked'), 5000);
    assert.equal(since('t-ready'), 4000);
    assert.equal(since('t-failed'), 7000);
    assert.equal(since('t-running'), null);
    assert.equal(new Coordinator(db).getTask('t-asked')!.feature_id, null);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM features').get() as { n: number }).n, 0);
    const plan = JSON.stringify(db.prepare('EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE feature_id = ?').all('f-x'));
    assert.match(plan, /tasks_feature/);
  } finally { db.close(); rmSync(box.root, { recursive: true, force: true }); }
});

test('adding work with a feature name groups pieces whatever the case, and keeps request identity unchanged', async () => {
  const f = await fixture();
  try {
    const first = f.one('Show the deposit form', { feature: '  Renters can  pay a deposit ', outcome: 'Renters see a pay button on the listing.' });
    const second = f.one('Charge the card', { feature: 'renters can pay a DEPOSIT', outcome: 'A different sentence' });
    assert.ok(first.feature_id);
    assert.equal(second.feature_id, first.feature_id);
    const stored = f.db.prepare('SELECT name, outcome FROM features').all() as { name: string; outcome: string }[];
    assert.deepEqual(stored.map((r) => ({ ...r })), [{ name: 'Renters can pay a deposit', outcome: 'Renters see a pay button on the listing.' }]);

    // A feature added with no outcome gets one from a later piece.
    const bare = f.one('Write the receipt email', { feature: 'Renters get a receipt' });
    f.one('Attach the receipt PDF', { feature: 'Renters get a receipt', outcome: 'Renters get an email receipt.' });
    assert.equal((f.db.prepare('SELECT outcome FROM features WHERE id = ?').get(bare.feature_id!) as { outcome: string }).outcome, 'Renters get an email receipt.');

    // Feature and outcome are not part of what the work is.
    const plain = f.add([{ title: 'Tidy the settings page', files: ['src/settings/**'] }])[0]!;
    const repeated = f.coord.addTasks(f.project.id, [{ title: 'Tidy the settings page', files: ['src/settings/**'], feature: 'Owners can change settings', outcome: 'x' }], 'test');
    assert.equal(repeated.created.length, 0);
    assert.equal(repeated.duplicates[0]!.existing, plain.id);
    const withFeature = f.add([{ title: 'Explain the fees', feature: 'Renters understand fees' }])[0]!;
    assert.equal(f.coord.addTasks(f.project.id, [{ title: 'Explain the fees' }], 'test').duplicates[0]!.existing, withFeature.id);

    // Every copy of a race shares the feature.
    const race = f.coord.addTasks(f.project.id, [{ title: 'Race the search page', bestOf: 2, feature: 'Renters can search' }], 'test').created;
    assert.equal(race.length, 2);
    assert.equal(new Set(race.map((t) => t.feature_id)).size, 1);
    assert.ok(race[0]!.feature_id);

    // An agent's feature words are tidied rather than refusing the whole batch.
    const short = await f.api['task.add']({ projectId: f.project.id, tasks: [{ title: 'Too short a feature', feature: ' ab ' }, { title: 'Null feature', feature: null, outcome: null }] });
    assert.deepEqual(short.created.map((t) => t.feature_id), [null, null], 'a name too short to mean anything leaves the piece ungrouped');
    const long = await f.api['task.add']({ projectId: f.project.id, tasks: [{ title: 'Long words', feature: `Renters   can ${'x'.repeat(200)}`, outcome: 'y'.repeat(300) }] });
    const tidied = f.db.prepare('SELECT name, outcome FROM features WHERE id = ?').get(long.created[0]!.feature_id!) as { name: string; outcome: string };
    assert.equal(tidied.name.length, 120);
    assert.ok(tidied.name.startsWith('Renters can x'));
    assert.equal(tidied.outcome.length, 240);
    const viaRpc = await f.api['task.add']({ projectId: f.project.id, tasks: [{ title: 'Dashboard add with feature', feature: 'Renters can search', outcome: 'Search shows results.' }], createdBy: 'dashboard' });
    assert.equal(viaRpc.created[0]!.feature_id, race[0]!.feature_id);
  } finally { f.close(); }
});

test('the planner returns one feature per plan, with a per-task override', () => {
  const plan = PlanSchema.parse({
    feature: '  Renters   can pay a deposit ', outcome: 'Renters see a pay button.',
    tasks: [{ title: 'Build the form' }, { title: 'Write the help page', feature: 'Renters can read help', outcome: 'A help page.' }, { title: 'Third', feature: 'x' }],
  });
  const tasks = planTasks(plan);
  assert.deepEqual(tasks.map((t) => [t.feature, t.outcome]), [
    ['Renters can pay a deposit', 'Renters see a pay button.'],
    ['Renters can read help', 'A help page.'],
    ['Renters can pay a deposit', 'Renters see a pay button.'],
  ]);
  const unnamed = planTasks(PlanSchema.parse({ tasks: [{ title: 'Only task' }] }));
  assert.equal(unnamed[0]!.feature, undefined);
  // A planner that answers null for a feature has still made a plan worth keeping.
  const nulls = PlanSchema.safeParse({ feature: null, outcome: null, tasks: [{ title: 'Only task', feature: null, outcome: null }] });
  assert.ok(nulls.success, nulls.success ? '' : nulls.error.message);
  assert.deepEqual(planTasks(nulls.data).map((t) => [t.feature, t.outcome]), [[undefined, undefined]]);
  assert.equal(PlanSchema.parse({ feature: 'y'.repeat(400), tasks: [{ title: 'Long' }] }).feature!.length, 120);
});

test('attention_since is set when work starts waiting on the owner and cleared when it stops', async () => {
  const f = await fixture();
  try {
    const t = f.one('Wait for me');
    const since = () => f.coord.getTask(t.id)!.attention_since;
    assert.equal(since(), null);
    f.coord.updateTask(t.id, { status: 'needs_human', attention: 'The agent stopped to ask a question: "Which color?". Answer it by adding details' });
    const first = since();
    assert.ok(first);
    f.set(t.id, { attention_since: 1234 });
    f.coord.updateTask(t.id, { status: 'failed', attention: 'Gave up' });
    assert.equal(since(), 1234, 'a task that keeps waiting keeps when it began');
    f.coord.control(t.id, 'retry', 'you');
    assert.equal(since(), null);
    f.coord.updateTask(t.id, { status: 'ready', attention: 'Waiting for your approval to merge', ready_at: Date.now() });
    assert.ok(since());
    f.coord.updateTask(t.id, { attention: null });
    assert.equal(since(), null, 'approved work no longer waits');
    f.coord.updateTask(t.id, { status: 'ready', attention: 'Waiting for your approval to merge' });
    f.coord.updateTask(t.id, { status: 'done', finished_at: Date.now() });
    assert.equal(since(), null, 'finished work no longer waits even when its attention text stays');
  } finally { f.close(); }
});

test('features.list computes stages, flags and pieces from stored task state', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const F = 'Renters can pay a deposit';
    const planned = f.one('Plan the form', { feature: F });
    const reworked = f.one('Rework the button', { feature: F });
    f.set(reworked.id, { retry_note: 'you says: use the brand color' });
    const checking = f.one('Check the payment', { feature: F });
    f.coord.updateTask(checking.id, { status: 'running', attempts: 1 });
    f.run(checking.id, { phase: 'verify', cost: 0.25 });
    const done = f.one('Store the deposit', { feature: F });
    f.coord.updateTask(done.id, { status: 'done', attempts: 1, finished_at: now - 1000, cost_usd: 1 });

    const approval = f.one('Approve the copy', { feature: 'Owners approve copy' });
    f.coord.updateTask(approval.id, { status: 'ready', attempts: 1, attention: 'Waiting for your approval to merge', ready_at: now });
    const asked = f.one('Ask about colors', { feature: 'Renters see their colors' });
    f.coord.updateTask(asked.id, { status: 'needs_human', attempts: 1, attention: 'The agent stopped to ask a question: "Blue or green?". Answer it by adding details to the task.' });
    const failed = f.one('Break the build', { feature: 'Renters can export' });
    f.coord.updateTask(failed.id, { status: 'failed', attempts: 3, last_error: 'tests failed', finished_at: now });
    const silent = f.one('Go silent', { feature: 'Renters can import' });
    f.coord.updateTask(silent.id, { status: 'needs_human', attempts: 1, attention: 'The agent has been silent for 20 minutes.' });
    const sentBack = f.one('Sent back twice', { feature: 'Renters can filter' });
    f.set(sentBack.id, { attempts: 1, review_rounds: 2 });

    const race = f.coord.addTasks(f.project.id, [{ title: 'Race the search', bestOf: 2, feature: 'Renters can search' }], 'test').created;
    f.coord.updateTask(race[0]!.id, { status: 'failed', attempts: 1, finished_at: now - 5000, cost_usd: 0.5 });
    f.coord.updateTask(race[1]!.id, { status: 'done', attempts: 1, finished_at: now - 2000, cost_usd: 0.75 });
    const racing = f.coord.addTasks(f.project.id, [{ title: 'Race the map', bestOf: 2, feature: 'Renters see a map' }], 'test').created;
    f.coord.updateTask(racing[0]!.id, { status: 'running', attempts: 1 });
    f.run(racing[0]!.id, { phase: 'agent' });

    const partly = f.one('Keep this one', { feature: 'Renters can share' });
    const dropped = f.one('Drop this one', { feature: 'Renters can share' });
    f.coord.updateTask(partly.id, { status: 'done', attempts: 1, finished_at: now });
    f.coord.control(dropped.id, 'cancel', 'you');
    const gone = f.one('All canceled', { feature: 'Nobody wanted this' });
    f.coord.control(gone.id, 'cancel', 'you');

    const loose = f.one('An ungrouped task. It has more words after the first sentence.');
    f.coord.updateTask(loose.id, { status: 'running', attempts: 1 });
    f.run(loose.id, { phase: 'agent' });

    const list = await f.api['features.list']({});
    const rows = list.features;
    assert.equal(list.finishedDays, 14);

    const main = rowNamed(rows, F);
    assert.equal(main.stage, 'building');
    assert.deepEqual(main.flags, []);
    assert.equal(main.piecesDone, 1);
    assert.equal(main.piecesTotal, 4);
    assert.equal(main.named, true);
    assert.equal(main.projectName, f.project.name);
    const piece = (id: string) => main.pieces.find((p) => p.taskId === id)!;
    assert.equal(piece(planned.id).stage, 'planned');
    assert.equal(piece(reworked.id).stage, 'building');
    assert.equal(piece(reworked.id).reworked, true);
    assert.equal(piece(checking.id).stage, 'checking');
    assert.equal(piece(checking.id).step, 'Running checks');
    assert.equal(piece(done.id).stage, 'finished');
    assert.equal(piece(done.id).finishedAt, now - 1000);
    assert.equal(main.cost, 1);

    const ready = rowNamed(rows, 'Owners approve copy');
    assert.equal(ready.stage, 'ready');
    assert.deepEqual(ready.flags, ['needs_you']);
    assert.match(ready.why!, /waits for your OK/);
    assert.equal(ready.pieces[0]!.wait, 'approval');
    assert.ok(ready.waitingSince);

    const question = rowNamed(rows, 'Renters see their colors');
    assert.deepEqual(question.flags, ['needs_you']);
    assert.equal(question.pieces[0]!.wait, 'question');
    assert.equal(question.pieces[0]!.why, 'Blue or green?');
    assert.match(question.why!, /question/);

    const export_ = rowNamed(rows, 'Renters can export');
    assert.deepEqual(export_.flags, ['stuck']);
    assert.equal(export_.stage, 'building');
    assert.match(export_.why!, /could not fix/);
    assert.equal(export_.pieces[0]!.wait, 'failure');
    assert.equal(export_.pieces[0]!.why, 'tests failed');

    assert.deepEqual(rowNamed(rows, 'Renters can import').flags, ['stuck']);
    assert.equal(rowNamed(rows, 'Renters can import').pieces[0]!.wait, 'stuck');
    const twice = rowNamed(rows, 'Renters can filter');
    assert.deepEqual(twice.flags, [], 'queued again after being sent back is rework in progress, not stuck');
    assert.equal(twice.stage, 'building', 'a queued piece that was sent back is being built, not planned');

    const won = rowNamed(rows, 'Renters can search');
    assert.equal(won.stage, 'finished');
    assert.equal(won.piecesTotal, 1);
    assert.equal(won.piecesDone, 1);
    assert.deepEqual(won.flags, [], 'a lost race copy that failed does not make the feature stuck');
    assert.equal(won.cost, 1.25, 'every copy is paid for');
    assert.equal(won.pieces.length, 1);
    assert.equal(won.finishedAt, now - 2000);

    const map = rowNamed(rows, 'Renters see a map');
    assert.equal(map.piecesTotal, 1);
    assert.equal(map.stage, 'building');
    assert.equal(map.pieces[0]!.taskId, racing[0]!.id, 'the furthest-along copy stands for the race');
    assert.equal(map.pieces[0]!.step, 'Coding');

    const share = rowNamed(rows, 'Renters can share');
    assert.equal(share.stage, 'finished');
    assert.equal(share.piecesTotal, 1);
    assert.equal(share.pieces.find((p) => p.taskId === dropped.id)!.stage, 'dropped');
    assert.ok(!rows.some((r) => r.name === 'Nobody wanted this'), 'a feature with every piece canceled is left out');

    const ungrouped = rows.find((r) => r.id === `task:${loose.id}`)!;
    assert.equal(ungrouped.named, false);
    assert.equal(ungrouped.name, 'An ungrouped task');
    assert.equal(ungrouped.outcome, null);
    assert.equal(ungrouped.stage, 'building');

    // The board links each task to its feature.
    const board = await f.api['board.status']({ projectId: f.project.id });
    assert.equal(board.active.find((t) => t.id === checking.id)!.featureId, checking.feature_id);
    assert.equal(board.active.find((t) => t.id === loose.id)!.featureId, null);

    // Pausing flags unfinished work only.
    f.coord.setPaused(f.project.id, true, 'you');
    const paused = (await f.api['features.list']({ project: f.project.id })).features;
    assert.deepEqual(rowNamed(paused, F).flags, ['paused']);
    assert.equal(rowNamed(paused, F).why, 'Work is paused, so nothing new starts.');
    assert.deepEqual(rowNamed(paused, 'Owners approve copy').flags, ['needs_you', 'paused']);
    assert.deepEqual(rowNamed(paused, 'Renters can search').flags, []);
  } finally { f.close(); }
});

test('a finished feature has no flags, even when a piece was sent back twice before it finished', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const done = f.one('Finished after three tries', { feature: 'Renters can print' });
    f.coord.updateTask(done.id, { status: 'done', attempts: 3, finished_at: now });
    f.set(done.id, { review_rounds: 1 });
    const mixed = f.one('Finished after a rework', { feature: 'Renters can share links' });
    f.coord.updateTask(mixed.id, { status: 'done', attempts: 3, finished_at: now });
    const open = f.one('Still being built', { feature: 'Renters can share links' });
    f.coord.updateTask(open.id, { status: 'running', attempts: 1 });
    f.run(open.id, { phase: 'agent' });
    f.coord.setPaused(f.project.id, true, 'you');

    const rows = (await f.api['features.list']({})).features;
    const print = rowNamed(rows, 'Renters can print');
    assert.equal(print.stage, 'finished');
    assert.deepEqual(print.flags, []);
    assert.equal(print.why, null);
    assert.deepEqual(rowNamed(rows, 'Renters can share links').flags, ['paused'], 'a finished piece sent back twice does not make the rest stuck');
  } finally { f.close(); }
});

test('sent back twice is stuck only while the piece waits; after Try again it is being built', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const piece = f.one('Fix the filter', { feature: 'Renters can filter' });
    f.coord.updateTask(piece.id, { status: 'ready', attempts: 2, attention: 'Waiting for your approval to merge', ready_at: now });
    f.set(piece.id, { review_rounds: 1 });
    const waiting = rowNamed((await f.api['features.list']({})).features, 'Renters can filter');
    assert.deepEqual(waiting.flags, ['needs_you', 'stuck'], 'waiting for the owner after being sent back twice');
    // The owner sends it back again: queued, then running. That is rework in progress, not stuck.
    for (const status of ['queued', 'running'] as const) {
      f.coord.updateTask(piece.id, { status, attempts: 3, attention: null });
      const row = rowNamed((await f.api['features.list']({})).features, 'Renters can filter');
      assert.deepEqual(row.flags, [], status);
      assert.equal(row.stage, 'building', status);
    }
  } finally { f.close(); }
});

test('a race whose winner failed after its rivals were canceled still stands for its piece', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const race = f.coord.addTasks(f.project.id, [{ title: 'Race the checkout', bestOf: 3, feature: 'Renters can check out' }], 'test').created;
    assert.equal(race.length, 3);
    const [winner, ...rivals] = race;
    for (const rival of rivals) f.set(rival.id, { status: 'canceled', finished_at: now - 5000, updated_at: now - 5000 });
    f.coord.updateTask(winner!.id, { status: 'failed', attempts: 2, last_error: 'merge checks failed', finished_at: now });
    const row = rowNamed((await f.api['features.list']({})).features, 'Renters can check out');
    assert.equal(row.piecesTotal, 1);
    assert.equal(row.pieces.length, 1);
    assert.equal(row.pieces[0]!.taskId, winner!.id);
    assert.equal(row.stage, 'building');
    assert.deepEqual(row.flags, ['stuck']);
    assert.equal(row.pieces[0]!.wait, 'failure');
  } finally { f.close(); }
});

test('the waiting-on-you tile counts the same features as the Needs you heading, failed work included', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const failed = f.one('Break the export', { feature: 'Renters can export' });
    f.coord.updateTask(failed.id, { status: 'failed', attempts: 3, last_error: 'tests failed', finished_at: now });
    f.set(failed.id, { attention_since: now - 7200_000 });
    const approval = f.one('Approve the copy', { feature: 'Owners approve copy' });
    f.coord.updateTask(approval.id, { status: 'ready', attempts: 1, attention: 'Waiting for your approval to merge' });
    f.set(approval.id, { attention_since: now - 3600_000 });
    const twice = f.one('Sent back twice', { feature: 'Renters can filter' });
    f.set(twice.id, { attempts: 1, review_rounds: 2 });
    const finished = f.one('Finished after rework', { feature: 'Renters can print' });
    f.coord.updateTask(finished.id, { status: 'done', attempts: 3, finished_at: now });
    const running = f.one('Quietly running', { feature: 'Renters can search' });
    f.coord.updateTask(running.id, { status: 'running', attempts: 1 });

    const needs = (await f.api['features.list']({ project: f.project.id })).features.filter((r) => r.flags.includes('needs_you') || r.flags.includes('stuck'));
    assert.deepEqual(needs.map((r) => r.name).sort(), ['Owners approve copy', 'Renters can export']);
    const card = await f.api['features.scorecard']({ project: f.project.id });
    assert.deepEqual(card.waitingOnYou, { count: needs.length, oldestSince: now - 7200_000 });
  } finally { f.close(); }
});

test('a long-lived feature lists every unfinished piece and only its 20 most recent finished ones, with exact counts', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const F = 'Owners keep improving search';
    const done = f.add(Array.from({ length: 25 }, (_, i) => ({ title: `Finished search piece ${i}`, feature: F })));
    done.forEach((t, i) => f.coord.updateTask(t.id, { status: 'done', attempts: 1, finished_at: now - (25 - i) * 1000, cost_usd: 1 }));
    const open = f.add([{ title: 'Open search piece one', feature: F }, { title: 'Open search piece two', feature: F }]);
    f.coord.updateTask(open[0]!.id, { status: 'running', attempts: 1 });
    const canceled = f.one('Dropped search piece', { feature: F });
    f.coord.control(canceled.id, 'cancel', 'you');

    const runs = join(f.box.home, 'service-runs', randomUUID());
    mkdirSync(runs, { recursive: true });
    const oldShot = join(runs, 'old.png');
    writeFileSync(oldShot, png(100));
    recordDeviceEvidence(f.db, evidence(f.project.id, done[0]!.id, oldShot), null);

    const row = rowNamed((await f.api['features.list']({})).features, F);
    assert.equal(row.piecesDone, 25);
    assert.equal(row.piecesTotal, 27);
    assert.equal(row.piecesOmitted, 5);
    assert.equal(row.cost, 25, 'cost still counts every piece');
    const finishedShown = row.pieces.filter((p) => p.stage === 'finished').map((p) => p.taskId);
    assert.deepEqual(new Set(finishedShown), new Set(done.slice(5).map((t) => t.id)), 'the 20 most recently finished');
    assert.ok(open.every((t) => row.pieces.some((p) => p.taskId === t.id)), 'every unfinished piece is there');
    assert.ok(row.pieces.some((p) => p.taskId === canceled.id && p.stage === 'dropped'));
    assert.equal(row.screenshotTaskId, null, 'a piece left out of the row is not searched for a screenshot');

    // Evidence recorded later is found even though the task row itself did not change.
    const newShot = join(runs, 'new.png');
    writeFileSync(newShot, png(100));
    recordDeviceEvidence(f.db, evidence(f.project.id, done[24]!.id, newShot), null);
    recordDeviceEvidence(f.db, evidence(f.project.id, done[10]!.id, newShot), null);
    const again = rowNamed((await f.api['features.list']({})).features, F);
    assert.equal(again.screenshotTaskId, done[24]!.id, 'the newest finished piece with a screenshot');
    assert.equal(again.pieces.find((p) => p.taskId === done[24]!.id)!.hasScreenshot, true);

    const other = f.one('A single piece', { feature: 'One piece only' });
    f.coord.updateTask(other.id, { status: 'done', attempts: 1, finished_at: now });
    assert.equal(rowNamed((await f.api['features.list']({})).features, 'One piece only').piecesOmitted, undefined);
  } finally { f.close(); }
});

test('ym land treats a hub that cannot record the landing as a warning, not a failure', async () => {
  const p = { projectId: 'p-x', finishedBefore: 1 };
  assert.equal(await noteLanded(async () => ({ landed: 2 }), p), null);
  const warning = await noteLanded(async () => { throw new Error('Unknown method features.landed'); }, p);
  assert.match(warning!, /^The hub could not record this landing/);
  assert.match(warning!, /Unknown method features\.landed/);
});

test('features.list orders needs-you, stuck, closest to finished, planned, then finished, and leaves out old finished work', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const make = (name: string) => f.one(`Piece of ${name}`, { feature: name });
    const finishedOld = make('Finished long ago');
    f.coord.updateTask(finishedOld.id, { status: 'done', attempts: 1, finished_at: now - 20 * DAY });
    const finishedA = make('Finished earlier');
    f.coord.updateTask(finishedA.id, { status: 'done', attempts: 1, finished_at: now - 2 * DAY });
    const finishedB = make('Finished just now');
    f.coord.updateTask(finishedB.id, { status: 'done', attempts: 1, finished_at: now - 1000 });
    const plannedOld = make('Planned first');
    f.set(plannedOld.id, { created_at: now - 3 * DAY });
    make('Planned second');
    const building = make('Being built');
    f.coord.updateTask(building.id, { status: 'running', attempts: 1 });
    f.run(building.id, { phase: 'agent' });
    const checking = make('Being checked');
    f.coord.updateTask(checking.id, { status: 'verifying', attempts: 1 });
    const stuck = make('Stuck one');
    f.coord.updateTask(stuck.id, { status: 'failed', attempts: 2, last_error: 'boom', finished_at: now });
    const newer = make('Needs you recently');
    f.coord.updateTask(newer.id, { status: 'ready', attempts: 1, attention: 'Waiting for your approval to merge' });
    f.set(newer.id, { attention_since: now - 1000 });
    const older = make('Needs you for a while');
    f.coord.updateTask(older.id, { status: 'needs_human', attempts: 1, attention: 'The agent stopped to ask a question: "Which?". Answer it by adding details' });
    f.set(older.id, { attention_since: now - DAY });

    const names = (await f.api['features.list']({})).features.map((r) => r.name);
    assert.deepEqual(names, ['Needs you for a while', 'Needs you recently', 'Stuck one', 'Being checked', 'Being built', 'Planned first', 'Planned second', 'Finished just now', 'Finished earlier']);
    const wide = (await f.api['features.list']({ finishedDays: 30 })).features.map((r) => r.name);
    assert.equal(wide.at(-1), 'Finished long ago');
    await assert.rejects(f.api['features.list']({ finishedDays: 91 }), /finishedDays/);
  } finally { f.close(); }
});

test('features.rename refuses a name another feature has, and changes neither tasks nor their identity', async () => {
  const f = await fixture();
  try {
    const a = f.one('First piece', { feature: 'Renters can pay' });
    f.one('Second piece', { feature: 'Owners get paid' });
    const before = f.coord.getTask(a.id)!.fingerprint;
    await assert.rejects(f.api['features.rename']({ id: a.feature_id!, name: '  owners GET paid ' }), /already called "Owners get paid"/);
    await assert.rejects(f.api['features.rename']({ id: a.feature_id!, name: 'ab' }), /at least 3/);
    await assert.rejects(f.api['features.rename']({ id: `task:${a.id}`, name: 'Something' }), /not part of a feature/);
    const renamed = await f.api['features.rename']({ id: a.feature_id!, name: 'Renters can pay a deposit', outcome: 'They see a receipt.' });
    assert.deepEqual(renamed, { id: a.feature_id, projectId: f.project.id, name: 'Renters can pay a deposit', outcome: 'They see a receipt.' });
    assert.equal(f.coord.getTask(a.id)!.fingerprint, before);
    assert.equal(f.coord.addTasks(f.project.id, [{ title: 'First piece' }], 'test').duplicates[0]!.existing, a.id);
    assert.ok(f.coord.eventsSince(0, f.project.id, 50).some((e) => e.kind === 'feature.renamed'));
    // Changing only the case of its own name is allowed.
    assert.equal((await f.api['features.rename']({ id: a.feature_id!, name: 'renters can pay a deposit' })).name, 'renters can pay a deposit');
    assert.equal((await f.api['features.rename']({ id: a.feature_id!, outcome: null })).outcome, null);
  } finally { f.close(); }
});

test('features.assign moves pieces in, across and out, and deletes a feature left empty', async () => {
  const f = await fixture();
  try {
    const loose = f.one('Loose piece');
    const kept = f.one('Kept piece', { feature: 'Renters can pay' });
    const moved = f.one('Moved piece', { feature: 'Renters can pay' });
    const fingerprint = f.coord.getTask(loose.id)!.fingerprint;

    const into = await f.api['features.assign']({ taskIds: [loose.id], feature: { id: kept.feature_id! } });
    assert.equal(into.featureId, kept.feature_id);
    assert.equal(f.coord.getTask(loose.id)!.feature_id, kept.feature_id);
    assert.equal(f.coord.getTask(loose.id)!.fingerprint, fingerprint, 'grouping never clears the request identity');

    const fresh = await f.api['features.assign']({ taskIds: [moved.id], feature: { name: 'Renters get receipts', outcome: 'An email arrives.' } });
    assert.ok(fresh.featureId && fresh.featureId !== kept.feature_id);
    assert.deepEqual(fresh.removedFeatures, []);
    const across = await f.api['features.assign']({ taskIds: [kept.id, loose.id], feature: { name: 'renters GET receipts' } });
    assert.equal(across.featureId, fresh.featureId);
    assert.deepEqual(across.removedFeatures, [kept.feature_id], 'the emptied feature is deleted');
    assert.equal(f.db.prepare('SELECT 1 FROM features WHERE id = ?').get(kept.feature_id!), undefined);

    const out = await f.api['features.assign']({ taskIds: [kept.id, loose.id, moved.id], feature: null });
    assert.equal(out.featureId, null);
    assert.deepEqual(out.removedFeatures, [fresh.featureId]);
    assert.equal(f.coord.getTask(moved.id)!.feature_id, null);
    assert.equal((await f.api['features.list']({})).features.filter((r) => !r.named).length, 3);

    const race = f.coord.addTasks(f.project.id, [{ title: 'Race piece', bestOf: 2 }], 'test').created;
    const raced = await f.api['features.assign']({ taskIds: [race[1]!.id], feature: { name: 'Racing feature' } });
    assert.equal(raced.taskIds.length, 2, 'race copies move together');
    assert.ok(race.every((t) => f.coord.getTask(t.id)!.feature_id === raced.featureId));

    // Regrouping is not work on the task: old finished work must not reappear in reports as recent.
    f.set(kept.id, { status: 'done', finished_at: 1000, updated_at: 2000 });
    await f.api['features.assign']({ taskIds: [kept.id], feature: { name: 'Regrouped later' } });
    assert.equal(f.coord.getTask(kept.id)!.updated_at, 2000);

    const kinds = f.coord.eventsSince(0, f.project.id, 100).filter((e) => e.kind === 'feature.assigned');
    assert.equal(kinds.length, 6);
    await assert.rejects(f.api['features.assign']({ taskIds: ['t-missing'], feature: null }), /No task t-missing/);
    await assert.rejects(f.api['features.assign']({ taskIds: [], feature: null }), /taskIds/);
  } finally { f.close(); }
});

test('features.assign keeps every piece in one project', async () => {
  const f = await fixture();
  try {
    const mine = f.one('Mine', { feature: 'Here' });
    f.db.prepare("INSERT INTO projects VALUES ('p-other', 'Other', '/other', 'main', 1)").run();
    f.db.prepare("INSERT INTO features (id, project_id, name, name_key, created_at, updated_at) VALUES ('f-other', 'p-other', 'There', 'there', 1, 1)").run();
    await assert.rejects(f.api['features.assign']({ taskIds: [mine.id], feature: { id: 'f-other' } }), /another project/);
    f.db.prepare(`INSERT INTO tasks (id, project_id, title, prompt, fingerprint, status, tier, max_attempts, created_by, created_at, updated_at)
      VALUES ('t-other', 'p-other', 'Other', 'Other', '', 'queued', 'standard', 3, 'test', 1, 1)`).run();
    await assert.rejects(f.api['features.assign']({ taskIds: [mine.id, 't-other'], feature: null }), /different projects/);
    assert.equal(f.coord.getTask(mine.id)!.feature_id, mine.feature_id);
  } finally { f.close(); }
});

test('features.scorecard counts finished features per week, start to finish, first tries and spend', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const finish = (id: string, created: number, finished: number, attempts = 1) => {
      f.coord.updateTask(id, { status: 'done', attempts, finished_at: finished });
      f.set(id, { created_at: created });
    };
    const a1 = f.one('A one', { feature: 'Feature A' }), a2 = f.one('A two', { feature: 'Feature A' });
    finish(a1.id, now - 10 * DAY, now - 9 * DAY);
    finish(a2.id, now - 10 * DAY, now - 8 * DAY);
    const b = f.one('B one', { feature: 'Feature B' });
    finish(b.id, now - 3 * DAY, now - DAY, 2);
    const c = f.one('Ungrouped C');
    finish(c.id, now - 6 * DAY, now - 2 * DAY);
    const d = f.one('D one', { feature: 'Feature D' });
    finish(d.id, now - 50 * DAY, now - 40 * DAY);
    const e1 = f.one('E one', { feature: 'Feature E' }), e2 = f.one('E two', { feature: 'Feature E' });
    finish(e1.id, now - 2 * DAY, now - DAY);
    f.coord.updateTask(e2.id, { status: 'ready', attempts: 1, attention: 'Waiting for your approval to merge' });
    f.set(e2.id, { attention_since: now - 3600_000 });
    const g = f.one('Canceled G');
    f.coord.control(g.id, 'cancel', 'you');

    f.run(e1.id, { status: 'succeeded', cost: 0, startedAt: now - 2 * DAY });
    for (const id of [a1.id, a2.id, c.id]) f.run(id, { status: 'succeeded', cost: 1, startedAt: now - 5 * DAY });
    f.run(b.id, { status: 'failed', cost: 0.5, startedAt: now - 2 * DAY });
    f.run(b.id, { status: 'succeeded', attempt: 2, cost: 1, startedAt: now - 2 * DAY });
    f.run(g.id, { status: 'stopped', cost: 2, startedAt: now - DAY });

    const s = await f.api['features.scorecard']({ project: f.project.id });
    assert.equal(s.weeks.length, 4);
    assert.deepEqual(s.weeks.map((w) => w.finished), [0, 0, 1, 2]);
    assert.ok(s.weeks[0]!.start < s.weeks[3]!.start && Math.abs(s.weeks[3]!.end - s.generatedAt) < 5);
    assert.equal(s.startToFinish.sample, 3);
    assert.equal(s.startToFinish.median, 2 * DAY);
    assert.equal(s.startToFinish.low, 2 * DAY);
    assert.equal(s.startToFinish.high, 3 * DAY);
    assert.deepEqual(s.firstTry, { rate: 2 / 3, sample: 3 });
    assert.deepEqual(s.waitingOnYou, { count: 1, oldestSince: now - 3600_000 });
    assert.equal(s.spent, 6.5);
    assert.equal(s.thrownAway.usd, 2.5, 'canceled work and the failed attempt of finished work');
    assert.equal(s.thrownAway.share, 2.5 / 6.5);
    assert.equal(s.costPerFinished, 4.5 / 3);
    assert.equal(s.estimated, false);
    assert.equal(s.coverage?.cost.reported.runs, 7);
    f.run(e2.id, { status: 'succeeded' });
    const partial = await f.api['features.scorecard']({ project: f.project.id });
    assert.equal(partial.spent, 6.5);
    assert.equal(partial.coverage?.cost.unknown.runs, 1);
    assert.equal(partial.costPerFinished, 4.5 / 3);
    assert.equal(partial.thrownAway.share, null);
  } finally { f.close(); }
});

test('feature cost isolates finished pieces from planning, active work, race losers and unrelated gaps', async () => {
  const f = await fixture();
  try {
    const [winner, rival] = f.add([{ title: 'Race', bestOf: 2 }]);
    const active = f.one('Active');
    const done = f.one('Done piece', { feature: 'Still open' });
    f.one('Queued piece', { feature: 'Still open' });
    for (const task of [winner!, done]) f.coord.updateTask(task.id, { status: 'done', attempts: 1, finished_at: Date.now() });
    f.coord.control(rival!.id, 'cancel', 'you');
    f.coord.updateTask(active.id, { status: 'running', attempts: 1 });
    f.run(winner!.id, { status: 'succeeded', cost: 3 });
    f.run(winner!.id, { status: 'succeeded', role: 'review', cost: 2 });
    f.run(rival!.id, { status: 'stopped', cost: 7 });
    f.run(active.id, { cost: 11 });
    f.run(`plan:${f.project.id}`, { status: 'succeeded', role: 'plan', cost: 13, provenance: 'estimated' });
    const card = await f.api['features.scorecard']({});
    assert.equal(card.firstTry.sample, 1);
    assert.equal(card.spent, 36);
    assert.equal(card.estimated, true);
    assert.equal(card.coverage?.incompleteTasks, 1);
    assert.equal(card.coverage?.unfinished, 1);
    assert.equal(card.thrownAway.share, null);
    assert.equal(card.costPerFinished, 5);
    assert.equal(card.costPerFinishedEstimated, false);
    f.run(winner!.id, { status: 'succeeded', role: 'review', cost: 1, provenance: 'mixed' });
    const estimated = await f.api['features.scorecard']({});
    assert.equal(estimated.costPerFinished, 6);
    assert.equal(estimated.costPerFinishedEstimated, true);
    f.run(winner!.id, { status: 'succeeded', role: 'review' });
    const missing = await f.api['features.scorecard']({});
    assert.equal(missing.costPerFinished, null);
    assert.equal(missing.costPerFinishedEstimated, false);
  } finally { f.close(); }
});

test('feature cost needs every piece, even beyond the display limit or across the window boundary', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const pieces = f.add(Array.from({ length: 21 }, (_, i) => ({ title: `Piece ${i}`, feature: 'All pieces' })));
    const oldest = pieces[0]!;
    for (const [i, piece] of pieces.entries()) {
      f.set(piece.id, { status: 'done', created_at: now - 31 * DAY, finished_at: now - (21 - i) * DAY, attempts: 1 });
      if (i) f.run(piece.id, { status: 'succeeded', startedAt: now - (22 - i) * DAY, cost: 1 });
    }
    const card = () => f.api['features.scorecard']({ project: f.project.id });
    assert.equal((await card()).costPerFinished, null, 'missing oldest attempt');
    f.run(oldest.id, { status: 'succeeded', startedAt: now - 22 * DAY, cost: 2 });
    assert.equal((await card()).costPerFinished, 22);
    f.set(oldest.id, { finished_at: now - 29 * DAY });
    f.db.prepare('UPDATE runs SET started_at = ? WHERE task_id = ?').run(now - 30 * DAY, oldest.id);
    const split = await card();
    assert.equal(split.firstTry.sample, 1);
    assert.equal(split.coverage?.incompleteTasks, 0, 'every task that finished in this window has its run');
    assert.equal(split.spent, 20);
    assert.equal(split.costPerFinished, null, 'the feature also contains a piece from before this window');
  } finally { f.close(); }
});

test('features.scorecard leaves percentiles empty with too few samples', async () => {
  const f = await fixture();
  try {
    const empty = await f.api['features.scorecard']({});
    assert.deepEqual(empty.startToFinish, { median: null, low: null, high: null, sample: 0 });
    assert.deepEqual(empty.firstTry, { rate: null, sample: 0 });
    assert.equal(empty.costPerFinished, null);
    assert.deepEqual(empty.thrownAway, { usd: 0, share: null });
    const t = f.one('Only one', { feature: 'Only feature' });
    f.coord.updateTask(t.id, { status: 'done', attempts: 1, finished_at: Date.now() });
    const one = await f.api['features.scorecard']({});
    assert.equal(one.startToFinish.sample, 1);
    assert.equal(one.costPerFinished, null);
    assert.equal(one.coverage?.incompleteTasks, 1);
    assert.ok(one.startToFinish.median !== null);
    assert.equal(one.startToFinish.low, null);
    assert.equal(one.startToFinish.high, null);
  } finally { f.close(); }
});

test('features.digest lists what changed since a moment, from stored task times', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const p = f.one('P piece', { feature: 'Finished P' });
    f.coord.updateTask(p.id, { status: 'done', attempts: 1, finished_at: now - DAY });
    f.set(p.id, { created_at: now - 5 * DAY });
    const q = f.one('Q piece', { feature: 'Asking Q' });
    f.coord.updateTask(q.id, { status: 'needs_human', attempts: 1, attention: 'The agent stopped to ask a question: "Which plan?". Answer it by adding details' });
    f.set(q.id, { created_at: now - 5 * DAY, attention_since: now - 3600_000 });
    const r = f.one('R piece', { feature: 'Failed R' });
    f.coord.updateTask(r.id, { status: 'failed', attempts: 2, last_error: 'build broke', finished_at: now - 3 * 3600_000 });
    f.set(r.id, { created_at: now - 5 * DAY, attention_since: now - 3 * 3600_000 });
    f.one('S piece', { feature: 'Started S' });
    const t = f.one('T piece', { feature: 'Waiting T' });
    f.coord.updateTask(t.id, { status: 'needs_human', attempts: 1, attention: 'The agent stopped to ask a question: "Old?". Answer it by adding details' });
    f.set(t.id, { created_at: now - 9 * DAY, attention_since: now - 5 * DAY });
    const u = f.one('U piece', { feature: 'Finished long ago U' });
    f.coord.updateTask(u.id, { status: 'done', attempts: 1, finished_at: now - 40 * DAY });
    f.set(u.id, { created_at: now - 41 * DAY });
    const v = f.one('V piece', { feature: 'Finished twenty days ago V' });
    f.coord.updateTask(v.id, { status: 'done', attempts: 1, finished_at: now - 20 * DAY });
    f.set(v.id, { created_at: now - 21 * DAY });

    const d = await f.api['features.digest']({ since: now - 2 * DAY });
    assert.equal(d.since, now - 2 * DAY);
    assert.deepEqual(d.finished.map((i) => i.name), ['Finished P']);
    assert.equal(d.finished[0]!.at, now - DAY);
    assert.equal(d.finished[0]!.projectName, f.project.name);
    assert.deepEqual(d.needsYou.map((i) => [i.name, i.why]), [['Asking Q', 'Which plan?']]);
    assert.deepEqual(d.stuck.map((i) => [i.name, i.why]), [['Failed R', 'build broke']]);
    assert.deepEqual(d.started.map((i) => i.name), ['Started S']);

    const clamped = await f.api['features.digest']({ since: now - 60 * DAY, project: f.project.id });
    assert.ok(clamped.since >= now - 30 * DAY && clamped.since <= clamped.generatedAt - 30 * DAY + 5);
    assert.ok(!clamped.finished.some((i) => i.name === 'Finished long ago U'));
    assert.ok(clamped.finished.some((i) => i.name === 'Finished twenty days ago V'));
    assert.deepEqual(clamped.needsYou.map((i) => i.name), ['Asking Q', 'Waiting T']);

    for (let i = 0; i < 22; i++) f.one(`Many ${i}`, { feature: `Many features ${i}` });
    const capped = await f.api['features.digest']({ since: now - 2 * DAY });
    assert.equal(capped.started.length, 20);
    assert.ok(capped.started.every((item, i, all) => i === 0 || all[i - 1]!.at >= item.at), 'newest first');
  } finally { f.close(); }
});

function png(width: number, pad = 0): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(2, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * 2);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)),
    ...(pad ? [chunk('prVt', Buffer.alloc(pad))] : []), chunk('IEND', Buffer.alloc(0))]);
}

function evidence(projectId: string, taskId: string, file: string, machineId = HUB): DeviceEvidence {
  const at = new Date().toISOString();
  return {
    kind: 'yardmaster.device-evidence', version: 1, requestId: randomUUID(), projectId, taskId, commit: null, requirement: 'simulator',
    status: { code: 'passed', simulator: 'passed', physical: 'untested', overall: 'passed' }, artifact: null,
    environment: { machineId, os: 'macOS 26', arch: 'arm64', xcode: null },
    device: { kind: 'simulator', name: 'Test phone', model: 'iPhone 16', modelIdentifier: null, runtime: 'iOS 18.0', runtimeIdentifier: 'ios-18', udid: 'SIM-1', createdByYardmaster: true },
    deviceApp: null, checks: [], files: [{ path: file, sha256: 'a'.repeat(64), kind: 'screenshot' }], omitted: [], lease: null,
    startedAt: at, completedAt: at, summary: 'Launched and captured the first screen.',
  };
}

test('a pipe put where a screenshot was is refused at once, never waited on', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ym-shot-fifo-'));
  try {
    const fifo = join(dir, 'shot.png');
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
    // A child process with a time limit, so an open that waits for a writer fails the test instead of hanging it.
    const script = `import { openScreenshot } from ${JSON.stringify(new URL('../src/features.ts', import.meta.url).href)};
      process.stdout.write(JSON.stringify(openScreenshot(process.argv[1], false)));`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, fifo], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(run.signal, null, `the open returned on its own: ${run.stderr}`);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { state: 'unavailable', reason: 'missing' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('features.screenshot serves only real image files inside the hub evidence folder', async () => {
  const f = await fixture();
  try {
    const runs = join(f.box.home, 'service-runs');
    const shot = (name: string, bytes?: Buffer) => {
      const dir = join(runs, randomUUID());
      mkdirSync(dir, { recursive: true });
      const file = join(dir, name);
      if (bytes) writeFileSync(file, bytes);
      return file;
    };
    const ok = f.one('Has a screenshot', { feature: 'Renters see the home screen' });
    const okFile = shot('launch.png', png(100));
    recordDeviceEvidence(f.db, evidence(f.project.id, ok.id, okFile), null);
    f.coord.updateTask(ok.id, { status: 'done', attempts: 1, finished_at: Date.now() });
    const ready = await f.api['features.screenshot']({ taskId: ok.id });
    assert.equal(ready.state, 'ready');
    if (ready.state === 'ready') {
      assert.ok(ready.dataUri.startsWith('data:image/png;base64,'));
      assert.deepEqual(Buffer.from(ready.dataUri.slice('data:image/png;base64,'.length), 'base64'), readFileSync(okFile));
      assert.equal(ready.label, 'iPhone 16, iOS 18.0');
      assert.ok(ready.capturedAt);
    }
    const row = rowNamed((await f.api['features.list']({})).features, 'Renters see the home screen');
    assert.equal(row.screenshotTaskId, ok.id);
    assert.equal(row.pieces[0]!.hasScreenshot, true);

    const outside = join(f.box.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.png'), png(100));
    const linked = shot('linked.png');
    symlinkSync(join(outside, 'secret.png'), linked);
    const escaped = f.one('Symlink escape');
    recordDeviceEvidence(f.db, evidence(f.project.id, escaped.id, linked), null);
    assert.deepEqual(await f.api['features.screenshot']({ taskId: escaped.id }), { state: 'unavailable', reason: 'missing' });
    const linkedDir = join(runs, 'linked-dir');
    symlinkSync(outside, linkedDir);
    const viaDir = f.one('Folder link escape');
    recordDeviceEvidence(f.db, evidence(f.project.id, viaDir.id, join(linkedDir, 'secret.png')), null);
    assert.deepEqual(await f.api['features.screenshot']({ taskId: viaDir.id }), { state: 'unavailable', reason: 'missing' });
    const notInside = f.one('Outside path');
    recordDeviceEvidence(f.db, evidence(f.project.id, notInside.id, join(outside, 'secret.png')), null);
    assert.deepEqual(await f.api['features.screenshot']({ taskId: notInside.id }), { state: 'unavailable', reason: 'missing' });
    assert.equal(rowNamed((await f.api['features.list']({})).features, 'Symlink escape').pieces[0]!.hasScreenshot, false);

    const missing = f.one('Missing file');
    recordDeviceEvidence(f.db, evidence(f.project.id, missing.id, shot('gone.png')), null);
    assert.deepEqual(await f.api['features.screenshot']({ taskId: missing.id }), { state: 'unavailable', reason: 'missing' });
    const remote = f.one('Remote evidence');
    recordDeviceEvidence(f.db, evidence(f.project.id, remote.id, okFile, 'm-elsewhere'), null);
    assert.deepEqual(await f.api['features.screenshot']({ taskId: remote.id }), { state: 'unavailable', reason: 'remote' });
    const none = f.one('No evidence');
    assert.deepEqual(await f.api['features.screenshot']({ taskId: none.id }), { state: 'unavailable', reason: 'none' });
    const notImage = f.one('Not an image');
    recordDeviceEvidence(f.db, evidence(f.project.id, notImage.id, shot('fake.png', Buffer.from('not a picture'))), null);
    assert.deepEqual(await f.api['features.screenshot']({ taskId: notImage.id }), { state: 'unavailable', reason: 'missing' });

    const big = f.one('Too large');
    recordDeviceEvidence(f.db, evidence(f.project.id, big.id, shot('big.png', png(500, 1_600_000))), null);
    assert.deepEqual(await f.api['features.screenshot']({ taskId: big.id }), { state: 'unavailable', reason: 'too-large' });
    await assert.rejects(f.api['features.screenshot']({ taskId: '../etc' }), /task id/);
  } finally { f.close(); }
});

test('a wide screenshot is served as a smaller copy and the evidence folder is never written', { skip: process.platform !== 'darwin' && 'sips runs on macOS only' }, async () => {
  const f = await fixture();
  try {
    const dir = join(f.box.home, 'service-runs', randomUUID());
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'wide.png');
    const original = png(2000);
    writeFileSync(file, original);
    const t = f.one('Wide screenshot');
    recordDeviceEvidence(f.db, evidence(f.project.id, t.id, file), null);
    const shot = await f.api['features.screenshot']({ taskId: t.id });
    assert.equal(shot.state, 'ready');
    if (shot.state !== 'ready') return;
    const served = Buffer.from(shot.dataUri.slice('data:image/png;base64,'.length), 'base64');
    assert.equal(served.readUInt32BE(16), 960);
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(readdirSync(dir), ['wide.png']);
    assert.equal(readdirSync(join(f.box.home, 'cache', 'screenshots')).length, 1);
    await f.api['features.screenshot']({ taskId: t.id });
    assert.equal(readdirSync(join(f.box.home, 'cache', 'screenshots')).length, 1, 'the smaller copy is made once');
  } finally { f.close(); }
});

test('two requests for the same wide screenshot share one smaller copy, and errors never show hub paths', { skip: process.platform !== 'darwin' && 'sips runs on macOS only' }, async () => {
  const f = await fixture();
  try {
    const dir = join(f.box.home, 'service-runs', randomUUID());
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'wide.png');
    writeFileSync(file, png(1800));
    const t = f.one('Wide screenshot twice');
    recordDeviceEvidence(f.db, evidence(f.project.id, t.id, file), null);
    const [a, b] = await Promise.all([f.api['features.screenshot']({ taskId: t.id }), f.api['features.screenshot']({ taskId: t.id })]);
    assert.equal(a.state, 'ready');
    assert.deepEqual(b, a);
    assert.deepEqual(readdirSync(join(f.box.home, 'cache', 'screenshots')).length, 1, 'one copy and no temporary files left');

    // A cache folder the hub cannot use fails the request without naming where the hub keeps its files.
    const other = join(dir, 'other.png');
    writeFileSync(other, png(1900));
    const u = f.one('Wide screenshot, broken cache');
    recordDeviceEvidence(f.db, evidence(f.project.id, u.id, other), null);
    rmSync(join(f.box.home, 'cache'), { recursive: true, force: true });
    writeFileSync(join(f.box.home, 'cache'), 'not a folder');
    await assert.rejects(f.api['features.screenshot']({ taskId: u.id }), (err: Error) => {
      assert.doesNotMatch(err.message, /\//);
      assert.match(err.message, /could not be read on the hub/);
      return true;
    });
  } finally { f.close(); }
});

test('landing records when finished work reached the owner branch', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const a = f.one('Landed A', { feature: 'Renters can land' }), b = f.one('Landed B', { feature: 'Renters can land' });
    const late = f.one('Finished during the move', { feature: 'Later feature' });
    const open = f.one('Still open', { feature: 'Later feature' });
    f.coord.updateTask(a.id, { status: 'done', attempts: 1, finished_at: now - 2000 });
    f.coord.updateTask(b.id, { status: 'done', attempts: 1, finished_at: now - 1500 });
    f.coord.updateTask(late.id, { status: 'done', attempts: 1, finished_at: now });
    assert.deepEqual(await f.api['features.landed']({ projectId: f.project.id, finishedBefore: now - 1000 }), { landed: 2 });
    assert.ok(f.coord.getTask(a.id)!.landed_at);
    assert.equal(f.coord.getTask(late.id)!.landed_at, null);
    assert.equal(f.coord.getTask(open.id)!.landed_at, null);
    const rows = (await f.api['features.list']({})).features;
    assert.ok(rowNamed(rows, 'Renters can land').landedAt);
    assert.equal(rowNamed(rows, 'Later feature').landedAt, null);
    assert.ok(f.coord.eventsSince(0, f.project.id, 50).some((e) => e.kind === 'feature.landed'));
    assert.deepEqual(await f.api['features.landed']({ projectId: f.project.id, finishedBefore: now - 1000 }), { landed: 0 }, 'repeating is safe');
    await assert.rejects(f.api['features.landed']({ projectId: 'p-nope' }), /Unknown project/);
  } finally { f.close(); }
});

test('paired workers cannot call any features method', async () => {
  const f = await fixture();
  try {
    const store = new PairingStore(f.db, { ownerId: 'personal' });
    const invite = store.createInvitation({ kind: 'owner', ownerId: 'personal' }, { projectId: f.project.id });
    const { identity } = store.redeemInvitation(invite.code, 'm-worker');
    const t = f.one('Worker target', { feature: 'Workers stay out' });
    const calls: [string, unknown][] = [
      ['features.list', { project: f.project.id }], ['features.rename', { id: t.feature_id, name: 'Taken over' }],
      ['features.assign', { taskIds: [t.id], feature: null }], ['features.scorecard', {}], ['features.digest', { since: 0 }],
      ['features.screenshot', { taskId: t.id }], ['features.landed', { projectId: f.project.id }],
    ];
    for (const [method, params] of calls) assert.throws(() => authorizeWorkerRpc(f.coord, identity, method, params), /denied/i, method);
  } finally { f.close(); }
});
