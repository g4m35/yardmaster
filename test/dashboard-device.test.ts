import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { isPrivateDashboardRequest } from '../src/dashboard-auth.ts';
import { DashboardSessions, type DashboardIdentity } from '../src/dashboard-session.ts';
import { openDb } from '../src/db.ts';
import { Hub, writeHubInfo } from '../src/hub.ts';
import { hubToken } from '../src/paths.ts';
import { sandbox } from './helpers.ts';

const origin = 'https://yardmaster.fixture.ts.net';
const hostname = new URL(origin).host;
const forwarded = { host: hostname, 'x-forwarded-host': hostname, 'x-forwarded-proto': 'https' };

function http(url: string, path: string, method: string, headers: Record<string, string> = {}, body?: object): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(new URL(path, url), {
      method,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}), ...headers },
      signal: AbortSignal.timeout(6000),
    }, resolve);
    req.once('error', reject);
    req.end(payload);
  });
}

async function read(res: IncomingMessage) {
  let body = '';
  for await (const chunk of res) body += String(chunk);
  return { status: res.statusCode, headers: res.headers, body };
}

function cookieFrom(headers: IncomingHttpHeaders): string {
  const cookie = headers['set-cookie']?.[0] ?? '';
  assert.ok(cookie.startsWith('__Host-yardmaster-device='));
  assert.ok(/(?:^|;\s*)Path=\/(?:;|$)/.test(cookie));
  assert.ok(/; Secure; HttpOnly; SameSite=Strict; Max-Age=\d+$/.test(cookie));
  assert.ok(!/;\s*domain=/i.test(cookie));
  return cookie.split(';')[0]!;
}

test('dashboard invitations and sessions store only hashes and survive independent database connections', () => {
  const { home } = sandbox();
  const file = join(home, 'dashboard.db');
  const db = openDb(file);
  const other = openDb(file);
  try {
    let now = 1000;
    const first = new DashboardSessions(db, () => now);
    const second = new DashboardSessions(other, () => now);
    const stale = first.invite({ ttlMs: 1000 });
    now = stale.expiresAt;
    assert.equal(second.redeem(stale.code, 'Phone', origin), null);
    const revoked = first.invite();
    assert.equal(second.revoke(revoked.id, true), true);
    assert.equal(first.redeem(revoked.code, 'Phone', origin), null);
    const invite = first.invite({ sessionTtlMs: 1000 });
    const paired = second.redeem(invite.code, 'Phone', origin);
    assert.ok(paired);
    assert.equal(first.redeem(invite.code, 'Second phone', origin), null);
    assert.deepEqual({ ...first.authenticate(paired.token, origin) }, paired.identity);
    assert.equal(first.authenticate(paired.token, origin + ':8443'), null);
    const rows = JSON.stringify([db.prepare('SELECT * FROM dashboard_invitations').all(), db.prepare('SELECT * FROM dashboard_devices').all()]);
    assert.ok(!rows.includes(invite.code) && !rows.includes(paired.token));
    assert.ok(!/hash|ymdi_|ymds_/.test(JSON.stringify(first.list())));
    now = paired.identity.expiresAt;
    assert.equal(first.authenticate(paired.token, origin), null);
    assert.equal(second.active(paired.identity.deviceId), false);
  } finally {
    db.close();
    other.close();
  }
});

