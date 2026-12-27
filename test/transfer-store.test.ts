import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { machineRoute } from '../src/machine-gateway.ts';
import { TransferStore, type Transfer } from '../src/transfers.ts';
import { tempDir } from './helpers.ts';

const SUM = 'a'.repeat(64);
const who = (computer: string, credential = `c-${computer}`) => ({ computer, credential, projectId: 'p-1' });

function store(limits = {}) {
  const dir = join(tempDir('ym-transfers-'), 'transfers');
  const kept = new TransferStore(() => dir, limits);
  const keep = (computer: string, size = 10, now = 1_000) => {
    const transfer = kept.keep(who(computer), `for ${computer}`, size, SUM, now);
    if (transfer) writeFileSync(transfer.file, 'x'.repeat(size));
    return transfer;
  };
  return { dir, kept, keep, files: () => readdirSync(dir).length };
}
/** Keeps it in use until the returned function is called. */
function busy(kept: TransferStore, transfer: Transfer) {
  let end = () => {};
  const over = kept.use(transfer, () => end(), () => new Promise<void>((resolve) => { end = resolve; }));
  return async () => { end(); await over; };
}

test('one computer has a few files, all together a few more, and the longest unused makes room', async () => {
  const { kept, keep, files } = store({ files: 4, filesPerComputer: 2, returnMs: 0 });
  const [a1, a2] = [keep('a', 10, 1), keep('a', 10, 2)];
  assert.ok(keep('a', 10, 3));
  assert.deepEqual([a1!.gone, a2!.gone, existsSync(a1!.file), files()], [true, false, false, 2]);
  keep('b', 10, 4); keep('c', 10, 5);
  assert.equal(files(), 4);
  assert.ok(keep('d', 10, 6));
  assert.deepEqual([a2!.gone, files()], [true, 4], 'the oldest of all');
  const free = await Promise.all(['d', 'd'].map((c) => busy(kept, keep(c, 10, 7)!)));
  await new Promise((r) => setImmediate(r));
  assert.equal(keep('d', 10, 8), null, 'files in use are never taken away');
  for (const end of free) await end();
});

test('all files together stay under a total size, and one that is larger is not kept', () => {
  const { keep, files } = store({ bytes: 100, returnMs: 0 });
  assert.equal(keep('a', 101), null);
  keep('a', 60, 1); keep('b', 40, 2);
  assert.equal(files(), 2);
  const c = keep('c', 50, 3);
  assert.deepEqual([c?.size, files()], [50, 2]);
});

test('a computer has a share of its own, and takes nothing from one that is about to come back', async () => {
  const { kept, keep, files } = store({ bytes: 100, bytesPerComputer: 60, returnMs: 1_000, idleMs: 60_000 });
  const waiting = keep('b', 40, 1)!;
  assert.equal(keep('a', 61, 2), null, 'more than its share');
  const first = keep('a', 30, 2)!, second = keep('a', 30, 3)!;
  assert.equal(files(), 3);
  const third = keep('a', 50, 4)!;
  assert.deepEqual([first.gone, second.gone, waiting.gone], [true, true, false], 'room for its next file comes from its own');
  const over = busy(kept, third);
  assert.equal(keep('a', 20, 5), null, 'nor by starting many at once');
  assert.equal(keep('c', 20, 500), null, 'b was here a moment ago');
  assert.equal(waiting.gone, false);
  assert.ok(keep('c', 20, 1_001), 'b did not come back');
  assert.equal(waiting.gone, true);
  await over();
});

test('of several requests that wait for the same file, one at a time gets it', async () => {
  const { kept, keep } = store();
  const file = keep('a')!, order: string[] = [];
  let now = 0, most = 0;
  const work = (name: string) => async () => {
    most = Math.max(most, ++now);
    order.push(name);
    await delay(20);
    now--;
  };
  await Promise.all(['one', 'two', 'three', 'four'].map((name) => kept.use(file, () => undefined, work(name))));
  assert.deepEqual([most, order], [1, ['one', 'two', 'three', 'four']]);
  let stopped = false, end = () => {};
  const uses = [kept.use(file, () => end(), () => new Promise<void>((resolve) => { end = resolve; })), kept.use(file, () => { stopped = true; }, () => delay(50))];
  await delay(10);
  kept.drop(file);
  await Promise.all(uses);
  assert.ok(stopped, 'the one that uses it now hears that it is gone');
});

test('a transfer whose file is not kept ends with its access and with the hub too', async () => {
  const { kept, keep } = store();
  const ended: string[] = [];
  const begin = (credential: string) => {
    let end = () => {};
    return kept.during(credential, () => { ended.push(credential); end(); }, () => new Promise<void>((resolve) => { end = resolve; }));
  };
  const [a, b] = [begin('c-a'), begin('c-b')];
  kept.revoked('c-a');
  assert.equal(await a, true);
  assert.deepEqual(ended, ['c-a']);
  let tidied = false;
  const slow = kept.during('c-c', () => undefined, () => delay(50).then(() => { tidied = true; }));
  await kept.close();
  assert.deepEqual([await b, await slow, tidied, ended], [true, true, true, ['c-a', 'c-b']], 'and closing waits until all are over');
  assert.equal(await begin('c-a'), false);
  assert.equal(keep('a'), null, 'nothing begins after that');
});

