import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HubBusy, HubUnreachable } from '../src/machine-channel.ts';
import { fetchFromHub, sendBundle, type TransferPatience } from '../src/transport.ts';
import { sandbox, sh, tempDir } from './helpers.ts';

/** When a computer goes on with a transfer and when it gives up, against a hub that breaks exactly as told. */

const HEAD = 'c'.repeat(40);
const hub = { url: 'http://127.0.0.1:9', token: 'ymw_test' };
const gone = () => new TypeError('fetch failed');

function answering(t: TestContext, fetch: (url: URL, init: RequestInit) => Promise<Response>): void {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = (url, init = {}) => fetch(new URL(String(url)), init);
}

const full = (): Leg => ({ takes: 0, refuses: Response.json({ ok: false, error: 'The hub has no room.' }, { status: 429, headers: { 'retry-after': '0' } }) });
const WAITS = 'Your hub is busy with other uploads. This upload waits for its turn.';

/** What one request that sends does: takes this much, this slowly, and breaks unless the file is complete. */
interface Leg { takes: number; everyMs?: number; keeps?: boolean; refuses?: Response }

function uploads(t: TestContext, bytes: number, legs: Leg[], questions: (() => void)[] = []) {
  const file = join(tempDir('ym-upload-'), 'work.bundle');
  writeFileSync(file, randomBytes(bytes));
  const kept: Buffer[] = [], seen = { posts: 0, sent: 0 }, said: string[] = [];
  const have = () => kept.reduce((n, part) => n + part.length, 0);
  answering(t, async (url, init) => {
    if (init.method !== 'POST') { questions.shift()?.(); return Response.json({ ok: true, result: { have: have() } }); }
    assert.equal(Number(url.searchParams.get('from')), have());
    const leg = legs[seen.posts++] ?? { takes: Infinity };
    if (leg.refuses) return leg.refuses;
    let here = 0;
    for await (const part of init.body as unknown as AsyncIterable<Uint8Array>) {
      here += part.length;
      seen.sent += part.length;
      if (leg.keeps !== false) kept.push(Buffer.from(part));
      if (leg.everyMs) await delay(leg.everyMs);
      if (here >= leg.takes) throw gone();
    }
    assert.deepEqual(createHash('sha256').update(Buffer.concat(kept)).digest('hex'), url.searchParams.get('sha256'));
    return Response.json({ ok: true, result: { head: HEAD } });
  });
  const send = (patience: Partial<TransferPatience>) => sendBundle(hub, '/api/tasks/t-1/bundle?branch=x', file, AbortSignal.timeout(20_000), { say: (line) => said.push(line), patience });
  return { send, seen, said, lose: () => { kept.length = 0; } };
}
const MB = 1024 * 1024;

test('an upload that moved for longer than the limit goes on, although its first question had failed', { timeout: 30_000 }, async (t) => {
  const up = uploads(t, 3 * MB, [{ takes: 2 * MB, everyMs: 40 }], [() => { throw gone(); }]);
  assert.equal(await up.send({ noProgressMs: 600 }), HEAD);
  assert.equal(up.seen.posts, 2);
  assert.equal(up.seen.sent, 3 * MB, 'nothing was sent twice');
  assert.match(up.said.at(-1)!, /goes on at 2\.1 of 3\.1 MB/);
});

test('an upload whose hub lost what it had starts again, says so, and may then break as often as before', { timeout: 30_000 }, async (t) => {
  const slow = { takes: MB / 2, everyMs: 40 };
  const up = uploads(t, 3 * MB, [{ takes: 2 * MB }, { takes: MB / 2 }, slow, slow, slow, slow], [() => undefined, () => undefined, () => { up.lose(); }]);
  assert.equal(await up.send({ noProgressMs: 900 }), HEAD);
  assert.equal(up.seen.posts, 7);
  assert.ok(up.said.includes('Your hub no longer has what arrived before. The upload starts again.'), up.said.join('\n'));
  assert.equal(up.said.filter((line) => /goes on at/.test(line)).length, 5, up.said.join('\n'));
});

