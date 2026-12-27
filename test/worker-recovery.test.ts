import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { Coordinator } from '../src/coordinator.ts';
import { buildMethods, localClient, type Client } from '../src/api.ts';
import { WorkerJournal } from '../src/worker-journal.ts';
import { HubBusy, HubUnreachable } from '../src/machine-channel.ts';
import { WorkerLoop, type BranchTransport } from '../src/worker.ts';
import { Semaphore } from '../src/runner.ts';
import { Integrator } from '../src/integrator.ts';
import { loadConfig } from '../src/config.ts';
import { groupAlive, processStartTime, terminateOwnedGroup } from '../src/proc.ts';
import { recover } from '../src/janitor.ts';
import { listHeld } from '../src/budgets.ts';
import { deliver, sandbox, sh, until } from './helpers.ts';

async function fixture() {
  const box = sandbox({ review: { mode: 'never' }, worktree: { warmStart: 'off' }, cleanup: { auto: false, deleteMergedBranches: false } });
  const coord = new Coordinator(openDb(join(box.home, 'recovery.db')));
  const project = await coord.registerProject(box.repo);
  const client = localClient(buildMethods(coord, { machineId: 'm-hub' }));
  const channel = { hub: 'http://fixture.local', projectIds: [project.id] };
  const journals: WorkerJournal[] = [];
  const workers: WorkerLoop[] = [];
  const journal = () => { const value = new WorkerJournal('m-worker', channel); journals.push(value); return value; };
  const stopControllers = async () => {
    for (const worker of workers) { worker.stopAll('shutdown', 'fixture controller stopped'); for (const [id, active] of worker.active) if (!active.stop) worker.active.delete(id); }
    await Promise.all(workers.map(worker => worker.drain()));
    for (const value of journals) value.release();
  };
  const close = async () => { await stopControllers(); coord.db.close(); };
  const task = coord.addTasks(project.id, [{ title: 'Recover remote work safely', prompt: '@mock write result.txt correct', agent: 'mock' }], 'test').created[0]!;
  const claimed = coord.claimNext({ machineId: 'm-worker', agents: ['mock'], repos: { [project.id]: box.repo }, runningByAgent: {} })!.task;
  const owner = { generation: claimed.generation, assignee: claimed.assignee! };
  const worker = (transport: BranchTransport, api = client) => { const value = new WorkerLoop({ hub: channel.hub, client: api, machineId: 'm-worker', repos: () => ({ [project.id]: box.repo }), agents: () => ['mock'], localConfig: () => loadConfig(), verifySlots: new Semaphore(1), transport }); workers.push(value); return value; };
  return { channel, journal, stopControllers, close, ...box, coord, project, client, task: claimed, owner, worker };
}
const noopTransport: BranchTransport = { async fetchBase() {}, async uploadBranch(task) { return { head: task.head_sha! }; } };

test('expired remote leases recover idle phases with durable no-launch proof', async () => {
  for (const phase of ['prepare', 'route', 'collect', 'verify', 'review_wait']) {
    const s = await fixture();
    try {
      const journal = s.journal();
      const api = journal.wrap(s.client);
      const runId = await api['run.start']({ taskId: s.task.id, machineId: 'm-worker', agent: 'mock', logPath: '', owner: s.owner });
      await api['run.update']({ runId, owner: s.owner, patch: { phase, pid: null } });
      s.coord.updateTask(s.task.id, { lease_until: Date.now() - 1 });
      await recover(s.coord, 'm-hub', new Set());
      assert.equal(s.coord.getRun(runId)!.status, 'cleanup_failed');
      journal.release();
      assert.equal((await s.journal().recover(s.client)).size, 0, phase);
      assert.equal(s.coord.getTask(s.task.id)!.status, 'queued', phase);
      assert.equal(s.coord.getTask(s.task.id)!.generation, s.task.generation, phase);
      assert.equal(listHeld(s.coord.db).length, 0, phase);
    } finally { await s.close(); }
  }
});