test('a default session renews while it is used, once a day at most, and never past 180 days', () => {
  const { home } = sandbox();
  const db = openDb(join(home, 'renew.db'));
  const day = 24 * 60 * 60_000;
  try {
    const start = 1_800_000_000_000;
    let now = start;
    const sessions = new DashboardSessions(db, () => now);
    const pair = (sessionTtlMs?: number) => sessions.redeem(sessions.invite({ sessionTtlMs }).code, 'Phone', origin)!;
    const { token, identity } = pair();
    const guest = pair(7 * day);
    const long = pair(90 * day);
    const unused = pair();

    now += day - 1;
    assert.deepEqual(sessions.renew(token, origin), { identity, maxAge: null }, 'opened again the same day: nothing is written');
    now = start + 2 * day;
    const renewed = sessions.renew(token, origin)!;
    assert.deepEqual(renewed, { identity: { ...identity, expiresAt: now + 30 * day }, maxAge: 30 * day / 1000 });
    assert.equal(sessions.renew(token, origin)!.maxAge, null);
    assert.deepEqual(sessions.authenticate(token, origin), renewed.identity, 'the same token keeps working');

    // A length somebody chose is kept, shorter or longer.
    assert.deepEqual(sessions.renew(guest.token, origin), { identity: guest.identity, maxAge: null });
    assert.deepEqual(sessions.renew(long.token, origin), { identity: long.identity, maxAge: null });

    for (let d = 20; d <= 160; d += 20) { now = start + d * day; assert.ok(sessions.renew(token, origin), `still paired on day ${d}`); }
    now = start + 170 * day;
    assert.equal(sessions.renew(token, origin)!.identity.expiresAt, start + 180 * day);
    assert.equal(sessions.renew(token, origin)!.maxAge, null, 'nothing is left to extend');
    now = start + 180 * day;
    assert.equal(sessions.renew(token, origin), null);
    assert.equal(sessions.authenticate(unused.token, origin), null, 'an unused device still ends after 30 days');

    const revoked = pair();
    sessions.revoke(revoked.identity.deviceId);
    assert.equal(sessions.renew(revoked.token, origin), null);
  } finally { db.close(); }
});

test('a device paired before the upgrade renews only when it had the default length, and use is recorded hourly', () => {
  const { home } = sandbox();
  const db = openDb(join(home, 'old-devices.db'));
  const day = 24 * 60 * 60_000;
  try {
    let now = 1_800_000_000_000;
    const sessions = new DashboardSessions(db, () => now);
    const { token, identity } = sessions.redeem(sessions.invite().code, 'Phone', origin)!;
    const guest = sessions.redeem(sessions.invite({ sessionTtlMs: 5 * day }).code, 'Guest', origin)!;
    db.exec('UPDATE dashboard_devices SET session_ttl = NULL, last_used_at = NULL');
    const lastUsed = () => sessions.list().devices.find(d => d.deviceId === identity.deviceId)!.lastUsedAt;
    assert.equal(lastUsed(), null);
    now += 3 * day;
    assert.equal(sessions.renew(token, origin)!.identity.expiresAt, now + 30 * day);
    assert.equal(sessions.renew(guest.token, origin)!.identity.expiresAt, guest.identity.expiresAt);
    const first = now;
    assert.equal(lastUsed(), first);
    now += 10 * 60_000;
    sessions.authenticate(token, origin);
    assert.equal(lastUsed(), first, 'a busy page does not write on every request');
    now += 60 * 60_000;
    sessions.authenticate(token, origin);
    assert.equal(lastUsed(), now);
  } finally { db.close(); }
});

test('private transport ignores forwarding headers from a non-loopback peer', () => {
  const req = { headers: forwarded, socket: { remoteAddress: '192.0.2.5' } } as unknown as IncomingMessage;
  assert.equal(isPrivateDashboardRequest(req, origin), false);
});

