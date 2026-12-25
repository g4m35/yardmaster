import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fleetClient, joinFleet, previewJoin } from '../src/fleet-client.ts';
import { hubFetch } from '../src/hub-fetch.ts';
import { hubKey } from '../src/hub-identity.ts';
import { parseJoinLink } from '../src/join-link.ts';
import { machineChannel, MachineChannel } from '../src/machine-channel.ts';
import { machineRoute } from '../src/machine-gateway.ts';
import { generateKey, publicBytes } from '../src/noise.ts';
import { fetchFromHub } from '../src/transport.ts';
import { joinedWorld } from './joined-harness.ts';
import { sh, until } from './helpers.ts';

const bearer = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

async function joined(w: Awaited<ReturnType<typeof joinedWorld>>, machineId = 'm-far') {
  const { hub, code, hubKey: key } = await w.invite();
  const { projects } = await joinFleet({ hub, code, machineId, hubKey: key });
  return { hub, key, token: projects[0]!.token, client: fleetClient(hub, projects[0]!.token, { hubKey: key }),
    ask: (path: string, init: RequestInit = {}) => hubFetch(hub, path, init, key) };
}

test('a computer joins through the relay with one link, and the relay sees neither the code, the credential nor the work', async (t) => {
  const w = await joinedWorld(t);
  const carried: string[] = [];
  const seen = (ws: WebSocket) => { const send = ws.send.bind(ws); ws.send = (data) => { carried.push(Buffer.from(data as Uint8Array).toString('latin1')); send(data); }; };
  w.net.onMachine = seen;
  const { hub, code, hubKey: key, link } = await w.invite();
  assert.match(link, /^https:\/\/relay\.example\/h\/hub-[0-9a-f]{16}#ymi_[\w-]{43}\.[\w-]{43}$/);
  assert.deepEqual((await previewJoin({ hub, code, hubKey: key, machineId: 'm-far' })).map((p) => p.name), ['repo']);
  const { projects } = await joinFleet({ hub, code, hubKey: key, machineId: 'm-far' });
  assert.deepEqual(projects.map((p) => [p.name, p.base, p.identity.projectId]), [['repo', 'main', w.project.id]]);
  await assert.rejects(joinFleet({ hub, code, hubKey: key, machineId: 'm-far' }), /already used/);
  const client = fleetClient(hub, projects[0]!.token, { hubKey: key });
  assert.deepEqual(await client['task.list']({ projectId: w.project.id }), []);
  await assert.rejects(client['project.list']({}), /denied/);
  const all = carried.join('');
  assert.ok(all.length > 500);
  for (const secret of [code, projects[0]!.token, 'authorization', 'task.list', w.project.id]) assert.ok(!all.includes(secret), secret);
  const stored = JSON.stringify([...w.relay.hub.storage.entries()]) + JSON.stringify(w.relay.hub.sockets.map((s) => [s.attachment, s.sent]));
  for (const secret of [code, projects[0]!.token]) assert.ok(!stored.includes(secret));
});

test('the owner token, unlisted paths and malformed requests are refused by the hub itself', async (t) => {
  const w = await joinedWorld(t);
  const reached: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => { reached.push(String(url)); return real(url, init); };
  t.after(() => { globalThis.fetch = real; });
  const m = await joined(w);
  reached.length = 0;
  const owner = await m.ask('/api/rpc/project.list', { method: 'POST', headers: bearer(w.hub.token), body: '{}' });
  assert.equal(owner.status, 403);
  assert.match((await owner.json() as { error: string }).error, /own credential/);
  const strange: [string, string][] = [['GET', '/api/stream'], ['GET', '/'], ['GET', '/api/health'], ['POST', '/api/dashboard/pair'], ['GET', '/api/rpc/task.list'],
    ['POST', '/api/rpc/..'], ['POST', '/api/rpc/a.b/../../dashboard/pair'], ['GET', '/api/projects/p-1/base-bundle/../../../stream'], ['POST', '/api/rpc/%2e%2e'], ['GET', '//evil.example/api/projects/p-1/base-bundle'],
    ['POST', '/api/tasks/t-1/bundle']];
  for (const [method, path] of strange) {
    assert.equal(machineRoute(method, path), null, path);
    assert.equal((await m.ask(path, { method, headers: bearer(m.token) })).status, 404, path);
  }
  assert.equal((await m.ask('/api/pair', { method: 'POST', headers: bearer(m.token), body: '{}' })).status, 403);
  const unknown = await m.ask('/api/rpc/task.list', { method: 'POST', headers: bearer(`ymw_${'a'.repeat(43)}`), body: '{}' });
  assert.equal(unknown.status, 401);
  assert.deepEqual(reached, [], 'none of these reached the hub\'s HTTP server');
  assert.equal((await m.ask('/api/rpc/task.list', { method: 'POST', headers: bearer(m.token), body: JSON.stringify({ projectId: w.project.id }) })).status, 200);
  assert.equal(reached.length, 1);
});

test('with the wrong hub key nothing private is sent, and an address without a key is refused before any request', async (t) => {
  const w = await joinedWorld(t);
  const { hub, code } = await w.invite();
  const sizes: number[] = [];
  w.net.onMachine = (ws) => { const send = ws.send.bind(ws); ws.send = (data) => { sizes.push((data as Uint8Array).length); send(data); }; };
  const other = publicBytes(generateKey()).toString('base64url');
  await assert.rejects(joinFleet({ hub, code, hubKey: other, machineId: 'm-far' }), /does not belong to that hub/);
  assert.deepEqual(sizes, [48], 'only the first handshake message, which holds one public key');
  await assert.rejects(joinFleet({ hub, code, machineId: 'm-far' }), /needs a join link/);
  assert.equal((await previewJoin({ hub, code, hubKey: publicBytes(hubKey()).toString('base64url'), machineId: 'm-far' })).length, 1, 'the code still works');
});

test('changed, repeated, swapped or missing messages end the connection, whichever way they go', async (t) => {
  const w = await joinedWorld(t);
  const m = await joined(w);
  const attacks: Record<string, () => (data: ArrayBuffer) => ArrayBuffer[]> = {
    changed: () => (data) => { new Uint8Array(data)[data.byteLength - 1]! ^= 1; return [data]; },
    repeated: () => (data) => [data, data.slice(0)],
    'cut short': () => (data) => [data.slice(0, data.byteLength - 1)],
    swapped: () => { const held: ArrayBuffer[] = []; return (data) => { held.push(data); return held.length === 2 ? held.reverse() : []; }; },
    lost: () => { let n = 0; return (data) => (n++ ? [data] : []); },
  };
  for (const [name, attack] of Object.entries(attacks)) for (const way of ['to the hub', 'to the computer'] as const) {
    const channel = new MachineChannel(m.hub, m.key);
    const lost: string[] = [];
    const letGo = channel.hold({ onConnected: () => undefined, onLost: (err) => lost.push(err.message), onNudge: () => undefined });
    const list = () => channel.fetch('/api/rpc/task.list', { method: 'POST', headers: bearer(m.token), body: JSON.stringify({ projectId: w.project.id }), signal: AbortSignal.timeout(800) });
    assert.equal((await list()).status, 200);
    (way === 'to the hub' ? w.tunnel() : w.wires().at(-1)!).alter = attack();
    await Promise.allSettled([list(), new Promise((r) => setTimeout(r, 30)).then(list)]);
    w.tunnel().alter = null;
    assert.ok(lost.length, `${name}, ${way}`);
    letGo();
    await until(() => w.wires().length, (n) => n <= 1, 2000, 'the connection to close');
  }
});

test('a connection that never signs in is closed after ten seconds, and one that keeps failing sooner', async (t) => {
  const w = await joinedWorld(t);
  const { hub, hubKey: key } = await w.invite();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const quiet = new MachineChannel(hub, key);
  const lost: string[] = [];
  quiet.hold({ onConnected: () => undefined, onLost: (err) => lost.push(err.message), onNudge: () => undefined });
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  await settle();
  t.mock.timers.tick(9_900); await settle();
  assert.deepEqual(lost, []);
  t.mock.timers.tick(200); await settle();
  assert.match(lost.join(), /did not sign in/);
  t.mock.timers.reset();
  quiet.close();
  const guess = new MachineChannel(hub, key);
  const answers = await Promise.allSettled(Array.from({ length: 8 }, () => guess.fetch('/api/rpc/task.list', { method: 'POST', headers: bearer(`ymw_${randomBytes(32).toString('base64url')}`), body: '{}' })));
  assert.ok(answers.some((a) => a.status === 'fulfilled' && a.value.status === 401));
  await until(() => w.wires().length, (n) => n === 0, 3000, 'the guessing connection to close');
});

test('a large download is held to the window by a slow reader, arrives whole, and stops the moment access is revoked', { timeout: 120_000 }, async (t) => {
  const w = await joinedWorld(t);
  const m = await joined(w);
  const size = 60 * 1024 * 1024;
  writeFileSync(join(w.repo, 'large.bin'), randomBytes(size));
  sh(w.repo, 'git', ['add', '-A']); sh(w.repo, 'git', ['commit', '-qm', 'large']);
  const get = () => m.ask(`/api/projects/${w.project.id}/base-bundle`, { headers: bearer(m.token) });
  const res = await get();
  assert.equal(res.status, 200);
  assert.ok(Number(res.headers.get('content-length')) >= size);
  const wire = w.wires()[0]!, from = wire.sentBytes;
  const hash = createHash('sha256');
  let read = 0, most = 0, parts = 0;
  const reader = res.body!.getReader();
  const started = performance.now();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    read += next.value.length;
    hash.update(next.value);
    if (++parts % 60 === 0) await new Promise((r) => setTimeout(r, 5));
    most = Math.max(most, wire.sentBytes - from - read);
  }
  t.diagnostic(`download: ${(read / 1048576).toFixed(1)} MB in ${Math.round(performance.now() - started)} ms, at most ${(most / 1024).toFixed(0)} KB waiting for the reader`);
  assert.equal(read, Number(res.headers.get('content-length')));
  // The window, one part just handed over, and what sealing adds.
  assert.ok(most <= 1024 * 1024 + 128 * 1024, `${most} bytes were waiting`);

  const second = await get();
  const body = second.body!.getReader();
  assert.equal((await body.read()).done, false);
  const { credentials } = await w.hub.client['fleet.devices']({});
  assert.equal(await w.hub.client['fleet.revoke']({ id: credentials[0]!.id }), true);
  await assert.rejects(async () => { for (;;) if ((await body.read()).done) return; }, /access to a project was removed/);
  const after = await get().then((r) => r.status, (err: Error) => err.message);
  assert.equal(after, 401);
  rmSync(join(w.repo, 'large.bin'));
});

