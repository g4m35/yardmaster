import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sh, tempDir, until } from './helpers.ts';
import { appRepo, assertForeignUntouched, BUILD, context, created, fakeMachine, FOREIGN, leasesNow, options } from './devices-helpers.ts';
import { runAppleSimulator } from '../src/device-provider.ts';
import { artifactSha256, DeviceEvidenceSchema } from '../src/device-evidence.ts';
import { acquireLease } from '../src/leases.ts';
import { chooseTarget, compareVersions } from '../src/simctl.ts';
import { builtinProviders } from '../src/provider-builtins.ts';
import { planService, runService } from '../src/providers.ts';
import { ServicesConfigSchema } from '../src/provider-contract.ts';

test('the simulator smoke workflow leases, installs, launches, tests and records evidence bound to the commit and artifact', async () => {
  const s = appRepo(), m = fakeMachine();
  const run = await runAppleSimulator(options(), context(s, m, { context: { sha: s.sha, projectId: 'p-one', codeChecks: 'passed' } }));
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.equal(e.commit, s.sha);
  assert.deepEqual(e.status, { code: 'passed', simulator: 'passed', physical: 'untested', overall: 'passed' });
  assert.equal(e.artifact!.sha256, artifactSha256(join(s.repo, 'build/Smoke.app')));
  assert.equal(e.artifact!.source, 'built');
  assert.equal(e.device!.kind, 'simulator'); assert.equal(e.device!.model, 'iPhone 17'); assert.equal(e.device!.runtime, 'iOS 26.5');
  assert.equal(e.device!.modelIdentifier, 'iPhone18,3'); assert.equal(e.environment.xcode, 'Xcode 99.0 Build version 99A1');
  assert.deepEqual(e.checks.map(c => `${c.name}:${c.status}`), ['build:passed', 'boot:passed', 'install:passed', 'launch:passed', 'smoke:passed']);
  assert(e.files.some(f => f.kind === 'screenshot' && f.path.endsWith('launch.png')));
  assert(e.files.some(f => f.path.endsWith('smoke.txt')), 'files the test wrote are receipts too');
  assert.match(e.summary, /Physical device untested/);
  assert.equal(JSON.parse(readFileSync(join(run.result.artifacts[0]!), 'utf8')).commit, s.sha);
  // Only the simulator it created was touched, and it is gone; the lease is released.
  assert.equal(created(m).length, 1);
  assert(m.log().some(entry => entry.args[1] === 'delete' && entry.args[2] === e.device!.udid));
  assert.deepEqual(m.state().devices.map(d => d.udid), [FOREIGN.udid]);
  assertForeignUntouched(m);
  assert.equal(leasesNow().length, 0);
  assert.equal(e.lease!.cleanup, 'released');
  // The simulator's own processes outlive simctl; they belong to the simulator and end with its shutdown.
  assert.match(readFileSync(join(m.bin, 'sim-processes'), 'utf8'), /^\d+ true\n$/);
  assert.equal(run.execution.reaped, true);
});

