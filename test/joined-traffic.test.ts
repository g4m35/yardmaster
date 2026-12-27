import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildMethods, dispatch, type HubHooks } from '../src/api.ts';
import { ensureCloudConfig } from '../src/cloud-config.ts';
import { loadConfig, resolveConfig } from '../src/config.ts';
import { Coordinator } from '../src/coordinator.ts';
import { DashboardSessions } from '../src/dashboard-session.ts';
import { openDb } from '../src/db.ts';
import { RelayFeed } from '../src/event-stream.ts';
import { fleetClient, joinFleet } from '../src/fleet-client.ts';
import { hubKey } from '../src/hub-identity.ts';
import { machineChannel } from '../src/machine-channel.ts';
import { MachineGateway } from '../src/machine-gateway.ts';
import { pendingFor } from '../src/machines.ts';
import { publicBytes } from '../src/noise.ts';
import { authorizeWorkerRpc, PairingStore } from '../src/pairing.ts';
import { CloudRelayClient } from '../src/relay-client.ts';
import { RELAY_PACE, Semaphore } from '../src/runner.ts';
import { MachineSlots, WorkerLoop } from '../src/worker.ts';
import { WorkerHost } from '../src/worker-host.ts';
import { joinedWorld } from './joined-harness.ts';
import { RELAY_ORIGIN, startRelay } from './relay-harness.ts';
import { sandbox, sh, until } from './helpers.ts';
import { httpTransport } from '../src/transport.ts';

/**
 * What a joined computer costs on Cloudflare's free plan. Each message that reaches the relay object wakes it, and 20
 * of them count as one of the 100,000 requests a day.
 */

test('an idle joined computer with three projects sends a few dozen messages an hour, and hears about work at once', { timeout: 120_000 }, async (t) => {
  const box = sandbox();
  const { hubId } = ensureCloudConfig(RELAY_ORIGIN);
  const native = { WebSocket: globalThis.WebSocket, Response: globalThis.Response };
  const relay = await startRelay();
  globalThis.WebSocket = Object.assign(function Socket(url: string) { return url.includes('/relay/hub/') ? relay.openHub(url) : relay.openMachine(url); },
    { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }) as unknown as typeof WebSocket;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
  const db = openDb(join(box.home, 'y.db'));
  const coord = new Coordinator(db), pairing = new PairingStore(db, { ownerId: 'personal' });
  const projects = [await coord.registerProject(box.repo)];
  for (const name of ['b', 'c']) {
    const root = join(box.root, name);
    sh(box.root, 'git', ['init', '-q', '-b', 'main', root]);
    sh(root, 'git', ['commit', '-q', '--allow-empty', '-m', name]);
    projects.push(await coord.registerProject(root));
  }
  const methods = buildMethods(coord, { machineId: 'm-hub', externalWorker: true } as HubHooks);
  const asked: string[] = [];
  // The hub's HTTP server without the network, whose own timers do not follow this test's clock.
  const local = async (path: string, init: RequestInit): Promise<Response> => {
    const params = JSON.parse(String(init.body)) as { code: string; machineId: string };
    if (path === '/api/pair') return Response.json({ ok: true, result: pairing.redeemInvitation(params.code, params.machineId) });
    const who = pairing.authenticate(new Headers(init.headers).get('authorization')!.slice(7))!;
    const method = path.slice('/api/rpc/'.length);
    asked.push(method);
    if (method === 'fleet.identity') return Response.json({ ok: true, result: who });
    authorizeWorkerRpc(coord, who, method, params);
    return Response.json({ ok: true, result: await dispatch(methods, method, params) ?? null });
  };
  const gateway = new MachineGateway({ key: hubKey, version: '1.0.0', authenticate: (token) => pairing.authenticate(token), local, pending: (m, p) => pendingFor(coord, m, p), onLeft: (m) => coord.machineLeft(m) });
  const client = new CloudRelayClient({ sessions: new DashboardSessions(db), methods, feed: new RelayFeed(db), machines: gateway });
  client.start();
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
  const pass = async (ms: number, step: number) => { for (let gone = 0; gone < ms; gone += step) { t.mock.timers.tick(step); await settle(); } };
  await settle();

  const { code } = pairing.createInvitation({ kind: 'owner', ownerId: 'personal' }, { projectIds: projects.map((p) => p.id) });
  const hub = `${RELAY_ORIGIN}/h/${hubId}`, key = publicBytes(hubKey()).toString('base64url');
  const joining = joinFleet({ hub, code, hubKey: key, machineId: 'm-far' });
  await pass(500, 5);
  const slots = new MachineSlots();
  const host = new WorkerHost({ slots, channel: machineChannel(hub, key), say: () => undefined, projects: (await joining).projects.map((g) => ({ name: g.name!, loop: new WorkerLoop({
    hub, client: fleetClient(hub, g.token, { hubKey: key }), machineId: 'm-far', name: 'far', repos: () => ({ [g.identity.projectId]: box.repo }), agents: () => ['mock'],
    localConfig: () => resolveConfig([loadConfig(), { disk: { minFreeGb: 0, maxWorktreesGb: null } }]), transport: httpTransport(hub, g.token, 'm-far', key), verifySlots: new Semaphore(1), slots, pace: RELAY_PACE, partial: true,
    sampleMemory: async () => ({ availableMb: 64_000, pressure: null, sampledAt: Date.now() }), loadPerCpu: () => 0,
  }) })) });
  t.after(async () => { t.mock.timers.reset(); await host.stop(); client.stop(); db.close(); Object.assign(globalThis, native); });
  host.start();
  // Reading the disk takes real time, which the test's clock does not give.
  for (let i = 0; i < 400 && !coord.getMachine('m-far'); i++) { await pass(100, 20); await new Promise<void>((r) => { setImmediate(() => r()); }); }
  assert.ok(coord.getMachine('m-far'), 'the first report arrived');
  await pass(60_000, 500);
  const before = relay.hub.messages, woken = relay.hub.woken;
  asked.length = 0;
  let offline = 0, slept = 0;
  for (let s = 0; s < 3600; s += 5) {
    await pass(5_000, 1_000);
    // Under the test's clock, real disk reads need real time to finish.
    if (s % 60 === 0) await new Promise<void>((r) => { setImmediate(() => r()); });
    const board = await dispatch(methods, 'board.status', {}) as { machines: { id: string; online: boolean }[] };
    if (!board.machines.find((m) => m.id === 'm-far')!.online) offline++;
    const messages = relay.hub.messages;
    relay.hub.sleep();
    if (messages === relay.hub.messages) slept++;
  }
  const perHour = relay.hub.messages - before;
  t.diagnostic(`idle, three projects: ${perHour} messages an hour (${Math.ceil(perHour / 20)} billed requests), relay woken ${relay.hub.woken - woken} times; asked ${asked.length} times: ${JSON.stringify(Object.fromEntries([...new Set(asked)].map((m) => [m, asked.filter((x) => x === m).length])))}`);
  assert.equal(offline, 0, 'the hub shows it as online the whole time');
  assert.ok(perHour <= 100, `${perHour} messages an hour`);
  assert.ok(asked.filter((m) => m === 'machine.heartbeat').length >= 75, 'and it did report for all three');

  asked.length = 0;
  coord.addTasks(projects[1]!.id, [{ title: 'Paused work', agent: 'mock' }], 'test');
  coord.setPaused(null, true, 'you');
  gateway.review();
  await pass(1_000, 50);
  assert.deepEqual(asked, [], 'work that cannot start is not announced');
  coord.setPaused(null, false, 'you');
  gateway.review();
  await pass(1_000, 50);
  assert.ok(asked.includes('worker.claim'), 'work that can start is, at once');
});