test('two hubs on one relay: a credential and a link for one are useless at the other', async (t) => {
  const w = await joinedWorld(t);
  const m = await joined(w);
  const elsewhere = m.hub.replace(/hub-\w+$/, 'hub-0123456789abcdef');
  await assert.rejects(new MachineChannel(elsewhere, m.key).fetch('/api/rpc/task.list', { method: 'POST', headers: bearer(m.token), body: '{}' }), /offline/);
  assert.equal(machineChannel(m.hub, m.key) === machineChannel(elsewhere, m.key), false);
  assert.throws(() => parseJoinLink(`${m.hub}#ymi_short.${m.key}`), /not a complete join link/);
});

test('the hub\'s key is private to its owner, survives restarts, and is never replaced when damaged', async (t) => {
  const w = await joinedWorld(t);
  const file = join(w.home, 'machine-key');
  const first = publicBytes(hubKey()).toString('hex');
  assert.equal(publicBytes(hubKey()).toString('hex'), first);
  const { chmodSync, readFileSync, statSync } = await import('node:fs');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o644);
  assert.throws(() => hubKey(), /chmod 600/);
  chmodSync(file, 0o600);
  const saved = readFileSync(file);
  writeFileSync(file, 'broken');
  assert.throws(() => hubKey(), /damaged/);
  assert.equal(readFileSync(file, 'utf8'), 'broken');
  writeFileSync(file, saved);
});

