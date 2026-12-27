import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AccessEnded } from '../src/fleet-client.ts';
import type { ChannelListener, MachineChannel } from '../src/machine-channel.ts';
import { MachineSlots, type WorkerLoop } from '../src/worker.ts';
import { WorkerHost, type WorkerHostOptions } from '../src/worker-host.ts';

/** When a joined computer reports and looks for work, with both ends replaced by stand-ins. */

function project(name: string) {
  const seen = { beats: 0, ticks: 0, drained: false, holding: null as string | null, onBeat: async () => undefined as void, onTick: async () => undefined as void };
  const loop = {
    active: new Map(), beatSec: undefined, onWork: null, unfinished: false, owesLook: false,
    heartbeat: async () => { seen.beats++; await seen.onBeat(); },
    tick: async () => { seen.ticks++; await seen.onTick(); },
    tidyLocal: async () => undefined, info: async () => ({ holding: seen.holding }), stopAll: () => undefined,
    drain: async () => { await new Promise((r) => setImmediate(r)); seen.drained = true; },
  };
  return { name, loop: loop as unknown as WorkerLoop, seen, stub: loop };
}

function start(t: TestContext, projects: ReturnType<typeof project>[], more: Partial<WorkerHostOptions> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  let hub!: ChannelListener;
  const said: string[] = [], reach: boolean[] = [];
  const channel = { hold: (listener: ChannelListener) => { hub = listener; return () => undefined; } } as unknown as MachineChannel;
  const host = new WorkerHost({ projects, slots: new MachineSlots(), channel, say: (line) => said.push(line), onReach: (yes) => reach.push(yes), ...more });
  host.start();
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  const pass = async (seconds: number) => { for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1_000); await settle(); } };
  return { host, hub, said, reach, settle, pass };
}

test('reports go on, and stop requests are heard, while a finished result takes minutes to deliver', async (t) => {
  const slow = project('slow'), other = project('other');
  const w = start(t, [slow, other]);
  slow.stub.unfinished = other.stub.unfinished = true;
  slow.seen.onTick = () => new Promise(() => undefined);
  w.hub.onConnected({ version: '1' });
  await w.settle();
  const before = slow.seen.beats;
  await w.pass(100);
  assert.ok(slow.seen.beats - before >= 4, `${slow.seen.beats - before} reports in 100 seconds`);
  assert.equal(slow.seen.ticks, 1, 'the delivery is not started twice');
  assert.ok(other.seen.ticks >= 4, 'the other project still gets work');
  const asked = slow.seen.beats;
  w.hub.onNudge({ control: true });
  await w.settle();
  assert.equal(slow.seen.beats, asked + 1);
});

test('new work that waited for finished work to go is taken once that went', async (t) => {
  const only = project('only');
  const w = start(t, [only]);
  only.stub.owesLook = true;
  w.hub.onConnected({ version: '1' });
  await w.pass(30);
  const { ticks } = only.seen;
  assert.ok(ticks >= 2, `${ticks} looks`);
  only.seen.onTick = async () => { only.stub.owesLook = false; };
  (only.stub.onWork as unknown as (what: string) => void)('ended');
  await w.pass(1);
  assert.equal(only.seen.ticks, ticks + 1, 'at once, not with the next report');
  await w.pass(100);
  assert.equal(only.seen.ticks, ticks + 1);
});

test('a place that became free while finished work was sent again is filled once that went', async (t) => {
  const only = project('only');
  const w = start(t, [only]);
  const ended = () => (only.stub.onWork as unknown as (what: string) => void)('ended');
  w.hub.onConnected({ version: '1' });
  await w.settle();
  // Nobody said there is new work. The looks are for the finished work alone, and end without asking for more.
  only.stub.unfinished = true;
  only.seen.onTick = async () => { only.stub.owesLook = only.stub.unfinished; };
  ended();
  await w.pass(1);
  const { ticks } = only.seen;
  only.stub.unfinished = false;
  ended();
  await w.pass(1);
  assert.deepEqual([only.seen.ticks, only.stub.owesLook], [ticks + 1, false]);
  await w.pass(100);
  assert.equal(only.seen.ticks, ticks + 1);
});

test('word of new work is never lost, whenever it arrives', async (t) => {
  const only = project('only');
  const w = start(t, [only]);
  w.hub.onConnected({ version: '1' });
  await w.settle();
  assert.equal(only.seen.ticks, 1);
  await w.pass(200);
  assert.equal(only.seen.ticks, 1, 'an idle computer does not keep asking');
  // The hub answered "nothing", and then something was added before this look was over.
  let nudged = false;
  only.seen.onTick = async () => { if (!nudged) { nudged = true; w.hub.onNudge({ work: true }); await new Promise((r) => setImmediate(r)); } };
  w.hub.onNudge({ work: true });
  await w.settle();
  assert.equal(only.seen.ticks, 3);
  only.seen.onTick = async () => { throw new Error('No answer.'); };
  w.hub.onNudge({ work: true });
  await w.settle();
  only.seen.onTick = async () => undefined;
  only.seen.holding = 'only 1 GB free';
  await w.pass(26);
  assert.equal(only.seen.ticks, 5, 'tried again after a failure');
  only.seen.holding = null;
  await w.pass(26);
  assert.equal(only.seen.ticks, 6, 'and once there is room');
  await w.pass(100);
  assert.equal(only.seen.ticks, 6);
});

test('it says whether the hub answers apart from what went wrong last, and forgets a problem that passed', async (t) => {
  const a = project('a'), b = project('b');
  const w = start(t, [a, b]);
  w.hub.onConnected({ version: '1' });
  await w.settle();
  a.seen.onBeat = async () => { throw new Error('The hub is busy.'); };
  await w.pass(120);
  assert.equal(w.said.at(-1), 'The hub is busy.');
  a.seen.onBeat = async () => undefined;
  await w.pass(120);
  assert.equal(w.said.at(-1), 'Connected to your hub.');
  assert.deepEqual(w.reach, [true]);
  w.hub.onLost(new Error('Your hub computer is offline.'));
  assert.deepEqual([w.reach.at(-1), w.said.at(-1)], [false, 'Your hub computer is offline.']);
});

test('access that ends stops one project after its work is saved, unless there is new access already', async (t) => {
  const kept = project('web'), ended = project('web');
  let newAccess = true, over = 0;
  const w = start(t, [kept, ended], { onEnded: (p) => { assert.equal(p.loop, ended.loop, 'told by project, not by name'); return !newAccess; }, onAllEnded: () => { over++; } });
  ended.seen.onBeat = async () => { throw new AccessEnded('This computer\'s access has ended.'); };
  w.hub.onConnected({ version: '1' });
  await w.settle();
  assert.equal(ended.seen.drained, false);
  newAccess = false;
  w.hub.onNudge({});
  await w.settle();
  assert.equal(ended.seen.drained, true);
  const beats = ended.seen.beats;
  w.hub.onNudge({});
  await w.settle();
  assert.deepEqual([ended.seen.beats, over], [beats, 0]);
});
