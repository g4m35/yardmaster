import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fleetClient, joinFleet } from '../src/fleet-client.ts';
import { hubFetch } from '../src/hub-fetch.ts';
import { Hub } from '../src/hub.ts';
import { paths } from '../src/paths.ts';
import type { TransferLimits } from '../src/transfers.ts';
import { fetchFromHub, sendBundle } from '../src/transport.ts';
import { blob, FINISHED, finishedFile, joinedWorld, keptFiles, MB, mock, nothingKept, type World } from './joined-harness.ts';
import { sh, until } from './helpers.ts';

/** Large files between a joined computer and its hub over a connection that keeps breaking. */

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function computer(w: World, machineId: string) {
  const { hub, code, hubKey } = await w.invite();
  const { token } = (await joinFleet({ hub, code, hubKey, machineId })).projects[0]!;
  return { url: hub, token, hubKey, client: fleetClient(hub, token, { hubKey }),
    ask: (path: string, init: RequestInit = {}) => hubFetch(hub, path, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } }, hubKey) };
}

/** A task that a session on this computer holds, and a commit for it with a file of this size. */
async function handedIn(w: World, box: Awaited<ReturnType<typeof computer>>, machineId: string, bytes: number, folder = 'big') {
  const copy = w.clone(`${machineId}-${folder}`);
  const session = await box.client['session.register']({ name: `chat-${folder}`, agent: 'test', projectId: w.project.id, cwd: copy, machineId });
  const [task] = w.hub.coord.addTasks(w.project.id, [mock('Do it here', 'x', [`${folder}/**`], { agent: 'nobody' })], 'you').created;
  const { generation } = (await box.client['session.claim']({ sessionId: session, projectId: w.project.id, taskId: task!.id }))!;
  sh(copy, 'sh', ['-c', `git checkout -q -b work && mkdir ${folder}`]);
  writeFileSync(join(copy, folder, 'file.bin'), randomBytes(bytes));
  sh(copy, 'sh', ['-c', `git add -A && git commit -qm work && git bundle create -q ../${folder}.bundle work ^main`]);
  const head = sh(copy, 'git', ['rev-parse', 'HEAD']), file = join(w.root, `${folder}.bundle`);
  const path = (over: object = {}) => `/api/sessions/${session.slice(8)}/tasks/${task!.id}/bundle?${new URLSearchParams({ branch: 'work', head, generation: String(generation), ...over })}`;
  return { copy, session, task: task!, generation, head, file, path };
}

test('when the hub restarts in the middle, a download and an upload start again, say so and arrive whole', { timeout: 90_000 }, async (t) => {
  const w = await joinedWorld(t);
  const box = await computer(w, 'm-box');
  const work = await handedIn(w, box, 'm-box', 8 * MB);
  const want = await finishedFile(w, 'base.bin', 8 * MB);
  const { db } = w.hub.coord;
  const restart = async (hub: Hub) => {
    await hub.stop();
    assert.deepEqual(keptFiles(), [], 'nothing stays behind');
    writeFileSync(join(paths.transfers(), 'left-by-a-crash'), 'x');
    const next = new Hub({ db, token: 'fixture-owner-only-token-000000000', machineId: 'm-hub', host: '127.0.0.1', port: 0, includeMock: false, tickMs: 150, quiet: true });
    await next.start();
    assert.deepEqual(keptFiles(), []);
    return next;
  };
  let hub = w.hub;
  const during = async <T>(way: 'to the hub' | 'from the hub', transfer: (say: (line: string) => void) => Promise<T>): Promise<{ result: T; said: string[] }> => {
    const said: string[] = [], wire = w.breakEvery(4 * MB, way);
    const running = transfer((line) => said.push(line));
    await until(() => wire.breaks, (n) => n > 0, 20_000, 'the first break');
    wire.stop();
    hub = await restart(hub);
    return { result: await running, said };
  };
  try {
    const down = await during('from the hub', (say) => fetchFromHub(box, w.project.id, work.copy, new AbortController().signal, { say }));
    assert.equal(blob(work.copy, `${FINISHED}:base.bin`), want);
    assert.ok(down.said.includes('Your hub no longer has the file it prepared. The download starts again.'), down.said.join('\n'));
    const up = await during('to the hub', (say) => sendBundle(box, work.path(), work.file, new AbortController().signal, { say }));
    assert.equal(up.result, work.head);
    // Which one depends on whether it asked between the break and the restart.
    assert.ok(up.said.some((line) => /goes on at 0\.0 of 8\.\d MB|no longer has what arrived before\. The upload starts again/.test(line)), up.said.join('\n'));
    assert.equal(blob(w.repo, `refs/yardmaster/uploaded/${work.task.id}:big/file.bin`), blob(work.copy, 'work:big/file.bin'));
  } finally { await hub.stop(); }
});

