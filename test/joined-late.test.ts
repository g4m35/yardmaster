import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { joinFleet } from '../src/fleet-client.ts';
import type { HubOptions } from '../src/hub.ts';
import { paths } from '../src/paths.ts';
import { cannotDeliver, placeWait } from '../src/placement.ts';
import { sendBundle } from '../src/transport.ts';
import { joinedWorld, keptFiles, MB, mock, nextHub } from './joined-harness.ts';
import { settleTasks, sh, until } from './helpers.ts';

/** Finished work that takes long to reach the hub, or cannot reach it any more. */

const LONG_AGO = 12 * 60_000;

/** A computer that reaches the hub directly, and finished tasks of which it has the work. */
async function finishing(t: TestContext, options: HubOptions = {}) {
  const w = await joinedWorld(t, options), { coord } = w.hub;
  const { hub, code, hubKey } = await w.invite();
  const { token } = (await joinFleet({ hub, code, hubKey, machineId: 'm-box' })).projects[0]!;
  const { id: credential } = (await w.hub.client['fleet.devices']({})).credentials[0]!;
  coord.heartbeatMachine('m-box', 'box', { ...coord.getMachine('m-hub')!.info, agents: [], repos: {} });
  const copy = w.clone('box');
  const task = (folder: string, bytes = 1000) => {
    const { id } = coord.addTasks(w.project.id, [mock(`Fill ${folder}`, `@mock write ${folder}/again.txt yes`, [`${folder}/**`], { agent: 'nobody' })], 'you').created[0]!;
    const branch = `yardmaster/${id}`, file = join(w.root, `${folder}.bundle`);
    sh(copy, 'git', ['checkout', '-q', '-b', branch, 'main']);
    mkdirSync(join(copy, folder));
    writeFileSync(join(copy, folder, 'file.bin'), randomBytes(bytes));
    sh(copy, 'sh', ['-c', `git add -A && git commit -qm work && git bundle create -q ${file} ${branch} ^main`]);
    const head = sh(copy, 'git', ['rev-parse', 'HEAD']);
    coord.db.prepare("UPDATE tasks SET status = 'verifying', assignee = 'machine:m-box', machine_id = 'm-box', generation = 1, branch = ?, head_sha = ?, lease_until = ? WHERE id = ?").run(branch, head, Date.now() + 60_000, id);
    return { id, branch, head, file, size: statSync(file).size,
      ready: (ago: number) => coord.updateTask(id, { status: 'ready', ready_at: Date.now() - ago, lease_until: null }),
      now: () => coord.getTask(id)!,
      send: (said: string[] = [], signal = AbortSignal.timeout(40_000)) => sendBundle({ url: w.hub.url, token }, `/api/tasks/${id}/bundle?${new URLSearchParams({ branch, machine: 'm-box', head, generation: '1' })}`, file, signal, { say: (line) => said.push(line) }) };
  };
  return { ...w, coord, task, revoke: () => w.hub.client['fleet.revoke']({ id: credential }) };
}

/** Every part of an upload takes this long. */
function slowly(t: TestContext, ms: number): void {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = (url, init) => {
    if (init?.method !== 'POST' || !/bundle$/.test(new URL(String(url)).pathname)) return real(url, init);
    const each = new TransformStream<Uint8Array, Uint8Array>({ async transform(part, c) { await delay(ms); c.enqueue(part); } });
    return real(url, { ...init, body: (init.body as unknown as ReadableStream<Uint8Array>).pipeThrough(each) } as RequestInit);
  };
}

const arrived = () => keptFiles().reduce((n, name) => n + statSync(join(paths.transfers(), name)).size, 0);
const port = (url: string) => Number(new URL(url).port);

test('work that needs longer than the limit to arrive, and to be taken, is not called missing', { timeout: 60_000 }, async (t) => {
  const missingMs = 1_500, w = await finishing(t, { transfers: { missingMs } }), work = w.task('slow', 2 * MB);
  slowly(t, 120);
  const held = Promise.withResolvers<void>(), long = w.hub.integrator.withTransfer(w.project.id, 'm-box', () => held.promise);
  const sent = work.send(), took = Date.now();
  sent.catch(() => undefined);
  try {
    await until(arrived, Boolean, 5_000, 'the first part');
    work.ready(LONG_AGO);
    await until(arrived, (n) => n === work.size, 30_000, 'all of it');
    assert.ok(Date.now() - took > 2 * missingMs, `${Date.now() - took} ms`);
    assert.equal(work.now().status, 'ready', work.now().attention ?? '');
    await delay(2 * missingMs);
    assert.equal(work.now().status, 'ready', 'also while it waits to be imported');
  } finally { held.resolve(); await long; }
  assert.equal(await sent, work.head);
  const [done] = await settleTasks(w.coord, [work.id], w.root, 20_000);
  assert.equal(done!.status, 'done', JSON.stringify(done));
});

