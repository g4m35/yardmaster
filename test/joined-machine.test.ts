import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, resolveConfig } from '../src/config.ts';
import { fleetClient, joinFleet } from '../src/fleet-client.ts';
import { machineChannel } from '../src/machine-channel.ts';
import { RELAY_PACE, Semaphore } from '../src/runner.ts';
import { httpTransport } from '../src/transport.ts';
import { MachineSlots, WorkerLoop } from '../src/worker.ts';
import { WorkerHost } from '../src/worker-host.ts';
import { joinedWorld } from './joined-harness.ts';
import { settleTasks, sh, until } from './helpers.ts';

/** Whole tasks on a joined computer: real hub, relay, encryption, scheduling, git and checks. Only the model is a mock. */

type World = Awaited<ReturnType<typeof joinedWorld>>;

async function joinedComputer(t: TestContext, w: World, opts: { maxParallel?: number; repos?: Record<string, string>; freeGb?: () => number } = {}) {
  const { hub, code, hubKey } = await w.invite();
  const machineId = 'm-far';
  const { projects: grants } = await joinFleet({ hub, code, hubKey, machineId });
  const repos = opts.repos ?? { [w.project.id]: w.clone('far') };
  const slots = new MachineSlots(), verifySlots = new Semaphore(1);
  const local = () => resolveConfig([loadConfig(), { worktreeRoot: join(w.root, 'far-worktrees'), maxParallel: opts.maxParallel ?? 1, ...(opts.freeGb ? { disk: { minFreeGb: opts.freeGb() } } : {}) }]);
  const said: string[] = [];
  const projects = grants.filter((g) => repos[g.identity.projectId]).map((g) => ({ name: g.name!, loop: new WorkerLoop({
    hub, client: fleetClient(hub, g.token, { hubKey }), machineId, name: 'far', repos: () => ({ [g.identity.projectId]: repos[g.identity.projectId]! }), agents: () => ['mock'],
    localConfig: local, transport: httpTransport(hub, g.token, machineId, hubKey), verifySlots, slots, pace: RELAY_PACE, partial: true,
  }) }));
  // The same connection the clients use, as `ym worker` does.
  const host = new WorkerHost({ projects, slots, channel: machineChannel(hub, hubKey), say: (line) => said.push(line) });
  host.start();
  t.after(() => host.stop());
  await until(() => w.hub.coord.getMachine(machineId), Boolean, 5000, 'the computer to report');
  return { host, projects, slots, said, repos, machineId, grants, hubUrl: hub, hubKey };
}

const mock = (title: string, prompt: string, files: string[], more: object = {}) => ({ title, prompt, files, agent: 'mock', ...more });

test('a joined computer runs tasks from start to finish through the relay, told about each at once', { timeout: 60_000 }, async (t) => {
  const w = await joinedWorld(t);
  const far = await joinedComputer(t, w);
  await new Promise((r) => setTimeout(r, 700));
  const added = Date.now();
  const { created } = w.hub.coord.addTasks(w.project.id, [
    mock('Add one', '@mock write far/one.txt one', ['far/one.txt'], { key: 'one' }),
    mock('Add two after one', '@mock write far/two.txt two', ['far/two.txt'], { after: ['one'] }),
  ], 'test');
  await until(() => w.hub.coord.getTask(created[0]!.id)!.status, (s) => s !== 'queued', 5000, 'the task to start');
  t.diagnostic(`a new task started on the joined computer after ${Date.now() - added} ms`);
  const done = await settleTasks(w.hub.coord, created.map((c) => c.id), w.root, 40_000);
  const at = (kind: string) => w.hub.coord.eventsSince(0, null, 200, created[0]!.id).find((e) => e.kind === kind)!.ts - added;
  t.diagnostic(`started ${at('task.started')} ms, checked ${at('task.ready')} ms, received ${at('task.branch_received')} ms, merged ${at('task.done')} ms after it was added`);
  assert.deepEqual(done.map((d) => d.status), ['done', 'done'], JSON.stringify(done.map((d) => (d as { attention?: string }).attention)));
  assert.equal(sh(w.repo, 'git', ['show', 'yardmaster/integration:far/two.txt']), 'two');
  assert.deepEqual(w.hub.coord.runsFor(created[0]!.id).map((r) => r.machine_id), ['m-far']);
  const board = await w.hub.client['board.status']({});
  const row = board.machines.find((m) => m.id === 'm-far')!;
  assert.deepEqual([row.online, row.outdated, row.holding, row.platform], [true, false, null, process.platform]);
  await far.host.stop();
  await until(() => w.wires().length, (n) => n === 0, 3000, 'the connection to close');
});

test('stopping a task on the hub reaches the joined computer within a second or two', { timeout: 40_000 }, async (t) => {
  const w = await joinedWorld(t);
  await joinedComputer(t, w);
  const { created } = w.hub.coord.addTasks(w.project.id, [mock('Take long', '@mock sleep 60000', ['slow/**'])], 'test');
  const id = created[0]!.id;
  await until(() => w.hub.coord.latestRun(id)?.phase, (p) => p === 'agent', 15_000, 'the agent to run');
  const asked = Date.now();
  await w.hub.client['task.control']({ id, action: 'cancel' });
  await until(() => w.hub.coord.latestRun(id)!, (r) => r.status !== 'running' && r.pid === null, 10_000, 'the agent to stop');
  const took = Date.now() - asked;
  t.diagnostic(`stopped ${took} ms after it was canceled on the hub`);
  assert.ok(took < 6_000, `${took} ms`);
});

