import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { disableCloudConfig, ensureCloudConfig } from '../src/cloud-config.ts';
import { fleetClient, joinFleet } from '../src/fleet-client.ts';
import type { HubOptions } from '../src/hub.ts';
import { paths } from '../src/paths.ts';
import { placeWait } from '../src/placement.ts';
import type { CloudRelayClient } from '../src/relay-client.ts';
import { sendBundle } from '../src/transport.ts';
import { joinedWorld, keptFiles, MB, mock, nextHub, type World } from './joined-harness.ts';
import { RELAY_ORIGIN } from './relay-harness.ts';
import { settleTasks, sh, until } from './helpers.ts';

/** Finished work that takes long to reach the hub, or cannot reach it any more. */

const LONG_AGO = 12 * 60_000;

/**
 * A computer that reaches the hub directly, and finished tasks of which it has the work. With `other` it works with the
 * owner's token, and the access that this gives it is for something else. With `relay` it comes through the relay.
 */
async function finishing(t: TestContext, options: HubOptions = {}, { other, relay }: { other?: (w: World) => ReturnType<World['invite']>; relay?: boolean } = {}) {
  const w = await joinedWorld(t, options), { coord } = w.hub;
  const { hub, code, hubKey } = await (other ? other(w) : w.invite());
  const joined = (await joinFleet({ hub, code, hubKey, machineId: 'm-box' })).projects[0]!, token = other ? w.hub.token : joined.token;
  const at = relay ? { url: hub, token, hubKey } : { url: w.hub.url, token };
  const direct = fleetClient(w.hub.url, token), computer = relay ? fleetClient(hub, token, { hubKey }) : direct, owner = { generation: 1, assignee: 'machine:m-box' };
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
      ready: async (ago = 0, by = computer) => {
        await by['task.update']({ id, owner, patch: { status: 'ready', head_sha: head, ready_at: 1, lease_until: null } });
        if (ago) coord.updateTask(id, { ready_at: Date.now() - ago });
      },
      change: (patch: Record<string, unknown>) => computer['task.update']({ id, owner: { ...owner, statuses: ['ready'] }, patch }),
      now: () => coord.getTask(id)!,
      send: (said: string[] = [], signal = AbortSignal.timeout(40_000)) => sendBundle(at, `/api/tasks/${id}/bundle?${new URLSearchParams({ branch, machine: 'm-box', head, generation: '1' })}`, file, signal, { say: (line) => said.push(line) }) };
  };
  return { ...w, coord, direct, task, revoke: () => w.hub.client['fleet.revoke']({ id: credential }) };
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
    await work.ready(LONG_AGO);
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
  await work.ready(LONG_AGO);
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
  await work.ready(LONG_AGO);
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
  const { server } = w.hub as unknown as { server: Server }, used: Socket[] = [], force = server.closeAllConnections.bind(server);
  let left = 0;
  server.on('request', (req) => { if (req.method === 'POST') used.push(req.socket); });
  server.closeAllConnections = () => { left = used.filter((socket) => !socket.destroyed).length; force(); };
  const held = Promise.withResolvers<void>(), long = w.hub.integrator.withTransfer(w.project.id, 'm-box', () => held.promise);
  const sent = work.send();
  sent.catch(() => undefined);
  await until(arrived, (n) => n === work.size, 5_000, 'all of it');
  await delay(300);
  const stopped = w.hub.stop();
  held.resolve();
  await Promise.all([stopped, long]);
  assert.deepEqual([used.length > 0, left], [true, 0], 'the hub did not wait for its connection');
  const hub = await nextHub(w, { port: port(w.hub.url) });
  try { assert.equal(await sent, work.head); } finally { await hub.stop(); }
});

