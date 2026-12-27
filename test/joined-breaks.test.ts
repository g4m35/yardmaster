import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { blob, FINISHED, finishedFile, joinedComputer, joinedWorld, MB, mock, nothingKept } from './joined-harness.ts';
import { settleTasks, sh } from './helpers.ts';

/** Whole tasks with large files over a connection that breaks every few megabytes. */

test('a task whose 20 MB of finished work arrives over a connection that breaks every 3 MB runs once', { timeout: 120_000 }, async (t) => {
  const w = await joinedWorld(t);
  const copy = w.clone('far');
  const want = await finishedFile(w, 'base.bin', 20 * MB);
  const wire = w.breakEvery(3 * MB, 'from the hub');
  await joinedComputer(t, w, { repos: { [w.project.id]: copy } });
  const { created } = w.hub.coord.addTasks(w.project.id, [mock('Use it', '@mock write done.txt yes', ['done.txt'], { on: 'm-far' })], 'test');
  const started = Date.now(), id = created[0]!.id;
  const [done] = await settleTasks(w.hub.coord, [id], w.root, 100_000);
  t.diagnostic(`${wire.breaks} breaks, ${(wire.sent / MB).toFixed(1)} MB sent for 20 MB, ${((Date.now() - started) / 1000).toFixed(1)} s`);
  assert.equal(done!.status, 'done', JSON.stringify(done));
  assert.equal(w.hub.coord.runsFor(id).length, 1);
  assert.ok(wire.breaks >= 5, `${wire.breaks} breaks`);
  // Each break costs at most what may be under way.
  assert.ok(wire.sent < (20.5 + 1.2 * wire.breaks) * MB, `${(wire.sent / MB).toFixed(1)} MB`);
  assert.equal(blob(copy, `${FINISHED}:base.bin`), want);
  await nothingKept();
});

test('a 20 MB result over a connection that breaks every 3 MB is taken once, unchanged', { timeout: 120_000 }, async (t) => {
  const w = await joinedWorld(t);
  await joinedComputer(t, w);
  const big = join(w.root, 'big.bin');
  writeFileSync(big, randomBytes(20 * MB));
  const wire = w.breakEvery(3 * MB, 'to the hub');
  const { created } = w.hub.coord.addTasks(w.project.id, [mock('Add a large file', `@mock write large/start.txt x\n@mock git -c alias.take=!cp take ${big} large/big.bin`, ['large/**'])], 'test');
  const started = Date.now(), id = created[0]!.id;
  const [done] = await settleTasks(w.hub.coord, [id], w.root, 100_000);
  t.diagnostic(`${wire.breaks} breaks, ${(wire.sent / MB).toFixed(1)} MB sent for 20 MB, ${((Date.now() - started) / 1000).toFixed(1)} s`);
  assert.equal(done!.status, 'done', JSON.stringify(done));
  assert.equal(w.hub.coord.runsFor(id).length, 1);
  assert.equal(w.hub.coord.eventsSince(0, null, 200, id).filter((e) => e.kind === 'task.branch_received').length, 1);
  assert.ok(wire.breaks >= 5, `${wire.breaks} breaks`);
  // Each break costs at most what may be under way.
  assert.ok(wire.sent < (20.5 + 1.2 * wire.breaks) * MB, `${(wire.sent / MB).toFixed(1)} MB`);
  assert.equal(blob(w.repo, 'yardmaster/integration:large/big.bin'), sh(w.root, 'git', ['hash-object', big]));
  await nothingKept();
});
