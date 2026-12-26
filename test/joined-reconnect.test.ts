import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Client } from '../src/api.ts';
import { fleetClient, joinFleet } from '../src/fleet-client.ts';
import { MachineChannel } from '../src/machine-channel.ts';
import { patientClient } from '../src/patience.ts';
import type { CloudRelayClient } from '../src/relay-client.ts';
import { joinedWorld, type World } from './joined-harness.ts';
import { until } from './helpers.ts';

/** How a joined computer finds its hub again, and what it says meanwhile. */

async function connected(t: TestContext, w: World) {
  const { hub, code, hubKey } = await w.invite();
  const { projects } = await joinFleet({ hub, code, hubKey, machineId: 'm-far' });
  const { token } = projects[0]!;
  const client = fleetClient(hub, token, { hubKey });
  const channel = new MachineChannel(hub, hubKey);
  const seen = { up: [] as number[], said: [] as string[], broken: [] as string[], opened: 0 };
  w.net.onMachine = () => { seen.opened++; };
  const letGo = channel.hold({ onConnected: () => seen.up.push(Date.now()), onLost: (err) => seen.said.push(err.message), onNudge: () => undefined, onBroken: (how) => seen.broken.push(how) });
  t.after(letGo);
  const ask = async () => (await channel.fetch('/api/rpc/task.list', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: w.project.id }) })).status;
  assert.equal(await ask(), 200);
  return { seen, letGo, ask, client, token };
}
const relayOf = (w: World) => (w.hub as unknown as { cloudRelay: CloudRelayClient }).cloudRelay;

for (const noticed of [true, false]) test(`a computer is back within moments of its hub when the relay ${noticed ? 'notices' : 'does not notice'} the break`, { timeout: 60_000 }, async (t) => {
  const w = await joinedWorld(t);
  // The worst case seen with Node: the relay's closing frame arrives, but the event for it does not.
  w.relay.silentCloses = true;
  const { seen, ask } = await connected(t, w);
  const rounds = 3;
  for (let round = 1; round <= rounds; round++) {
    const from = Date.now();
    if (noticed) w.cut(); else w.cutUnnoticed();
    await until(async () => (await w.hub.client['cloud.status']({})).lastConnectedAt!, (at) => at > from, 8_000, 'the hub to return');
    const hubBack = (await w.hub.client['cloud.status']({})).lastConnectedAt!;
    await until(() => seen.up.at(-1)!, (at) => at > hubBack - 5, 15_000, 'the computer to return');
    const after = seen.up.at(-1)! - hubBack;
    t.diagnostic(`hub back after ${hubBack - from} ms, the computer ${after} ms later`);
    assert.ok(after < 3_000, `${after} ms after the hub`);
    assert.equal(await ask(), 200);
  }
  assert.ok(seen.opened <= 1 + 2 * rounds, `${seen.opened} connections for ${rounds} breaks`);
  assert.deepEqual([...new Set(seen.said)], ['The connection to your hub broke. Connecting again; work here goes on.']);
  assert.equal(seen.broken.length, rounds, seen.broken.join('\n'));
  assert.match(seen.broken[0]!, /^close code 4503 after \d+ s; sent \d+\.\d MB in \d+ messages, received \d+\.\d MB in \d+ messages, at most \d+\.\d\d MB waiting$/);
  const logged = w.hub.coord.eventsSince(0, null, 200).filter((e) => /lost its connection to the relay/.test(e.message));
  assert.equal(logged.length, rounds);
  assert.match(logged[0]!.message, /close code 1006 after \d+ s; sent/);
});

test('a computer is called offline only after a minute, and is not asked for again and again', { timeout: 60_000 }, async (t) => {
  const w = await joinedWorld(t);
  const cloud = relayOf(w) as unknown as { stop: () => void; ticker: NodeJS.Timeout };
  // A mocked clock cannot clear a timer from before it.
  const { ticker } = cloud;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
  let ready = false;
  const opening = connected(t, w).finally(() => { ready = true; });
  while (!ready) { t.mock.timers.tick(5); await settle(); }
  const { seen } = await opening;
  cloud.stop();
  await settle();
  const from = Date.now(), before = seen.opened;
  let offlineAt = 0;
  for (let ms = 0; ms < 10 * 60_000; ms += 500) {
    t.mock.timers.tick(500);
    await settle();
    if (!offlineAt && /is offline/.test(seen.said.at(-1)!)) offlineAt = Date.now() - from;
  }
  t.diagnostic(`offline after ${offlineAt / 1000} s, ${seen.opened - before} connections in ten minutes`);
  assert.ok(offlineAt >= 60_000 && offlineAt < 150_000, `${offlineAt} ms`);
  assert.match(seen.said.at(-1)!, /Your hub computer is offline/);
  assert.ok(seen.opened - before <= 20, `${seen.opened - before} connections`);
  t.mock.timers.reset();
  clearInterval(ticker);
});

test('a command that starts while the hub reconnects waits for it instead of failing', { timeout: 40_000 }, async (t) => {
  const w = await joinedWorld(t);
  const { letGo, client } = await connected(t, w);
  letGo();
  await until(() => w.wires().length, (n) => n === 0, 3000, 'the connection to close');
  w.cut();
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(Array.isArray(await client['task.list']({ projectId: w.project.id })));
});

test('a command that waits for its hub leaves the few connections of its network to others', { timeout: 60_000 }, async (t) => {
  const w = await joinedWorld(t);
  const { hub, code, hubKey } = await w.invite();
  const { token } = (await joinFleet({ hub, code, hubKey, machineId: 'm-far' })).projects[0]!;
  let opened = 0;
  w.net.onMachine = () => { opened++; };
  const command = (channel: MachineChannel) => {
    const list = async () => (await channel.fetch('/api/rpc/task.list', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: w.project.id }) })).json();
    return (forMs: number) => { const giveUp = Date.now() + forMs; return patientClient({ 'worker.project': list } as unknown as Client, () => giveUp)['worker.project']({ projectId: w.project.id }); };
  };
  const inTouch = command(new MachineChannel(hub, hubKey)), fresh = command(new MachineChannel(hub, hubKey));
  await inTouch(5_000);
  await until(() => w.wires().length, (n) => n === 0, 3_000, 'the connections to close');
  relayOf(w).stop();
  await until(() => w.relay.hub.sockets.length, (n) => n === 0, 3_000, 'the hub to leave');
  // From now on the relay turns computers away at once, as it does when the hub is gone for some minutes.
  const { storage } = w.relay.hub;
  storage.set('meta', { ...storage.get('meta') as object, lastSeenAt: Date.now() - 10 * 60_000 });

  opened = 0;
  const started = Date.now();
  await assert.rejects(fresh(30_000), /Your hub computer is offline/);
  assert.equal(opened, 1, 'waiting longer gains nothing');
  assert.ok(Date.now() - started < 3_000);

  opened = 0;
  await assert.rejects(inTouch(9_000), /broke before it answered/);
  t.diagnostic(`${opened} connections in ${Date.now() - started} ms`);
  assert.ok(opened >= 2 && opened <= 6, `${opened} connections`);
  relayOf(w).start();
  await until(async () => (await w.hub.client['cloud.status']({})).machines, Boolean, 5_000, 'the hub to return');
  assert.equal((await inTouch(15_000) as unknown as { ok: boolean }).ok, true);
});