test('finished work on a computer whose access ended is reported at once, with what helps', { timeout: 60_000 }, async (t) => {
  const w = await finishing(t, { includeMock: true });
  const plain = w.task('plain'), approval = w.task('approval'), there = w.task('there'), here = w.task('here');
  sh(w.repo, 'git', ['fetch', '-q', here.file, `${here.branch}:refs/heads/arrived`]);
  w.coord.db.prepare("UPDATE tasks SET needs_approval = 1, attention = 'Waiting for your approval to merge' WHERE id = ?").run(approval.id);
  w.coord.db.prepare("UPDATE tasks SET run_on = 'machine:m-box' WHERE id = ?").run(there.id);
  for (const work of [plain, approval, there]) await work.ready();
  // What a computer says about itself cannot hide the work from the owner.
  await plain.change({ machine_id: null, ready_at: 9e15 });
  assert.ok(Math.abs(plain.now().ready_at! - Date.now()) < 10_000, 'by the clock of the hub');
  await delay(600);
  assert.deepEqual([plain, approval, there].map((work) => work.now().status), ['ready', 'ready', 'ready'], 'its computer may still bring it');
  // Told also while the project merges something else.
  const { busy } = w.hub.integrator as unknown as { busy: Set<string> };
  busy.add(w.project.id);
  await here.ready();
  await w.revoke();
  const why = async (work: typeof plain) => (await until(work.now, (task) => task.status === 'needs_human', 5_000, 'the report')).attention;
  const only = (work: typeof plain) => `The finished work is only on box, in the branch ${work.branch}. That computer's access for tasks has ended, so it cannot send the work here.`;
  for (const work of [plain, approval]) assert.equal(await why(work), `${only(work)} Try again to have the task done anew, or copy the branch from there yourself.`);
  assert.equal(await why(there), `${only(there)} This task runs only there, so let that computer join again before you try again.`);
  busy.delete(w.project.id);
  assert.equal((await settleTasks(w.coord, [here.id], w.root, 20_000))[0]!.status, 'done', 'what arrived before is merged');

  // What the message says about trying again.
  w.coord.control(there.id, 'retry', 'you');
  assert.match(placeWait(w.coord, there.now(), w.coord.listMachines(), Date.now())!, /^box no longer runs tasks for this hub\. Join it again/);
  w.coord.db.prepare("UPDATE tasks SET agent = 'mock' WHERE id = ?").run(plain.id);
  w.coord.control(plain.id, 'retry', 'you');
  w.hub.kick();
  assert.equal((await settleTasks(w.coord, [plain.id], w.root, 30_000))[0]!.status, 'done');
  assert.equal(sh(w.repo, 'git', ['show', 'yardmaster/integration:plain/again.txt']), 'yes');
});

for (const access of ['another project', 'agents only']) test(`a computer that works with the owner's token can send its work, whatever its own access allows: ${access}`, { timeout: 40_000 }, async (t) => {
  const w = await finishing(t, {}, { other: async (world) => {
    if (access === 'agents only') return await world.invite(undefined, ['agents']);
    const repo = join(world.root, 'second');
    mkdirSync(repo);
    sh(repo, 'git', ['init', '-q', '-b', 'main']);
    sh(repo, 'git', ['commit', '--allow-empty', '-qm', 'start']);
    return await world.invite([(await world.hub.coord.registerProject(repo)).id]);
  } });
  const work = w.task('direct');
  await work.ready();
  await delay(600);
  assert.equal(work.now().status, 'ready', work.now().attention ?? '');
  assert.equal(await work.send(), work.head);
  assert.equal((await settleTasks(w.coord, [work.id], w.root, 20_000))[0]!.status, 'done');
});

test('the time in which the hub computer slept does not count against work that is on its way', { timeout: 40_000 }, async (t) => {
  const w = await finishing(t), work = w.task('asleep'), real = Date.now;
  await work.ready();
  t.after(() => { Date.now = real; });
  Date.now = () => real() + 30 * 60_000;
  await delay(600);
  assert.equal(work.now().status, 'ready', work.now().attention ?? '');
  assert.equal(await work.send(), work.head);
  assert.equal((await settleTasks(w.coord, [work.id], w.root, 20_000))[0]!.status, 'done');
});

