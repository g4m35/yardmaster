import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { startRelay, type Relay } from './relay-harness.ts';

/** The relay's part of a joined computer's connection: moving sealed bytes, and turning everyone else away. */

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve)); };
type Message = { type: string; channel?: string; code?: number };

function listen(ws: WebSocket) {
  const heard = { texts: [] as Message[], binary: [] as Buffer[], closed: null as { code: number; reason: string } | null };
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') heard.texts.push(JSON.parse(data) as Message); else heard.binary.push(Buffer.from(data as ArrayBuffer)); });
  ws.addEventListener('close', ({ code, reason }) => { heard.closed = { code, reason }; });
  return Object.assign(heard, { ws });
}

async function hub(relay: Relay, id: string, features: string[] | undefined = ['machines']) {
  const h = listen(relay.openHub(`wss://relay.example/relay/hub/${id}`));
  await settle();
  h.ws.send(JSON.stringify({ type: 'auth', hubId: id, hubSecret: `ymcs_${id}_${'x'.repeat(24)}`, name: id, version: '1', codeHashes: [], features }));
  await settle();
  return h;
}

async function machine(relay: Relay, id: string, headers?: Record<string, string>, query = '') {
  const m = listen(relay.openMachine(`wss://relay.example/h/${id}/connect${query}`, headers));
  await settle();
  return m;
}

function restoring(t: TestContext) {
  const { Response: native } = globalThis;
  t.after(() => { globalThis.Response = native; });
}

test('sealed bytes go both ways under a channel id, and each side hears when the other leaves', async (t) => {
  restoring(t);
  const relay = await startRelay();
  const h = await hub(relay, 'hub-one-1');
  const a = await machine(relay, 'hub-one-1'), b = await machine(relay, 'hub-one-1');
  const [first, second] = h.texts.filter((m) => m.type === 'machine_open').map((m) => m.channel!);
  assert.match(first!, /^[0-9a-f]{16}$/);
  assert.notEqual(first, second);
  a.ws.send(Buffer.from('sealed'));
  await settle();
  assert.equal(h.binary[0]!.toString('hex'), first + Buffer.from('sealed').toString('hex'));
  relay.hub.sleep();
  h.ws.send(Buffer.concat([Buffer.from(second!, 'hex'), Buffer.from('answer')]));
  await settle();
  assert.deepEqual([a.binary.length, b.binary.map(String)], [0, ['answer']]);
  b.ws.close();
  await settle();
  assert.deepEqual(h.texts.at(-1), { type: 'machine_close', channel: second });
  h.ws.send(JSON.stringify({ type: 'machine_close', channel: first, code: 4403 }));
  await settle();
  assert.equal(a.closed?.code, 4403);
});

test('two hubs on one relay cannot reach each other\'s computers', async (t) => {
  restoring(t);
  const relay = await startRelay();
  const one = await hub(relay, 'hub-one-1'), two = await hub(relay, 'hub-two-2');
  const a = await machine(relay, 'hub-one-1');
  const channel = one.texts.find((m) => m.type === 'machine_open')!.channel!;
  two.ws.send(Buffer.concat([Buffer.from(channel, 'hex'), Buffer.from('stolen')]));
  two.ws.send(JSON.stringify({ type: 'machine_close', channel }));
  a.ws.send(Buffer.from('for one'));
  await settle();
  assert.deepEqual([a.binary.length, a.closed], [0, null]);
  assert.deepEqual([one.binary.length, two.binary.length], [1, 0]);
  assert.equal(two.texts.some((m) => m.type.startsWith('machine')), false);
});

test('a browser, a request that is no connection and an unproven hub get nothing', async (t) => {
  restoring(t);
  const relay = await startRelay();
  const h = await hub(relay, 'hub-one-1');
  for (const headers of [{ cookie: 'a=b' }, { origin: 'https://relay.example' }, { 'sec-fetch-site': 'none' }]) {
    assert.ok((await machine(relay, 'hub-one-1', headers)).closed, JSON.stringify(headers));
  }
  assert.equal((await relay.fetch('/h/hub-one-1/connect')).status, 403);
  const page = await relay.fetch('/h/hub-one-1');
  assert.deepEqual([page.status, /ym start --join/.test(await page.text())], [404, true]);
  assert.equal(h.texts.some((m) => m.type === 'machine_open'), false);
  const m = await machine(relay, 'hub-one-1');
  const channel = h.texts.find((x) => x.type === 'machine_open')!.channel!;
  const fake = listen(relay.openHub('wss://relay.example/relay/hub/hub-one-1'));
  await settle();
  fake.ws.send(Buffer.concat([Buffer.from(channel, 'hex'), Buffer.from('forged')]));
  await settle();
  assert.deepEqual([m.binary.length, fake.closed?.code], [0, 1008]);
  assert.equal((await (await relay.fetch('/api/health')).json() as { machines: boolean }).machines, true);
});

