// Packs the npm package from the built dist, installs that tarball in a temporary directory and checks it works.
//   node scripts/package-smoke.mjs              -> smoke only
//   node scripts/package-smoke.mjs --out <dir>  -> also writes the tested tarball as yardmaster-<version>.tgz and
//                                                  yardmaster.tgz, each with a .sha256, for a GitHub release
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { buildRevision } from './build-revision.mjs';

const { values: { out } } = parseArgs({ options: { out: { type: 'string' } } });
const root = mkdtempSync(join(tmpdir(), 'ym-package-smoke-'));
const node = process.env.YM_SMOKE_NODE || process.execPath;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function command(cmd, args, cwd, env = {}) {
  const result = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000, maxBuffer: 2_000_000 });
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}
function pack(cwd, destination) {
  const output = command('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', destination], cwd);
  let packed;
  try { packed = JSON.parse(output); } catch { /* told below */ }
  // npm 11 prints a list, npm 12 an object keyed by package name.
  const entries = Object.values(packed ?? {});
  if (entries.length !== 1 || typeof entries[0]?.filename !== 'string' || !Array.isArray(entries[0].files)) {
    throw new Error(`\`npm pack --json\` printed something this script does not know: ${output.slice(0, 500) || 'nothing'}`);
  }
  return entries[0];
}
try {
  const first = pack(process.cwd(), root);
  // `prepare` builds dist for `npm ci` and git installs, but a tarball ships dist already and npm never runs it there.
  // npm 11 still lists it as an unapproved install script for tarball installs: a warning normally, and with
  // --strict-allow-scripts a failed install. So the released tarball is repacked without it.
  const stage = join(root, 'stage'); mkdirSync(stage);
  command('tar', ['-xzf', join(root, first.filename), '-C', stage], root);
  const manifestPath = join(stage, 'package/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  delete manifest.scripts.prepare;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const final = join(root, 'final'); mkdirSync(final);
  const repacked = pack(join(stage, 'package'), final);
  assert.deepEqual(repacked.files.map(file => file.path).sort(), first.files.map(file => file.path).sort(), 'repacking keeps the same files');
  const { filename } = repacked;
  // Read once: these exact bytes are installed, checked and (with --out) published.
  const tarball = readFileSync(join(final, filename));
  const install = join(root, 'install'); mkdirSync(install);
  writeFileSync(join(install, 'package.json'), '{"private":true}');
  command('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', join(final, filename)], install);
  const packageRoot = join(install, 'node_modules/yardmaster');
  const cli = join(packageRoot, 'dist/cli.js');
  const env = { YARDMASTER_HOME: join(root, 'private-home'), YARDMASTER_HUB: '', YARDMASTER_TOKEN: '' };
  mkdirSync(env.YARDMASTER_HOME, { mode: 0o700 });
  const installed = JSON.parse(readFileSync(join(packageRoot, 'package.json')));
  const version = installed.version;
  assert.equal(filename, `yardmaster-${version}.tgz`);
  assert.equal(installed.scripts.prepare, undefined, 'released tarball has no prepare script');
  assert.equal(command(node, [cli, '--version'], install, env).trim(), version);
  const { REVISION: revision } = await import('../dist/revision.js');
  const source = buildRevision();
  if (source !== 'unknown') assert.equal(revision, source, 'clean build matches Git HEAD');
  assert.deepEqual(JSON.parse(command(node, [cli, '--version', '--json'], install, env)), { version, revision });
  // The linked `ym` command is what people run after `npm install -g`; its shebang finds node on PATH.
  const pathWithNode = `${dirname(node)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`;
  assert.equal(command(join(install, 'node_modules/.bin/ym'), ['--version'], install, { ...env, PATH: pathWithNode }).trim(), version);
  // The install above skips scripts, which also skips npm's install-script policy. This is the install people run:
  // global, scripts allowed, and strict, so an install script slipping into the tarball fails here.
  const globalPrefix = join(root, 'global');
  // npm 11 stops with ENOENT unless the prefix's lib directory already exists.
  mkdirSync(join(globalPrefix, 'lib'), { recursive: true });
  command('npm', ['install', '-g', '--prefix', globalPrefix, '--strict-allow-scripts', '--no-audit', '--no-fund', join(final, filename)], root);
  for (const name of ['ym', 'yardmaster']) {
    assert.equal(command(join(globalPrefix, 'bin', name), ['--version'], root, { ...env, PATH: pathWithNode }).trim(), version);
  }
  assert.match(command(node, [cli, '--help'], install, env), /Yardmaster|yardmaster/);
  assert.ok(existsSync(join(packageRoot, 'dist/dashboard/index.html')), 'dashboard asset packaged');
  // The dashboard's bundled code and fonts keep their copyright and permission notices in every install.
  const notices = readFileSync(join(packageRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  assert.equal(command(node, [cli, 'licenses'], install, env), notices, 'ym licenses prints the packaged notices');
  assert.match(notices, /Arc UI.*Copyright \(c\) 2026 Elia Kuratli/);
  // One self-contained document: the hub serves it offline, so it must load nothing from anywhere else.
  const dashboard = readFileSync(join(packageRoot, 'dist/dashboard/index.html'), 'utf8');
  assert.match(dashboard, /<div id="root"><\/div>/, 'the built dashboard, not a source page');
  assert.doesNotMatch(dashboard.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, ''), /<(?:script|link|img)\b[^>]*\b(?:src|href)=(?!["']?(?:data:|#|\/manifest\.webmanifest\b))/i, 'dashboard references no external file');
  command(node, ['--input-type=module', '-e', "import assert from 'node:assert/strict';import {runService} from 'yardmaster/providers';import {ServicesConfigSchema} from 'yardmaster/provider-contract';import {verifyArtifact} from 'yardmaster/verification';assert.equal(typeof runService,'function');assert.equal(typeof verifyArtifact,'function');assert.deepEqual(ServicesConfigSchema.parse({}).verify,[]);"], install, env);
  const providers = JSON.parse(command(node, [cli, 'providers', 'list', '--json'], install, env));
  assert(providers.providers.some(provider => provider.name === 'browserbase' && provider.installed && !provider.enabled));
  const doctor = command(node, [cli, 'doctor', '--details'], install, env);
  assert.match(doctor, /Node.js 22.16\+/);
  assert.match(doctor, /Cost coverage:/);
  assert.deepEqual(JSON.parse(command(node, [cli, 'recover', '--json'], install, env)), { replayed: [], pending: [], skippedLive: [] });
  const sum = sha256(tarball);
  const written = [];
  if (out) {
    // The versionless copy keeps https://github.com/g4m35/yardmaster/releases/latest/download/yardmaster.tgz stable.
    const dir = resolve(out);
    mkdirSync(dir, { recursive: true });
    for (const name of [filename, 'yardmaster.tgz']) {
      writeFileSync(join(dir, name), tarball);
      writeFileSync(join(dir, `${name}.sha256`), `${sum}  ${name}\n`);
      assert.equal(sha256(readFileSync(join(dir, name))), sum, `${name} matches the tested tarball`);
      written.push(join(dir, name), join(dir, `${name}.sha256`));
    }
  }
  console.log(JSON.stringify({ kind: 'package-smoke', version, revision, node: command(node, ['--version'], install).trim(), sha256: sum, written,
    checks: ['tarball install', 'version', 'linked ym command', 'strict global install', 'help', 'dashboard asset', 'third-party notices', 'public provider API', 'disabled built-in Browserbase', 'doctor without personal hub', 'local recovery'], result: 'pass' }));
} finally { rmSync(root, { recursive: true, force: true }); }
