import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createReadStream, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fleetClient, joinFleet } from '../src/fleet-client.ts';
import { hubFetch } from '../src/hub-fetch.ts';
import { joinedComputer, joinedWorld, mock, type World } from './joined-harness.ts';
import { settleTasks, sh } from './helpers.ts';

/** Agents on a joined computer, through the real hub, relay, encryption and checks. */

async function agentsOn(w: World, machineId: string, may?: ('work' | 'agents')[]) {
  const made = await w.hub.client['fleet.invite']({ may });
  const [, code, hubKey] = /#(ymi_[\w-]+)\.([\w-]+)$/.exec(made.link!)!;
  const hub = made.link!.split('#')[0]!;
  const { projects } = await joinFleet({ hub, code: code!, hubKey: hubKey!, machineId });
  const { token } = projects[0]!;
  const client = fleetClient(hub, token, { hubKey });
  const session = (name: string, cwd = '/copy') => client['session.register']({ name, agent: 'test', projectId: w.project.id, cwd, machineId });
  return { hub, hubKey: hubKey!, token, client, session, identity: projects[0]!.identity, ask: (path: string, init: RequestInit) => hubFetch(hub, path, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } }, hubKey) };
}

const world = (t: TestContext) => joinedWorld(t);

test('an agent on a joined computer adds work that stays there, and cannot act as anyone else', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const far = await joinedComputer(t, w);
  const me = fleetClient(far.hubUrl, far.grants[0]!.token, { hubKey: far.hubKey });
  const p = { projectId: w.project.id };
  assert.deepEqual(far.grants[0]!.identity.may, ['work', 'agents']);
  const mine = await me['session.register']({ ...p, name: 'chat', agent: 'test', cwd: '/copy', machineId: 'm-far' });
  const hubSession = w.hub.coord.registerSession('chat', 'test', w.project.id, w.repo, w.hub.machineId);
  const { created } = await me['task.add']({ ...p, createdBy: mine, tasks: [mock('Write from there', '@mock write there/a.txt a', ['there/**'])] });
  assert.equal(created[0]!.origin_machine, 'm-far');
  const [done] = await settleTasks(w.hub.coord, [created[0]!.id], w.root, 40_000);
  assert.equal(done!.status, 'done', JSON.stringify(done));
  assert.deepEqual(w.hub.coord.runsFor(created[0]!.id).map((r) => r.machine_id), ['m-far']);
  assert.match(await me['board.text'](p), /Spent today on this project.*\nMachines: .*far \(this computer/);

  for (const call of [
    me['task.add']({ ...p, createdBy: hubSession, tasks: [{ title: 'As the hub' }] }), me['msg.send']({ ...p, from: hubSession, to: '*', body: 'x' }),
    me['lock.release']({ ...p, holder: hubSession }), me['session.register']({ ...p, name: 'x', machineId: w.hub.machineId }),
    me['task.add']({ ...p, createdBy: mine, tasks: [{ title: 'With a check', verify: ['true'] }] }), me['task.control']({ id: created[0]!.id, action: 'approve', by: mine }),
    me['board.status']({}), me['project.list']({}), me['fleet.invite']({}), me['machine.elsewhere']({ machineId: 'm-far', allow: true }),
  ]) await assert.rejects(call);
  await assert.rejects(me['task.add']({ ...p, createdBy: mine, tasks: [{ title: 'With a check', verify: ['true'] }] }), /cannot set verify/);
  assert.equal(w.hub.coord.listTasks(w.project.id).length, 1);
});

test('a computer that only has agents is listed with its name, and its access is only for that', { timeout: 40_000 }, async (t) => {
  const w = await world(t);
  const box = await agentsOn(w, 'm-box', ['agents']);
  assert.deepEqual(box.identity.may, ['agents']);
  await box.session('chat');
  const row = (await w.hub.client['board.status']({})).machines.find((m) => m.id === 'm-box')!;
  assert.deepEqual([row.may, row.platform, row.elsewhere], [['agents'], process.platform, false]);
  assert.ok(row.name && row.name !== 'm-box');
  await assert.rejects(box.client['worker.claim']({ machineId: 'm-box', agents: ['mock'], repos: { [w.project.id]: '/copy' } }));
  await assert.rejects(box.client['machine.heartbeat']({ id: 'm-box', name: 'x', info: { repos: {} } as never }));
  const only = await agentsOn(w, 'm-only', ['work']);
  await assert.rejects(only.session('chat'), /Agents on this computer have no access/);
});

test('work sent for a session is refused unless that session holds the task now, and is kept only as the commit it names', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const box = await agentsOn(w, 'm-box'), other = await agentsOn(w, 'm-other');
  const copy = w.clone('box'), mine = await box.session('chat', copy), theirs = await other.session('chat');
  const [task] = w.hub.coord.addTasks(w.project.id, [mock('Do it here', 'x', ['src/**'])], 'you').created;
  w.hub.coord.setPaused(null, false, 'you');
  const claimed = (await box.client['session.claim']({ sessionId: mine, projectId: w.project.id, taskId: task!.id }))!;
  sh(copy, 'sh', ['-c', 'git checkout -q -b feature && mkdir src && echo hi > src/a && git add -A && git commit -qm work && git bundle create ../work.bundle feature 2>/dev/null']);
  const head = sh(copy, 'git', ['rev-parse', 'HEAD']);
  const file = join(w.root, 'work.bundle');
  const send = async (over: Record<string, string | number> = {}, by = box) => {
    const p = { session: mine, task: task!.id, branch: 'feature', head, generation: claimed.generation, ...over };
    const q = new URLSearchParams({ branch: String(p.branch), head: String(p.head), generation: String(p.generation) });
    const res = await by.ask(`/api/sessions/${String(p.session).slice(8)}/tasks/${p.task}/bundle?${q}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': String(statSync(file).size) }, body: Readable.toWeb(createReadStream(file)) as unknown as BodyInit });
    return await res.json() as { ok: boolean; error?: string };
  };
  assert.equal((await send({ session: theirs }, other)).ok, false, 'a session that does not hold the task');
  assert.equal((await send({}, other)).ok, false, 'a session of another computer');
  assert.equal((await send({ generation: claimed.generation + 1 })).ok, false);
  assert.equal((await send({ branch: 'yardmaster/t-1' })).ok, false);
  assert.match((await send({ head: 'a'.repeat(40) })).error!, /does not contain/);
  assert.deepEqual(sh(w.repo, 'git', ['for-each-ref', 'refs/yardmaster/uploaded', 'refs/yardmaster/receiving', 'refs/yardmaster/native']), '');
  const finish = (more: object = {}) => box.client['session.finish']({ sessionId: mine, taskId: task!.id, generation: claimed.generation, summary: 'Did it', branch: 'feature', head, ...more });
  await assert.rejects(finish(), /does not have this commit/);
  assert.deepEqual(await send(), { ok: true, result: { head } });
  await assert.rejects(finish({ head: 'b'.repeat(40) }), /does not have this commit/);
  await assert.rejects(finish({ generation: claimed.generation + 1 }));
  // Taken away between sending the work and handing it in.
  w.hub.coord.control(task!.id, 'cancel', 'you');
  await assert.rejects(finish(), /no longer owned|canceled/i);
  assert.equal(w.hub.coord.getTask(task!.id)!.native_handoff, null);
});