test('a kept part with one changed byte is refused and sent again', { timeout: 90_000 }, async (t) => {
  const w = await joinedWorld(t);
  const box = await computer(w, 'm-box');
  const work = await handedIn(w, box, 'm-box', 6 * MB);
  const want = await finishedFile(w, 'base.bin', 6 * MB);
  /** Changes what the hub keeps, during the first break. */
  const damaged = async (way: 'to the hub' | 'from the hub', at: number, transfer: (say: (line: string) => void) => Promise<unknown>) => {
    const said: string[] = [], wire = w.breakEvery(3 * MB, way);
    const running = transfer((line) => said.push(line));
    await until(() => wire.breaks, (n) => n > 0, 20_000, 'the first break');
    wire.stop();
    const [name] = keptFiles();
    const file = openSync(join(paths.transfers(), name!), 'r+');
    writeSync(file, Buffer.from([readFileSync(join(paths.transfers(), name!))[at]! ^ 1]), 0, 1, at);
    closeSync(file);
    await running;
    assert.ok(said.some((line) => /did not arrive as it was sent\. The (?:down|up)load starts again/.test(line)), said.join('\n'));
    await nothingKept();
  };
  await damaged('to the hub', 1 * MB, async (say) => assert.equal(await sendBundle(box, work.path(), work.file, new AbortController().signal, { say }), work.head));
  assert.equal(blob(w.repo, `refs/yardmaster/uploaded/${work.task.id}:big/file.bin`), blob(work.copy, 'work:big/file.bin'));
  await damaged('from the hub', 5 * MB, (say) => fetchFromHub(box, w.project.id, work.copy, new AbortController().signal, { say }));
  assert.equal(blob(work.copy, `${FINISHED}:base.bin`), want);
});

test('nobody else can continue or read a transfer, not even the same computer with other access', { timeout: 60_000 }, async (t) => {
  const w = await joinedWorld(t);
  const box = await computer(w, 'm-box'), again = await computer(w, 'm-box'), other = await computer(w, 'm-other');
  const work = await handedIn(w, box, 'm-box', 4 * MB);
  await finishedFile(w, 'base.bin', 4 * MB);
  const base = `/api/projects/${w.project.id}/base-bundle`;
  const begun = await box.ask(`${base}?resume=1`);
  const id = begun.headers.get('x-yardmaster-transfer')!, size = Number(begun.headers.get('x-yardmaster-size')), sum = begun.headers.get('x-yardmaster-sha256');
  assert.match(id, /^[0-9a-f]{32}$/);
  const reader = begun.body!.getReader();
  const first = Buffer.from((await reader.read()).value!);
  await reader.cancel();
  for (const who of [other, again]) for (const from of [0, size]) assert.equal((await who.ask(`${base}?transfer=${id}&from=${from}`)).status, 410);
  assert.equal((await box.ask(`${base}?transfer=${'0'.repeat(32)}&from=0`)).status, 410);
  assert.equal((await box.ask(`${base}?transfer=${id}&from=${size + 1}`)).status, 410);
  const rest = await box.ask(`${base}?transfer=${id}&from=${first.length}`);
  assert.equal(rest.status, 200);
  assert.equal(sha(Buffer.concat([first, Buffer.from(await rest.arrayBuffer())])), sum, 'its own computer goes on');

  const content = readFileSync(work.file), part = { sha256: sha(content), size: String(content.length) }, half = content.length >> 1;
  const send = (who: typeof box, from: number, to: number, over: object = {}) => who.ask(work.path({ ...part, from: String(from), ...over }),
    { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': String(content.length - from) }, body: new ReadableStream({
      async start(c) { c.enqueue(new Uint8Array(content.subarray(from, to))); if (to === content.length) c.close(); else { await new Promise((r) => setTimeout(r, 300)); c.error(new Error('gone')); } } }) as unknown as BodyInit, duplex: 'half' } as RequestInit).then((r) => r.json(), () => null) as Promise<{ ok: boolean; code?: string } | null>;
  const have = async (who: typeof box, over: object = {}) => { const res = await who.ask(work.path({ ...part, ...over })); return [res.status, (await res.json() as { result?: { have: number } }).result?.have]; };
  await send(box, 0, half);
  assert.deepEqual(await have(box), [200, half]);
  assert.deepEqual(await have(again), [200, 0], 'other access of the same computer starts again');
  assert.deepEqual(await have(other), [409, undefined]);
  assert.deepEqual(await have(box, { generation: String(work.generation + 1) }), [409, undefined]);
  assert.deepEqual(await have(box, { head: 'a'.repeat(40) }), [200, 0], 'another commit is another file');
  assert.deepEqual(await have(box, { sha256: 'b'.repeat(64) }), [200, 0]);
  assert.equal((await send(other, half, content.length))?.ok, false);
  assert.equal((await send(again, half, content.length))?.code, 'ask', 'nothing of its own to go on with');
  assert.equal(sh(w.repo, 'git', ['for-each-ref', 'refs/yardmaster/uploaded', 'refs/yardmaster/receiving']), '');
  assert.deepEqual(await send(box, half, content.length), { ok: true, result: { head: work.head } });
  assert.deepEqual(await have(box), [200, content.length], 'a lost answer is given again without sending the file again');

  await (await box.ask(`${base}?resume=1`)).body!.cancel();
  assert.ok(keptFiles().length);
  const { credentials } = await w.hub.client['fleet.devices']({});
  for (const { id: credential } of credentials) await w.hub.client['fleet.revoke']({ id: credential });
  assert.deepEqual(keptFiles(), [], 'access that ends takes its files along');
});