test('the time in which the hub had no relay does not count against work that can only come through it', { timeout: 60_000 }, async (t) => {
  const missingMs = 3_000, w = await finishing(t, { transfers: { missingMs } }, { relay: true });
  const late = w.task('late'), gone = w.task('gone'), near = w.task('near');
  const { cloudRelay } = w.hub as unknown as { cloudRelay: CloudRelayClient };
  await late.ready();
  await gone.ready();
  await near.ready(0, w.direct);
  cloudRelay.stop();
  const never = 'Its verified commit never arrived on the hub machine. Check that the worker on box is online, then retry.';
  assert.equal((await until(near.now, (task) => task.status !== 'ready', 10_000, 'the report')).attention, never, 'a computer that comes directly could have sent it');
  await delay(1_000);
  assert.deepEqual([late.now().status, gone.now().status], ['ready', 'ready']);
  // As after a break of some minutes.
  Object.assign(cloudRelay, { lostAt: Date.now() - 5 * 60_000 });
  cloudRelay.start();
  await until(async () => (await w.hub.client['cloud.status']({})).machines, Boolean, 10_000, 'the hub to return');
  assert.equal(await late.send(), late.head);
  assert.equal((await settleTasks(w.coord, [late.id], w.root, 20_000))[0]!.status, 'done');
  assert.equal((await until(gone.now, (task) => task.status !== 'ready', 10_000, 'the report')).attention, never, 'the time counts again');
});

test('while remote access is off, finished work that needs it says so wherever its task is shown', { timeout: 60_000 }, async (t) => {
  const missingMs = 3_000, w = await finishing(t, { transfers: { missingMs } }, { relay: true }), { client } = w.hub;
  const { cloudRelay } = w.hub as unknown as { cloudRelay: CloudRelayClient };
  const work = w.task('held'), approval = w.task('approval');
  w.coord.db.prepare('UPDATE tasks SET needs_approval = 1 WHERE id = ?').run(approval.id);
  for (const one of [work, approval]) await one.ready();
  const waiting = async () => (await client['task.get']({ id: work.id })).waiting;
  const step = async () => (await client['features.list']({ project: w.project.id })).features.find((f) => f.id === `task:${work.id}`)!.pieces[0]!.step;
  const said = () => w.coord.eventsSince(0, null, 100, work.id).filter((e) => e.kind === 'task.work_away').map((e) => e.message);
  await delay(500);
  assert.deepEqual([await waiting(), await step(), said()], [null, 'Merging soon', []]);

  disableCloudConfig();
  await client['cloud.reload']({});
  const why = 'Remote access is off, so the finished work is still on box. It comes when remote access is on again: run ym cloud setup on the hub computer. Or cancel this task.';
  assert.equal(await until(waiting, Boolean, 5_000, 'the reason'), why);
  await delay(missingMs + 500);
  const board = await client['board.status']({ projectId: w.project.id });
  assert.deepEqual([work.now().status, board.active.find((one) => one.id === work.id)!.waiting, await step()], ['ready', why, 'Waiting for remote access']);
  assert.equal(board.attention.find((one) => one.id === approval.id)!.why, `Waiting for your approval to merge. ${why}`);
  assert.equal(board.attention.find((one) => one.id === approval.id)!.waiting, why, 'by itself too, for a page with its own words about approval');
  assert.deepEqual(said(), [`"Fill held" waits. ${why}`], 'once in its activity');

  // As after more than a minute.
  Object.assign(cloudRelay, { lostAt: Date.now() - 5 * 60_000 });
  ensureCloudConfig(RELAY_ORIGIN);
  await client['cloud.reload']({});
  await until(waiting, (reason) => reason === null, 5_000, 'the reason to go');
  assert.deepEqual([await step(), said().length], ['Merging soon', 2], 'open pages hear of it');
  await until(async () => (await client['cloud.status']({})).machines, Boolean, 10_000, 'the hub to return');
  assert.equal(await work.send(), work.head);
  assert.equal((await settleTasks(w.coord, [work.id], w.root, 20_000))[0]!.status, 'done');
});

test('work that waits for approval is called missing too, and only when it did not come', { timeout: 40_000 }, async (t) => {
  const w = await finishing(t, { transfers: { missingMs: 1_500 } }), gone = w.task('gone'), here = w.task('present');
  w.coord.db.prepare('UPDATE tasks SET needs_approval = 1').run();
  sh(w.repo, 'git', ['fetch', '-q', here.file, `${here.branch}:refs/heads/arrived`]);
  for (const work of [gone, here]) await work.ready();
  assert.equal(gone.now().attention, 'Waiting for your approval to merge');
  const missing = await until(gone.now, (task) => task.status !== 'ready', 10_000, 'the report');
  assert.deepEqual([missing.status, missing.attention], ['needs_human', 'Its verified commit never arrived on the hub machine. Check that the worker on box is online, then retry.']);
  await delay(500);
  assert.deepEqual([here.now().status, here.now().attention], ['ready', 'Waiting for your approval to merge']);
});