test('a waking runner keeps reaped identity when its lease expires before final acknowledgment', async () => {
  const s = await fixture(); const child = await sleeper();
  try {
    const journal = s.journal(); const api = journal.wrap(s.client);
    const runId = await api['run.start']({ taskId: s.task.id, machineId: 'm-worker', agent: 'mock', logPath: '', owner: s.owner });
    await api['run.update']({ runId, owner: s.owner, patch: { phase: 'agent', pid: child.pid, proc_started: await processStartTime(child.pid!) } });
    s.coord.updateTask(s.task.id, { lease_until: Date.now() - 1 });
    assert.equal((await terminateOwnedGroup(child.pid!, { graceMs: 20 })).status, 'terminated');
    // The local journal sees the supervised exit even though the hub refuses this expired write.
    await assert.rejects(api['run.update']({ runId, owner: s.owner, patch: { phase: 'collect', pid: null, proc_started: null } }));
    await recover(s.coord, 'm-hub', new Set());
    await api['run.exit']({ runId, taskId: s.task.id, owner: s.owner, reaped: true });
    assert.equal(s.coord.getTask(s.task.id)!.status, 'queued');
    assert.equal(listHeld(s.coord.db).length, 0);
    assert.equal(Object.keys(journal.runs).length, 0);
  } finally { await terminateOwnedGroup(child.pid!, { graceMs: 20 }); await s.close(); }
});

test('lost-machine attestation is owner-only, requires stale connection and never retries work', async () => {
  const s = await fixture();
  try {
    const run = s.coord.startRun(s.task, 'm-worker', 'mock', null, '');
    s.coord.updateRun(run.id, { phase: 'agent', pid: 424242, proc_started: 100 });
    s.coord.updateTask(s.task.id, { lease_until: Date.now() - 1 });
    s.coord.heartbeatMachine('m-worker', 'worker', { agents: ['mock'], repos: { [s.project.id]: s.repo } } as never, false);
    await recover(s.coord, 'm-hub', new Set());
    await assert.rejects(s.client['task.control']({ id: s.task.id, action: 'confirm-stopped', remote: true, note: 'All remote groups were verified stopped.' }), /No PID-less/);
    s.coord.db.prepare('UPDATE machines SET last_seen = ? WHERE id = ?').run(Date.now() - 100_000, 'm-worker');
    await s.client['task.control']({ id: s.task.id, action: 'confirm-stopped', remote: true, note: 'All remote groups were verified stopped.' });
    assert.equal(s.coord.getTask(s.task.id)!.status, 'needs_human');
    assert.equal(s.coord.getRun(run.id)!.status, 'stopped');
    assert.equal(listHeld(s.coord.db).length, 0);
    assert.ok(s.coord.eventsSince(0, s.project.id, 100).some(event => event.kind === 'process.owner_confirmed_stopped'));
  } finally { await s.close(); }
});

for (const step of ['agent ended', 'agent registered', 'agent allowed', 'agent allowed, answer lost']) test(`work comes back after the hub was away longer than the claim: ${step} unheard`, async () => {
  const s = await fixture(); const child = await sleeper();
  try {
    let away = false;
    const client = new Proxy(s.client, { get: (target, key: keyof Client) => (away ? async () => { throw new Error('The connection to your hub was lost.'); } : target[key]) });
    const journal = s.journal(), api = journal.wrap(client);
    const runId = await api['run.start']({ taskId: s.task.id, machineId: 'm-worker', agent: 'mock', logPath: '', owner: s.owner });
    const say = (patch: Parameters<Client['run.update']>[0]['patch']) => api['run.update']({ runId, owner: s.owner, patch });
    const registered = { phase: 'agent', pid: child.pid!, proc_started: await processStartTime(child.pid!) };
    if (step.startsWith('agent allowed')) {
      if (step.endsWith('answer lost')) s.coord.updateRun(runId, { phase: 'agent:spawning' });
      away = true;
      await assert.rejects(say({ phase: 'agent:spawning' }));
    } else {
      await say({ phase: 'agent:spawning' });
      away = step === 'agent registered';
      await (away ? assert.rejects(say(registered)) : say(registered));
      away = true;
      if (step === 'agent ended') { await terminateOwnedGroup(child.pid!, { graceMs: 20 }); await assert.rejects(say({ phase: 'collect', pid: null, proc_started: null })); }
    }
    s.coord.updateTask(s.task.id, { lease_until: Date.now() - 1 });
    await recover(s.coord, 'm-hub', new Set());
    assert.match(s.coord.getTask(s.task.id)!.attention!, /^Waiting for the machine that ran this task to reconnect/);
    away = false;
    assert.equal((await journal.recover(client)).size, 0);
    assert.equal(groupAlive(child.pid!), step.startsWith('agent allowed'), 'only a process of this run is stopped');
    assert.equal(s.coord.getTask(s.task.id)!.status, 'queued');
    assert.deepEqual([journal.runs, listHeld(s.coord.db).length], [{}, 0]);
  } finally { await terminateOwnedGroup(child.pid!, { graceMs: 20 }); await s.close(); }
});

