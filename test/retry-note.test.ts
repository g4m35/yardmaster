import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { getAdapter } from '../src/adapters/index.ts';
import { buildMethods, localClient, type Client } from '../src/api.ts';
import { loadConfig } from '../src/config.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb, type Db } from '../src/db.ts';
import { listLessons } from '../src/lessons.ts';
import { runAttempt, Semaphore } from '../src/runner.ts';
import type { Task } from '../src/types.ts';
import { sandbox, sh } from './helpers.ts';

const NOTE = 'Use the existing date helper instead of adding a library.';
const cli = (box: ReturnType<typeof sandbox>, args: string[], cwd = box.repo) =>
  spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), ...args], {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, YARDMASTER_HOME: box.home, YARDMASTER_HUB: '', YARDMASTER_TOKEN: '', NO_COLOR: '1' },
  });
const handoff = (repo: string) => JSON.stringify({
  sessionId: 'session:test', sessionGeneration: 1, machineId: 'm-hub', agent: 'native', cwd: repo, branch: 'editor-change', sha: 'a'.repeat(40),
});

async function fixture() {
  const box = sandbox();
  const db: Db = openDb(join(box.home, 'yardmaster.db'));
  const coord = new Coordinator(db);
  const client: Client = localClient(buildMethods(coord, { machineId: 'm-hub' }));
  const project = await coord.registerProject(box.repo);
  /** A task as the runner leaves it after giving up: failed, with what went wrong for the next attempt. */
  const stopped = (status: 'failed' | 'needs_human' = 'failed', title = 'Format the invoice dates') => {
    const t = coord.addTasks(project.id, [{ title, prompt: 'Format dates as ISO 8601' }], 'test', { force: true }).created[0]!;
    return coord.updateTask(t.id, { status, attempts: 3, max_attempts: 3, attention: 'Gave up after 3 attempts.', last_error: 'tests failed',
      retry_note: 'The tests failed: expected 2026-12-03.', error_fp: 'fp-tests', same_error_count: 2, finished_at: Date.now() });
  };
  const events = (id: string) => coord.eventsSince(0, project.id, 200, id).map((e) => e.kind);
  return { box, db, coord, client, project, stopped, events };
}

/** Everything a failed control could have changed: the task row, its events and the project's lessons. */
const snapshot = (coord: Coordinator, t: Task, projectId: string) => ({
  task: coord.getTask(t.id), events: coord.eventsSince(0, projectId, 500, t.id).length, lessons: listLessons(coord, projectId, true).length,
});

test('a retry with a note queues the task with the note attached to its next attempt, in one call', async () => {
  const f = await fixture();
  try {
    const t = f.stopped();
    const next = await f.client['task.control']({ id: t.id, action: 'retry', by: 'you', note: `  ${NOTE}\n` });
    assert.equal(next.status, 'queued');
    assert.equal(next.retry_note, `you says: ${NOTE}`);
    assert.equal(next.attention, null);
    assert.equal(next.error_fp, null);
    assert.equal(next.same_error_count, 0);
    assert.equal(next.max_attempts, 4, 'the retry gets one more attempt');
    const retried = f.coord.eventsSince(0, f.project.id, 200, t.id).filter((e) => e.kind === 'task.retry');
    assert.equal(retried.length, 1);
    assert.match(retried[0]!.message, /with a note: Use the existing date helper/);
    assert.ok(listLessons(f.coord, f.project.id).some((l) => l.source === 'you' && l.text === NOTE), 'the note teaches later work like a redirect does');
  } finally { f.db.close(); }
});

test('a retry without a note behaves exactly as before', async () => {
  const f = await fixture();
  try {
    const t = f.stopped();
    const next = await f.client['task.control']({ id: t.id, action: 'retry', by: 'you' });
    assert.equal(next.status, 'queued');
    assert.equal(next.retry_note, 'The tests failed: expected 2026-12-03.', 'the last attempt\'s notes are kept for the next one');
    assert.equal(next.max_attempts, 4);
    assert.equal(listLessons(f.coord, f.project.id, true).length, 0);
    const retried = f.coord.eventsSince(0, f.project.id, 200, t.id).filter((e) => e.kind === 'task.retry');
    assert.deepEqual(retried.map((e) => e.message), [`you asked to retry "${t.title}"`]);
  } finally { f.db.close(); }
});

