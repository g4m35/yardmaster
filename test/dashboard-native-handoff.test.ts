import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildMethods, localClient } from '../src/api.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { sandbox } from './helpers.ts';

test('board rows report native handoff presence while task detail keeps its existing handoff field', async () => {
  const box = sandbox();
  const db = openDb(join(box.home, 'y.db'));
  try {
    const coord = new Coordinator(db);
    const client = localClient(buildMethods(coord, { machineId: 'm-hub' }));
    const project = await coord.registerProject(box.repo);
    const [stopped, active, ordinary] = coord.addTasks(project.id, [
      { title: 'Native question', prompt: 'Check the data format' },
      { title: 'Native verification', prompt: 'Check the build flags' },
      { title: 'Managed question', prompt: 'Check the date format' },
    ], 'test', { force: true }).created;
    assert.ok(stopped && active && ordinary);
    const handoff = JSON.stringify({
      sessionId: 'session:test', sessionGeneration: 1, machineId: 'm-hub',
      agent: 'native', cwd: box.repo, branch: 'editor-change', sha: 'a'.repeat(40),
    });
    const attention = 'The agent stopped to ask a question: "Which format?". Answer it by adding details to the task and retrying.';
    coord.updateTask(stopped.id, { status: 'needs_human', attention });
    coord.updateTask(ordinary.id, { status: 'needs_human', attention });
    coord.updateTask(active.id, { status: 'verifying' });
    db.prepare('UPDATE tasks SET native_handoff = ? WHERE id IN (?, ?)').run(handoff, stopped.id, active.id);

    const board = await client['board.status']({ projectId: project.id });
    const stoppedRow = board.attention.find((row) => row.id === stopped.id);
    const activeRow = board.active.find((row) => row.id === active.id);
    assert.ok(stoppedRow && activeRow);
    assert.equal(stoppedRow.native, true);
    assert.equal(stoppedRow.question, 'Which format?');
    assert.equal(activeRow.native, true);
    assert.equal(board.attention.find((row) => row.id === ordinary.id)?.native, false);
    assert.equal('native_handoff' in stoppedRow, false);
    assert.equal('native_handoff' in activeRow, false);
    assert.equal((await client['task.get']({ id: stopped.id })).task.native_handoff, handoff);
    assert.equal((await client['task.get']({ id: ordinary.id })).task.native_handoff, null);
  } finally {
    db.close();
  }
});