const TOGETHER: [string, Partial<TransferLimits>][] = [['at the same time', {}], ['one after the other when there is room for one', { filesPerComputer: 1 }]];
for (const [when, transfers] of TOGETHER) {
  test(`work of two sessions on one computer arrives ${when}, however slow the first is`, { timeout: 60_000 }, async (t) => {
    const w = await joinedWorld(t, { transfers });
    const box = await computer(w, 'm-box');
    const slow = await handedIn(w, box, 'm-box', 2 * MB, 'slow'), next = await handedIn(w, box, 'm-box', 2 * MB, 'next');
    const content = readFileSync(slow.file), half = content.length >> 1;
    const goOn = Promise.withResolvers<void>();
    const first = box.ask(slow.path({ sha256: sha(content), size: String(content.length), from: '0' }), { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': String(content.length) },
      body: new ReadableStream({ async start(c) { c.enqueue(new Uint8Array(content.subarray(0, half))); await goOn.promise; c.enqueue(new Uint8Array(content.subarray(half))); c.close(); } }) as unknown as BodyInit, duplex: 'half' } as RequestInit);
    await until(() => keptFiles().length, (n) => n === 1, 5_000, 'the first to arrive');
    const said: string[] = [];
    const second = sendBundle(box, next.path(), next.file, AbortSignal.timeout(40_000), { say: (line) => { said.push(line); goOn.resolve(); }, patience: { stallMs: 1_500, noProgressMs: 3_000 } });
    try { assert.equal(await second, next.head); } finally { goOn.resolve(); }
    assert.deepEqual(said, transfers.filesPerComputer ? ['Your hub is busy with other uploads. This upload waits for its turn.'] : []);
    assert.deepEqual(await (await first).json(), { ok: true, result: { head: slow.head } });
    for (const [work, folder] of [[slow, 'slow'], [next, 'next']] as const) assert.equal(blob(w.repo, `refs/yardmaster/uploaded/${work.task.id}:${folder}/file.bin`), blob(work.copy, `work:${folder}/file.bin`));
    await nothingKept();
  });
}

test('the owner token gets no transfer through the relay, and the claim on a task is renewed while its download moves', { timeout: 40_000 }, async (t) => {
  const w = await joinedWorld(t);
  const box = await computer(w, 'm-box');
  await finishedFile(w, 'base.bin', 2 * MB);
  const owner = { url: box.url, hubKey: box.hubKey, token: w.hub.token };
  await assert.rejects(fetchFromHub(owner, w.project.id, w.repo, AbortSignal.timeout(5_000)), /refused the base bundle \(403\)/);
  await assert.rejects(sendBundle(owner, '/api/tasks/t-1/bundle?branch=x', join(w.repo, 'README.md'), AbortSignal.timeout(5_000)), /own credential/);
  const copy = w.clone('box-copy');
  sh(copy, 'git', ['reset', '-q', '--hard', 'HEAD~1']);
  sh(copy, 'sh', ['-c', 'git update-ref -d refs/remotes/origin/main; git update-ref -d refs/remotes/origin/HEAD; git reflog expire --expire=now --all && git gc -q --prune=now']);
  const [task] = w.hub.coord.addTasks(w.project.id, [mock('Needs it', 'x', ['a/**'])], 'you').created;
  const claim = (await box.client['worker.claim']({ machineId: 'm-box', agents: ['mock'], repos: { [w.project.id]: copy } }))!;
  assert.equal(claim.task.id, task!.id);
  const soon = Date.now() + 10_000;
  const lease = () => w.hub.coord.getTask(task!.id)!.lease_until!;
  const get = (generation: number) => fetchFromHub(box, w.project.id, copy, AbortSignal.timeout(20_000), { claim: { taskId: task!.id, generation } });
  w.hub.coord.db.prepare('UPDATE tasks SET lease_until = ? WHERE id = ?').run(soon, task!.id);
  await get(claim.task.generation + 1);
  assert.equal(lease(), soon, 'another generation renews nothing');
  sh(copy, 'git', ['update-ref', '-d', FINISHED]);
  await get(claim.task.generation);
  assert.ok(lease() > soon + 30_000);
});

