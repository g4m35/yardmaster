import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { FakeSocket, HubObject, installRuntime, relayModule, RELAY_ORIGIN, startRelay } from './relay-harness.ts';

installRuntime();

function socket(authed: boolean) {
  const sent: Record<string, unknown>[] = [];
  const attachment = { authed, hubId: 'hub-fixture', alarm: true };
  return { sent, readyState: WebSocket.OPEN, deserializeAttachment: () => attachment, send: (text: string) => { sent.push(JSON.parse(text)); } };
}

const platform = { setWebSocketAutoResponse: () => undefined, getWebSocketAutoResponseTimestamp: () => null };

test('a socket that has not proven the hub secret never receives a browser request', async () => {
  const relay = '../relay/src/worker.ts';
  const { HubRelayDO } = await import(relay);
  const stranger = socket(false), hub = socket(true);
  const sockets = [stranger];
  const object = new HubRelayDO({ ...platform, getWebSockets: (tag: string) => tag === 'hub' ? sockets : [], getTags: () => ['hub'], storage: { get: async () => undefined } }, {});
  const pair = () => object.fetch(new Request('https://internal/forward', { method: 'POST', body: JSON.stringify({ type: 'pair', code: 'fixture-code' }) })) as Promise<Response>;

  assert.equal(((await (await pair()).json()) as { status: number }).status, 503, 'with only a stranger connected the hub is offline');
  assert.equal(((await (await object.fetch(new Request('https://internal/status'))).json()) as { online: boolean }).online, false);

  sockets.push(hub);
  const answer = pair();
  for (let i = 0; i < 100 && !hub.sent.length; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(hub.sent[0]?.code, 'fixture-code');
  await object.webSocketMessage(hub, JSON.stringify({ type: 'res', reqId: hub.sent[0]!.reqId, status: 200, body: { ok: true } }));
  assert.equal(((await (await answer).json()) as { status: number }).status, 200);
  assert.deepEqual(stranger.sent, []);
});

test('a code stays with the hub that registered it first, until that hub has been gone for 30 days', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const relay = '../relay/src/worker.ts';
  const { CodeDirectoryDO } = await import(relay);
  const db = new DatabaseSync(':memory:');
  const exec = (sql: string, ...params: (string | number)[]) => {
    if (!params.length) { db.exec(sql); return { toArray: () => [] }; }
    const rows = db.prepare(sql).all(...params);
    return { toArray: () => rows };
  };
  const post = async (path: string, body: object) => {
    // Cloudflare unloads a quiet object, so nothing may depend on its memory: every request here meets a new one.
    const directory = new CodeDirectoryDO({ blockConcurrencyWhile: (fn: () => Promise<void>) => fn(), storage: { sql: { exec } } }, {});
    const res = await directory.fetch(new Request('https://internal' + path, { method: 'POST', body: JSON.stringify(body) })) as Response;
    return { status: res.status, body: await res.json() as { hubId?: string; count?: number } };
  };
  const code = 'a'.repeat(64), other = 'b'.repeat(64);
  let caller = 0;
  const owner = async (hash = code) => (await post('/lookup', { codeHash: hash, ip: `192.0.2.${++caller}` })).body.hubId;

  await post('/sync', { hubId: 'hub-owner', codeHashes: [code] });
  const refused = await post('/sync', { hubId: 'hub-intruder', codeHashes: [code, other] });
  const accepted = await post('/sync', { hubId: 'hub-owner', codeHashes: [code] });
  assert.equal(await owner(), 'hub-owner');
  assert.equal(await owner(other), 'hub-intruder');
  assert.deepEqual(refused, accepted, 'the answer does not reveal that a code is taken');

  t.mock.timers.tick(20 * 86_400_000);
  await post('/sync', { hubId: 'hub-owner', codeHashes: [code] });
  t.mock.timers.tick(20 * 86_400_000);
  await post('/sync', { hubId: 'hub-intruder', codeHashes: [code] });
  assert.equal(await owner(), 'hub-owner', 'reconnecting renews the code');
  t.mock.timers.tick(31 * 86_400_000);
  await post('/sync', { hubId: 'hub-new-machine', codeHashes: [code] });
  assert.equal(await owner(), 'hub-new-machine');
  await post('/sync', { hubId: 'hub-new-machine', codeHashes: [] });
  assert.equal(await owner(), undefined, 'a cleared code is free again');

  // Found codes count toward the limit too, and one IPv6 network shares it.
  await post('/sync', { hubId: 'hub-owner', codeHashes: [code] });
  const from = (i: number) => post('/lookup', { codeHash: code, ip: i % 2 ? `2001:db8:0:1::${i}` : `2001:0db8:0000:0001:ffff:0:0:${i}` });
  for (let i = 0; i < 15; i++) assert.equal((await from(i)).status, 200);
  assert.equal((await from(15)).status, 429);
  assert.equal((await post('/lookup', { codeHash: code, ip: '2001:db8:0:2::1' })).status, 200);

  // Reserving codes in bulk stops at 20 an hour for one network, however many hubs it runs; held codes still renew.
  const hash = (n: number) => n.toString(16).padStart(64, '0');
  const bulk = (hub: number, from: number) => post('/sync', { hubId: `hub-bulk-${hub}`, codeHashes: Array.from({ length: 30 }, (_, i) => hash(from + i)), ip: '203.0.113.9' });
  await bulk(1, 100); await bulk(2, 200); await bulk(3, 300);
  const stored = () => Number((db.prepare("SELECT COUNT(*) AS n FROM code_routes WHERE hub_id LIKE 'hub-bulk-%'").get() as { n: number }).n);
  assert.equal(stored(), 20);
  await bulk(1, 100);
  assert.equal(stored(), 20);
  t.mock.timers.tick(61 * 60_000);
  await bulk(3, 300);
  assert.equal(stored(), 36);
  // A code that belongs to another hub uses the limit once an hour, not at every reconnect, so an invitation still gets in.
  for (let i = 0; i < 40; i++) await post('/sync', { hubId: 'hub-reinstalled', codeHashes: [code], ip: '198.51.100.7' });
  await post('/sync', { hubId: 'hub-reinstalled', codeHashes: [code, other], ip: '198.51.100.7' });
  assert.equal(await owner(other), 'hub-reinstalled');
  t.mock.timers.tick(2 * 3600_000);
  await post('/lookup', { codeHash: code, ip: '192.0.2.250' });
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM attempts').get() as { n: number }).n), 1, 'expired attempts are removed');
});

