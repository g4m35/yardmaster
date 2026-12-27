import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandbox } from './helpers.ts';
import { Hub } from '../src/hub.ts';
import { openDb } from '../src/db.ts';

/**
 * The dashboard bundles third-party code and fonts whose licenses require their copyright and permission notices to
 * travel with every copy. The built page strips license comments, so the notices file has to reach people through
 * every install: the npm package, the standalone binary and a source checkout.
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const notices = readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');

test('the notices name Arc UI with its copyright and the MIT permission notice', () => {
  assert.match(notices, /Arc UI.*Copyright \(c\) 2026 Elia Kuratli/);
  assert.match(notices, /The above copyright notice and this permission notice shall be included in all\s+copies or substantial portions of the Software\./);
});

test('ym licenses prints the notices', () => {
  const box = sandbox();
  const run = spawnSync(process.execPath, [join(root, 'src/cli.ts'), 'licenses'], { cwd: box.repo, encoding: 'utf8',
    env: { ...process.env, YARDMASTER_HOME: box.home, YARDMASTER_HUB: '', YARDMASTER_TOKEN: '', NO_COLOR: '1' } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, notices.endsWith('\n') ? notices : notices + '\n');
  assert.match(spawnSync(process.execPath, [join(root, 'src/cli.ts'), 'help', 'all'], { encoding: 'utf8', env: { ...process.env, YARDMASTER_HOME: box.home } }).stdout, /ym licenses/);
});

test('the package and the standalone binary both carry the notices', async () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { files: string[] };
  assert.ok(manifest.files.includes('THIRD_PARTY_NOTICES.md'), 'the npm package ships the notices');
  const { seaAssets } = await import('../scripts/build-binary.mjs') as { seaAssets: Record<string, string> };
  assert.equal(seaAssets['THIRD_PARTY_NOTICES.md'], 'THIRD_PARTY_NOTICES.md', 'the binary embeds the notices under the name ym licenses reads');
  assert.equal(readFileSync(join(root, seaAssets['THIRD_PARTY_NOTICES.md']!), 'utf8'), notices);
  // Every asset the binary reads is in the map it is built from.
  const assets = readFileSync(join(root, 'src/assets.ts'), 'utf8');
  const names = /export type AssetName = ([^;]+);/.exec(assets)![1]!.match(/'([^']+)'/g)!.map((n) => n.slice(1, -1));
  assert.deepEqual(Object.keys(seaAssets).sort(), names.sort());
});

let hub: Hub | null = null;
after(async () => { await hub?.stop(); });

test('the hub serves the notices to the dashboard as plain text, from itself', async () => {
  const box = sandbox();
  hub = new Hub({ db: openDb(join(box.home, 'y.db')), token: 'tok', machineId: `m-hub-${Date.now()}`, port: 0, host: '127.0.0.1', includeMock: true, tickMs: 150, quiet: true });
  await hub.start();
  const res = await fetch(hub.url + '/licenses');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /^text\/plain; charset=utf-8/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await res.text(), notices);
});