async function sleeper() {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  await once(child.stdout!, 'data');
  return child;
}

for (const wrongIdentity of [false, true]) test(`returning worker checks its recorded child after owner attestation (wrong identity=${wrongIdentity})`, async () => {
  const s = await fixture(); const child = await sleeper();
  try {
    const journal = s.journal(); const api = journal.wrap(s.client);
    const runId = await api['run.start']({ taskId: s.task.id, machineId: 'm-worker', agent: 'mock', logPath: '', owner: s.owner });
    const startedAt = (await processStartTime(child.pid!))! - (wrongIdentity ? 60_000 : 0);
    await api['run.update']({ runId, owner: s.owner, patch: { phase: 'agent', pid: child.pid!, proc_started: startedAt } });
    s.coord.updateTask(s.task.id, { lease_until: Date.now() - 1 });
    await recover(s.coord, 'm-hub', new Set());
    await s.client['task.control']({ id: s.task.id, action: 'confirm-stopped', remote: true, note: 'Remote worker was inspected and all children were stopped.' });
    journal.release();
    const held = await s.journal().recover(s.client);
    assert.equal(held.has(s.task.id), wrongIdentity);
    assert.equal(groupAlive(child.pid!), wrongIdentity);
    assert.equal(Object.keys(s.journal().runs).length, wrongIdentity ? 1 : 0);
    assert.equal(s.coord.getTask(s.task.id)!.status, 'needs_human', 'recovery never silently retries an attested task');
  } finally { await terminateOwnedGroup(child.pid!, { graceMs: 20 }); await s.close(); }
});

test('remote restart reaps recorded TERM-resistant orphan before its first claim and clears run hold', async () => {
  const s = await fixture();
  const child = await sleeper();
  try {
    const journal = s.journal();
    const api = journal.wrap(s.client);
    const runId = await api['run.start']({ taskId: s.task.id, machineId: 'm-worker', agent: 'mock', logPath: '', owner: s.owner });
    const startedAt = await processStartTime(child.pid!);
    await api['run.update']({ runId, owner: s.owner, patch: { phase: 'agent', pid: child.pid, proc_started: startedAt } });
    s.coord.updateRun(runId, { status: 'cleanup_failed' });
    let claims = 0;
    const client = new Proxy(s.client, { get(target, key: keyof Client) {
      if (key === 'worker.claim') return async () => { claims++; assert.equal(groupAlive(child.pid!), false); assert.equal(s.coord.getRun(runId)!.status, 'stopped'); return null; };
      return target[key];
    } });
    await s.stopControllers();
    await s.worker(noopTransport, client).tick();
    assert.equal(claims, 1);
    assert.equal(groupAlive(child.pid!), false);
    assert.deepEqual(s.journal().runs, {});
  } finally { await terminateOwnedGroup(child.pid!, { graceMs: 5 }); await s.close(); }
});

for (const identity of ['unknown', 'recycled']) test(`${identity} process identity is held locally, never killed or offered in a new claim`, async () => {
  const s = await fixture();
  const child = await sleeper();
  try {
    const journal = s.journal();
    await journal.acquire(s.client);
    journal.runs['r-unknown'] = { runId: 'r-unknown', taskId: s.task.id, owner: s.owner, worktree: null, pid: child.pid!, startedAt: identity === 'unknown' ? null : (await processStartTime(child.pid!))! - 60_000 };
    journal.save();
    let excluded: string[] = [];
    const client = new Proxy(s.client, { get(target, key: keyof Client) {
      if (key === 'worker.claim') return async (params: Parameters<Client['worker.claim']>[0]) => { excluded = params.activeTaskIds ?? []; return null; };
      return target[key];
    } });
    await s.stopControllers();
    await s.worker(noopTransport, client).tick();
    assert.ok(excluded.includes(s.task.id));
    assert.equal(groupAlive(child.pid!), true);
    assert.ok(s.journal().runs['r-unknown']);
  } finally { await terminateOwnedGroup(child.pid!, { graceMs: 5 }); await s.close(); }
});

