import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildMethods, localClient } from '../src/api.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { sandbox } from './helpers.ts';

test('the board reports recently canceled tasks in their own additive field', async () => {
  const box = sandbox();
  const db = openDb(join(box.home, 'y.db'));
  try {
    const coord = new Coordinator(db);
    const client = localClient(buildMethods(coord, { machineId: 'm-hub' }));
    const project = await coord.registerProject(box.repo);
    const [kept, dropped, finished] = coord.addTasks(project.id, [
      { title: 'Rename the settings page' }, { title: 'Try a second chart library' }, { title: 'Fix the footer link' },
    ], 'test', { force: true }).created;
    coord.control(dropped!.id, 'cancel', 'you');
    coord.updateTask(finished!.id, { status: 'done', finished_at: Date.now(), summary: 'Fixed.' });
    const board = await client['board.status']({ projectId: project.id });
    assert.deepEqual(board.recentCanceled.map((t) => [t.id, t.title]), [[dropped!.id, 'Try a second chart library']]);
    assert.ok(board.recentCanceled[0]!.finishedAt);
    // Finished work keeps its meaning for older pages: done tasks only.
    assert.deepEqual(board.recentDone.map((t) => t.id), [finished!.id]);
    assert.ok(board.active.some((t) => t.id === kept!.id));
  } finally {
    db.close();
  }
});