/** A hub object on the stand-in platform, with a record of what it asked the code directory to store. */
async function hubObject() {
  const module = await relayModule();
  const syncs: string[] = [];
  const directory = { fetch: async (url: string, init: { body: string }) => { const body = JSON.parse(init.body) as { ip?: string; codeHashes: string[] }; syncs.push(`${new URL(url).pathname} ${body.ip} ${body.codeHashes.length}`); } };
  const object: HubObject = new HubObject(module, { CODE_DIRECTORY: { idFromName: () => 'global', get: () => directory } });
  const connect = async () => {
    const [ours, theirs] = FakeSocket.pair();
    object.ctx.acceptWebSocket(theirs, ['hub']);
    theirs.serializeAttachment({ authed: false, hubId: 'hub-fixture', ip: '192.0.2.1' });
    const heard: Record<string, unknown>[] = [];
    ours.listen((text) => heard.push(JSON.parse(text) as Record<string, unknown>), () => undefined);
    return { ours, theirs, heard, say: async (message: object) => { ours.send(JSON.stringify(message)); await settle(); } };
  };
  return { object, syncs, connect };
}
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
const auth = { type: 'auth', hubId: 'hub-fixture', hubSecret: 'x'.repeat(32), codeHashes: ['a'.repeat(64)] };
const DAY = 86_400_000;