test('private dashboard HTTP and owner CLI pair, use and revoke independent device sessions', { timeout: 30_000 }, async () => {
  const box = sandbox({ hub: { dashboardOrigin: origin } });
  const db = openDb();
  const hub = new Hub({ db, port: 0, includeMock: false, quiet: true, tickMs: 60_000 });
  const ownerBearer = 'Bearer ' + hubToken();
  const run = promisify(execFile);
  const cli = async (...args: string[]) => (await run(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), 'dashboard', ...args],
    { cwd: box.repo, timeout: 10_000, env: { ...process.env, YARDMASTER_HUB: '', YARDMASTER_TOKEN: '' } })).stdout;
  await hub.start();
  const send = async (path: string, method = 'GET', headers: Record<string, string> = {}, body?: object) =>
    read(await http(hub.url, path, method, { ...forwarded, ...headers }, body));
  const post = (method: string, headers: Record<string, string>, body = {}) =>
    send('/api/rpc/' + method, 'POST', headers, body);
  try {
    writeHubInfo(hub.url);
    assert.ok((await cli()).startsWith('Dashboard: ' + hub.url + '/#token='));
    assert.equal((await read(await http(hub.url, '/api/rpc/fleet.identity', 'POST', { authorization: ownerBearer }, {}))).status, 200);
    assert.equal((await read(await http(hub.url, '/api/dashboard/session', 'GET'))).status, 403);
    assert.equal((await send('/api/dashboard/session', 'GET', { 'x-forwarded-proto': 'http' })).status, 403);
    assert.equal((await send('/api/dashboard/session', 'GET', { 'x-forwarded-host': 'another.fixture.ts.net' })).status, 403);
    assert.equal((await send('/api/dashboard/session', 'GET', { 'tailscale-funnel-request': '?1' })).status, 403);
    assert.equal((await post('fleet.identity', { authorization: ownerBearer })).status, 401);
    assert.equal((await send('/api/dashboard/session')).status, 401);
    assert.equal((await send('/')).status, 200);
    await assert.rejects(cli('invite', '--hub', origin), /Run browser device management on the owner hub/);

    const invite = async () => {
      const output = await cli('invite');
      const code = /One-use dashboard code: (\S+)/.exec(output)?.[1];
      assert.ok(code);
      return code;
    };
    const firstCode = await invite();
    const pair = (code: string, label: string, suppliedOrigin = origin) =>
      send('/api/dashboard/pair', 'POST', { origin: suppliedOrigin }, { code, label });
    const rejected = await pair(firstCode, 'Phone', 'https://different.fixture.ts.net');
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers['access-control-allow-origin'], undefined);
    const race = await Promise.all([pair(firstCode, 'Phone'), pair(firstCode, 'Backup phone')]);
    assert.deepEqual(race.map(res => res.status).sort(), [200, 403]);
    const paired = race.find(res => res.status === 200)!;
    const cookie = cookieFrom(paired.headers);
    const identity = (JSON.parse(paired.body) as { result: DashboardIdentity }).result;
    assert.ok(!paired.body.includes('ymds_') && !paired.body.includes(firstCode));
    assert.equal(paired.headers['cache-control'], 'no-store');
    assert.ok(identity.deviceId && identity.expiresAt > Date.now());
    const hydrated = await send('/api/dashboard/session', 'GET', { cookie });
    assert.deepEqual(JSON.parse(hydrated.body).result, identity);
    assert.equal((await send('/api/dashboard/session', 'GET', { cookie, 'sec-fetch-site': 'same-site' })).status, 403);
    assert.equal((await send('/api/dashboard/session', 'GET', { cookie: cookie + '; ' + cookie })).status, 401);

    // Opened again days later, the direct path sends the cookie again with its new end.
    db.prepare('UPDATE dashboard_devices SET created_at = created_at - ?, expires_at = expires_at - ? WHERE id = ?').run(3 * 86_400_000, 3 * 86_400_000, identity.deviceId);
    const later = await send('/api/dashboard/session', 'GET', { cookie });
    assert.equal(cookieFrom(later.headers), cookie);
    assert.match(later.headers['set-cookie']![0]!, /Max-Age=2592000$/);
    assert.ok(JSON.parse(later.body).result.expiresAt >= identity.expiresAt);
    assert.equal((await send('/api/dashboard/session', 'GET', { cookie })).headers['set-cookie'], undefined);

    const bound = { cookie, origin, 'x-yardmaster-device': identity.deviceId };
    assert.equal((await post('board.status', bound)).status, 200);
    assert.equal((await post('board.status', { cookie })).status, 403);
    assert.equal((await post('board.status', { ...bound, 'x-yardmaster-device': 'old-id' })).status, 401);
    assert.equal((await post('board.status', { ...bound, 'sec-fetch-site': 'cross-site' })).status, 403);
    for (const method of ['fleet.invite', 'fleet.revoke', 'worker.claim', 'project.register', 'local.configure', 'task.adminUpdate', 'constructor']) {
      assert.equal((await post(method, bound)).status, 403, method);
    }
    assert.equal((await post('task.add', bound, { projectId: 'p-one', createdBy: 'dashboard', tasks: [{ title: 'Invalid', verify: ['exit 1'] }] })).status, 403);
    assert.equal((await post('task.control', bound, { id: 't-one', action: 'confirm-stopped' })).status, 403);
    assert.equal((await post('clean.run', bound)).status, 403);
    assert.equal((await send('/api/projects/p-one/base-bundle', 'GET', { cookie })).status, 403);
    const project = await hub.coord.registerProject(box.repo);
    assert.equal(JSON.parse((await post('fleet.pause', bound, { projectId: project.id, by: 'dashboard' })).body).ok, true);
    assert.equal(JSON.parse((await post('task.add', bound, {
      projectId: project.id, createdBy: 'dashboard', tasks: [{ title: 'Valid dashboard work', feature: 'Payments', outcome: 'Customers can pay' }],
    })).body).result.created.length, 1);

    // Paired dashboard devices can use Features, Projects (portfolio), and read-only Local Models status.
    for (const [method, params] of [
      ['features.list', { project: project.id }],
      ['portfolio.projects', {}],
      ['portfolio.renewals', {}],
      ['local.status', {}],
    ] as const) {
      const resp = await post(method, bound, params);
      assert.equal(resp.status, 200, `${method}: ${resp.body}`);
      assert.equal(JSON.parse(resp.body).ok, true, `${method}: ${resp.body}`);
    }

    // PWA shell endpoints (/manifest.webmanifest, /icon.svg, /sw.js) are served on the private origin and never cache /api/.
    const manifest = await send('/manifest.webmanifest', 'GET');
    assert.equal(manifest.status, 200);
    assert.match(String(manifest.headers['content-type']), /application\/manifest\+json/);
    assert.equal(JSON.parse(manifest.body).display, 'standalone');
    const icon = await send('/icon.svg', 'GET');
    assert.equal(icon.status, 200);
    assert.match(String(icon.headers['content-type']), /image\/svg\+xml/);
    const sw = await send('/sw.js', 'GET');
    assert.equal(sw.status, 200);
    assert.match(String(sw.headers['content-type']), /application\/javascript/);
    assert.match(sw.body, /startsWith\('\/api\/'\)/);
    assert.equal((await read(await http(hub.url, '/sw.js', 'GET', { host: 'evil.example', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example' }))).status, 403);

    const workerInvite = await hub.client['fleet.invite']({ projectId: project.id });
    const workerPair = await send('/api/pair', 'POST', {}, { code: workerInvite.code, machineId: 'm-fixture' });
    assert.equal(workerPair.status, 200);
    const worker = { authorization: 'Bearer ' + JSON.parse(workerPair.body).result.token };
    assert.equal(JSON.parse((await post('fleet.identity', worker)).body).result.kind, 'worker');
    assert.equal((await send('/api/dashboard/session', 'GET', worker)).status, 403);
    assert.equal((await send('/api/stream', 'GET', worker)).status, 403);

    const other = await pair(await invite(), 'Tablet');
    assert.equal(other.status, 200);
    const secondCookie = cookieFrom(other.headers);
    const metadata = await cli('devices', '--json');
    assert.ok(metadata.includes(identity.deviceId) && !/hash|ymds_|ymdi_/.test(metadata));
    assert.match(await cli('devices'), /(?:Phone|Backup phone).*last used \d{4}-/);
    const stream = await http(hub.url, '/api/stream', 'GET', { ...forwarded, cookie });
    assert.equal(stream.statusCode, 200);
    const ended = read(stream);
    assert.match(await cli('revoke', identity.deviceId), /Revoked/);
    hub.coord.event(null, null, 'info', 'fixture', 'After first device revocation');
    const frames = (await ended).body;
    assert.match(frames, /event: session-ended/);
    assert.doesNotMatch(frames, /After first device revocation/);
    assert.equal((await post('board.status', bound)).status, 401);
    assert.equal((await send('/api/dashboard/session', 'GET', { cookie: secondCookie })).status, 200);
    assert.equal((await send('/api/dashboard/session', 'DELETE', { cookie: secondCookie })).status, 403);
    const logout = await send('/api/dashboard/session', 'DELETE', { cookie: secondCookie, origin });
    assert.equal(logout.status, 200);
    assert.ok(logout.headers['set-cookie']?.[0]?.endsWith('Max-Age=0'));
    assert.equal((await send('/api/dashboard/session', 'GET', { cookie: secondCookie })).status, 401);
  } finally {
    await hub.stop();
    db.close();
  }
});