test('a retry with a note that fails part way changes nothing', async () => {
  const f = await fixture();
  try {
    const t = f.stopped();
    const before = snapshot(f.coord, t, f.project.id);
    const event = f.coord.event.bind(f.coord);
    let midway: Task | null = null;
    f.coord.event = (...args: Parameters<Coordinator['event']>) => {
      if (args[3] === 'task.retry') { midway = f.coord.getTask(t.id); throw new Error('disk full'); }
      return event(...args);
    };
    await assert.rejects(f.client['task.control']({ id: t.id, action: 'retry', by: 'you', note: NOTE }), /disk full/);
    // The failure came after both writes, so this proves they were undone together.
    assert.equal(midway!.status, 'queued');
    assert.equal(midway!.retry_note, `you says: ${NOTE}`);
    assert.deepEqual(snapshot(f.coord, t, f.project.id), before, 'neither the restart nor the note happened');
  } finally { f.db.close(); }
});

test('a retry with a note on a native handoff fails like a redirect, and nothing changes', async () => {
  const f = await fixture();
  try {
    const t = f.stopped();
    f.db.prepare('UPDATE tasks SET native_handoff = ? WHERE id = ?').run(handoff(f.box.repo), t.id);
    const native = f.coord.getTask(t.id)!;
    const before = snapshot(f.coord, native, f.project.id);
    await assert.rejects(f.client['task.control']({ id: t.id, action: 'retry', by: 'you', note: NOTE }), /Make the change in your native client, then take this task again by id and resubmit/);
    await assert.rejects(f.client['task.control']({ id: t.id, action: 'redirect', by: 'you', note: NOTE }), /Make the change in your native client, then take this task again by id and resubmit/);
    assert.deepEqual(snapshot(f.coord, native, f.project.id), before);
    // Without a note, a native task is retried as before: it waits for the native client to resubmit.
    const next = await f.client['task.control']({ id: t.id, action: 'retry', by: 'you' });
    assert.equal(next.status, 'queued');
    assert.equal(JSON.parse(next.native_handoff!).sha, null);
    assert.match(next.attention!, /Take this task again by id in your native client/);
  } finally { f.db.close(); }
});

test('a retry with a note on a task that cannot be retried fails and changes nothing', async () => {
  const f = await fixture();
  try {
    const t = f.coord.updateTask(f.stopped().id, { status: 'running', finished_at: null });
    const before = snapshot(f.coord, t, f.project.id);
    await assert.rejects(f.client['task.control']({ id: t.id, action: 'retry', by: 'you', note: NOTE }), /only stopped tasks can be retried/);
    assert.deepEqual(snapshot(f.coord, t, f.project.id), before);
  } finally { f.db.close(); }
});

test('guidance for a stopped task takes the same path as a retry with a note', async () => {
  const f = await fixture();
  try {
    const viaRedirect = f.stopped('needs_human', 'Format the invoice dates');
    const viaRetry = f.stopped('needs_human', 'Format the receipt dates');
    const a = f.coord.control(viaRedirect.id, 'redirect', 'you', NOTE);
    const b = f.coord.control(viaRetry.id, 'retry', 'you', NOTE);
    const fields = (t: Task) => ({ status: t.status, retry_note: t.retry_note, attention: t.attention, error_fp: t.error_fp, same_error_count: t.same_error_count,
      max_attempts: t.max_attempts, control: t.control, assignee: t.assignee, not_before: t.not_before });
    assert.deepEqual(fields(a), fields(b));
    assert.equal(a.status, 'queued');
    assert.equal(a.retry_note, `you says: ${NOTE}`);
    // A failure part way leaves a stopped task as it was for a redirect too.
    const third = f.stopped('needs_human', 'Format the order dates');
    const before = snapshot(f.coord, third, f.project.id);
    f.coord.event = () => { throw new Error('disk full'); };
    assert.throws(() => f.coord.control(third.id, 'redirect', 'you', 'Keep the old date format for exports.'), /disk full/);
    assert.deepEqual(snapshot(f.coord, third, f.project.id), before);
  } finally { f.db.close(); }
});