test('a hub is answered before its codes are stored, and its long connection renews them once a day without waking the relay', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { object, syncs, connect } = await hubObject();
  const { heard, say, theirs } = await connect();
  await say(auth);
  assert.deepEqual([heard.map((m) => m.type), syncs.splice(0)], [['auth_ok'], ['/sync 192.0.2.1 1']]);
  assert.equal(object.alarmAt, Date.now() + DAY);

  const woken = object.woken;
  for (let i = 0; i < 5; i++) { t.mock.timers.tick(25_000); await say({ type: 'ping' }); }
  assert.deepEqual(heard.slice(1).map((m) => m.type), Array(5).fill('pong'));
  assert.equal(object.woken, woken, 'the platform answers a ping by itself');

  object.sleep();
  t.mock.timers.setTime(object.alarmAt!);
  await say({ type: 'ping' });
  await object.run((o) => o.alarm());
  assert.deepEqual(syncs.splice(0), ['/sync 192.0.2.1 1']);
  assert.equal(object.alarmAt, Date.now() + DAY);

  await say({ type: 'codes', codeHashes: [] });
  await object.run((o) => o.alarm());
  assert.deepEqual(syncs.splice(0), ['/sync 192.0.2.1 0', '/sync 192.0.2.1 0'], 'a cleared code stays cleared');

  // A silent hub keeps nothing alive, and is looked at again within the hour.
  t.mock.timers.tick(5 * 60_000);
  await object.run((o) => o.alarm());
  assert.deepEqual(syncs, []);
  assert.equal(object.alarmAt, Date.now() + 3600_000);
  theirs.close();
  object.sockets = [];
  object.alarmAt = null;
  await object.run((o) => o.alarm());
  assert.equal(object.alarmAt, null, 'without a hub the relay stops waking itself');
});

test('a tunnel an earlier relay accepted keeps working after an update, and its codes still renew', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { object, syncs, connect } = await hubObject();
  const hub = await connect();
  // What the earlier relay stored: no time and no alarm. The platform has never answered a ping on it.
  hub.theirs.serializeAttachment({ authed: true, hubId: 'hub-fixture', ip: '192.0.2.1', renewedAt: Date.now() - 3600_000, codeHashes: ['a'.repeat(64)] });
  const online = async () => ((await (await object.run((o) => o.fetch(new Request('https://internal/status')))).json()) as { online: boolean }).online;
  assert.equal(await online(), true, 'a missing time is not silence');
  assert.equal(object.alarmAt, Date.now() + DAY);
  t.mock.timers.setTime(object.alarmAt!);
  await hub.say({ type: 'ping' });
  await object.run((o) => o.alarm());
  assert.deepEqual(syncs, ['/sync 192.0.2.1 1']);
  assert.equal(await online(), true);
  t.mock.timers.tick(61_000);
  assert.equal(await online(), false, 'two missed pings are');
});

test('an older hub that only says that something changed still updates the open pages', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const { object, connect } = await hubObject();
  const hub = await connect();
  await hub.say(auth);
  const opening = object.run((o) => o.fetch(new Request('https://internal/live', { headers: { upgrade: 'websocket', 'x-ym-token': 'fixture' } }))) as Promise<Response & { webSocket: FakeSocket }>;
  await settle();
  await hub.say({ type: 'res', reqId: hub.heard.at(-1)!.reqId, status: 200, body: { ok: true, deviceId: 'd-1' } });
  const heard: string[] = [];
  (await opening).webSocket.listen((text) => heard.push((JSON.parse(text) as { type: string }).type), () => undefined);
  await settle();
  assert.deepEqual(hub.heard.at(-1), { type: 'watching', devices: ['d-1'] });
  for (let i = 0; i < 10; i++) await hub.say({ type: 'event', id: i, ts: 1 });
  assert.deepEqual(heard, ['hello', 'changed']);
  t.mock.timers.tick(4000);
  await settle();
  assert.deepEqual(heard, ['hello', 'changed', 'changed'], 'a burst is one more notice');
});

