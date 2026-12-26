import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  const { kept, keep, files } = store({ files: 4, filesPerComputer: 2 });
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
  const { keep, files } = store({ bytes: 100 });
  assert.equal(keep('a', 101), null);
  keep('a', 60, 1); keep('b', 40, 2);
  assert.equal(files(), 2);
  const c = keep('c', 50, 3);
  assert.deepEqual([c?.size, files()], [50, 2]);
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
  kept.close();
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

test('a joined computer may ask how much of an upload arrived, and nothing more than that was opened', () => {
  assert.equal(machineRoute('GET', '/api/tasks/t-1/bundle?branch=yardmaster%2Ft-1&sha256=ab&size=3'), 'arrived');
  assert.equal(machineRoute('GET', '/api/sessions/abc-1/tasks/t-1/bundle?head=ab'), 'arrived');
  assert.equal(machineRoute('GET', '/api/projects/p-1/base-bundle?transfer=ab12&from=300'), 'download');
  for (const [method, path] of [['GET', '/api/tasks/t-1/bundle'], ['GET', '/api/tasks/t-1/../x/bundle?a=b'], ['DELETE', '/api/tasks/t-1/bundle?a=b'], ['GET', '/api/tasks/t-1'], ['GET', '/api/transfers/ab']] as const) assert.equal(machineRoute(method, path), null, path);
});
