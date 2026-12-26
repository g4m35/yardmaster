import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fleetClient, joinFleet } from '../src/fleet-client.ts';
import { httpTransport } from '../src/transport.ts';
import { joinedComputer, joinedWorld, mock } from './joined-harness.ts';
import { settleTasks, sh, until } from './helpers.ts';

/** Whole tasks on a joined computer: real hub, relay, encryption, scheduling, git and checks. Only the model is a mock. */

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
    if (!cut && watch(wire) > 20 * 1024 * 1024) { cut = true; w.cut(); }
  }, 1);
  t.after(() => clearInterval(timer));
  const [done] = await settleTasks(w.hub.coord, [id], w.root, 120_000);
  t.diagnostic(w.hub.coord.eventsSince(0, null, 200, id).map((e) => `${e.kind} ${e.ts - started}`).join(', ') + ' | ' + far.said.join(' | '));
  assert.equal(cut, true, 'the upload was interrupted');
  assert.equal(done!.status, 'done', (done as unknown as { attention: string }).attention);
  assert.equal(Number(sh(w.repo, 'git', ['cat-file', '-s', 'yardmaster/integration:large/big.bin'])), 60 * 1024 * 1024);
  assert.equal(w.hub.coord.runsFor(id).length, 1, 'the work was not done twice');
  assert.equal(w.hub.coord.eventsSince(0, null, 200, id).filter((e) => e.kind === 'task.branch_received').length, 1);
  assert.deepEqual(far.said.slice(1), ['The connection to your hub broke. Connecting again; work here goes on.', 'Connected to your hub.'], 'and never called offline');
  assert.ok(most < 45 * 1024 * 1024, `the second connection carried only the rest: ${most} bytes`);
});

