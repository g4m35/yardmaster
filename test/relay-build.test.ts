import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { tempDir } from './helpers.ts';

function relayFixture() {
  const root = tempDir('ym-relay-build-');
  for (const dir of ['scripts', 'src/dashboard', 'relay/src', 'relay/.cloudflare']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const script = join(root, 'scripts/build-relay.mjs');
  copyFileSync(join(import.meta.dirname, '../scripts/build-relay.mjs'), script);
  copyFileSync(join(import.meta.dirname, '../src/service-worker.ts'), join(root, 'src/service-worker.ts'));
  symlinkSync(join(import.meta.dirname, '../node_modules'), join(root, 'node_modules'), 'junction');
  writeFileSync(join(root, 'src/dashboard/index.html'), '<title>Fixture</title>');
  writeFileSync(join(root, 'relay/src/worker.ts'), 'export default { fetch() { return new Response("ok"); } };');
  const output = join(root, 'relay/.cloudflare/output');
  // Without Node's own TypeScript support, which the oldest supported Node 22 releases have switched off.
  const build = () => execFileSync(process.execPath, ['--no-experimental-strip-types', script], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  return { root, output, build };
}

test('relay builds emit one v1 tree even after a previous v0 build', () => {
  const { root, output, build } = relayFixture();
  mkdirSync(join(output, 'v0'), { recursive: true });
  writeFileSync(join(output, 'keep.txt'), 'unrelated');
  build();
  assert.deepEqual(readdirSync(output).sort(), ['keep.txt', 'v1']);
  const worker = join(output, 'v1/workers/default');
  writeFileSync(join(worker, 'assets/old.html'), 'stale');
  build();
  assert.deepEqual(readdirSync(output).sort(), ['keep.txt', 'v1']);
  assert.ok(!readdirSync(join(worker, 'assets')).includes('old.html'));
  assert.equal(readFileSync(join(worker, 'assets/index.html'), 'utf8'), '<title>Fixture</title>');
  const cache = () => /yardmaster-shell-relay-[0-9a-f]{16}/.exec(readFileSync(join(worker, 'assets/sw.js'), 'utf8'))![0];
  const first = cache();
  writeFileSync(join(root, 'src/dashboard/index.html'), '<title>Changed</title>');
  build();
  assert.notEqual(cache(), first, 'a changed page starts a new cache');
  const config = JSON.parse(readFileSync(join(worker, 'worker.config.json'), 'utf8'));
  assert.equal(config.name, 'yardmaster-cloud');
  assert.deepEqual(Object.keys(config.env).sort(), ['ASSETS', 'CODE_DIRECTORY', 'HUB_RELAY']);
  assert.ok(readFileSync(join(worker, 'bundle', config.manifest.mainModule), 'utf8').length);
});

test('relay cleanup refuses linked output before touching other files', () => {
  const { output, build } = relayFixture();
  const outside = tempDir('ym-other-build-');
  mkdirSync(join(outside, 'v1'));
  writeFileSync(join(outside, 'v1/keep.txt'), 'safe');
  symlinkSync(outside, output, 'junction');
  assert.throws(build, /Refusing to build through a symlink/);
  assert.equal(readFileSync(join(outside, 'v1/keep.txt'), 'utf8'), 'safe');
});
