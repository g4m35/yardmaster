import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { requireFullHistory } from '../src/git.ts';
import { sandbox, sh } from './helpers.ts';

function shallowClone(box: ReturnType<typeof sandbox>): string {
  writeFileSync(join(box.repo, 'second.txt'), 'second\n');
  sh(box.repo, 'git', ['add', '-A']);
  sh(box.repo, 'git', ['commit', '-qm', 'second']);
  sh(box.root, 'git', ['clone', '-q', '--depth', '1', `file://${box.repo}`, 'shallow']);
  return join(box.root, 'shallow');
}

test('registering a shallow clone names the command that fixes it, and works after it', async () => {
  const box = sandbox();
  const shallow = shallowClone(box);
  const coord = new Coordinator(openDb(':memory:'));
  try {
    await assert.rejects(coord.registerProject(shallow), /only part of its history.*git fetch --unshallow/s);
    assert.equal(coord.listProjects().length, 0);
    sh(shallow, 'git', ['fetch', '-q', '--unshallow']);
    const id = (await coord.registerProject(shallow)).id;
    assert.equal(id, (await coord.registerProject(box.repo)).id, 'the same project in every clone');
    await requireFullHistory(box.repo);
  } finally { coord.db.close(); }
});

test('pairing from a shallow clone stops before it uses the one-time code', () => {
  const box = sandbox();
  const shallow = shallowClone(box);
  const env = { PATH: process.env.PATH, HOME: box.home, YARDMASTER_HOME: join(box.root, 'yard') };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), ...args], { cwd: shallow, env, encoding: 'utf8', timeout: 15_000 });
  // Nothing listens on this port: reaching the network would fail with a different message.
  for (const args of [['pair', 'join', 'ymi_' + 'a'.repeat(43), '--hub', 'http://127.0.0.1:9'], ['worker', '--hub', 'http://127.0.0.1:9']]) {
    const r = run(...args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /git fetch --unshallow/, args[0]);
  }
});