test('text, empty and oversized messages close a connection', async (t) => {
  restoring(t);
  const relay = await startRelay();
  const h = await hub(relay, 'hub-one-1');
  for (const bad of ['{"type":"auth"}', Buffer.alloc(0), Buffer.alloc(65_536)]) {
    const m = await machine(relay, 'hub-one-1');
    m.ws.send(bad);
    await settle();
    assert.equal(m.closed?.code, 4400);
  }
  assert.equal(h.binary.length, 0);
  assert.equal(h.texts.filter((m) => m.type === 'machine_close').length, 3, 'the hub forgets them too');
  const quiet = await machine(relay, 'hub-one-1');
  const before = relay.hub.messages;
  quiet.ws.send('{"type":"ping"}');
  await settle();
  assert.deepEqual([quiet.texts, relay.hub.messages], [[{ type: 'pong' }], before], 'a connection check does not wake the relay');
});

test('a computer hears why it cannot connect: hub away, hub too old, too many', async (t) => {
  restoring(t);
  const relay = await startRelay();
  assert.equal((await machine(relay, 'hub-one-1')).closed?.code, 4503);
  await hub(relay, 'hub-one-1', undefined);
  const old = await hub(relay, 'hub-old-1', []);
  assert.equal((await machine(relay, 'hub-old-1')).closed?.code, 4426);
  assert.equal(old.texts.some((m) => m.type === 'machine_open'), false);
  const adopted = await hub(relay, 'hub-kept-1');
  const kept = relay.hubs.get('hub-kept-1')!.sockets[0]!;
  const { machines: _unknown, ...earlier } = kept.attachment as { machines: boolean };
  kept.attachment = earlier;
  assert.equal((await machine(relay, 'hub-kept-1')).closed?.code, 4503);
  assert.equal(adopted.closed?.code, 1012, 'a tunnel from before the update reconnects, to say what it can do');
  const open = [];
  for (let i = 0; i < 17; i++) open.push(await machine(relay, 'hub-one-1'));
  assert.deepEqual(open.map((m) => m.closed?.code), [...Array<undefined>(16).fill(undefined), 4429]);
  assert.equal((await machine(relay, 'hub-one-1', { 'cf-connecting-ip': '198.51.100.1' })).closed, null, 'another network still can');
  const knocks = [];
  for (let i = 0; i < 61; i++) { const m = await machine(relay, 'hub-one-1', { 'cf-connecting-ip': '2001:db8::' + i.toString(16) }); knocks.push(m.closed?.code); m.ws.close(); await settle(); }
  assert.deepEqual([knocks[59], knocks[60]], [undefined, 4429], 'one network cannot knock without end');
});

test('a hub that leaves, or comes back over a new tunnel, ends the channels of the old one', async (t) => {
  restoring(t);
  const relay = await startRelay();
  const h = await hub(relay, 'hub-one-1');
  const a = await machine(relay, 'hub-one-1');
  const next = await hub(relay, 'hub-one-1');
  assert.equal(a.closed?.code, 4503);
  assert.ok(h.closed);
  const b = await machine(relay, 'hub-one-1');
  assert.equal(b.closed, null);
  next.ws.close();
  await settle();
  assert.equal(b.closed?.code, 4503);
});