test('a result that is damaged on the way is noticed, continued and arrives unchanged', { timeout: 90_000 }, async (t) => {
  const w = await joinedWorld(t);
  const far = await joinedComputer(t, w);
  const big = join(w.root, 'big.bin');
  writeFileSync(big, randomBytes(8 * 1024 * 1024));
  const sent = createHash('sha256').update(readFileSync(big)).digest('hex');
  let passed = 0, damaged = 0;
  const first = w.wires().length;
  // One bit, partway through the upload, as a bad network card or cable would change it.
  w.tunnel().alter = (data) => {
    passed += data.byteLength;
    if (!damaged && passed > 3 * 1024 * 1024) { damaged = passed; new Uint8Array(data)[data.byteLength >> 1]! ^= 1; }
    return [data];
  };
  const { created } = w.hub.coord.addTasks(w.project.id, [mock('Add a file', `@mock write large/start.txt x\n@mock git -c alias.take=!cp take ${big} large/big.bin`, ['large/**'])], 'test');
  const id = created[0]!.id;
  const [done] = await settleTasks(w.hub.coord, [id], w.root, 70_000);
  assert.equal(first, 1);
  assert.ok(damaged, 'the upload was damaged');
  assert.ok(passed < 10 * 1024 * 1024, `only what the damaged message broke went out again: ${passed} bytes in all`);
  assert.deepEqual(far.said.slice(1), ['The connection to your hub was damaged on the way. Trying again.', 'Connected to your hub.']);
  assert.equal(done!.status, 'done', (done as unknown as { attention: string }).attention);
  const arrived = join(w.root, 'arrived.bin');
  sh(w.root, 'sh', ['-c', `git -C '${w.repo}' show yardmaster/integration:large/big.bin > '${arrived}'`]);
  assert.equal(createHash('sha256').update(readFileSync(arrived)).digest('hex'), sent);
  assert.equal(w.hub.coord.eventsSince(0, null, 200, id).filter((e) => e.kind === 'task.branch_received').length, 1, 'accepted once');
  assert.equal(w.hub.coord.runsFor(id).length, 1, 'the work was not done twice');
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

for (const trainSize of [1, 2]) test(`the hub checks what a joined computer calls ready, and never takes its word (${trainSize === 1 ? 'one at a time' : 'in a batch'})`, { timeout: 60_000 }, async (t) => {
  const w = await joinedWorld(t, {}, { integration: { trainSize } }), { coord } = w.hub, projectId = w.project.id;
  const { hub, code, hubKey } = await w.invite();
  const [grant] = (await joinFleet({ hub, code, hubKey, machineId: 'm-box' })).projects, copy = w.clone('box');
  const client = fleetClient(hub, grant!.token, { hubKey }), transport = httpTransport(hub, grant!.token, 'm-box', hubKey);
  const git = (...args: string[]) => sh(copy, 'git', args);
  /** Commits one file and reports it ready from the hub's newest commit, without running a check. */
  const deliver = async (title: string, text: string) => {
    const [added] = coord.addTasks(projectId, [mock(title, 'x', [`${title}/**`], { on: undefined })], 'you').created;
    const claim = (await client['worker.claim']({ machineId: 'm-box', agents: ['mock'], repos: { [projectId]: copy } }))!;
    assert.equal(claim.task.id, added!.id);
    await transport.fetchBase(claim.project, copy, claim.startPoint, AbortSignal.timeout(20_000));
    git('checkout', '-q', '-B', claim.task.branch!, claim.startPoint);
    mkdirSync(join(copy, title)); writeFileSync(join(copy, title, 'a.txt'), text);
    git('add', '-A'); git('commit', '-qm', title);
    const head_sha = git('rev-parse', 'HEAD');
    return async () => {
      const ready = await client['task.update']({ id: claim.task.id, owner: { generation: claim.task.generation, assignee: claim.task.assignee! },
        patch: { status: 'ready', ready_at: Date.now(), base_sha: claim.startPoint, head_sha, machine_id: null } });
      await transport.uploadBranch(ready, copy, claim.task.branch!, claim.startPoint);
      return claim.task.id;
    };
  };
  const merged = () => sh(w.repo, 'git', ['ls-tree', '-r', '--name-only', 'yardmaster/integration']).split('\n');
  const bad = await (await deliver('bad', 'BROKEN\n'))();
  await until(() => coord.eventsSince(0, null, 200, bad).find((e) => e.kind === 'integration.reverify_failed'), Boolean, 20_000, 'the hub to refuse it');
  assert.equal(coord.getTask(bad)!.status, 'queued');
  assert.match(coord.getTask(bad)!.retry_note!, /^Checks failed on the hub computer .*check\.mjs/);
  assert.ok(!merged().includes('bad/a.txt'));
  const before = sh(w.repo, 'git', ['rev-parse', 'yardmaster/integration']);
  coord.control(bad, 'cancel', 'you');

  const good = await (await deliver('good', 'fine\n'))();
  const [done] = await settleTasks(coord, [good], w.root, 20_000);
  assert.equal(done!.status, 'done');
  assert.ok(merged().includes('good/a.txt'));
  assert.ok(coord.eventsSince(0, null, 200, good).some((e) => e.kind === 'integration.reverify' && /on the hub computer before merging/.test(e.message)));

  if (trainSize === 1) {
    const checked = (id: string) => coord.eventsSince(0, null, 200, id).filter((e) => e.kind === 'integration.reverify').map((e) => e.message);
    /** Merges what the hub's own worker reported in its attempt at a task that this computer had before. */
    const onHub = async (title: string, from: string, by: string) => {
      const [t] = coord.addTasks(projectId, [mock(title, 'x', [`${title}/**`], { agent: 'nobody' })], 'you').created, id = t!.id;
      const tree = join(w.root, title);
      sh(w.repo, 'git', ['worktree', 'add', '-q', '-f', '-B', `yardmaster/${id}`, tree, from]);
      mkdirSync(join(tree, title)); writeFileSync(join(tree, title, 'a.txt'), 'fine\n');
      sh(tree, 'git', ['add', '-A']); sh(tree, 'git', ['commit', '-qm', title]);
      coord.db.prepare("INSERT INTO runs (id, task_id, generation, attempt, machine_id, agent, status, started_at, ended_at, role) VALUES (?, ?, ?, 1, ?, 'mock', 'ok', 1, 2, 'implement')").run(`r-${title}`, id, coord.getTask(id)!.generation, by);
      coord.db.prepare("UPDATE tasks SET joined_by = '[\"m-box\"]' WHERE id = ?").run(id);
      coord.updateTask(id, { status: 'ready', ready_at: Date.now(), branch: `yardmaster/${id}`, base_sha: sh(w.repo, 'git', ['rev-parse', 'yardmaster/integration']), head_sha: sh(tree, 'git', ['rev-parse', 'HEAD']) });
      const [settled] = await settleTasks(coord, [id], w.root, 20_000);
      assert.equal(settled!.status, 'done', JSON.stringify(settled));
      return checked(id);
    };
    assert.deepEqual(await onHub('own', 'yardmaster/integration', 'm-hub'), [], 'checked here already');
    for (const [title, from, by] of [['stale', before, 'm-hub'], ['theirs', 'yardmaster/integration', 'm-box']] as const) {
      const said = await onHub(title, from, by);
      assert.equal(said.length, 1, title);
      assert.match(said[0]!, /because another computer had this task/);
    }
    return;
  }
  // Both start from the hub's newest commit, so nothing but who wrote them asks for the check.
  const both = [await deliver('one', 'fine\n'), await deliver('two', 'BROKEN\n')] as const, { integrator } = w.hub, step = integrator.step.bind(integrator);
  integrator.step = async () => false;
  const first = await both[0](), second = await both[1]();
  integrator.step = step;
  await until(() => coord.getTask(first)!.status, (status) => status === 'done', 20_000, 'the good one to merge');
  await until(() => coord.eventsSince(0, null, 200, second).find((e) => e.kind === 'integration.reverify_failed'), Boolean, 20_000, 'the hub to refuse the other');
  assert.ok(coord.eventsSince(0, projectId).some((e) => e.kind === 'integration.train'), 'they were checked together first');
  assert.deepEqual(merged().filter((f) => /^(one|two)\//.test(f)), ['one/a.txt']);
});