test('neither a paired phone nor a joined computer can add a computer or remove one', async (t) => {
  const w = await joinedWorld(t);
  const m = await joined(w);
  for (const method of ['fleet.invite', 'fleet.revoke', 'fleet.devices'] as const) await assert.rejects(m.client[method]({ id: 'x' } as never), /denied/, method);
  const { code } = await w.hub.client['cloud.invite']({});
  await until(async () => (await w.relay.fetch('/api/dashboard/pair', { method: 'POST', body: JSON.stringify({ code, label: 'Phone' }) })).status, (s) => s === 200, 5000, 'the phone to pair');
  const refused = await w.relay.fetch('/api/rpc/fleet.invite', { method: 'POST', body: '{}' });
  assert.equal(refused.status, 403);
  assert.equal((await w.hub.client['fleet.devices']({})).invitations.length, 1);
});

test('a clone that is ahead of the hub downloads only what is new, each time', async (t) => {
  const w = await joinedWorld(t);
  const m = await joined(w);
  writeFileSync(join(w.repo, 'big.bin'), randomBytes(2_000_000));
  sh(w.repo, 'git', ['add', '-A']); sh(w.repo, 'git', ['commit', '-qm', 'big']);
  await w.hub.integrator.head(w.project.id);
  const copy = w.clone('ahead');
  writeFileSync(join(copy, 'local.txt'), 'only here');
  sh(copy, 'git', ['add', '-A']); sh(copy, 'git', ['commit', '-qm', 'only here']);
  const sizes: number[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { const res = await real(url, init); if (/base-bundle/.test(String(url))) sizes.push(Number(res.headers.get('content-length'))); return res; };
  t.after(() => { globalThis.fetch = real; });
  for (const n of [1, 2]) {
    const tip = 'refs/heads/yardmaster/integration';
    sh(w.repo, 'git', ['update-ref', tip, sh(w.repo, 'git', ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', `new ${n}`])]);
    await fetchFromHub({ url: m.hub, token: m.token, hubKey: m.key }, w.project.id, copy, AbortSignal.timeout(20_000));
  }
  assert.equal(sh(copy, 'git', ['log', '-1', '--format=%s', 'refs/yardmaster/hub/yardmaster/integration']), 'new 2');
  assert.ok(sizes.length === 2 && sizes.every((size) => size < 5_000), `downloaded ${sizes.join(', ')} bytes`);
});