test('a transfer that brings nothing new ends with a reason, and an earlier hub is used as before', { timeout: 60_000 }, async (t) => {
  const w = await joinedWorld(t);
  const box = await computer(w, 'm-box');
  const work = await handedIn(w, box, 'm-box', 3 * MB);
  await finishedFile(w, 'base.bin', 3 * MB);
  const get = (say: (line: string) => void, patience = {}) => fetchFromHub(box, w.project.id, work.copy, new AbortController().signal, { say, patience });
  // Connected, but what the hub sends gets lost after a megabyte.
  const end = w.tunnel().peer;
  let passed = 0;
  end.alter = (data) => ((passed += data.byteLength) > MB ? [] : [data]);
  const said: string[] = [];
  const started = Date.now();
  await assert.rejects(get((line) => said.push(line), { stallMs: 700, noProgressMs: 2_500 }), /The download stopped, because nothing came through for 3 seconds\./);
  assert.ok(Date.now() - started < 20_000);
  assert.match(said.at(-1)!, /The download stopped/);
  end.alter = null;

  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const asked: string[] = [];
  globalThis.fetch = async (url, init) => {
    const address = new URL(String(url));
    if (!/bundle$/.test(address.pathname)) return real(url, init);
    asked.push(`${init?.method} ${address.searchParams.has('from')}`);
    // What a hub from before this does not know.
    if (/\/tasks\//.test(address.pathname) && init?.method === 'GET') return Response.json({ ok: false, error: 'not found' }, { status: 404 });
    for (const name of ['resume', 'sha256', 'size', 'from', 'task', 'generation'].filter((n) => n !== 'generation' || /base/.test(address.pathname))) address.searchParams.delete(name);
    return real(address.href, init);
  };
  await until(() => w.wires().length, (n) => n <= 1, 5_000, 'the broken connections to end');
  assert.equal(await get(() => undefined), FINISHED);
  assert.equal(await sendBundle(box, work.path(), work.file, AbortSignal.timeout(20_000)), work.head);
  assert.deepEqual(asked, ['GET false', 'GET false', 'POST false']);
});

test('a computer that reaches its hub directly goes on after a break too', { timeout: 40_000 }, async (t) => {
  const w = await joinedWorld(t);
  const box = await computer(w, 'm-box');
  const work = await handedIn(w, box, 'm-box', 5 * MB);
  const want = await finishedFile(w, 'base.bin', 5 * MB);
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const asked: string[] = [], starts: number[] = [];
  globalThis.fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    if (!/bundle$/.test(pathname)) return real(url, init);
    asked.push(`${init?.method ?? 'GET'} ${searchParams.has('transfer') ? 'more' : ''}`);
    starts.push(Number(searchParams.get('from') ?? 0));
    let passed = 0;
    const cutAfter = (limit: number) => new TransformStream<Uint8Array, Uint8Array>({ transform(part, c) { if ((passed += part.length) > limit) c.error(new TypeError('terminated')); else c.enqueue(part); } });
    if (init?.method === 'POST' && starts.at(-1) === 0) return real(url, { ...init, body: (init.body as unknown as ReadableStream<Uint8Array>).pipeThrough(cutAfter(3 * MB)) } as RequestInit);
    const res = await real(url, init);
    return init?.method || asked.length > 1 ? res : new Response(res.body!.pipeThrough(cutAfter(3 * MB)), { status: res.status, headers: res.headers });
  };
  const direct = { url: w.hub.url, token: box.token };
  await fetchFromHub(direct, w.project.id, work.copy, AbortSignal.timeout(20_000));
  assert.equal(blob(work.copy, `${FINISHED}:base.bin`), want);
  assert.deepEqual(asked, ['GET ', 'GET more', 'GET more'], 'the last one says that all arrived');
  assert.ok(starts[1]! > MB && starts[1]! <= 3 * MB, String(starts[1]));
  asked.length = starts.length = 0;
  assert.equal(await sendBundle(direct, work.path(), work.file, AbortSignal.timeout(20_000)), work.head);
  assert.deepEqual(asked.filter((a) => a === 'POST ').length, 2);
  assert.ok(starts.at(-1)! > MB, String(starts.at(-1)));
});
