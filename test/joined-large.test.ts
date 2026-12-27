import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { joinedComputer, joinedWorld, mock } from './joined-harness.ts';
import { settleTasks, sh } from './helpers.ts';

/** Large results of whole tasks that are cut off or damaged once on their way to the hub. */

test('a 60 MB result that is cut off when the hub goes away arrives once the hub is back, as the same commit', { timeout: 150_000 }, async (t) => {
  const w = await joinedWorld(t);
  const far = await joinedComputer(t, w);
  // Written by a check, because the mock agent only writes text.
  const big = join(w.root, 'big.bin');
  writeFileSync(big, randomBytes(60 * 1024 * 1024));
  const started = Date.now();
  let most = 0, cut = false;
  const watch = (ws: { sentBytes: number }) => ws.sentBytes;
  const { created } = w.hub.coord.addTasks(w.project.id, [mock('Add a large file', `@mock git -c core.compression=0 hash-object -w ${big}\n@mock write large/start.txt x\n@mock git -c alias.take=!cp take ${big} large/big.bin`, ['large/**'])], 'test');
  const id = created[0]!.id;
  const timer = setInterval(() => {
    const wire = w.wires()[0]?.peer;
    if (!wire) return;
    most = Math.max(most, watch(wire));
    // Partway through the upload, the hub's connection to the relay goes away.
    if (!cut && watch(wire) > 20 * 1024 * 1024) { cut = true; w.cut(); }
  }, 1);
  t.after(() => clearInterval(timer));
  const [done] = await settleTasks(w.hub.coord, [id], w.root, 120_000);
  t.diagnostic(w.hub.coord.eventsSince(0, null, 200, id).map((e) => `${e.kind} ${e.ts - started}`).join(', ') + ' | ' + far.said.join(' | '));
  assert.equal(cut, true, 'the upload was interrupted');
  assert.equal(done!.status, 'done', (done as unknown as { attention: string }).attention);
  assert.equal(Number(sh(w.repo, 'git', ['cat-file', '-s', 'yardmaster/integration:large/big.bin'])), 60 * 1024 * 1024);
  assert.equal(w.hub.coord.runsFor(id).length, 1, 'the work was not done twice');
  assert.equal(w.hub.coord.eventsSince(0, null, 200, id).filter((e) => e.kind === 'task.branch_received').length, 1);
  assert.deepEqual(far.said.slice(1), ['The connection to your hub broke. Connecting again; work here goes on.', 'Connected to your hub.'], 'and never called offline');
  assert.ok(most < 45 * 1024 * 1024, `the second connection carried only the rest: ${most} bytes`);
});

test('a result that is damaged on the way is noticed, continued and arrives unchanged', { timeout: 90_000 }, async (t) => {
  const w = await joinedWorld(t);
  const far = await joinedComputer(t, w);
  const big = join(w.root, 'big.bin');
  writeFileSync(big, randomBytes(8 * 1024 * 1024));
  const sent = createHash('sha256').update(readFileSync(big)).digest('hex');
  let passed = 0, damaged = 0;
  const first = w.wires().length;
  // One bit, partway through the upload, as a bad network card or cable would change it.
  w.tunnel().alter = (data) => {
    passed += data.byteLength;
    if (!damaged && passed > 3 * 1024 * 1024) { damaged = passed; new Uint8Array(data)[data.byteLength >> 1]! ^= 1; }
    return [data];
  };
  const { created } = w.hub.coord.addTasks(w.project.id, [mock('Add a file', `@mock write large/start.txt x\n@mock git -c alias.take=!cp take ${big} large/big.bin`, ['large/**'])], 'test');
  const id = created[0]!.id;
  const [done] = await settleTasks(w.hub.coord, [id], w.root, 70_000);
  assert.equal(first, 1);
  assert.ok(damaged, 'the upload was damaged');
  assert.ok(passed < 10 * 1024 * 1024, `only what the damaged message broke went out again: ${passed} bytes in all`);
  assert.deepEqual(far.said.slice(1), ['The connection to your hub was damaged on the way. Trying again.', 'Connected to your hub.']);
  assert.equal(done!.status, 'done', (done as unknown as { attention: string }).attention);
  const arrived = join(w.root, 'arrived.bin');
  sh(w.root, 'sh', ['-c', `git -C '${w.repo}' show yardmaster/integration:large/big.bin > '${arrived}'`]);
  assert.equal(createHash('sha256').update(readFileSync(arrived)).digest('hex'), sent);
  assert.equal(w.hub.coord.eventsSince(0, null, 200, id).filter((e) => e.kind === 'task.branch_received').length, 1, 'accepted once');
  assert.equal(w.hub.coord.runsFor(id).length, 1, 'the work was not done twice');
});
