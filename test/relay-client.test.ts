import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { z } from 'zod';
import type { Methods } from '../src/api.ts';
import { disableCloudConfig, ensureCloudConfig } from '../src/cloud-config.ts';
import { DashboardSessions } from '../src/dashboard-session.ts';
import { openDb } from '../src/db.ts';
import { RelayFeed } from '../src/event-stream.ts';
import { CloudRelayClient } from '../src/relay-client.ts';
import { sandbox } from './helpers.ts';

/** The relay's side of one connection, as the hub client sees it. */
class Line extends EventTarget {
  readyState = 0;
  sent: { type: string }[] = [];
  send(text: string) { this.sent.push(JSON.parse(text) as { type: string }); }
  /** A dead connection never reports that it closed. */
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  say(message: object) { this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) })); }
  drop(code: number) { this.readyState = 3; this.dispatchEvent(Object.assign(new Event('close'), { code })); }
  types() { return this.sent.map((m) => m.type); }
}

function hub(t: TestContext) {
  const box = sandbox();
  ensureCloudConfig('https://relay.example');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
  const db = openDb(join(box.home, 'y.db'));
  const lines: { line: Line; at: number }[] = [];
  const sessions = new DashboardSessions(db);
  const methods = { 'board.status': { schema: z.object({}), fn: () => 'the board' } } as unknown as Methods;
  // The hub keeps this log in the same database.
  const onLog = (level: string, message: string) => { db.prepare('INSERT INTO events (level, kind, message, ts) VALUES (?, ?, ?, ?)').run(level, 'cloud.relay', message, Date.now()); };
  const client = new CloudRelayClient({ sessions, methods, feed: new RelayFeed(db), onLog,
    openSocket: () => { const line = new Line(); lines.push({ line, at: Date.now() }); return line as unknown as WebSocket; } });
  client.start();
  t.after(() => { client.stop(); db.close(); });
  const pass = (ms: number) => { for (let gone = 0; gone < ms; gone += 500) t.mock.timers.tick(500); };
  return { client, lines, pass, db, sessions, file: join(box.home, 'y.db'), last: () => lines.at(-1)!.line };
}

test('with an older relay the hub stays connected and announces changes in few messages', (t) => {
  const h = hub(t);
  const line = h.last();
  line.open();
  line.say({ type: 'auth_ok' });
  assert.equal(h.client.status().connected, true);
  for (let i = 0; i < 20; i++) h.client.notifyChange();
  assert.deepEqual(line.types(), ['auth', 'event']);
  h.pass(4000);
  assert.deepEqual(line.types(), ['auth', 'event', 'event'], 'the last change of a burst is announced too');
  const pings = () => line.types().filter((type) => type === 'ping').length;
  for (let s = 0; s < 120; s++) { const before = pings(); h.pass(1000); if (pings() > before) line.say({ type: 'pong' }); }
  assert.ok(pings() >= 4);
  assert.deepEqual([h.lines.length, h.client.status().connected], [1, true]);
  assert.deepEqual([...new Set(line.types())], ['auth', 'event', 'ping'], 'nothing an older relay would not know');
});

test('a relay that never answers is given up on, and tries spread out up to half a minute', (t) => {
  const h = hub(t);
  h.last().open();
  h.pass(5000);
  assert.equal(h.lines.length, 1);
  h.pass(10 * 60_000);
  const gaps = h.lines.slice(1).map(({ at }, i) => at - h.lines[i]!.at);
  assert.ok(gaps[0]! >= 11_500 && gaps[0]! <= 16_000, `first gap ${gaps[0]}`);
  assert.ok(Math.max(...gaps) <= 12_000 + 39_500, `longest gap ${Math.max(...gaps)}`);
  assert.ok(gaps.at(-1)! > gaps[0]!);
  assert.match(h.client.status().lastError!, /did not answer/);
  assert.equal(h.client.status().connected, false);
});

test('an unanswered ping ends the connection within seconds; an answered one does not', (t) => {
  const h = hub(t);
  const line = h.last();
  line.open();
  line.say({ type: 'auth_ok', features: ['events'] });
  h.pass(26_000);
  assert.equal(line.types().at(-1), 'ping');
  line.say({ type: 'pong' });
  h.pass(20_000);
  assert.equal(h.client.status().connected, true);
  h.pass(20_000);
  assert.equal(h.client.status().connected, false);
  assert.match(h.client.status().lastError!, /was lost/);
  assert.equal(h.lines.length, 2);
});

