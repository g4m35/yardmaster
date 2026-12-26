import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import type { HubOptions } from '../src/hub.ts';
import { joinFleet } from '../src/fleet-client.ts';
import { paths } from '../src/paths.ts';
import { finishedFile, joinedWorld, keptFiles, MB, mock, nothingKept } from './joined-harness.ts';
import { until } from './helpers.ts';

/** Computers that reach the hub without a relay, and use a transfer to hold on to something they should not. */

const SIZE = 1_900_000_000;
const sum = (n: number) => createHash('sha256').update(String(n)).digest('hex');

/** A computer that joined, and holds a task whose work it says it has checked. */
async function holding(t: TestContext, options: HubOptions = {}) {
  const w = await joinedWorld(t, options), { coord } = w.hub;
  const { hub, code, hubKey } = await w.invite();
  const { token } = (await joinFleet({ hub, code, hubKey, machineId: 'm-box' })).projects[0]!;
  const { id: credential } = (await w.hub.client['fleet.devices']({})).credentials[0]!;
  const { id } = coord.addTasks(w.project.id, [mock('Hold it', 'x', ['a/**'], { agent: 'nobody' })], 'you').created[0]!;
  const branch = `yardmaster/${id}`, head = 'a'.repeat(40);
  coord.db.prepare("UPDATE tasks SET status = 'verifying', assignee = 'machine:m-box', machine_id = 'm-box', generation = 1, branch = ?, head_sha = ?, lease_until = ? WHERE id = ?").run(branch, head, Date.now() + 60_000, id);
  const lease = () => coord.getTask(id)!.lease_until!;
  const requests: ClientRequest[] = [];
  t.after(() => { for (const req of requests) req.destroy(); });
  const open = (method: string, path: string, headers: Record<string, string | number> = {}) => {
    const req = request(`${w.hub.url}${path}`, { method, agent: false, headers: { authorization: `Bearer ${token}`, ...headers } });
    const seen = { req, closed: false, status: 0, retryAfter: '', said: '' };
    req.on('response', (res: IncomingMessage) => { seen.status = res.statusCode!; seen.retryAfter = res.headers['retry-after'] ?? ''; res.on('error', () => undefined); if (method === 'POST') res.on('data', (part: Buffer) => { seen.said += part; }); });
    req.on('error', () => undefined);
    req.on('close', () => { seen.closed = true; });
    requests.push(req);
    return seen;
  };
  /** Starts to send work for the task, one byte so far. */
  const upload = async (more: Record<string, string> = {}) => {
    const seen = open('POST', `/api/tasks/${id}/bundle?${new URLSearchParams({ branch, head, machine: 'm-box', generation: '1', ...more })}`, { 'content-type': 'application/octet-stream', 'content-length': SIZE });
    seen.req.write('x');
    await once(seen.req, 'socket');
    return seen;
  };
  const revoke = () => w.hub.client['fleet.revoke']({ id: credential });
  /** As time does it: nobody tells the hub that this access is over. */
  const expire = () => coord.db.prepare('UPDATE fleet_credentials SET expires_at = ? WHERE id = ?').run(Date.now() - 1, credential);
  return { ...w, id, lease, open, upload, revoke, expire };
}
const arriving = () => until(keptFiles, (names) => names.length === 1, 5_000, 'the work to arrive');
const closed = (seen: { closed: boolean }) => until(() => seen.closed, Boolean, 5_000, 'the connection to close');

test('a slow upload ends when its access is removed, and its claim with it', { timeout: 40_000 }, async (t) => {
  const w = await holding(t, { renewClaimMs: 50 });
  for (const kept of [{}, { sha256: sum(1), size: String(SIZE) }] as Record<string, string>[]) {
    const before = w.lease(), seen = await w.upload(kept);
    await until(w.lease, (at) => at > before, 5_000, 'the claim to be renewed while it moves');
    await arriving();
    if (kept.sha256) await w.revoke(); else w.expire();
    const last = w.lease();
    // An end that nobody announces shows with the next byte.
    const drip = setInterval(() => { if (!seen.closed) seen.req.write('x'); }, 20);
    try { await closed(seen); } finally { clearInterval(drip); }
    assert.equal(w.lease(), last, 'not renewed after that');
    if (!kept.sha256) w.hub.coord.db.prepare('UPDATE fleet_credentials SET expires_at = ?').run(Date.now() + 60_000_000);
    await nothingKept();
  }
});

