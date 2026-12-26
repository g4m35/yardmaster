import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { MAX_STREAMS, Mux, WINDOW, type MuxStream } from '../src/channel-mux.ts';
import { answerHello, generateKey, NoiseInitiator, publicBytes } from '../src/noise.ts';

/** Two ends joined by a wire a test can watch and change. */
function pair(serve: (stream: MuxStream, head: unknown) => void = () => undefined) {
  const hubKey = generateKey();
  const hello = new NoiseInitiator(publicBytes(hubKey), Buffer.from('p'));
  const answer = answerHello(hubKey, Buffer.from('p'), hello.hello);
  const wire = { toHub: [] as Buffer[], toMachine: [] as Buffer[], failed: [] as string[], nudges: [] as unknown[], alter: (b: Buffer) => [b] };
  const machine: Mux = new Mux({ link: hello.finish(answer.reply).link, fail: (r) => { wire.failed.push(`machine: ${r}`); machine.close(new Error(r)); }, onNudge: (n) => wire.nudges.push(n),
    send: (b) => { wire.toHub.push(b); for (const x of wire.alter(b)) setImmediate(() => hub.receive(x)); } });
  const hub: Mux = new Mux({ link: answer.link, fail: (r) => { wire.failed.push(`hub: ${r}`); hub.close(new Error(r)); machine.close(new Error('The connection was closed.')); }, onRequest: serve,
    send: (b) => { wire.toMachine.push(b); setImmediate(() => machine.receive(b)); } });
  return { machine, hub, wire };
}