test('an older page\'s event stream carries events, refreshes and a steady keepalive, and ends with the session', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_800_000_000_000 });
  const { object, connect } = await hubObject();
  const hub = await connect();
  await hub.say(auth);
  const opening = object.run((o) => o.fetch(new Request('https://internal/stream', { headers: { 'x-ym-token': 'fixture' } })));
  await settle();
  await hub.say({ type: 'res', reqId: hub.heard.at(-1)!.reqId, status: 200, body: { ok: true, deviceId: 'd-1' } });
  const reader = (await opening).body!.getReader();
  const next = async () => { const { value, done } = await reader.read(); return done ? null : new TextDecoder().decode(value); };
  assert.match((await next())!, /^event: hello\n/);
  t.mock.timers.tick(2500);
  assert.equal(await next(), ': keepalive\n\n', 'an older page gives up after five quiet seconds');
  await hub.say({ type: 'events', events: [{ id: 7, message: 'Merged' }], activity: [{ id: 't-1', text: 'edit' }], refresh: true });
  assert.equal(await next(), 'data: [{"id":7,"message":"Merged"}]\n\nevent: activity\ndata: {"activity":[{"id":"t-1","text":"edit"}]}\n\nevent: refresh\ndata: {}\n\n');
  await hub.say({ type: 'session_end', deviceId: 'd-other' });
  await hub.say({ type: 'session_end', deviceId: 'd-1' });
  assert.match((await next())!, /^event: session-ended/);
  assert.equal(await next(), null);
  assert.deepEqual(hub.heard.at(-1), { type: 'watching', devices: [] });
});

test('nothing a page sends is taken for a hub, and another site cannot open its live connection', async () => {
  const { object, connect } = await hubObject();
  const hub = await connect();
  await hub.say(auth);
  const [page, server] = FakeSocket.pair();
  object.ctx.acceptWebSocket(server, ['page']);
  server.serializeAttachment({ deviceId: 'd-1', authed: true, hubId: 'hub-fixture' });
  const heard: string[] = [];
  page.listen((text) => heard.push(text), () => undefined);
  for (const message of [auth, { type: 'events', events: [{ id: 1, message: 'Forged' }] }, { type: 'session_end', deviceId: 'd-1' }, { type: 'codes', codeHashes: [] }]) {
    page.send(JSON.stringify(message));
    await settle();
  }
  assert.deepEqual(heard, []);
  assert.equal(server.readyState, FakeSocket.OPEN);

  const { default: worker } = await relayModule();
  const cookie = `__Host-yardmaster-device=hub-fixture.ymds_${'x'.repeat(43)}`;
  let reached = 0;
  const env = { HUB_RELAY: { idFromName: () => 'id', get: () => ({ fetch: async () => { reached++; return new Response('ok'); } }) } };
  const open = async (headers: Record<string, string>) => (await worker.fetch(new Request(RELAY_ORIGIN + '/api/live', { headers: { upgrade: 'websocket', ...headers } }), env)).status;
  assert.equal(await open({ cookie, origin: 'https://other.example' }), 403);
  assert.equal(await open({ cookie }), 403);
  assert.equal(await open({ cookie, origin: RELAY_ORIGIN, 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await open({ origin: RELAY_ORIGIN }), 401);
  assert.equal(reached, 0);
  assert.equal(await open({ cookie, origin: RELAY_ORIGIN }), 200);
});

test('a page is told why its live connection was refused', async () => {
  const relay = await startRelay();
  relay.cookie = `__Host-yardmaster-device=hub-fixture.ymds_${'x'.repeat(43)}`;
  const code = await new Promise<number>((resolve) => relay.openPage(RELAY_ORIGIN + '/api/live').addEventListener('close', (event) => resolve(event.code)));
  assert.equal(code, 4503);
});

test('the entry Worker tells the hub object the real address, whatever the client claims', async () => {
  const relay = '../relay/src/worker.ts';
  const { default: worker } = await import(relay);
  const seen: (string | null)[] = [];
  const env = { HUB_RELAY: { idFromName: () => 'id', get: () => ({ fetch: async (request: Request) => { seen.push(request.headers.get('x-ym-client-ip')); return new Response('ok'); } }) } };
  const connect = (headers: Record<string, string>) => worker.fetch(new Request('https://relay.example/relay/hub/hub-fixture', { headers }), env) as Promise<Response>;
  await connect({ 'cf-connecting-ip': '192.0.2.1', 'x-ym-client-ip': '203.0.113.1' });
  await connect({ 'x-ym-client-ip': '203.0.113.1' });
  assert.deepEqual(seen, ['192.0.2.1', null]);
});