test('a 60 MB result that is cut off when the hub goes away arrives once the hub is back, as the same commit', { timeout: 150_000 }, async (t) => {
  const w = await joinedWorld(t);
  const far = await joinedComputer(t, w);
  // Written by a check, because the mock agent only writes text.
  const big = join(w.root, 'big.bin');
  writeFileSync(big, randomBytes(60 * 1024 * 1024));
  const started = Date.now();
  let most = 0, cut = false;
  const watch = (ws: { sentBytes: number }) => ws.sentBytes;
  const { created } = w.hub.coord.addTasks(w.project.id, [mock('Add a large file', `@mock git -c core.compression=0 hash-object -w ${big}\n@mock write large/start.txt x\n@mock git -c alias.take=!cp take ${big} large/big.bin`, ['large/**'])], 'test');
  const id = created[0]!.id;
  const timer = setInterval(() => {
    const wire = w.wires()[0]?.peer;
    if (!wire) return;
    most = Math.max(most, watch(wire));
    // Partway through the upload, the hub's connection to the relay goes away.
    if (!cut && watch(wire) > 20 * 1024 * 1024) { cut = true; const { peer } = w.tunnel(); peer.close(1006); peer.onClose!(1006); }
  }, 1);
  t.after(() => clearInterval(timer));
  const [done] = await settleTasks(w.hub.coord, [id], w.root, 120_000);
  t.diagnostic(w.hub.coord.eventsSince(0, null, 200, id).map((e) => `${e.kind} ${e.ts - started}`).join(', ') + ' | ' + far.said.join(' | '));
  assert.equal(cut, true, 'the upload was interrupted');
  assert.equal(done!.status, 'done', (done as unknown as { attention: string }).attention);
  assert.equal(Number(sh(w.repo, 'git', ['cat-file', '-s', 'yardmaster/integration:large/big.bin'])), 60 * 1024 * 1024);
  assert.equal(w.hub.coord.runsFor(id).length, 1, 'the work was not done twice');
  assert.equal(w.hub.coord.eventsSince(0, null, 200, id).filter((e) => e.kind === 'task.branch_received').length, 1);
  assert.ok(far.said.some((s) => /lost|offline/.test(s)), far.said.join(' | '));
  assert.equal(far.said.at(-1), 'Connected to your hub.');
});

test('one computer serves several projects with one limit, one connection and a steady list of projects', { timeout: 90_000 }, async (t) => {
  const w = await joinedWorld(t);
  const second = join(w.root, 'second');
  mkdirSync(second);
  sh(second, 'git', ['init', '-q', '-b', 'main']);
  writeFileSync(join(second, 'yardmaster.json'), JSON.stringify({ verify: ['true'] }));
  sh(second, 'git', ['add', '-A']); sh(second, 'git', ['commit', '-qm', 'second project']);
  const other = await w.hub.coord.registerProject(second);
  const copy = join(w.root, 'second-copy');
  sh(w.root, 'git', ['clone', '-q', '--no-local', second, copy]);
  const far = await joinedComputer(t, w, { repos: { [w.project.id]: w.clone('far'), [other.id]: copy } });
  assert.deepEqual(far.grants.map((g) => g.name).sort(), ['repo', 'second']);
  assert.equal(w.wires().length, 1);
  await until(() => Object.keys(w.hub.coord.getMachine('m-far')!.info.repos).length, (n) => n === 2, 5000, 'both projects on the machine');
  const ids = [w.project.id, other.id].flatMap((p) => w.hub.coord.addTasks(p, [1, 2].map((n) => mock(`Task ${n} of ${p}`, `@mock sleep 300\n@mock write t${n}/a.txt a`, [`t${n}/**`])), 'test').created.map((c) => c.id));
  let most = 0;
  const timer = setInterval(() => { most = Math.max(most, far.slots.running); }, 5);
  t.after(() => clearInterval(timer));
  const done = await settleTasks(w.hub.coord, ids, w.root, 60_000);
  assert.deepEqual(done.map((d) => d.status), ['done', 'done', 'done', 'done']);
  assert.equal(most, 1, 'never more than one task at a time on the whole computer');
  assert.deepEqual(Object.keys(w.hub.coord.getMachine('m-far')!.info.repos).sort(), [w.project.id, other.id].sort());

  const lost = (await w.hub.client['fleet.devices']({})).credentials.find((c) => c.projectId === other.id)!;
  await w.hub.client['fleet.revoke']({ id: lost.id });
  await until(() => far.said, (s) => s.some((line) => /ended this computer's access to second/.test(line)), 15_000, 'the computer to stop serving that project');
  const { created } = w.hub.coord.addTasks(w.project.id, [mock('Still served', '@mock write still/a.txt a', ['still/**'])], 'test');
  assert.deepEqual((await settleTasks(w.hub.coord, [created[0]!.id], w.root, 30_000)).map((d) => d.status), ['done']);
  assert.ok(existsSync(copy));
});

test('a joined computer that is short of space says so on the board and in the task\'s reason', { timeout: 30_000 }, async (t) => {
  const w = await joinedWorld(t);
  await joinedComputer(t, w, { freeGb: () => 1e9 });
  const { created } = w.hub.coord.addTasks(w.project.id, [mock('Wait for room', '@mock write a.txt a', ['a.txt'])], 'test');
  const row = await until(async () => (await w.hub.client['board.status']({})), (b) => Boolean(b.machines.find((m) => m.id === 'm-far')?.holding), 10_000, 'the reason');
  assert.match(row.machines.find((m) => m.id === 'm-far')!.holding!, /GB free on the worktree disk/);
  assert.match(row.active.find((a) => a.id === created[0]!.id)!.waiting!, /^far is not starting new work: only .* GB free/);
});