test('an upload whose first part got lost before the hub said it had it starts again, which is no extra start', { timeout: 30_000 }, async (t) => {
  const part = { takes: MB / 2 }, lost = () => { up.lose(); }, there = () => undefined;
  const up = uploads(t, 2 * MB, Array.from({ length: 9 }, () => part), [there, lost, there, lost, there, lost, there, lost, there, lost]);
  assert.equal(await up.send({}), HEAD);
  assert.equal(up.said[0], 'The connection to your hub broke. The upload starts again.');
  assert.equal(up.said.filter((line) => line === 'Your hub no longer has what arrived before. The upload starts again.').length, 4, up.said.join('\n'));
});

test('an upload of which nothing arrives ends with the reason, however often the hub answers', { timeout: 30_000 }, async (t) => {
  const lost = { takes: MB, keeps: false };
  const up = uploads(t, 2 * MB, Array.from({ length: 50 }, () => lost));
  await assert.rejects(up.send({ noProgressMs: 1_500 }), /The upload stopped, because nothing came through for 2 seconds\. The connection to your hub broke\./);
  assert.ok(up.seen.posts > 2 && up.seen.posts < 10, `${up.seen.posts} tries`);
});

test('an upload waits for a place on the hub as long as that takes, but not forever', { timeout: 30_000 }, async (t) => {
  const up = uploads(t, MB, [full(), full(), full()], [() => { throw gone(); }]);
  assert.equal(await up.send({ noProgressMs: 100 }), HEAD);
  assert.equal(up.seen.posts, 4);
  assert.deepEqual(up.said, ['The connection to your hub broke. The upload starts again.', WAITS], 'one break and one wait, each said once');
  const never = uploads(t, MB, Array.from({ length: 50 }, full));
  await assert.rejects(never.send({ answerMs: 1_000 }), (err) => err instanceof HubBusy && /^Your hub was busy with other uploads for too long/.test(err.message));
});

test('an upload that moved may wait for a place as long as before', { timeout: 30_000 }, async (t) => {
  const up = uploads(t, 3 * MB, [full(), { takes: 2 * MB, everyMs: 40 }, full()]);
  assert.equal(await up.send({ answerMs: 700 }), HEAD);
  assert.deepEqual([up.seen.posts, up.seen.sent], [4, 3 * MB]);
  assert.deepEqual(up.said, [WAITS, 'The connection to your hub broke. The upload goes on at 2.1 of 3.1 MB.', WAITS]);
});

test('a transfer does not wait for a hub that has long been away', { timeout: 30_000 }, async (t) => {
  let asked = 0;
  const up = uploads(t, MB, [], [() => { asked++; throw new HubUnreachable('Your hub computer is offline.', false, true); }]);
  await assert.rejects(up.send({}), /offline/);
  assert.equal(asked, 1);
});

test('a download that breaks after its last byte is complete, and nothing is loaded twice', { timeout: 30_000 }, async (t) => {
  const { repo, root } = sandbox();
  const copy = join(root, 'copy');
  sh(root, 'git', ['clone', '-q', '--no-local', repo, copy]);
  writeFileSync(join(repo, 'large.bin'), randomBytes(2 * MB));
  sh(repo, 'sh', ['-c', 'git add -A && git commit -qm large && git bundle create -q ../base.bundle main']);
  const file = join(root, 'base.bundle'), content = readFileSync(file), { size } = statSync(file);
  const asked: string[] = [], said: string[] = [];
  answering(t, async ({ searchParams }) => {
    asked.push(searchParams.has('transfer') ? `from ${searchParams.get('from')}` : 'all');
    if (searchParams.has('transfer')) return Response.json({ ok: true, result: null });
    let sent = false;
    const body = new ReadableStream<Uint8Array>({ pull(c) { if (sent) return c.error(new TypeError('terminated')); sent = true; c.enqueue(new Uint8Array(content)); } }, { highWaterMark: 0 });
    return new Response(body, { headers: { 'x-yardmaster-branch': 'main', 'x-yardmaster-transfer': 'a'.repeat(32), 'x-yardmaster-size': String(size), 'x-yardmaster-sha256': createHash('sha256').update(content).digest('hex') } });
  });
  const ref = await fetchFromHub(hub, 'p-1', copy, AbortSignal.timeout(20_000), { say: (line) => said.push(line) });
  assert.equal(sh(copy, 'git', ['rev-parse', ref]), sh(repo, 'git', ['rev-parse', 'main']));
  assert.deepEqual([asked, said], [['all', `from ${size}`], []]);
});
