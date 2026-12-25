import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

// The Workers runtime module exists only on Cloudflare; the relay needs nothing from it but the base class.
const runtime = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
registerHooks({ resolve: (specifier, context, next) => specifier === 'cloudflare:workers' ? { url: runtime, shortCircuit: true } : next(specifier, context) });

function socket(authed: boolean) {
  const sent: Record<string, unknown>[] = [];
  return { sent, readyState: WebSocket.OPEN, deserializeAttachment: () => ({ authed, hubId: 'hub-fixture' }), send: (text: string) => { sent.push(JSON.parse(text)); } };
}

test('a socket that has not proven the hub secret never receives a browser request', async () => {
  const relay = '../relay/src/worker.ts';
  const { HubRelayDO } = await import(relay);
  const stranger = socket(false), hub = socket(true);
  const sockets = [stranger];
  const object = new HubRelayDO({ getWebSockets: () => sockets, storage: { get: async () => undefined } }, {});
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

test('a hub is answered before its codes are stored, and its long connection renews them once a day', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const relay = '../relay/src/worker.ts';
  const { HubRelayDO } = await import(relay);
  const log: string[] = [];
  let attachment: unknown = { authed: false, hubId: 'hub-fixture', ip: '192.0.2.1' };
  const ws = { readyState: WebSocket.OPEN, deserializeAttachment: () => attachment, serializeAttachment: (value: unknown) => { attachment = value; },
    send: (text: string) => { log.push((JSON.parse(text) as { type: string }).type); }, close: () => { log.push('close'); } };
  const directory = { fetch: async (url: string, init: { body: string }) => { const body = JSON.parse(init.body) as { ip?: string; codeHashes: string[] }; log.push(`${new URL(url).pathname} ${body.ip} ${body.codeHashes.length}`); } };
  const object = new HubRelayDO({ getWebSockets: () => [ws], storage: { get: async () => undefined, put: async () => undefined } },
    { CODE_DIRECTORY: { idFromName: () => 'global', get: () => directory } });
  const say = (message: object) => object.webSocketMessage(ws, JSON.stringify(message)) as Promise<void>;

  await say({ type: 'auth', hubId: 'hub-fixture', hubSecret: 'x'.repeat(32), codeHashes: ['a'.repeat(64)] });
  await say({ type: 'ping' });
  assert.deepEqual(log.splice(0), ['auth_ok', '/sync 192.0.2.1 1', 'pong']);
  t.mock.timers.tick(25 * 3600_000);
  await say({ type: 'ping' });
  await say({ type: 'ping' });
  assert.deepEqual(log.splice(0), ['pong', '/sync 192.0.2.1 1', 'pong']);
  await say({ type: 'codes', codeHashes: [] });
  t.mock.timers.tick(25 * 3600_000);
  await say({ type: 'ping' });
  assert.deepEqual(log.splice(0), ['/sync 192.0.2.1 0', 'pong', '/sync 192.0.2.1 0'], 'a cleared code stays cleared');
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