test('journal writes PID before registration RPC and retains spawning uncertainty', async () => {
  const s = await fixture();
  try {
    let runId = '';
    const journal = s.journal();
    const client = new Proxy(s.client, { get(target, key: keyof Client) {
      if (key === 'run.update') return async (p: Parameters<Client['run.update']>[0]) => {
        assert.equal(s.journal().runs[p.runId]!.pid, 456789);
        throw new Error('offline');
      };
      return target[key];
    } });
    const api = journal.wrap(client);
    runId = await api['run.start']({ taskId: s.task.id, machineId: 'm-worker', agent: 'mock', logPath: '', owner: s.owner });
    await assert.rejects(api['run.update']({ runId, owner: s.owner, patch: { pid: 456789, proc_started: Date.now() } }), /offline/);
    journal.release();
    const restart = s.journal();
    await restart.acquire(s.client);
    restart.runs[runId]!.pid = null; restart.runs[runId]!.phase = 'agent:spawning'; restart.save();
    assert.ok((await restart.recover(s.client)).has(s.task.id));
    const file = join(s.home, sh(s.home, 'ls', []).split('\n').find(n => n.startsWith('worker-'))!);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { await s.close(); }
});

test('final sequenced usage survives restart and replays exactly once before exit acknowledgment', async () => {
  const s = await fixture();
  try {
    const journal = s.journal();
    let fail = true;
    const client = new Proxy(s.client, { get(target, key: keyof Client) {
      if (key === 'run.usage') return async (p: Parameters<Client['run.usage']>[0]) => { if (fail) throw new Error('network'); return target[key](p); };
      return target[key];
    } });
    const api = journal.wrap(client);
    const runId = await api['run.start']({ taskId: s.task.id, machineId: 'm-worker', agent: 'mock', logPath: '', owner: s.owner });
    const usage = { costUsd: 0.5, tokensIn: 100, tokensOut: 20, provenance: 'actual' as const, cacheReadTokens: 10, cacheWriteTokens: null };
    await api['run.usage']({ runId, taskId: s.task.id, owner: s.owner, sequence: 1, usage: { ...usage, costUsd: 0.2 } });
    await api['run.usage']({ runId, taskId: s.task.id, owner: s.owner, sequence: 2, usage });
    await assert.rejects(api['run.exit']({ runId, taskId: s.task.id, owner: s.owner, reaped: true }), /network/);
    fail = false;
    journal.release();
    assert.equal((await journal.recover(s.client)).size, 0);
    await s.client['run.usage']({ runId, taskId: s.task.id, owner: s.owner, sequence: 2, usage });
    assert.equal(s.coord.getTask(s.task.id)!.cost_usd, 0.5);
    assert.equal(s.coord.getRun(runId)!.usage_seq, 2);
    assert.deepEqual(s.journal().runs, {});
  } finally { await s.close(); }
});

async function readyArtifact(s: Awaited<ReturnType<typeof fixture>>, task = s.task) {
  const owner = { generation: task.generation, assignee: task.assignee! };
  const base = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  const path = join(s.root, 'worktrees', `repo-${s.project.id.slice(2, 8)}`, task.id);
  mkdirSync(join(path, '..'), { recursive: true });
  sh(s.repo, 'git', ['worktree', 'add', '-qb', task.branch!, path, base]);
  writeFileSync(join(path, 'result.txt'), 'accepted');
  sh(path, 'git', ['add', '-A']); sh(path, 'git', ['commit', '-qm', 'accepted']);
  const head = sh(path, 'git', ['rev-parse', 'HEAD']);
  const journal = s.journal();
  const api = journal.wrap(s.client, { repo: s.repo, branch: task.branch!, base });
  const runId = await api['run.start']({ taskId: task.id, machineId: 'm-worker', agent: 'mock', logPath: '', owner });
  await api['run.update']({ runId, owner, patch: { status: 'done', pid: null, phase: 'prepare' } });
  await api['run.exit']({ runId, taskId: task.id, owner, reaped: true, noLaunchPhase: 'prepare' });
  await api['task.update']({ id: task.id, owner, patch: { status: 'ready', head_sha: head, base_sha: base, worktree: path, ready_at: Date.now(), lease_until: null } });
  journal.release();
  return { path, head, base };
}

test('ready artifact is durable before ready RPC; transient upload retries across restart without rerunning agent', async () => {
  const s = await fixture();
  try {
    const { head } = await readyArtifact(s);
    let calls = 0;
    const transport: BranchTransport = { async fetchBase() {}, async uploadBranch(task) { calls++; assert.equal(task.head_sha, head); if (calls === 1) throw new Error('temporary network failure'); return { head }; } };
    await deliver(s.worker(transport));
    assert.equal(s.coord.getTask(s.task.id)!.status, 'ready');
    await s.stopControllers();
    const saved = s.journal();
    await saved.acquire(s.client);
    assert.equal(saved.artifacts[s.task.id]!.failures, 1);
    saved.artifacts[s.task.id]!.retryAt = 0; saved.save(); saved.release();
    await deliver(s.worker(transport));
    assert.equal(calls, 2);
    assert.equal(s.journal().artifacts[s.task.id]!.uploaded, true);
    assert.equal(s.coord.runsFor(s.task.id).length, 1, 'upload must not launch another model attempt');
  } finally { await s.close(); }
});

test('an upload that a break stopped is tried again while a long one is still under way, and new work waits for both', { timeout: 40_000 }, async () => {
  const s = await fixture();
  const long = Promise.withResolvers<void>();
  try {
    await readyArtifact(s);
    s.coord.addTasks(s.project.id, [{ title: 'Small unrelated work', prompt: '@mock write other.txt correct', agent: 'mock' }], 'test');
    const second = s.coord.claimNext({ machineId: 'm-worker', agents: ['mock'], repos: { [s.project.id]: s.repo }, runningByAgent: {}, activeTaskIds: [s.task.id] })!.task;
    await readyArtifact(s, second);
    const uploaded = (id: string) => s.journal().artifacts[id]!.uploaded;
    let breaks = 0, claims = 0, underWay = false;
    const client = new Proxy(s.client, { get(target, key: keyof Client) {
      if (key === 'worker.claim') return async () => { claims++; return null; };
      if (key === 'task.get') return async (p: Parameters<Client['task.get']>[0]) => {
        if (p.id === second.id && !breaks++) throw new HubUnreachable('The connection broke.');
        return target[key](p);
      };
      return target[key];
    } });
    const worker = s.worker({ async fetchBase() {}, async uploadBranch(task) { if (task.id === s.task.id) { underWay = true; await long.promise; } return { head: task.head_sha! }; } }, client);
    await worker.tick();
    await until(() => underWay && breaks === 1, Boolean, 10_000, 'the long upload, and the break of the small one');
    assert.equal(uploaded(second.id), false);
    // As each report does.
    await until(async () => { await worker.tick(); return uploaded(second.id); }, Boolean, 10_000, 'the small one to arrive');
    await worker.tick();
    assert.deepEqual([uploaded(s.task.id), worker.delivering, worker.owesLook, claims], [false, true, true, 0]);
    assert.deepEqual(Object.values(s.journal().runs).map((run) => run.taskId), [s.task.id], 'the looks meanwhile left the long one alone');
    long.resolve();
    await until(() => uploaded(s.task.id), Boolean, 10_000, 'the long one to arrive');
    assert.deepEqual(s.journal().runs, {});
    await until(() => worker.delivering, (sending) => !sending);
    await worker.tick();
    assert.deepEqual([claims, worker.owesLook], [1, false]);
  } finally { long.resolve(); await s.close(); }
});

test('a look for new work that found no room or failed is owed until the hub was asked', async () => {
  const s = await fixture();
  try {
    let room = false, broken = true, claims = 0;
    const client = new Proxy(s.client, { get(target, key: keyof Client) {
      if (key === 'worker.claim') return async () => { claims++; if (broken) throw new HubUnreachable('The connection broke.'); return null; };
      return target[key];
    } });
    const worker = s.worker(noopTransport, client);
    Object.assign(worker, { sampleMemory: async () => ({ availableMb: 64_000, pressure: room ? 'normal' : 'critical', sampledAt: Date.now() }) });
    await worker.tick();
    assert.deepEqual([claims, worker.owesLook], [0, true], 'no room');
    room = true;
    await assert.rejects(worker.tick(), /The connection broke/);
    assert.deepEqual([claims, worker.owesLook], [1, true], 'no answer');
    broken = false;
    await worker.tick();
    assert.deepEqual([claims, worker.owesLook], [2, false]);
  } finally { await s.close(); }
});

for (const known of [true, false]) test(`checked work the hub never heard of is ${known ? 'reported again and delivered' : 'given back when it cannot be reported again'}`, async () => {
  const s = await fixture();
  try {
    const { head } = await readyArtifact(s);
    // As the hub has it when the last message was lost: the checks passed, and the task is still being checked.
    s.coord.updateTask(s.task.id, { status: 'verifying', head_sha: head, ready_at: null, lease_until: Date.now() + 90_000 });
    s.coord.updateRun(s.coord.latestRun(s.task.id)!.id, { status: 'succeeded' });
    if (!known) { const journal = s.journal(); await journal.acquire(s.client); delete journal.artifacts[s.task.id]!.ready; journal.save(); journal.release(); }
    let uploads = 0;
    const worker = s.worker({ async fetchBase() {}, async uploadBranch(task) { uploads++; assert.equal(task.status, 'ready'); return { head }; } });
    await deliver(worker);
    assert.deepEqual([s.coord.getTask(s.task.id)!.status, uploads, worker.unfinished], known ? ['ready', 1, false] : ['verifying', 0, false]);
    const lease = s.coord.getTask(s.task.id)!.lease_until;
    await worker.heartbeat();
    if (!known) assert.equal(s.coord.getTask(s.task.id)!.lease_until, lease, 'its claim is left to run out');
    assert.equal(s.coord.runsFor(s.task.id).length, 1);
  } finally { await s.close(); }
});

test('canceling during upload aborts within heartbeat while another claim still renews', async () => {
  const s = await fixture();
  try {
    await readyArtifact(s);
    const second = s.coord.addTasks(s.project.id, [{ title: 'Unrelated current task', prompt: '@mock write other.txt correct', agent: 'mock' }], 'test').created[0]!;
    const claim = s.coord.claimNext({ machineId: 'm-worker', agents: ['mock'], repos: { [s.project.id]: s.repo }, runningByAgent: {}, activeTaskIds: [s.task.id] })!.task;
    assert.equal(claim.id, second.id);
    let signal: AbortSignal | undefined;
    const worker = s.worker({ async fetchBase() {}, async uploadBranch(_task, _repo, _branch, _base, incoming) { signal = incoming; await new Promise((_resolve, reject) => incoming!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); return { head: '' }; } });
    worker.active.set(second.id, { task: claim, agent: 'mock', leaseUntil: Date.now() + 60_000 });
    await worker.recoverLocal();
    await until(() => !!signal, Boolean);
    s.coord.control(s.task.id, 'cancel', 'test');
    await worker.heartbeat();
    await until(() => worker.delivering, (sending) => !sending);
    assert.equal(signal!.aborted, true);
    assert.ok(s.coord.getTask(second.id)!.lease_until! > Date.now());
  } finally { await s.close(); }
});

for (const newCommit of [false, true]) test(`real single merge cleanup ${newCommit ? 'preserves later local commit' : 'removes accepted worker artifact'}`, async () => {
  const s = await fixture();
  const integrator = new Integrator(s.coord, new Semaphore(1));
  try {
    const { head, path } = await readyArtifact(s);
    assert.equal(await integrator.step(s.project.id), true);
    assert.equal(s.coord.getTask(s.task.id)!.status, 'done');
    assert.notEqual(s.coord.getTask(s.task.id)!.head_sha, head, 'real single merge records a merge commit');
    assert.equal(existsSync(path), true, 'remote artifact exists before worker tidy');
    if (newCommit) {
      writeFileSync(join(path, 'later.txt'), 'preserve');
      sh(path, 'git', ['add', '-A']); sh(path, 'git', ['commit', '-qm', 'later local work']);
    }
    await s.worker(noopTransport).tidyLocal();
    assert.equal(existsSync(path), newCommit);
  } finally { await integrator.stop(); await s.close(); }
});

test('upload retry budget is bounded and never invokes a new agent', async () => {
  const s = await fixture();
  try {
    await readyArtifact(s);
    let calls = 0;
    const transport: BranchTransport = { async fetchBase() {}, async uploadBranch() { calls++; throw new Error('offline'); } };
    for (let i = 0; i < 7; i++) {
      await s.stopControllers();
      const journal = s.journal(); await journal.acquire(s.client); journal.artifacts[s.task.id]!.retryAt = 0; journal.save(); journal.release();
      await deliver(s.worker(transport));
    }
    assert.equal(calls, 6);
    assert.equal(s.coord.getTask(s.task.id)!.status, 'needs_human');
    assert.equal(s.coord.runsFor(s.task.id).length, 1, 'upload must not launch another model attempt');
  } finally { await s.close(); }
});

test('waiting in vain for a place on the hub uses up no tries', async () => {
  const s = await fixture();
  try {
    const { head } = await readyArtifact(s);
    let calls = 0;
    const worker = s.worker({ async fetchBase() {}, async uploadBranch() { if (++calls < 8) throw new HubBusy('Your hub was busy.'); return { head }; } });
    for (let i = 0; i < 7; i++) await deliver(worker);
    const { failures, uploaded, error } = s.journal().artifacts[s.task.id]!;
    assert.deepEqual([calls, failures, uploaded, error], [7, 0, false, 'Your hub was busy.']);
    await deliver(worker);
    assert.deepEqual([s.journal().artifacts[s.task.id]!.uploaded, s.coord.getTask(s.task.id)!.status], [true, 'ready']);
  } finally { await s.close(); }
});

test('replacement generation retires stale pending upload without blocking a later claim', async () => {
  const s = await fixture();
  try {
    await readyArtifact(s);
    s.coord.control(s.task.id, 'cancel', 'test');
    s.coord.control(s.task.id, 'retry', 'test');
    const replacement = s.coord.claimNext({ machineId: 'm-worker', agents: ['mock'], repos: { [s.project.id]: s.repo }, runningByAgent: {} })!.task;
    assert.ok(replacement.generation > s.task.generation);
    let calls = 0;
    await deliver(s.worker({ async fetchBase() {}, async uploadBranch() { calls++; throw new Error('must not upload canceled branch'); } }));
    assert.equal(calls, 0);
    assert.equal(s.journal().artifacts[s.task.id]!.retired, true);
  } finally { await s.close(); }
});

test('real remote mock attempt journals and uploads its ready artifact', async () => {
  const s = await fixture();
  try {
    // Return the preexisting claim once, so the real runner traverses every journal wrapper.
    const original = await s.client['task.get']({ id: s.task.id });
    let claimed = false;
    const client = new Proxy(s.client, { get(target, key: keyof Client) {
      if (key === 'worker.claim') return async () => {
        if (claimed) return null; claimed = true;
        return { task: original.task, project: s.project, config: s.coord.configFor(s.project.id), route: { agent: 'mock', model: null }, startPoint: sh(s.repo, 'git', ['rev-parse', 'HEAD']) };
      };
      return target[key];
    } });
    let uploads = 0;
    const worker = s.worker({ async fetchBase() {}, async uploadBranch(task) { uploads++; assert.equal(s.journal().artifacts[task.id]!.head, task.head_sha); return { head: task.head_sha! }; } }, client);
    await worker.tick();
    await until(() => uploads, value => value === 1);
    await worker.drain();
    assert.equal(s.coord.getTask(s.task.id)!.status, 'ready');
    assert.deepEqual(s.journal().runs, {});
  } finally { await s.close(); }
});

test('explicit owner attestation retires the matching spawning intent while task status alone cannot', async () => {
  const s = await fixture();
  try {
    const journal = s.journal();
    const api = journal.wrap(s.client);
    const runId = await api['run.start']({ taskId: s.task.id, machineId: 'm-worker', agent: 'mock', logPath: '', owner: s.owner });
    await api['run.update']({ runId, owner: s.owner, patch: { phase: 'agent:spawning' } });
    s.coord.updateRun(runId, { status: 'stopped', pid: null, stop_reason: 'ordinary stop' });
    assert.ok((await journal.recover(s.client)).has(s.task.id));
    s.coord.updateRun(runId, { stop_reason: 'Owner you attested stopped: manually inspected process table' });
    assert.equal((await journal.recover(s.client)).size, 0);
    assert.deepEqual(s.journal().runs, {});
  } finally { await s.close(); }
});