test('files go when nobody used them for a while, when access ends, and when the hub stops or starts', async () => {
  const { dir, kept, keep, files } = store({ idleMs: 1_000 });
  const a = keep('a', 10, 0)!, b = keep('b', 10, 500)!;
  assert.equal(kept.find(who('a'), (t) => t.id === a.id, 999), a);
  assert.equal(kept.find(who('a', 'c-newer'), () => true, 999), null);
  assert.equal(kept.find({ ...who('a'), projectId: 'p-2' }, () => true, 999), null);
  kept.sweep(1_000);
  assert.deepEqual([a.gone, b.gone, files()], [true, false, 1]);
  const c = keep('c', 10, 600)!, end = busy(kept, c);
  await new Promise((r) => setImmediate(r));
  kept.sweep(10_000);
  assert.deepEqual([b.gone, c.gone], [true, false], 'one in use stays, however long it takes');
  await end();
  const d = keep('d')!, stopped = busy(kept, d);
  await new Promise((r) => setImmediate(r));
  kept.revoked('c-d');
  await kept.quiet(d);
  assert.deepEqual([d.gone, existsSync(d.file)], [true, false], 'also while it is used');
  await stopped();
  keep('e');
  await kept.close();
  assert.equal(files(), 0);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'left by a crash'), 'x');
  kept.clear();
  assert.equal(files(), 0);
});

test('a newer request replaces the one that hangs on a broken connection', async () => {
  const { kept, keep } = store();
  const a = keep('a')!;
  const order: string[] = [];
  let end = () => {};
  const first = kept.use(a, () => { order.push('stopped'); end(); }, () => new Promise<void>((resolve) => { end = resolve; }).then(() => { order.push('first over'); }));
  await new Promise((r) => setImmediate(r));
  assert.equal(await kept.use(a, () => undefined, async () => { order.push('second'); }), true);
  assert.equal(await first, true);
  assert.deepEqual(order, ['stopped', 'first over', 'second']);
  kept.drop(a);
  assert.equal(await kept.use(a, () => undefined, async () => { order.push('never'); }), false);
  assert.equal(order.length, 3);
});

test('an upload is still arriving for a while after its last byte, and as long as all of it is being taken', async () => {
  const { kept, keep } = store({ restMs: 100 });
  const part = kept.keep(who('a'), 'half of it', 20, SUM, 1_000)!, whole = keep('a', 10, 1_000)!;
  writeFileSync(part.file, 'x'.repeat(10));
  assert.deepEqual([kept.arriving(part, 1_099), kept.arriving(part, 1_100)], [true, false]);
  part.movedAt = 1_050;
  assert.equal(kept.arriving(part, 1_100), true);
  assert.equal(kept.arriving(whole, 5_000), false, 'nobody came back for it');
  const ends = [busy(kept, part), busy(kept, whole)];
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([kept.arriving(part, 5_000), kept.arriving(whole, 5_000)], [false, true]);
  for (const end of ends) await end();
});

test('work is awaited for a while after it came nearer or the hub started, and as long as it is being taken', async () => {
  const { kept } = store({ missingMs: 60_000 });
  const start = Date.now(), long = start - 3_600_000;
  assert.equal(kept.awaited('for a', long, start + 59_000), true, 'its computer has not had the time to come back');
  assert.equal(kept.awaited('for a', long, start + 61_000), false);
  assert.equal(kept.awaited('for a', start + 10_000, start + 61_000), true);
  kept.cameNearer('for a', start + 100_000);
  assert.deepEqual([159_000, 160_000].map((ms) => kept.awaited('for a', long, start + ms)), [true, false]);
  assert.equal(kept.awaited('for', long, start + 159_000), false, 'another claim');
  const whole = kept.keep(who('a'), 'for a head', 10, SUM)!;
  writeFileSync(whole.file, 'x'.repeat(10));
  assert.equal(kept.awaited('for a', long, start + 200_000), false, 'nobody works on it');
  const end = busy(kept, whole);
  await new Promise((r) => setImmediate(r));
  assert.equal(kept.awaited('for a', long, start + 200_000), true);
  await end();
  kept.awake(start + 300_000);
  assert.deepEqual([359_000, 360_000].map((ms) => kept.awaited('for a', long, start + ms)), [true, false], 'nothing could arrive while this computer slept');
});

test('a joined computer may ask how much of an upload arrived, and nothing more than that was opened', () => {
  assert.equal(machineRoute('GET', '/api/tasks/t-1/bundle?branch=yardmaster%2Ft-1&sha256=ab&size=3'), 'arrived');
  assert.equal(machineRoute('GET', '/api/sessions/abc-1/tasks/t-1/bundle?head=ab'), 'arrived');
  assert.equal(machineRoute('GET', '/api/projects/p-1/base-bundle?transfer=ab12&from=300'), 'download');
  for (const [method, path] of [['GET', '/api/tasks/t-1/bundle'], ['GET', '/api/tasks/t-1/../x/bundle?a=b'], ['DELETE', '/api/tasks/t-1/bundle?a=b'], ['GET', '/api/tasks/t-1'], ['GET', '/api/transfers/ab']] as const) assert.equal(machineRoute(method, path), null, path);
});