test('a slow download ends when its access is removed, also one that could not go on', { timeout: 60_000 }, async (t) => {
  const w = await holding(t, { renewClaimMs: 50 });
  await finishedFile(w, 'base.bin', 24 * MB);
  for (const [query, how] of [['', 'expire'], ['&resume=1', 'expire'], ['', 'revoke']] as const) {
    const seen = w.open('GET', `/api/projects/${w.project.id}/base-bundle?task=${w.id.slice(2)}&generation=1${query}`);
    seen.req.end();
    const [res] = await once(seen.req, 'response') as [IncomingMessage];
    assert.equal(seen.status, 200);
    res.pause();
    await delay(100);
    if (how === 'revoke') await w.revoke(); else w.expire();
    const last = w.lease();
    // What is on its way already still arrives.
    let got = 0;
    res.on('data', (part: Buffer) => { got += part.length; });
    res.resume();
    await closed(seen);
    assert.ok(got < 24 * MB, `${got} bytes`);
    assert.equal(w.lease(), last);
    if (how === 'expire') w.hub.coord.db.prepare('UPDATE fleet_credentials SET expires_at = ?').run(Date.now() + 60_000_000);
  }
});

test('the hub stops at once, whatever a computer still sends, leaves unread or waits for', { timeout: 60_000 }, async (t) => {
  const w = await holding(t);
  await finishedFile(w, 'base.bin', 24 * MB);
  const waits = w.open('POST', '/api/rpc/task.wait', { 'content-type': 'application/json' });
  waits.req.end(JSON.stringify({ ids: [w.id], timeoutSec: 50 }));
  const body = { 'content-type': 'application/json', 'content-length': 1000 };
  const slow = [await w.upload(), w.open('POST', '/api/rpc/task.list', body), w.open('POST', '/api/nothing', body), w.open('POST', '/api/pair', body)];
  for (const seen of slow.slice(1)) seen.req.write('{');
  const unread = w.open('GET', `/api/projects/${w.project.id}/base-bundle`);
  unread.req.end();
  (await once(unread.req, 'response') as [IncomingMessage])[0].pause();
  await arriving();
  assert.deepEqual([waits.closed, waits.status], [false, 0], 'it still waits');
  const drip = setInterval(() => { for (const seen of slow) if (!seen.closed) seen.req.write(' '); }, 50);
  t.after(() => clearInterval(drip));
  const started = Date.now();
  await w.hub.stop();
  const took = Date.now() - started;
  t.diagnostic(`stopped after ${took} ms`);
  assert.ok(took < 4_000, `${took} ms`);
  assert.match(await until(() => waits.said, Boolean, 2_000, 'the answer'), /Your hub is stopping, so it ended this wait/);
  assert.deepEqual([keptFiles(), readdirSync(paths.tmp()).filter((name) => name.endsWith('.bundle'))], [[], []]);
  assert.equal(existsSync(paths.transfers()), true);
});

test('one claim takes one place on the disk, however often its work is sent, and a full hub says when to come back', { timeout: 40_000 }, async (t) => {
  const w = await holding(t, { transfers: { bytesPerComputer: 2 * SIZE - 1, restMs: 0 } });
  const sent = [];
  for (let i = 0; i < 12; i++) sent.push(await w.upload(i % 3 ? { sha256: sum(i), size: String(SIZE) } : {}));
  await until(() => sent.filter((seen) => !seen.closed && !seen.status).length, (n) => n === 1, 5_000, 'the newest to replace the ones before');
  assert.equal(keptFiles().length, 1);
  // A second task of the same computer.
  const { coord } = w.hub, other = coord.addTasks(w.project.id, [mock('Another', 'x', ['b/**'], { agent: 'nobody' })], 'you').created[0]!.id;
  coord.db.prepare("UPDATE tasks SET status = 'verifying', assignee = 'machine:m-box', machine_id = 'm-box', generation = 1, branch = ?, head_sha = ?, lease_until = ? WHERE id = ?").run(`yardmaster/${other}`, 'b'.repeat(40), Date.now() + 60_000, other);
  for (const more of [{}, { sha256: sum(1), size: String(SIZE) }]) {
    const seen = w.open('POST', `/api/tasks/${other}/bundle?${new URLSearchParams({ branch: `yardmaster/${other}`, head: 'b'.repeat(40), machine: 'm-box', generation: '1', ...more } as Record<string, string>)}`, { 'content-length': SIZE });
    seen.req.write(randomBytes(10));
    await until(() => seen.status, Boolean, 5_000, 'an answer');
    assert.deepEqual([seen.status, seen.retryAfter], [429, '5']);
    seen.req.destroy();
  }
  assert.equal(keptFiles().length, 1);
});