test('only valid notes pass the RPC boundary and all 4000 characters reach the next attempt', async (test) => {
  const f = await fixture();
  try {
    const t = f.stopped();
    const before = snapshot(f.coord, t, f.project.id);
    await assert.rejects(f.client['task.control']({ id: t.id, action: 'retry', by: 'you', note: ' \n ' }), /Write the note, or leave it out to try the task again without one/);
    await assert.rejects(f.client['task.control']({ id: t.id, action: 'retry', by: 'you', note: 'x'.repeat(4001) }), /Invalid input for task\.control/);
    assert.deepEqual(snapshot(f.coord, t, f.project.id), before);
    const lastSentence = 'Keep the original format when exporting invoices.';
    const note = 'y'.repeat(3999 - lastSentence.length) + '\n' + lastSentence;
    const next = await f.client['task.control']({ id: t.id, action: 'retry', by: 'you', note });
    assert.equal(next.status, 'queued');
    const stored = f.coord.getTask(t.id)!.retry_note;
    const adapter = getAdapter('mock')!;
    const build = adapter.build;
    let prompt = '';
    test.mock.method(adapter, 'build', (input: Parameters<typeof build>[0]) => {
      prompt = input.prompt;
      return build(input);
    });
    const claim = f.coord.claimNext({ machineId: 'm-hub', agents: ['mock'], repos: { [f.project.id]: f.box.repo }, runningByAgent: {} });
    assert.ok(claim);
    await runAttempt({
      api: f.client, task: claim.task, project: f.project, machineId: 'm-hub', agent: 'mock', model: null,
      repoPath: f.box.repo, config: loadConfig(f.box.repo), startPoint: sh(f.box.repo, 'git', ['rev-parse', 'HEAD']),
      verifySlots: new Semaphore(1),
    });
    assert.deepEqual({ storedInFull: stored === `you says: ${note}`, promptHasLastSentence: prompt.includes(lastSentence) },
      { storedInFull: true, promptHasLastSentence: true });
  } finally { f.db.close(); }
});

test('ym retry --note sends the note with the retry', async () => {
  const f = await fixture();
  const t = f.stopped();
  f.db.close();
  const empty = cli(f.box, ['retry', t.id, '--note']);
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /Pass the note after --note/);
  const done = cli(f.box, ['retry', t.id, '--note', NOTE]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /is now Waiting, with your note for its next attempt/);
  const db = openDb(join(f.box.home, 'yardmaster.db'));
  try {
    assert.equal(new Coordinator(db).getTask(t.id)!.retry_note, `you says: ${NOTE}`);
  } finally { db.close(); }
  const help = cli(f.box, ['retry', t.id, '--note', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /ym retry <id> \[--note "\.\.\."\]/);
});

for (const [mode, note] of [
  ['inline equals', 'Use FOO=bar for the test'],
  ['several inline equals', 'Use FOO=BAR=BAZ and EMPTY='],
  ['a leading dash', '-avoid the new API'],
] as const) {
  test(`ym retry preserves a note with ${mode}`, async () => {
    const f = await fixture();
    const t = f.stopped();
    f.db.close();
    const args = mode === 'a leading dash' ? ['--note', note] : [`--note=${note}`];
    const done = cli(f.box, ['retry', t.id, ...args]);
    assert.equal(done.status, 0, done.stderr);
    const db = openDb(join(f.box.home, 'yardmaster.db'));
    try {
      assert.equal(new Coordinator(db).getTask(t.id)!.retry_note, `you says: ${note}`);
    } finally { db.close(); }
  });
}

for (const option of ['--help', '--repo', '-j', '--']) {
  test(`ym retry --note followed by ${option} is a missing note, never a note that is an option`, async () => {
    const f = await fixture();
    const t = f.stopped();
    const before = snapshot(f.coord, t, f.project.id);
    f.db.close();
    cli(f.box, ['retry', t.id, '--note', option, ...(option === '--repo' ? [f.box.repo] : [])]);
    const db = openDb(join(f.box.home, 'yardmaster.db'));
    try {
      assert.deepEqual(snapshot(new Coordinator(db), t, f.project.id), before);
    } finally { db.close(); }
  });
}

test('a switch that takes no value never swallows the option after it', async () => {
  const f = await fixture();
  const t = f.stopped();
  f.db.close();
  // --invitation is a switch the parser has no list entry for; the option after it must stay an option.
  const result = cli(f.box, ['--json', 'status', '--invitation', '--repo', f.box.repo], f.box.home);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).attention.some((item: Task) => item.id === t.id));
});

test('an existing inline --repo value and boolean --json flag still work together', async () => {
  const f = await fixture();
  const t = f.stopped();
  f.db.close();
  const result = cli(f.box, ['--json', 'status', `--repo=${f.box.repo}`], f.box.home);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).attention.some((item: Task) => item.id === t.id));
});