test('a busy joined computer batches what it reports', { timeout: 90_000 }, async (t) => {
  const w = await joinedWorld(t);
  const { hub, code, hubKey: key } = await w.invite();
  const { projects } = await joinFleet({ hub, code, hubKey: key, machineId: 'm-far' });
  const slots = new MachineSlots(), repo = w.clone('far');
  const host = new WorkerHost({ slots, channel: machineChannel(hub, key), say: () => undefined, projects: projects.map((g) => ({ name: g.name!, loop: new WorkerLoop({
    hub, client: fleetClient(hub, g.token, { hubKey: key }), machineId: 'm-far', repos: () => ({ [w.project.id]: repo }), agents: () => ['mock'],
    localConfig: () => resolveConfig([loadConfig(), { worktreeRoot: join(w.root, 'far-worktrees') }]), transport: httpTransport(hub, g.token, 'm-far', key), verifySlots: new Semaphore(1), slots, pace: RELAY_PACE, partial: true,
  }) })) });
  host.start();
  t.after(() => host.stop());
  // Something new to report twice a second: activity, log lines, cost and changed files.
  const steps = Array.from({ length: 100 }, (_, i) => `@mock write busy/file${i}.txt line${i}\n@mock cost 0.0001\n@mock sleep 500`).join('\n');
  const { created } = w.hub.coord.addTasks(w.project.id, [{ title: 'Stay busy', prompt: steps, files: ['busy/**'], agent: 'mock' }], 'test');
  const id = created[0]!.id;
  await until(() => w.hub.coord.latestRun(id)?.phase, (p) => p === 'agent', 20_000, 'the agent to run');
  await new Promise((r) => setTimeout(r, 1_000));
  const from = w.relay.hub.messages, started = Date.now();
  await new Promise((r) => setTimeout(r, 30_000));
  const perHour = Math.round((w.relay.hub.messages - from) * 3_600_000 / (Date.now() - started));
  t.diagnostic(`busy: ${w.relay.hub.messages - from} messages in 30 seconds, about ${perHour} an hour (${Math.ceil(perHour / 20)} billed requests)`);
  assert.ok(perHour <= 6_000, `${perHour} messages an hour`);
  const run = w.hub.coord.latestRun(id)!;
  assert.deepEqual([run.status, w.hub.coord.runsFor(id).length], ['running', 1], w.hub.coord.eventsSince(0, null, 50, id).map((e) => e.message).join('\n'));
  assert.ok(run.cost_usd > 0 && run.last_activity, 'the hub still follows along');
  await w.hub.client['task.control']({ id, action: 'cancel' });
  await until(() => w.hub.coord.latestRun(id)!.pid, (pid) => pid === null, 15_000, 'the agent to stop');
});