const all = async (stream: MuxStream) => { const parts: Buffer[] = []; for (let p = await stream.read(); p; p = await stream.read()) parts.push(p); return Buffer.concat(parts); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('requests share a connection, keep their own answers, and small ones share a message', async () => {
  const { machine, wire, hub } = pair((stream, head) => void (async () => {
    const body = await all(stream);
    stream.answer({ status: 200, for: (head as { path: string }).path });
    await stream.write(Buffer.from(`${body.toString()}!`));
    stream.end();
  })());
  const ask = async (path: string, body: string) => {
    const stream = machine.request({ path });
    await stream.write(Buffer.from(body));
    stream.end();
    return [await stream.head, (await all(stream)).toString()];
  };
  assert.deepEqual(await Promise.all([ask('/a', 'one'), ask('/b', 'two'), ask('/c', 'three')]),
    [[{ status: 200, for: '/a' }, 'one!'], [{ status: 200, for: '/b' }, 'two!'], [{ status: 200, for: '/c' }, 'three!']]);
  assert.deepEqual([wire.toHub.length, wire.toMachine.length], [1, 1]);
  assert.deepEqual([machine.open, hub.open], [0, 0]);
  hub.nudge({ work: true });
  await sleep(30);
  assert.deepEqual(wire.nudges, [{ work: true }]);
});

test('a slow reader never has more than the window waiting, in either direction', async () => {
  const size = 6 * WINDOW, data = randomBytes(size), digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  let sent = 0, used = 0, most = 0;
  const write = async (stream: MuxStream) => {
    for (let at = 0; at < size; at += 100_000) { const part = data.subarray(at, at + 100_000); await stream.write(part); sent += part.length; most = Math.max(most, sent - used); }
    stream.end();
  };
  const slowly = async (stream: MuxStream) => {
    const parts: Buffer[] = [];
    for (let p = await stream.read(); p; p = await stream.read()) { parts.push(p); used += p.length; if (parts.length % 8 === 0) await sleep(1); }
    return Buffer.concat(parts);
  };
  let uploaded: Promise<Buffer>;
  const { machine, wire } = pair((stream) => { uploaded = slowly(stream); void uploaded.then(() => { sent = used = 0; stream.answer({ status: 200 }); return write(stream); }); });
  const stream = machine.request({});
  await write(stream);
  await stream.head;
  assert.equal(digest(await uploaded!), digest(data));
  assert.equal(digest(await slowly(stream)), digest(data));
  assert.ok(most <= WINDOW + 100_000, `${most} bytes were waiting`);
  assert.deepEqual(wire.failed, []);
});

test('a message that is changed, repeated, swapped, cut or lost closes the connection before its content is used', async () => {
  const held: Buffer[] = [];
  const attacks: Record<string, (b: Buffer) => Buffer[]> = {
    changed: (b) => { const c = Buffer.from(b); c[c.length >> 1]! ^= 1; return [c]; },
    repeated: (b) => [b, b],
    cut: (b) => [b.subarray(0, b.length - 5)],
    swapped: (b) => { held.push(b); return held.length === 2 ? [held[1]!, held[0]!] : []; },
    lost: (b) => (held.push(b) === 1 ? [] : [b]),
  };
  for (const [name, alter] of Object.entries(attacks)) {
    held.length = 0;
    const seen: unknown[] = [];
    const { machine, wire } = pair((_stream, head) => seen.push(head));
    wire.alter = alter;
    const first = machine.request({ n: 1 });
    await sleep(15);
    try { machine.request({ n: 2 }); } catch { /* Closed already. */ }
    await assert.rejects(first.head, name);
    await sleep(15);
    assert.equal(wire.failed.length, 1, name);
    assert.deepEqual(seen, name === 'repeated' ? [{ n: 1 }] : [], name);
  }
});

test('giving up reaches the other side, and an early answer stops an upload without breaking the answer', async () => {
  const resets: string[] = [];
  const { machine, wire } = pair((stream, head) => {
    stream.onReset = (reason) => resets.push(reason);
    if ((head as { early?: boolean }).early) { stream.answer({ status: 409 }); void stream.write(Buffer.from('no')).then(() => { stream.end(); stream.reset('not needed'); }); }
  });
  const dropped = machine.request({});
  dropped.reset('canceled');
  await assert.rejects(dropped.read(), /canceled/);
  const refused = machine.request({ early: true });
  await refused.write(Buffer.alloc(3 * WINDOW));
  assert.deepEqual(await refused.head, { status: 409 });
  assert.equal((await all(refused)).toString(), 'no');
  assert.deepEqual(resets, ['canceled']);
  assert.deepEqual(wire.failed, []);
});

test('the number of open requests and the window are enforced on the other side too', async () => {
  const { machine, hub } = pair();
  const streams = Array.from({ length: MAX_STREAMS + 1 }, () => machine.request({}));
  await assert.rejects(streams.at(-1)!.head, /Too many/);
  assert.equal(hub.open, MAX_STREAMS);
  const greedy = pair();
  const stream = greedy.machine.request({});
  (stream as unknown as { sendable: number }).sendable = 2 * WINDOW;
  await stream.write(Buffer.alloc(2 * WINDOW));
  await sleep(50);
  assert.match(greedy.wire.failed.join(), /More data than allowed/);
});

test('a connection that closes in the middle of a body is an error, not the end of the body', async () => {
  const { machine } = pair((stream) => { stream.answer({ status: 200 }); void stream.write(Buffer.from('half')); });
  const stream = machine.request({});
  await stream.head;
  assert.equal((await stream.read())!.toString(), 'half');
  machine.close(new Error('The connection was lost.'));
  await assert.rejects(stream.read(), /was lost/);
  assert.throws(() => machine.request({}), /was lost/);
});

test('an empty body part closes the connection, because it costs nothing and could be repeated without end', async () => {
  const { machine, wire } = pair();
  const stream = machine.request({});
  machine.queue(3, stream.id);
  await sleep(20);
  assert.match(wire.failed.join(), /empty body part/);
});

test('tiny body parts take little memory and time while they wait, and arrive in order', async () => {
  const served: MuxStream[] = [];
  const { machine, hub, wire } = pair((stream) => served.push(stream));
  const stream = machine.request({}), dropped = machine.request({});
  machine.flush();
  await sleep(10);
  const serving = served[0]!;
  dropped.reset('not needed');
  // One byte that counts, and a message otherwise full of what is not wanted: the message must not be kept.
  const count = 30;
  for (let i = 0; i < count; i++) { machine.queue(3, stream.id, Buffer.from([i])); machine.queue(3, dropped.id, Buffer.alloc(60_000)); machine.flush(); }
  await sleep(50);
  assert.deepEqual(wire.failed, []);
  assert.deepEqual([...(await serving.read())!], Array.from({ length: count }, (_, i) => i), 'they were copied into one block');
  const started = performance.now();
  for (let i = 0; i < 200_000; i++) machine.queue(3, stream.id, Buffer.from([i % 251]));
  machine.queue(4, stream.id);
  machine.flush();
  const got = await all(serving);
  assert.equal(got.length, 200_000);
  assert.ok(got.every((byte, i) => byte === i % 251));
  assert.ok(performance.now() - started < 5_000, `${performance.now() - started} ms`);
  for (let i = 0; i < 80; i++) { machine.queue(3, dropped.id, Buffer.alloc(60_000)); machine.flush(); }
  await sleep(50);
  assert.match(wire.failed.join(), /requests that are over/);
  assert.equal(hub.open, 0);
});

test('a machine that gives up after sending its whole request still stops the work on the hub', async () => {
  const stopped: string[] = [];
  const { machine, hub } = pair((stream) => { stream.onReset = (reason) => stopped.push(reason); });
  const stream = machine.request({});
  let over = 0;
  stream.onOver = () => { over++; };
  stream.end();
  await sleep(15);
  stream.reset('canceled');
  await sleep(15);
  assert.deepEqual([stopped, hub.open, over], [['canceled'], 0, 1]);
});