test('a hub the relay refuses waits minutes before it asks again', (t) => {
  const h = hub(t);
  h.last().open();
  h.last().say({ type: 'auth_err', error: 'Hub secret does not match this hubId.' });
  h.last().drop(1008);
  h.pass(4 * 60_000);
  assert.equal(h.lines.length, 1);
  assert.match(h.client.status().lastError!, /secret does not match/);
  h.pass(3 * 60_000);
  assert.equal(h.lines.length, 2);
});

test('only a long break counts as time in which joined computers could not reach this hub', (t) => {
  const h = hub(t);
  const back = () => { const n = h.lines.length; while (h.lines.length === n) h.pass(500); h.last().open(); h.last().say({ type: 'auth_ok' }); return Date.now(); };
  h.pass(5_000);
  assert.equal(h.client.reachableSince(), Date.now(), 'not connected yet');
  const first = back();
  h.pass(5_000);
  assert.equal(h.client.reachableSince(), first);
  h.last().drop(1006);
  h.pass(500);
  assert.equal(h.client.reachableSince(), Date.now());
  back();
  assert.equal(h.client.reachableSince(), first, 'a short break changes nothing');
  h.last().drop(1006);
  h.pass(90_000);
  assert.equal(h.client.reachableSince(), Date.now());
  const again = back();
  h.pass(5_000);
  assert.equal(h.client.reachableSince(), again);
  disableCloudConfig();
  h.client.reload();
  h.pass(90_000);
  assert.equal(h.client.reachableSince(), Date.now(), 'nor can they while remote access is off');
  ensureCloudConfig('https://relay.example');
  h.client.reload();
  h.last().open();
  h.last().say({ type: 'auth_ok' });
  const on = Date.now();
  h.pass(5_000);
  assert.equal(h.client.reachableSince(), on);
});

test('a database that cannot be written for a moment neither refuses a paired device nor ends the hub', async (t) => {
  const h = hub(t);
  const line = h.last();
  line.open();
  line.say({ type: 'auth_ok' });
  const { token } = h.sessions.redeem(h.sessions.invite().code, 'Phone', 'https://relay.example')!;
  const { code } = h.sessions.invite();
  const ask = async (message: object) => {
    line.say({ reqId: 'r', origin: 'https://relay.example', ...message });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    const { status, body } = line.sent.at(-1) as unknown as { status: number; body: { ok: boolean; result?: unknown } };
    return { status, ok: body.ok, result: body.result };
  };
  // Last use is due to be recorded, and the session is due to be extended.
  h.db.prepare('UPDATE dashboard_devices SET last_used_at = 0, created_at = created_at - 172800000, expires_at = expires_at - 172800000').run();
  h.db.exec('PRAGMA busy_timeout = 0');
  const other = openDb(h.file);
  t.after(() => other.close());
  other.exec('BEGIN IMMEDIATE');
  assert.deepEqual(await ask({ type: 'rpc', method: 'board.status', params: {}, token }), { status: 200, ok: true, result: 'the board' });
  assert.equal((await ask({ type: 'session_get', token })).status, 200);
  assert.equal((await ask({ type: 'session_delete', token })).status, 500, 'signing out needs the write, so it says that it failed');
  assert.equal((await ask({ type: 'pair', code, label: 'Tablet' })).status, 500);
  assert.equal(h.client.status().connected, true);
  other.exec('ROLLBACK');
  assert.equal((await ask({ type: 'pair', code, label: 'Tablet' })).status, 200, 'the code was not used up');
  const expiresAt = () => h.sessions.list().devices.find((d) => d.label === 'Phone')!.expiresAt;
  const before = expiresAt();
  assert.equal((await ask({ type: 'session_get', token })).status, 200);
  assert.ok(expiresAt() > before, 'the next check extends the session');
});

test('a clock that is set back does not leave the hub connected but silent', (t) => {
  const h = hub(t);
  h.last().open();
  h.last().say({ type: 'auth_ok' });
  h.pass(5000);
  const clock = Date.now;
  t.mock.method(Date, 'now', () => clock() - 10 * 60_000);
  h.pass(2500);
  assert.equal(h.lines.length, 2, 'it connects again');
  h.last().open();
  h.last().say({ type: 'auth_ok' });
  h.pass(30_000);
  assert.equal(h.last().types().at(-1), 'ping');
});
