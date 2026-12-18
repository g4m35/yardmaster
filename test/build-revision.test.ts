import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildRevision } from '../scripts/build-revision.mjs';
import { VERSION } from '../src/version.ts';
import { sandbox, sh, tempDir } from './helpers.ts';

test('build revision requires a clean source root with history', () => {
  const { repo } = sandbox();
  assert.equal(buildRevision(tempDir('ym-archive-')), 'unknown');
  assert.equal(buildRevision(repo), 'unknown', 'a synthetic snapshot is not the source revision');
  const file = join(repo, 'source.ts');
  writeFileSync(file, 'export {};');
  sh(repo, 'git', ['add', 'source.ts']);
  sh(repo, 'git', ['commit', '-qm', 'source']);
  assert.equal(buildRevision(repo), sh(repo, 'git', ['rev-parse', 'HEAD']));
  mkdirSync(join(repo, 'package'));
  const untracked = join(repo, 'package', 'source.ts');
  writeFileSync(untracked, 'export {};');
  assert.equal(buildRevision(repo), 'unknown', 'untracked files in package/ still invalidate the stamp');
  unlinkSync(untracked);
  writeFileSync(file, 'export const dirty = true;');
  assert.equal(buildRevision(repo), 'unknown');
});

test('source CLI keeps plain semver and never infers its build from the caller', () => {
  const { repo } = sandbox();
  sh(repo, 'git', ['commit', '--allow-empty', '-qm', 'unrelated']);
  const cli = (...args: string[]) => sh(repo, process.execPath, [join(import.meta.dirname, '../src/cli.ts'), ...args]);
  assert.equal(cli('--version'), VERSION);
  assert.equal(cli('version'), VERSION);
  for (const flag of ['version', '--version']) {
    assert.deepEqual(JSON.parse(cli(flag, '--json')), { version: VERSION, revision: 'unknown' });
  }
});