test('a credential that happens to equal the tool outcome text is redacted from a screenshot reason too', async () => {
  const s = appRepo(), m = fakeMachine(4);
  // The stand-in fails with exit code 7, so the reason Yardmaster writes itself contains this text.
  const ctx = context(s, m, { env: { PATH: m.PATH, HOME: s.home, SCREENSHOT_TOKEN: 'exit 7' } });
  const run = await runAppleSimulator(options({ requiredEnv: ['SCREENSHOT_TOKEN'] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'passed', run.result.summary);
  for (const text of [e.checks.find(c => c.name === 'launch')!.detail, e.summary]) {
    assert.match(text, /missing after 2 attempts/);
    assert(!text.includes('exit 7'), text);
  }
});

test('a credential that overlaps the simulator ID leaves no piece of either in a screenshot reason', async () => {
  const udid = 'ABCDEF12-1234-4000-8000-000000000001';
  const s = appRepo(), m = fakeMachine(4, udid);
  // Redacting the credential first would break the ID apart before it could be matched.
  const ctx = context(s, m, { env: { PATH: m.PATH, HOME: s.home, SCREENSHOT_TOKEN: 'ABCDEF12' } });
  const run = await runAppleSimulator(options({ requiredEnv: ['SCREENSHOT_TOKEN'] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'passed', run.result.summary);
  for (const text of [e.checks.find(c => c.name === 'launch')!.detail, e.summary]) {
    assert.match(text, /missing after 2 attempts/);
    for (const piece of ['ABCDEF12', '1234-4000-8000', '000000000001']) assert(!text.includes(piece), text);
  }
});

test('simulator command logs and receipt details redact before either output cutoff', async () => {
  const s = appRepo(), m = fakeMachine();
  const credential = 'private-pattern-'.repeat(80);
  const ctx = context(s, m, { env: { PATH: m.PATH, HOME: s.home, API_TOKEN: credential } });
  const command = [process.execPath, '-e', `process.stdout.write(process.env.API_TOKEN + 'x'.repeat(256 * 1024 - 300));
    process.stderr.write(process.env.API_TOKEN); process.exitCode = 3;`];
  const run = await runAppleSimulator(options({ launch: false, requiredEnv: ['API_TOKEN'], tests: [{ name: 'smoke', runner: 'command', command }] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(e.status.overall, 'failed');
  const smoke = e.checks.find(c => c.name === 'smoke')!;
  assert.match(smoke.detail, /\[redacted\]/);
  assert(!JSON.stringify(e).includes('private-pattern-'));
  const log = readFileSync(smoke.log!, 'utf8');
  assert.match(log, /^\[redacted\]x/);
  assert(!log.includes('private-pattern-'));
});

test('simulator overflow discards both native streams before saving evidence', async () => {
  const s = appRepo(), m = fakeMachine();
  const fragment = 'private-pref';
  const ctx = context(s, m, { env: { PATH: m.PATH, HOME: s.home, SIMCTL_OVERFLOW_TOKEN: fragment + 'ix-fixture' } });
  const run = await runAppleSimulator(options({ requiredEnv: ['SIMCTL_OVERFLOW_TOKEN'] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  const boot = e.checks.find(c => c.name === 'boot')!;
  assert.equal(e.status.overall, 'unknown');
  assert.equal(boot.status, 'unknown');
  assert.match(boot.detail, /Simulator output exceeded the capture limit/);
  for (const text of [JSON.stringify(run.result), ...run.result.artifacts.map(path => readFileSync(path, 'utf8'))]) {
    assert(!text.includes(fragment));
    assert(!text.includes('overflow stdout marker'));
  }
  assert.equal(e.lease!.cleanup, 'released');
});

test('an unreadable simulator screenshot is removed, excluded and cannot establish a pass', { skip: process.getuid?.() === 0 }, async () => {
  const s = appRepo(), m = fakeMachine();
  const credential = 'private-launch-fixture';
  const ctx = context(s, m, { env: { PATH: m.PATH, HOME: s.home, SCREENSHOT_UNREADABLE: credential } });
  const run = await runAppleSimulator(options({ requiredEnv: ['SCREENSHOT_UNREADABLE'] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  const launch = join(ctx.evidenceDir, 'launch.png');
  assert.equal(e.status.overall, 'unknown');
  assert.match(e.summary, /could not be made safe and was excluded/);
  assert(!existsSync(launch));
  assert(!JSON.stringify(e).includes(launch));
  assert(!run.result.artifacts.includes(launch));
  assert.equal(e.lease!.cleanup, 'released');
  assertForeignUntouched(m);
});

/** No name under the evidence folder and no byte of any file there holds the credential. */
const assertNoCredential = (dir: string, credential: string) => {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    assert(!path.slice(dir.length).includes(credential), path);
    if (entry.isFile()) assert(!readFileSync(path).includes(credential), path);
  }
};

test('simulator output anywhere in the evidence folder and beyond the recording limits is scrubbed', async () => {
  const s = appRepo(), m = fakeMachine(), credential = 'sim-fixture-credential';
  const ctx = context(s, m, { env: { PATH: m.PATH, HOME: s.home, API_TOKEN: credential } });
  const script = `const fs=require('node:fs'),path=require('node:path'),d=process.env.YARDMASTER_ARTIFACT_DIR,t=process.env.API_TOKEN,root=path.resolve(d,'../..');
    for(let i=0;i<100;i++)fs.writeFileSync(path.join(d,t+'-'+i+'.txt'),t+i);
    const deep=path.join(d,...Array(9).fill(t));fs.mkdirSync(deep,{recursive:true});fs.writeFileSync(path.join(deep,'deep.txt'),t);
    fs.writeFileSync(path.join(root,t+'.txt'),t);fs.writeFileSync(path.join(root,'final.png'),'by the test');
    fs.mkdirSync(path.join(root,'device-evidence.json'));fs.writeFileSync(path.join(root,'device-evidence.json','tool.log'),t);`;
  const run = await runAppleSimulator(options({ requiredEnv: ['API_TOKEN'], tests: [{ name: credential, runner: 'command', command: [process.execPath, '-e', script] }] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'passed', run.result.summary);
  assertNoCredential(ctx.evidenceDir, credential);
  assert.equal(JSON.parse(readFileSync(run.result.artifacts[0]!, 'utf8')).commit, s.sha, 'the record is where it belongs');
  assert.equal(readFileSync(join(ctx.evidenceDir, 'redacted.txt'), 'utf8'), '[redacted]');
  assert.equal(readFileSync(join(ctx.evidenceDir, 'final.png'), 'utf8'), 'by the test', 'a screenshot replaces nothing');
  assert.equal(e.files.filter(f => f.path.includes('/tests/')).length, 80);
  assert.equal(readdirSync(join(ctx.evidenceDir, 'tests/test_1')).length, 101, 'the rest was scrubbed and kept');
  for (const f of e.files) assert.equal(artifactSha256(f.path), f.sha256, f.path);
});

test('a simulator run that throws while building still ends in a result, with its evidence made safe', { skip: process.getuid?.() === 0 }, async () => {
  const s = appRepo(), m = fakeMachine(), credential = 'sim-fixture-credential';
  const ctx = context(s, m, { env: { PATH: m.PATH, HOME: s.home, API_TOKEN: credential } });
  const command = [process.execPath, '-e', `${BUILD}fs.chmodSync('build/Smoke.app/Smoke',0);fs.writeFileSync(${JSON.stringify(join(ctx.evidenceDir, 'tool.txt'))},process.env.API_TOKEN);`];
  const run = await runAppleSimulator(options({ requiredEnv: ['API_TOKEN'], build: { command, app: 'build/Smoke.app' } }), ctx);
  assert.equal(run.result.status, 'unknown');
  assert.match(run.result.summary, /Device run failed: .*EACCES/);
  assert.equal(readFileSync(join(ctx.evidenceDir, 'tool.txt'), 'utf8'), '[redacted]');
  assertNoCredential(ctx.evidenceDir, credential);
  assert.equal(leasesNow().length, 0);
});

test('a simulator run never follows a link a test put in place of the evidence folder', async () => {
  const s = appRepo(), m = fakeMachine(), credential = 'sim-fixture-credential', outside = join(s.home, 'outside');
  mkdirSync(outside); writeFileSync(join(outside, `${credential}.log`), credential);
  const ctx = context(s, m, { env: { PATH: m.PATH, HOME: s.home, API_TOKEN: credential } });
  const script = `const fs=require('node:fs'),root=require('node:path').resolve(process.env.YARDMASTER_ARTIFACT_DIR,'../..');fs.renameSync(root,root+'-moved');fs.symlinkSync(${JSON.stringify(outside)},root);`;
  const run = await runAppleSimulator(options({ requiredEnv: ['API_TOKEN'], tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', script] }] }), ctx);
  assert.equal(run.result.status, 'unknown', run.result.summary);
  assert.match(run.result.summary, /evidence folder was moved or replaced during the run/);
  assert.deepEqual(readdirSync(outside), [`${credential}.log`]);
  assert.equal(readFileSync(join(outside, `${credential}.log`), 'utf8'), credential);
  assert.equal(leasesNow().length, 0);
});

test('simulator evidence is stored as it was saved, even when a credential equals one of our own words', async () => {
  const s = appRepo(), m = fakeMachine();
  const services = ServicesConfigSchema.parse({ providers: { 'apple-simulator': { options: { bundleId: 'dev.yardmaster.smoke', requiredEnv: ['LAUNCH_TOKEN'],
    build: { command: [process.execPath, '-e', BUILD], app: 'build/Smoke.app' } } } }, routes: { 'device.test': { prefer: ['apple-simulator'] } } });
  const run = await runService('device.test', {}, services, builtinProviders(), { cwd: s.repo, env: { PATH: m.PATH, HOME: s.home, LAUNCH_TOKEN: 'launch' } });
  assert.equal(run.result.status, 'passed', run.result.summary);
  const e = DeviceEvidenceSchema.parse((run.result as { data: { evidence: unknown } }).data.evidence);
  assert(e.files.some(f => f.path === join(dirname(run.receiptPath), 'launch.png')));
  assert.deepEqual(e, JSON.parse(readFileSync(join(dirname(run.receiptPath), 'device-evidence.json'), 'utf8')));
});

for (const screenshotFailures of [1, 4]) test(`simulator evidence handles ${screenshotFailures} screenshot failures`, async () => {
  const s = appRepo(), m = fakeMachine(screenshotFailures);
  // Long enough that a cut at 300 characters would land inside it; no fragment may survive.
  const credential = 'fixture-credential-'.repeat(25);
  const ctx = context(s, m, { env: { PATH: m.PATH, HOME: s.home, SCREENSHOT_TOKEN: credential } });
  const run = await runAppleSimulator(options({ requiredEnv: ['SCREENSHOT_TOKEN'] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  const launch = e.checks.find(c => c.name === 'launch')!;
  const missing = screenshotFailures === 4;
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.equal(launch.status, 'passed');
  if (missing) {
    assert.match(launch.detail, /launch\.png missing after 2 attempts .*exit 7.*display busy/);
    assert.match(e.summary, /final\.png missing after 2 attempts .*exit 7.*display busy/);
    // The summary is what `ym devices evidence` and the dashboard show, so it names both.
    assert.match(e.summary, /launch\.png missing after 2 attempts/);
    for (const detail of [launch.detail, e.summary]) {
      assert(!detail.includes(e.device!.udid));
      assert(!detail.includes('fixture-cr'), detail);
    }
  }
  for (const name of ['launch.png', 'final.png']) {
    assert.equal(e.files.some(f => f.kind === 'screenshot' && f.path.endsWith(name)), !missing, name);
    assert.equal(existsSync(join(ctx.evidenceDir, name)), !missing, name);
    assert.equal(m.log().filter(e => e.args[1] === 'io' && e.args[4]?.endsWith(name)).length, missing || name === 'launch.png' ? 2 : 1);
  }
});

test('tools that are missing or broken are unavailable, never a pass', async () => {
  const s = appRepo(), m = fakeMachine();
  const brokenBin = tempDir('ym-broken-maestro-');
  writeFileSync(join(brokenBin, 'maestro'), '#!/bin/sh\necho "Unable to locate a Java Runtime" >&2\nexit 1\n', { mode: 0o755 });
  const run = await runAppleSimulator(options({ tests: [
    { name: 'broken-maestro', runner: 'maestro', flow: 'flows/smoke.yaml' },
    { name: 'no-agent-device', runner: 'agent-device', command: ['agent-device-not-installed', 'snapshot'] },
  ] }), context(s, m, { env: { PATH: `${brokenBin}:${m.PATH}`, HOME: s.home } }));
  const e = run.result.data.evidence;
  assert.deepEqual(e.checks.filter(c => c.runner !== 'simctl' && c.name !== 'build').map(c => c.status), ['unavailable', 'unavailable']);
  assert.match(e.checks.find(c => c.name === 'broken-maestro')!.detail, /--version failed/);
  assert.equal(e.status.simulator, 'unknown'); assert.equal(run.result.status, 'unknown');
  assert.equal(leasesNow().length, 0); assertForeignUntouched(m);
});

test('maestro runs against the leased simulator with its UDID and a JUnit report', async () => {
  const s = appRepo(), m = fakeMachine();
  const maestroBin = tempDir('ym-maestro-'), argsFile = join(maestroBin, 'args.json');
  writeFileSync(join(maestroBin, 'maestro'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.0.0; exit 0; fi\n"${process.execPath}" -e 'const a=process.argv.slice(1);require("node:fs").writeFileSync(${JSON.stringify(argsFile)},JSON.stringify(a));require("node:fs").writeFileSync(a[a.indexOf("--output")+1],"<testsuites/>")' -- "$@"\n`, { mode: 0o755 });
  const run = await runAppleSimulator(options({ tests: [{ name: 'flow', runner: 'maestro', flow: 'maestro/smoke.yaml' }] }), context(s, m, { env: { PATH: `${maestroBin}:${m.PATH}`, HOME: s.home } }));
  assert.equal(run.result.status, 'passed', run.result.summary);
  const args = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
  assert.deepEqual(args.slice(0, 4), ['--device', run.result.data.evidence.device!.udid, 'test', '--format']);
  assert.equal(args.at(-1), 'maestro/smoke.yaml');
  assert(run.result.data.evidence.files.some(f => f.kind === 'report' && f.path.endsWith('report.xml')));
});

test('a failing build or smoke test is a failure; a failed boot is unknown and still cleans up', async () => {
  const s = appRepo();
  let m = fakeMachine();
  const broken = await runAppleSimulator(options({ build: { command: [process.execPath, '-e', 'process.exit(3)'], app: 'build/Smoke.app' } }), context(s, m));
  assert.equal(broken.result.status, 'failed'); assert.equal(broken.result.data.evidence.status.simulator, 'not-run');
  assert.equal(created(m).length, 0, 'no simulator for an artifact that did not build');
  const failing = await runAppleSimulator(options({ tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', 'process.exit(1)'] }] }), context(s, m));
  assert.equal(failing.result.status, 'failed'); assert.equal(failing.result.data.evidence.status.simulator, 'failed');
  m = fakeMachine(); m.fail('bootstatus');
  const boot = await runAppleSimulator(options(), context(s, m));
  assert.equal(boot.result.status, 'unknown'); assert.equal(boot.result.data.evidence.checks.find(c => c.name === 'boot')!.status, 'unknown');
  assert.deepEqual(m.state().devices.map(d => d.udid), [FOREIGN.udid], 'the created simulator is deleted after a failed boot');
  assert.equal(leasesNow().length, 0); assertForeignUntouched(m);
});

test('build reuse needs an exact fingerprint match and a verified stored artifact; unknown fingerprints build', async () => {
  const s = appRepo(), m = fakeMachine(), count = join(s.home, 'builds');
  const env = { PATH: m.PATH, HOME: s.home, BUILD_COUNT: count };
  const fp = (out: string) => options({ build: { command: [process.execPath, '-e', BUILD], app: 'build/Smoke.app', reuse: 'fingerprint', fingerprint: [process.execPath, '-e', `console.log(${JSON.stringify(out)})`] } });
  const first = await runAppleSimulator(fp('{"hash":"native-aaaa1111"}'), context(s, m, { env }));
  const second = await runAppleSimulator(fp('{"hash":"native-aaaa1111"}'), context(s, m, { env }));
  assert.equal(first.result.data.evidence.artifact!.source, 'built');
  assert.equal(second.result.data.evidence.artifact!.source, 'reused');
  assert.equal(second.result.data.evidence.artifact!.builtFromCommit, s.sha);
  assert.equal(second.result.data.evidence.artifact!.sha256, first.result.data.evidence.artifact!.sha256);
  assert.equal(second.result.status, 'passed');
  assert.equal(readFileSync(count, 'utf8'), 'b', 'the second run did not build');
  await runAppleSimulator(fp('{"hash":"native-bbbb2222"}'), context(s, m, { env }));
  await runAppleSimulator(fp('not a fingerprint\nsecond line'), context(s, m, { env }));
  assert.equal(readFileSync(count, 'utf8'), 'bbb', 'a changed or unreadable fingerprint builds normally');
});

test('apple-simulator is opt-in and eligible only with xcrun present and valid options', () => {
  const s = appRepo(), m = fakeMachine(), plugins = builtinProviders();
  const opts = { bundleId: 'dev.yardmaster.smoke', build: { app: 'build/Smoke.app' } };
  const cfg = (o: unknown) => ServicesConfigSchema.parse({ providers: { 'apple-simulator': { options: o } }, routes: { 'device.test': { prefer: ['apple-simulator'] } } });
  assert.equal(planService('device.test', cfg(opts), plugins, s.repo, { PATH: m.PATH }).selected, 'apple-simulator');
  assert.match(planService('device.test', cfg(opts), plugins, s.repo, { PATH: '/nonexistent' }).candidates[0]!.reasons.join(' '), /xcrun is missing/);
  assert.match(planService('device.test', cfg({ build: { app: 'x' } }), plugins, s.repo, { PATH: m.PATH }).candidates[0]!.reasons.join(' '), /options are invalid: bundleId/);
  assert.equal(planService('device.test', ServicesConfigSchema.parse({ providers: { 'apple-simulator': { options: opts } } }), plugins, s.repo, { PATH: m.PATH }).selected, null, 'enabling alone does not route device.test');
});

test('built-in phase names are reserved, so a user test can never hide among them', () => {
  for (const name of ['build', 'boot', 'install', 'launch']) {
    assert.throws(() => options({ tests: [{ name, runner: 'command', command: ['true'] }] }), /reserved check names/);
  }
});

test('the run installs and hashes its own copy of the build, not output a later build overwrote', async () => {
  const s = appRepo(), m = fakeMachine();
  const blocker = await acquireLease({ pool: 'simulator', capacity: 1, holder: 'blocker', ttlMs: 60_000, waitMs: 0, cleanup: async () => ({ ok: true, detail: '' }) });
  assert(blocker.lease);
  // The test reads the app through both inputs it is given; both must be the copy that was hashed and installed.
  const READ = `const fs=require('node:fs');const d=process.env.YARDMASTER_ARTIFACT_DIR;fs.writeFileSync(d+'/env.txt',fs.readFileSync(process.env.YARDMASTER_APP_PATH+'/Smoke','utf8'));fs.writeFileSync(d+'/arg.txt',fs.readFileSync(process.argv[1]+'/Smoke','utf8'));`;
  const ctx = context(s, m);
  const running = runAppleSimulator(options({ tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', READ, '{app}'] }] }), ctx);
  // Once it queues for the simulator its build is done; another build now rewrites the shared output.
  await until(() => leasesNow(), leases => leases.some(l => l.state === 'waiting'), 20_000, 'the run to queue for a simulator');
  const app = join(s.repo, 'build/Smoke.app');
  const original = artifactSha256(app);
  writeFileSync(join(app, 'Smoke'), 'binary from someone else');
  blocker.lease.release();
  const run = await running;
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.equal(run.result.data.evidence.artifact!.sha256, original);
  const installed = m.log().find(e => e.args[1] === 'install')!.args[3]!;
  assert.notEqual(installed, app, 'installed from the run-owned snapshot');
  for (const input of ['env.txt', 'arg.txt']) assert.equal(readFileSync(join(ctx.evidenceDir, 'tests', 'smoke', input), 'utf8'), `binary for ${s.sha}\n`, `tests read the installed copy via ${input}`);
  assert(!existsSync(installed), 'the snapshot is removed after the run');
});

test('the default runtime is the newest by version parts, not by string length', () => {
  const runtime = (version: string) => ({ identifier: `rt-${version}`, name: `iOS ${version}`, version, isAvailable: true, platform: 'iOS', supportedDeviceTypes: [{ identifier: 'phone', name: 'iPhone 17', productFamily: 'iPhone' }] });
  const target = chooseTarget({ devicetypes: [], runtimes: [runtime('18.5.1'), runtime('18.6'), runtime('9.3')], devices: {} }, {});
  assert(!('error' in target)); assert.equal(target.runtime.version, '18.6');
  assert.equal(compareVersions('18.6', '18.5.1') > 0, true); assert.equal(compareVersions('26.0', '26'), 0);
});