test('work of which nothing more arrives is called missing, counted from its last part', { timeout: 40_000 }, async (t) => {
  const missingMs = 3_000, w = await finishing(t, { transfers: { missingMs } }), work = w.task('part', 2 * MB);
  slowly(t, 120);
  const gone = new AbortController(), sent = assert.rejects(work.send([], gone.signal));
  await until(arrived, Boolean, 5_000, 'the first part');
  work.ready(LONG_AGO);
  await delay(missingMs);
  gone.abort();
  await sent;
  const ended = Date.now();
  await delay(missingMs / 3);
  assert.equal(work.now().status, 'ready', work.now().attention ?? '');
  const missing = await until(work.now, (task) => task.status !== 'ready', 10_000, 'the report');
  assert.ok(Date.now() - ended >= missingMs - 500, `${Date.now() - ended} ms`);
  assert.deepEqual([missing.status, missing.attention], ['needs_human', 'Its verified commit never arrived on the hub machine. Check that the worker on box is online, then retry.']);
});

test('an upload that a restart of the hub broke starts again and arrives, however long the task had been ready', { timeout: 60_000 }, async (t) => {
  const transfers = { missingMs: 5_000 }, w = await finishing(t, { transfers }), work = w.task('restart', 2 * MB);
  slowly(t, 40);
  const said: string[] = [], sent = work.send(said);
  sent.catch(() => undefined);
  await until(arrived, Boolean, 5_000, 'the first part');
  work.ready(LONG_AGO);
  await w.hub.stop();
  assert.deepEqual(keptFiles(), []);
  const hub = await nextHub(w, { port: port(w.hub.url), transfers });
  try {
    assert.equal(await sent, work.head);
    assert.ok(said.includes('The connection to your hub broke. The upload starts again.'), said.join('\n'));
    assert.ok(!said.some((line) => /goes on at 0\.0/.test(line)), said.join('\n'));
    const [done] = await settleTasks(w.coord, [work.id], w.root, 20_000);
    assert.equal(done!.status, 'done', JSON.stringify(done));
  } finally { await hub.stop(); }
});

test('work that all arrived and waits to be imported when the hub stops is sent again, not given up', { timeout: 60_000 }, async (t) => {
  const w = await finishing(t), work = w.task('waits');
  const held = Promise.withResolvers<void>(), long = w.hub.integrator.withTransfer(w.project.id, 'm-box', () => held.promise);
  const sent = work.send();
  sent.catch(() => undefined);
  await until(arrived, (n) => n === work.size, 5_000, 'all of it');
  await delay(300);
  const stopped = w.hub.stop();
  held.resolve();
  await Promise.all([stopped, long]);
  const hub = await nextHub(w, { port: port(w.hub.url) });
  try { assert.equal(await sent, work.head); } finally { await hub.stop(); }
});

test('finished work on a computer whose access ended is reported at once, with what helps', { timeout: 60_000 }, async (t) => {
  const w = await finishing(t, { includeMock: true });
  const plain = w.task('plain'), approval = w.task('approval'), there = w.task('there'), here = w.task('here');
  sh(w.repo, 'git', ['fetch', '-q', here.file, `${here.branch}:refs/heads/arrived`]);
  w.coord.db.prepare("UPDATE tasks SET needs_approval = 1, attention = 'Waiting for your approval to merge' WHERE id = ?").run(approval.id);
  w.coord.db.prepare("UPDATE tasks SET run_on = 'machine:m-box' WHERE id = ?").run(there.id);
  for (const work of [plain, approval, there]) work.ready(0);
  await delay(600);
  assert.deepEqual([plain, approval, there].map((work) => work.now().status), ['ready', 'ready', 'ready'], 'its computer may still bring it');
  await w.revoke();
  here.ready(0);
  const why = async (work: typeof plain) => (await until(work.now, (task) => task.status === 'needs_human', 5_000, 'the report')).attention;
  const only = (work: typeof plain) => `The finished work is only on box, in the branch ${work.branch}. That computer's access for tasks has ended, so it cannot send the work here.`;
  for (const work of [plain, approval]) assert.equal(await why(work), `${only(work)} Try again to have the task done anew, or copy the branch from there yourself.`);
  assert.equal(await why(there), `${only(there)} This task runs only there, so let that computer join again before you try again.`);
  assert.equal((await settleTasks(w.coord, [here.id], w.root, 20_000))[0]!.status, 'done', 'what arrived before is merged');

  // What the message says about trying again.
  w.coord.control(there.id, 'retry', 'you');
  assert.match(placeWait(w.coord, there.now(), w.coord.listMachines(), Date.now())!, /^box no longer runs tasks for this hub\. Join it again/);
  w.coord.db.prepare("UPDATE tasks SET agent = 'mock' WHERE id = ?").run(plain.id);
  w.coord.control(plain.id, 'retry', 'you');
  w.hub.kick();
  assert.equal((await settleTasks(w.coord, [plain.id], w.root, 30_000))[0]!.status, 'done');
  assert.equal(sh(w.repo, 'git', ['show', 'yardmaster/integration:plain/again.txt']), 'yes');

  assert.equal(cannotDeliver(w.coord, 'm-box', w.project.id), true);
  await delay(5);
  w.coord.heartbeatMachine('m-box', 'box', w.coord.getMachine('m-box')!.info);
  assert.equal(cannotDeliver(w.coord, 'm-box', w.project.id), false, 'it goes on with the token of the owner');
});