test('connections that never sign in cannot keep joined computers out', async (t) => {
  restoring(t);
  const relay = await startRelay();
  const h = await hub(relay, 'hub-one-1');
  const from = (n: number) => ({ 'cf-connecting-ip': `198.51.100.${n}` });
  const joined = await machine(relay, 'hub-one-1', from(1));
  h.ws.send(JSON.stringify({ type: 'machine_ready', channel: h.texts.find((m) => m.type === 'machine_open')!.channel }));
  await settle();
  const strangers = [];
  for (let i = 0; i < 70; i++) strangers.push(await machine(relay, 'hub-one-1', from(2 + i)));
  assert.equal(strangers.filter((m) => !m.closed).length, 16);
  assert.deepEqual([strangers[0]!.closed?.code, strangers.at(-1)!.closed], [4429, null], 'the oldest makes room');
  assert.equal(joined.closed, null);
  const back = await machine(relay, 'hub-one-1', from(1));
  assert.equal(back.closed, null, 'a computer that lost its connection returns');
  assert.equal(h.texts.filter((m) => m.type === 'machine_close').length, 55, 'the hub forgets those that made room');
  const ipv6 = [];
  for (let i = 0; i < 17; i++) ipv6.push(await machine(relay, 'hub-one-1', { 'cf-connecting-ip': `2001:db8:0:ab${i.toString(16).padStart(2, '0')}::1` }));
  assert.equal(ipv6.at(-1)!.closed?.code, 4429, 'one /56 is one network');
});

test('a computer that can wait is kept for a hub that is between two connections, and nothing it said is lost', async (t) => {
  restoring(t);
  const relay = await startRelay();
  assert.equal((await machine(relay, 'hub-one-1', undefined, '?wait=1')).closed?.code, 4503, 'a hub that was never here is not waited for');
  const h = await hub(relay, 'hub-one-1');
  h.ws.close();
  await settle();
  assert.equal((await machine(relay, 'hub-one-1')).closed?.code, 4503, 'an earlier version is refused as before');
  const a = await machine(relay, 'hub-one-1', undefined, '?wait=1');
  a.ws.send(Buffer.from('hello'));
  await settle();
  assert.deepEqual([a.closed, a.texts], [null, [{ type: 'waiting' }]]);
  relay.hub.sleep();
  const back = await hub(relay, 'hub-one-1');
  const channel = back.texts.find((m) => m.type === 'machine_open')!.channel!;
  assert.deepEqual(back.binary.map((m) => m.toString('hex')), [channel + Buffer.from('hello').toString('hex')]);
  back.ws.send(Buffer.concat([Buffer.from(channel, 'hex'), Buffer.from('answer')]));
  await settle();
  assert.deepEqual(a.binary.map(String), ['answer']);

  // A second one speaks on a tunnel that broke without the relay noticing.
  const b = await machine(relay, 'hub-one-1', undefined, '?wait=1');
  relay.hub.sockets.find((s) => s.tags.includes('hub'))!.dead = true;
  b.ws.send(Buffer.from('lost?'));
  await settle();
  const third = await hub(relay, 'hub-one-1');
  assert.equal(third.binary.length, 1);
  assert.equal(third.binary[0]!.subarray(8).toString(), 'lost?');
  assert.deepEqual([a.closed?.code, a.texts.at(-1)], [4503, { type: 'closed', code: 4503 }], 'the one whose keys the hub no longer has connects again, and hears so at once');
  assert.equal(b.closed, null);
  await hub(relay, 'hub-one-1', []);
  assert.equal(b.closed?.code, 4426, 'a hub that cannot serve it says so');
});

test('a slow code directory holds up no answer of the hub, and a broken tunnel ends its channels however the platform reports it', async (t) => {
  restoring(t);
  const relay = await startRelay();
  let answer = () => {};
  relay.directory = new Promise((resolve) => { answer = resolve; });
  const h = listen(relay.openHub('wss://relay.example/relay/hub/hub-one-1'));
  await settle();
  h.ws.send(JSON.stringify({ type: 'auth', hubId: 'hub-one-1', hubSecret: `ymcs_hub-one-1_${'x'.repeat(24)}`, name: 'one', version: '1', codeHashes: ['a'.repeat(64)], features: ['machines'] }));
  await settle();
  const a = await machine(relay, 'hub-one-1');
  const channel = h.texts.find((m) => m.type === 'machine_open')!.channel!;
  h.ws.send(Buffer.concat([Buffer.from(channel, 'hex'), Buffer.from('answer')]));
  await settle();
  assert.deepEqual(a.binary.map(String), ['answer']);
  answer();
  const end = relay.hub.sockets.find((s) => s.tags.includes('hub'))!;
  end.readyState = 3;
  relay.hub.sockets = relay.hub.sockets.filter((s) => s !== end);
  await relay.hub.run((object) => object.webSocketError(end, new Error('The network failed.')));
  await settle();
  assert.equal(a.closed?.code, 4503);
});
