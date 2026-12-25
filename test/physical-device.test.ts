import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sandbox, sh, tempDir, until } from './helpers.ts';
import { resolveConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { AppleDeviceOptionsSchema, runAppleDevice } from '../src/apple-device-provider.ts';
import type { DeviceRunContext } from '../src/device-provider.ts';
import { artifactSha256, deviceEvidence, DeviceEvidenceSchema, EvidenceFolder, evidenceLine, evidenceProblem, recordDeviceEvidence } from '../src/device-evidence.ts';
import { chooseDevice, deviceKey, type PhysicalDevice } from '../src/devicectl.ts';
import { acquireLease, describeOwned, listLeases } from '../src/leases.ts';
import type { MemorySample } from '../src/machine-pressure.ts';
import { builtinProviders } from '../src/provider-builtins.ts';
import { planService, runService } from '../src/providers.ts';
import { ServicesConfigSchema } from '../src/provider-contract.ts';

const PHONE = { identifier: 'ECED681C-0000-4000-8000-0000000000AA', udid: '00008150-0001632136400AA1', name: "Owner's iPhone", model: 'iPhone 17', productType: 'iPhone18,3',
  os: '27.0', build: '24A435', serial: 'G037TESTSER1', ecid: 390469271994001, pairing: 'paired', developerMode: true, locked: false };
/** An app someone else installed. A run may launch and stop it, never install over it (unless configured to) or remove it. */
const FOREIGN = { bundleIdentifier: 'com.owner.app', name: 'Owner App', version: '1.0.0', bundleVersion: '20', url: 'file:///private/var/containers/Bundle/Application/OWN/Owner.app/' };
const normal = async (): Promise<MemorySample> => ({ availableMb: 8000, pressure: 'normal', sampledAt: Date.now() });

function fakePhone(over: { devices?: unknown[]; apps?: Record<string, unknown[]>; config?: Record<string, unknown> } = {}) {
  const bin = tempDir('ym-fake-devicectl-');
  copyFileSync(join(import.meta.dirname, 'fixtures/fake-devicectl.mjs'), join(bin, 'fake-devicectl.mjs'));
  writeFileSync(join(bin, 'xcrun'), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'fake-devicectl.mjs')}" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'plutil'), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'fake-devicectl.mjs')}" plutil "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'phone-state.json'), JSON.stringify({ devices: over.devices ?? [PHONE], apps: over.apps ?? { [PHONE.udid]: [FOREIGN] }, running: [], crashes: {},
    config: { bundleId: 'dev.yardmaster.smoke', ...over.config } }));
  return { bin, PATH: `${bin}:${process.env.PATH}`,
    state: () => JSON.parse(readFileSync(join(bin, 'phone-state.json'), 'utf8')) as { apps: Record<string, { bundleIdentifier: string; installedFrom?: string }[]>; running: { pid: number }[]; crashes: Record<string, string[]>; config: Record<string, unknown> },
    log: () => existsSync(join(bin, 'phone-log.jsonl')) ? readFileSync(join(bin, 'phone-log.jsonl'), 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { args: string[] }).args) : [],
    set(config: Record<string, unknown>) { const s = this.state(); Object.assign(s.config, config); writeFileSync(join(bin, 'phone-state.json'), JSON.stringify(s)); } };
}
type Phone = ReturnType<typeof fakePhone>;
const devicectlCalls = (p: Phone, sub: string) => p.log().filter(a => a[0] === 'devicectl' && a.slice(1, 4).join(' ').startsWith(sub));

const plist = (bundleId: string) => `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`;
const BUILD = `const fs=require('node:fs');fs.mkdirSync('build/Smoke.app',{recursive:true});fs.writeFileSync('build/Smoke.app/Info.plist',${JSON.stringify(plist('dev.yardmaster.smoke'))});fs.writeFileSync('build/Smoke.app/Smoke','device build of '+require('node:child_process').execSync('git rev-parse HEAD'));`;
/** Passes only when given the real device UDID, the physical kind and the bundle ID; echoes the UDID so redaction is tested. */
const SMOKE = `const e=process.env;if(e.YARDMASTER_DEVICE_KIND!=='physical'||e.YARDMASTER_DEVICE_UDID!==${JSON.stringify(PHONE.udid)}||!e.YARDMASTER_BUNDLE_ID)process.exit(9);console.log('smoke on '+e.YARDMASTER_DEVICE_UDID+' serial ${PHONE.serial}');console.log(${JSON.stringify('device name ' + PHONE.name)});require('node:fs').writeFileSync(e.YARDMASTER_ARTIFACT_DIR+'/result.txt','ok '+e.YARDMASTER_DEVICE_UDID);`;
const hang = (marker: string) => `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},'held');const p=process.ppid;setInterval(()=>{if(process.ppid!==p)process.exit(0)},100);setTimeout(()=>process.exit(0),60000);`;

function appRepo() {
  const s = sandbox({ devices: { holdAtPressure: 'off', minFreeMemMb: 0, waitMinutes: 1 } });
  writeFileSync(join(s.repo, '.gitignore'), 'build/\n');
  sh(s.repo, 'git', ['add', '-A']); sh(s.repo, 'git', ['commit', '-q', '-m', 'ignore build output']);
  return { ...s, sha: sh(s.repo, 'git', ['rev-parse', 'HEAD']) };
}
const options = (over: Record<string, unknown> = {}) => AppleDeviceOptionsSchema.parse({ bundleId: FOREIGN.bundleIdentifier, settleSeconds: 0,
  tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', SMOKE] }], ...over });
const built = (over: Record<string, unknown> = {}) => options({ bundleId: 'dev.yardmaster.smoke', build: { command: [process.execPath, '-e', BUILD], app: 'build/Smoke.app' }, ...over });
function context(s: { repo: string; home: string; sha: string }, p: Phone, over: Partial<DeviceRunContext> = {}): DeviceRunContext {
  const evidenceDir = join(s.home, 'evidence-' + randomUUID()); mkdirSync(evidenceDir, { recursive: true });
  return { cwd: s.repo, env: { PATH: p.PATH, HOME: s.home }, evidenceDir, input: {}, requestId: randomUUID(),
    context: { sha: s.sha, projectId: 'p-one' }, devices: resolveConfig([{ devices: { minFreeMemMb: 0, waitMinutes: 1 } }]).devices, sampleMemory: normal, pollMs: 100, ...over };
}
const leasesNow = () => { const db = openDb(); try { return listLeases(db); } finally { db.close(); } };
const HARDWARE_IDS = [PHONE.udid, PHONE.identifier, PHONE.serial, String(PHONE.ecid), PHONE.name];
/** A declared credential (`requiredEnv: ["API_TOKEN"]`) that smoke commands write into their output. */
const TOKEN = 'tok-9f3a7c1e5b2d';
const withToken = (s: { home: string }, p: Phone) => ({ env: { PATH: p.PATH, HOME: s.home, API_TOKEN: TOKEN } });
/**
 * The guarantee itself: no path under the evidence folder, no link target and no byte of any file there (the evidence
 * record included) holds a hardware identifier or a declared credential.
 */
function assertNothingUnsafe(dir: string, values: string[] = HARDWARE_IDS) {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name), at = path.slice(dir.length);
    const body = entry.isFile() ? readFileSync(path) : entry.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : Buffer.alloc(0);
    for (const value of values) {
      assert(!at.includes(value), `${at} must not hold ${value}`);
      assert(!body.includes(value), `${at} must not contain ${value}`);
    }
  }
}
const assertNoHardwareIds = (dir: string) => assertNothingUnsafe(dir);
const smoke = (script: string, name = 'smoke') => ({ name, runner: 'command', command: [process.execPath, '-e', `const fs=require('node:fs'),path=require('node:path'),e=process.env,d=e.YARDMASTER_ARTIFACT_DIR,u=e.YARDMASTER_DEVICE_UDID;${script}`] });
/** Every recorded file is where the evidence says, and its hash describes the bytes there now. */
const assertRecordedHonestly = (e: { files: { path: string; sha256: string }[] }) => {
  for (const file of e.files) assert.equal(artifactSha256(file.path), file.sha256, `${file.path} hash`);
};

test('an installed app is launched, smoke-tested, screenshotted and stopped on the paired phone; nothing is installed or removed', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, { context: { sha: s.sha, projectId: 'p-one', codeChecks: 'passed' } });
  const run = await runAppleDevice(options(), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.deepEqual(e.status, { code: 'passed', simulator: 'not-run', physical: 'passed', overall: 'passed' });
  assert.equal(e.requirement, 'physical'); assert.equal(e.commit, s.sha); assert.equal(e.environment.xcode, 'Xcode 99.0 Build version 99A1');
  assert.deepEqual(e.device, { kind: 'physical', name: 'iPhone 17', model: 'iPhone 17', modelIdentifier: 'iPhone18,3', runtime: 'iOS 27.0',
    runtimeIdentifier: 'iOS 27.0 (24A435)', udid: deviceKey(PHONE.udid), createdByYardmaster: false });
  assert.match(e.device!.udid, /^d-[a-f0-9]{20}$/);
  assert.equal(e.artifact, null);
  assert.deepEqual(e.deviceApp, { bundleId: FOREIGN.bundleIdentifier, name: 'Owner App', version: '1.0.0', build: '20', installedByRun: false });
  assert.deepEqual(e.checks.map(c => `${c.name}:${c.status}`), ['device:passed', 'launch:passed', 'smoke:passed', 'crash-reports:passed']);
  for (const name of ['launch.png', 'final.png', 'app-console.log', 'result.txt']) assert(e.files.some(f => f.path.endsWith(name) && existsSync(f.path)), `kept ${name}`);
  assert.match(readFileSync(e.files.find(f => f.path.endsWith('app-console.log'))!.path, 'utf8'), /App log: ready on \[redacted\]/);
  assert.match(e.summary, /tested the copy of com\.owner\.app already installed \(1\.0\.0 build 20\), not a build of this commit/);
  // Hardware identifiers never reach saved evidence; the smoke command got the real UDID to drive the device.
  assertNoHardwareIds(ctx.evidenceDir);
  assert.match(readFileSync(e.files.find(f => f.path.endsWith('result.txt'))!.path, 'utf8'), /^ok \[redacted\]$/);
  // Launched with --console, stopped by pid; nothing installed, uninstalled or left running.
  assert.equal(devicectlCalls(p, 'device install').length + devicectlCalls(p, 'device uninstall').length, 0);
  assert.equal(devicectlCalls(p, 'device process terminate').length, 1);
  assert.deepEqual(p.state().running, []);
  assert.deepEqual(p.state().apps[PHONE.udid]!.map(a => a.bundleIdentifier), [FOREIGN.bundleIdentifier]);
  assert.equal(e.lease!.pool, 'physical'); assert.equal(e.lease!.cleanup, 'released'); assert.equal(leasesNow().length, 0);
  assert.equal(run.execution.reaped, true);
  // Text surfaces say what was tested; acceptance refuses an installed copy for a commit.
  assert.match(evidenceLine(e), /^PASSED [a-f0-9]{12}: code passed, simulator not run, physical device passed \[iPhone 17, iOS 27\.0 \(physical\)\] installed app 1\.0\.0 \(20\), not built from this commit$/);
  assert.match(evidenceProblem(e, s.sha, 'physical')!, /tested the copy of com\.owner\.app already installed on the device \(1\.0\.0 build 20\), not a build of this commit/);
  // The record behind ym devices evidence, devices.status, yard_devices and the dashboard keeps the physical fields.
  const db = openDb();
  try {
    recordDeviceEvidence(db, e, run.result.artifacts[0]!);
    const [stored] = deviceEvidence(db, { projectId: 'p-one' });
    assert.deepEqual(stored!.evidence.device, e.device); assert.deepEqual(stored!.evidence.deviceApp, e.deviceApp);
    assert.equal(stored!.evidence.status.physical, 'passed');
  } finally { db.close(); }
});

test('a credential that overlaps the device ID leaves no piece of either in a screenshot reason', async () => {
  const s = appRepo(), p = fakePhone({ config: { screenshotFailures: 4 } });
  // The first eight characters of the UDID: redacting the credential first would break the UDID apart.
  const ctx = context(s, p, { env: { PATH: p.PATH, HOME: s.home, SCREENSHOT_TOKEN: PHONE.udid.slice(0, 8) } });
  const run = await runAppleDevice(options({ requiredEnv: ['SCREENSHOT_TOKEN'] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'passed', run.result.summary);
  for (const text of [e.checks.find(c => c.name === 'launch')!.detail, e.summary]) {
    assert.match(text, /missing after 2 attempts/);
    for (const piece of [PHONE.udid.slice(0, 8), PHONE.udid.slice(9)]) assert(!text.includes(piece), text);
  }
});

for (const screenshotFailures of [1, 4]) test(`physical device evidence handles ${screenshotFailures} screenshot failures`, async () => {
  const s = appRepo(), p = fakePhone({ config: { screenshotFailures } });
  // Long enough that a cut at 300 characters would land inside it; no fragment may survive.
  const credential = 'fixture-credential-'.repeat(25);
  const ctx = context(s, p, { env: { PATH: p.PATH, HOME: s.home, SCREENSHOT_TOKEN: credential } });
  const run = await runAppleDevice(options({ requiredEnv: ['SCREENSHOT_TOKEN'] }), ctx);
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
      assert(!detail.includes(PHONE.udid));
      assert(!detail.includes('fixture-cr'), detail);
    }
    assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, credential]);
  }
  for (const name of ['launch.png', 'final.png']) {
    assert.equal(e.files.some(f => f.kind === 'screenshot' && f.path.endsWith(name)), !missing, name);
    assert.equal(existsSync(join(ctx.evidenceDir, name)), !missing, name);
    assert.equal(devicectlCalls(p, 'device capture screenshot').filter(args => args[args.indexOf('--destination') + 1]?.endsWith(name)).length,
      missing || name === 'launch.png' ? 2 : 1);
  }
});

test('a configured build is installed, tested, accepted for its commit and removed only because this run installed it', async () => {
  const s = appRepo(), p = fakePhone();
  const run = await runAppleDevice(built({ install: { uninstallAfter: true } }), context(s, p));
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.deepEqual(e.checks.map(c => `${c.name}:${c.status}`), ['build:passed', 'device:passed', 'install:passed', 'launch:passed', 'smoke:passed', 'crash-reports:passed', 'uninstall:passed']);
  assert.equal(e.artifact!.sha256, artifactSha256(join(s.repo, 'build/Smoke.app'))); assert.equal(e.artifact!.builtFromCommit, s.sha);
  assert.equal(e.deviceApp!.installedByRun, true);
  assert.equal(evidenceProblem(e, s.sha, 'physical'), null);
  // The installed copy was this run's snapshot, not the build output; the foreign app is untouched.
  const install = devicectlCalls(p, 'device install app')[0]!;
  assert.equal(install[5], PHONE.udid);
  assert.match(install[6]!, /Smoke\.app$/); assert.notEqual(install[6], join(s.repo, 'build/Smoke.app'));
  assert.deepEqual(devicectlCalls(p, 'device uninstall app').map(a => a[6]), ['dev.yardmaster.smoke']);
  assert.deepEqual(p.state().apps[PHONE.udid]!.map(a => a.bundleIdentifier), [FOREIGN.bundleIdentifier]);
  assert.equal(leasesNow().length, 0);
});

test('a build never replaces a copy the run did not install unless configured, and a replaced copy is never removed', async () => {
  const s = appRepo();
  const theirs = { ...FOREIGN, bundleIdentifier: 'dev.yardmaster.smoke' };
  const p = fakePhone({ apps: { [PHONE.udid]: [theirs] } });
  const refused = await runAppleDevice(built({ install: { uninstallAfter: true } }), context(s, p));
  const e = refused.result.data.evidence;
  assert.equal(refused.result.status, 'unknown'); assert.equal(e.status.physical, 'untested');
  assert.match(e.checks.find(c => c.name === 'install')!.detail, /already installed .* this run did not install it/);
  assert.equal(devicectlCalls(p, 'device install').length + devicectlCalls(p, 'device uninstall').length + devicectlCalls(p, 'device process launch').length, 0);
  assert.equal(leasesNow().length, 0);
  const replaced = await runAppleDevice(built({ install: { replaceExisting: true, uninstallAfter: true } }), context(s, p));
  assert.equal(replaced.result.status, 'passed', replaced.result.summary);
  assert.equal(replaced.result.data.evidence.deviceApp!.installedByRun, false);
  assert.equal(devicectlCalls(p, 'device install').length, 1);
  assert.equal(devicectlCalls(p, 'device uninstall').length, 0, 'a copy that existed before the run is never removed');
  assert(!replaced.result.data.evidence.checks.some(c => c.name === 'uninstall'));
});

test('artifact identity is validated before any install, including a different already-installed bundle', async () => {
  const s = appRepo(), p = fakePhone();
  for (const info of [plist(FOREIGN.bundleIdentifier), '<plist><dict></dict></plist>']) {
    mkdirSync(join(s.repo, 'build/Wrong.app'), { recursive: true });
    writeFileSync(join(s.repo, 'build/Wrong.app/Info.plist'), info);
    const run = await runAppleDevice(options({ bundleId: 'dev.yardmaster.smoke', build: { app: 'build/Wrong.app' } }), context(s, p));
    assert.equal(run.result.status, 'unknown');
    assert.match(run.result.summary, /bundle ID .* does not match|Cannot read a valid CFBundleIdentifier/);
    assert.equal(devicectlCalls(p, 'device install').length, 0);
    assert.deepEqual(p.state().apps[PHONE.udid], [FOREIGN]);
    assert.equal(leasesNow().length, 0);
  }
});

test('an unrelated prebuilt app can smoke-test but cannot accept the current commit', async () => {
  const s = appRepo(), p = fakePhone();
  sh(s.repo, process.execPath, ['-e', BUILD]);
  const run = await runAppleDevice(built({ build: { app: 'build/Smoke.app' }, install: { uninstallAfter: true } }), context(s, p));
  const e = run.result.data.evidence;
  assert.equal(e.status.physical, 'passed', run.result.summary);
  assert.equal(e.artifact!.builtFromCommit, null);
  assert.match(evidenceProblem(e, s.sha, 'physical')!, /not built from this commit/);
  const wrongCommit = { ...e, artifact: { ...e.artifact!, builtFromCommit: 'a'.repeat(40) } };
  assert.match(evidenceProblem(wrongCommit, s.sha, 'physical')!, /not built from this commit/);
});

test('an IPA with a different Payload bundle ID is refused before installation', async () => {
  const s = appRepo(), p = fakePhone();
  const dir = join(s.repo, 'build');
  mkdirSync(join(dir, 'Payload/Other.app'), { recursive: true });
  writeFileSync(join(dir, 'Payload/Other.app/Info.plist'), plist(FOREIGN.bundleIdentifier));
  sh(dir, 'zip', ['-q', '-r', 'Other.ipa', 'Payload']);
  const run = await runAppleDevice(options({ bundleId: 'dev.yardmaster.smoke', build: { app: 'build/Other.ipa' } }), context(s, p));
  assert.equal(run.result.status, 'unknown');
  assert.match(run.result.summary, /Artifact bundle ID com.owner.app does not match/);
  assert.equal(devicectlCalls(p, 'device install').length, 0);
  assert.deepEqual(p.state().apps[PHONE.udid], [FOREIGN]);
});

test('a build is not started when device identifiers cannot be discovered safely', async () => {
  const s = appRepo(), p = fakePhone({ devices: [] });
  const run = await runAppleDevice(built(), context(s, p));
  assert.equal(run.result.status, 'unknown');
  assert.match(run.result.summary, /a paired iPhone or iPad is not known/);
  assert(!existsSync(join(s.repo, 'build/Smoke.app')));
  assert.equal(run.result.data.evidence.files.length, 0);
});

test('evidence-write failures still stop the app, join its console and release the lease', async () => {
  const s = appRepo(), p = fakePhone();
  const sabotage = `require('node:fs').mkdirSync(require('node:path').resolve(process.env.YARDMASTER_ARTIFACT_DIR,'../../test-smoke.log'));`;
  const run = await runAppleDevice(options({ tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', sabotage] }] }), context(s, p));
  assert.equal(run.result.status, 'unknown');
  assert.match(run.result.summary, /Device run failed.*EISDIR/);
  assert.deepEqual(p.state().running, []);
  const launches = readFileSync(join(p.bin, 'phone-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(call => call.args.includes('--console'));
  assert.equal(launches.length, 1);
  assert.throws(() => process.kill(launches[0].pid, 0), { code: 'ESRCH' });
  assert.equal(run.execution.reaped, true);
  assert.equal(leasesNow().length, 0);
});

test('an app that exits without a crash report before intentional shutdown fails', async () => {
  const s = appRepo(), p = fakePhone({ config: { exitAfterMs: 800 } });
  const run = await runAppleDevice(options({ settleSeconds: 2, tests: [] }), context(s, p));
  assert.equal(run.result.status, 'failed', run.result.summary);
  assert.match(run.result.data.evidence.checks.find(c => c.name === 'app-running')!.detail, /exited before intentional shutdown/);
  assert.equal(run.result.data.evidence.checks.find(c => c.name === 'crash-reports')!.status, 'passed');
  assert.deepEqual(p.state().running, []);
  assert.equal(leasesNow().length, 0);
});

test('build transcripts are redacted and hashed even when the build fails before device checks', async () => {
  const s = appRepo(), p = fakePhone();
  const ids = [PHONE.udid, PHONE.identifier, PHONE.serial, String(PHONE.ecid), PHONE.name].join(' ');
  for (const fail of [false, true]) {
    const ctx = context(s, p);
    const command = [process.execPath, '-e', `${BUILD}console.log(${JSON.stringify(ids)});process.exit(${fail ? 1 : 0});`];
    const run = await runAppleDevice(built({ build: { command, app: 'build/Smoke.app' }, install: { uninstallAfter: true } }), ctx);
    assert.equal(run.result.status, fail ? 'failed' : 'passed', run.result.summary);
    assertNoHardwareIds(ctx.evidenceDir);
    const log = run.result.data.evidence.files.find(f => f.path.endsWith('build.log'))!;
    assert.equal(log.sha256, artifactSha256(log.path));
  }
});

for (const [label, setup, reason] of [
  ['no device is connected', { devices: [] }, /a paired iPhone or iPad is not known to this Mac/],
  ['the device is locked', { devices: [{ ...PHONE, locked: true }] }, /is locked/],
  ['the device is unplugged or out of reach', { devices: [{ ...PHONE, unreachable: true }] }, /paired but not reachable now/],
  ['the device does not answer', { config: { fail: 'device info lockState' } }, /did not answer \(devicectl failed \(exit 1\): forced failure/],
  ['the device is not trusted', { devices: [{ ...PHONE, pairing: 'unpaired' }] }, /a paired iPhone or iPad is not known/],
  ['Developer Mode is off', { devices: [{ ...PHONE, developerMode: false }] }, /Developer Mode/],
  ['two devices and none chosen', { devices: [PHONE, { ...PHONE, identifier: 'X2', udid: '00008150-0001632136400BB2', name: 'Second' }] }, /2 devices match and none is configured/],
  ['devicectl is missing', { config: { noDevicectl: true } }, /xcrun devicectl is not available/],
  ['the app is not installed', { apps: {} }, /com\.owner\.app is not installed on iPhone 17/],
] as const) test(`unavailable, never a pass, when ${label}`, async () => {
  const s = appRepo(), p = fakePhone(setup as Parameters<typeof fakePhone>[0]);
  const run = await runAppleDevice(options(), context(s, p));
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'unknown'); assert.equal(e.status.overall, 'unknown'); assert.equal(e.status.physical, 'untested');
  assert.match(e.summary, reason, 'the summary gives the reason');
  assert(e.checks.every(c => c.status === 'unavailable' || c.status === 'passed'));
  assert.equal(devicectlCalls(p, 'device process launch').length, 0);
  assert.equal(leasesNow().length, 0);
  assert.match(evidenceProblem(DeviceEvidenceSchema.parse(e), s.sha, 'physical')!, /.+/);
});

test('files and folders a test names after the device are renamed, so no evidence path holds a hardware identifier', async () => {
  const s = appRepo(), p = fakePhone();
  // Real tools do this: result folders and reports named by device ID or serial.
  const named = `const fs=require('node:fs'),path=require('node:path'),e=process.env,u=e.YARDMASTER_DEVICE_UDID;const d=path.join(e.YARDMASTER_ARTIFACT_DIR,'device-'+u);fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,u+'.xml'),'<report device="'+u+'"/>');fs.writeFileSync(path.join(d,'redacted.xml'),'<report name="taken"/>');fs.writeFileSync(path.join(e.YARDMASTER_ARTIFACT_DIR,'${PHONE.serial}.png'),Buffer.from([0x89,0x50,0x4e,0x47,0,1,2,3]));`;
  const ctx = context(s, p);
  const run = await runAppleDevice(options({ tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', named] }] }), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  const ids = [PHONE.udid, PHONE.identifier, PHONE.serial, String(PHONE.ecid), PHONE.name];
  const onDisk = readdirSync(ctx.evidenceDir, { recursive: true, withFileTypes: true }).map(entry => join(entry.parentPath, entry.name));
  for (const path of [...onDisk, ...e.files.map(f => f.path), ...e.omitted.map(o => o.path), ...run.result.artifacts]) {
    for (const id of ids) assert(!path.includes(id), `${path} must not contain ${id}`);
  }
  assertNoHardwareIds(ctx.evidenceDir);
  // All three files are still there under neutral names, recorded where they now are, and none replaced another.
  const reports = e.files.filter(f => f.kind === 'report').map(f => f.path);
  assert.equal(reports.length, 2, reports.join(', '));
  assert.deepEqual(reports.map(file => readFileSync(file, 'utf8')).sort(), ['<report device="[redacted]"/>', '<report name="taken"/>']);
  assert.equal(e.files.filter(f => f.kind === 'screenshot' && /tests/.test(f.path)).length, 1);
  assertRecordedHonestly(e);
});

test('a renamed report is still scrubbed when the rename changes what kind of file it looks like', async () => {
  // A device can be named anything, including something that swallows a file's extension.
  const phone = { ...PHONE, name: 'report.xml' };
  const s = appRepo(), p = fakePhone({ devices: [phone] });
  const write = `const fs=require('node:fs'),path=require('node:path'),e=process.env;fs.writeFileSync(path.join(e.YARDMASTER_ARTIFACT_DIR,'report.xml'),'<report device="'+e.YARDMASTER_DEVICE_UDID+'" serial="${PHONE.serial}"/>');`;
  const ctx = context(s, p);
  const run = await runAppleDevice(options({ tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', write] }] }), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  const [report] = e.files.filter(f => f.kind === 'report');
  assert(report && !report.path.includes('report.xml'), `renamed: ${report?.path}`);
  assert.equal(readFileSync(report.path, 'utf8'), '<report device="[redacted]" serial="[redacted]"/>');
  assertRecordedHonestly(e);
  assertNothingUnsafe(ctx.evidenceDir, [PHONE.udid, PHONE.identifier, PHONE.serial, String(PHONE.ecid), phone.name]);
});

test('crash reports whose names differ only by an identifier are both kept, under different names', async () => {
  const s = appRepo(), p = fakePhone({ config: { crashAfterMs: 300, crashSuffixes: [PHONE.udid, PHONE.serial] } });
  const ctx = context(s, p);
  const run = await runAppleDevice(options({ settleSeconds: 1, tests: [] }), ctx);
  const e = run.result.data.evidence;
  assert.equal(e.checks.find(c => c.name === 'crash-reports')!.status, 'failed');
  const crashes = e.files.filter(f => f.path.endsWith('.ips')).map(f => f.path);
  assert.equal(crashes.length, 2, crashes.join(', '));
  assert.equal(new Set(crashes).size, 2, 'each crash report has its own file');
  // The bodies differ, so a report that replaced or swapped with the other would show up as a missing or doubled body.
  assert.deepEqual(crashes.map(file => /"report":(\d)/.exec(readFileSync(file, 'utf8'))?.[1]).sort(), ['0', '1']);
  assertRecordedHonestly(e);
  assertNoHardwareIds(ctx.evidenceDir);
});

test('a test named after the device leaves no identifier in its log or folder name', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p);
  // Test names are lowercase letters, digits and dashes, so of the identifiers only the ECID fits. The second name is
  // what the first becomes once redacted: neither log may replace the other.
  const ecid = String(PHONE.ecid);
  const tests = [`smoke-${ecid}`, 'smoke-redacted'].map(name => ({ name, runner: 'command', command: [process.execPath, '-e', `console.log(${JSON.stringify(name)})`] }));
  const run = await runAppleDevice(options({ tests }), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  const onDisk = readdirSync(ctx.evidenceDir, { recursive: true, withFileTypes: true }).map(entry => join(entry.parentPath, entry.name));
  const logs = e.checks.map(c => c.log).filter((log): log is string => !!log);
  for (const path of [...onDisk, ...e.files.map(f => f.path), ...logs, ...run.result.artifacts]) assert(!path.includes(ecid), `${path} must not contain ${ecid}`);
  assert.equal(new Set(logs).size, 2, 'each test keeps its own log');
  assert.deepEqual(logs.map(log => /^smoke-(\[redacted\]|redacted)$/m.exec(readFileSync(log, 'utf8'))?.[0]).sort(), ['smoke-[redacted]', 'smoke-redacted']);
  assertNoHardwareIds(ctx.evidenceDir);
});

test('test output is made safe when a log write fails, and the failed write is still what the run reports', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  // The report is written, then the fixed log name is blocked, so the run throws before any later step.
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`fs.writeFileSync(path.join(d,u+'.xml'),'<r u="'+u+'" t="'+e.API_TOKEN+'"/>');fs.mkdirSync(path.resolve(d,'../../test-smoke.log'));`)] }), ctx);
  assert.equal(run.result.status, 'unknown');
  assert.match(run.result.summary, /Device run failed.*EISDIR/);
  assert.deepEqual(readdirSync(join(ctx.evidenceDir, 'tests/smoke')), ['redacted.xml']);
  assert.equal(readFileSync(join(ctx.evidenceDir, 'tests/smoke/redacted.xml'), 'utf8'), '<r u="[redacted]" t="[redacted]"/>');
  assert.deepEqual(p.state().running, []);
  assert.equal(leasesNow().length, 0);
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('a text report keeps its text treatment when its new name loses the extension, so its credential is scrubbed, not dropped', async () => {
  // A device can be named anything; named "xml", it takes the extension out of "report.xml".
  const phone = { ...PHONE, name: 'xml' };
  const s = appRepo(), p = fakePhone({ devices: [phone] });
  const ctx = context(s, p, withToken(s, p));
  const run = await runAppleDevice(options({ device: { name: 'xml' }, requiredEnv: ['API_TOKEN'],
    tests: [smoke(`fs.writeFileSync(path.join(d,'report.xml'),'<report device="'+u+'" token="'+e.API_TOKEN+'"/>');`)] }), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  const reports = e.files.filter(f => f.kind === 'report');
  assert.equal(reports.length, 1, JSON.stringify(e.files));
  assert.equal(readFileSync(reports[0]!.path, 'utf8'), '<report device="[redacted]" token="[redacted]"/>');
  assert.deepEqual(e.omitted, []);
  assertRecordedHonestly(e);
  assertNothingUnsafe(ctx.evidenceDir, [PHONE.udid, PHONE.identifier, PHONE.serial, String(PHONE.ecid), 'xml', TOKEN]);
});

test('test output beyond the recording limits is made safe too, and the limits still apply to what is recorded', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  // 100 files named after the device, one named after the credential, and a tree nine folders deep named after the serial.
  const script = `for(let i=0;i<100;i++)fs.writeFileSync(path.join(d,u+'-'+i+'.txt'),u+' '+e.API_TOKEN+' '+i);`
    + `fs.writeFileSync(path.join(d,e.API_TOKEN+'.log'),'token file');`
    + `let deep=d;for(let k=0;k<9;k++){deep=path.join(deep,'level-${PHONE.serial}-'+k);fs.mkdirSync(deep);}`
    + `fs.writeFileSync(path.join(deep,'deep.txt'),'deep '+u+' '+e.API_TOKEN);`
    + `fs.writeFileSync(path.join(deep,u+'.bin'),Buffer.concat([Buffer.from([0,1,2]),Buffer.from(e.API_TOKEN)]));`
    + `fs.writeFileSync(path.join(deep,u+'.png'),Buffer.from([0x89,0x50,0x4e,0x47,0,1]));`;
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(script)] }), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
  const onDisk = readdirSync(join(ctx.evidenceDir, 'tests'), { recursive: true, withFileTypes: true }).filter(f => f.isFile());
  assert.equal(onDisk.length, 103, 'every file is still there except the binary holding the credential');
  const deep = onDisk.find(f => f.name === 'deep.txt')!;
  assert.equal(readFileSync(join(deep.parentPath, deep.name), 'utf8'), 'deep [redacted] [redacted]');
  assert(onDisk.some(f => f.name === 'redacted.png' && f.parentPath === deep.parentPath), 'a binary without a credential is renamed and kept');
  assert.deepEqual(e.omitted.map(o => o.reason), ['omitted: contains a declared credential']);
  assert.match(e.omitted[0]!.path, /level-redacted-8\/redacted\.bin$/);
  const recorded = e.files.filter(f => f.path.includes('/tests/'));
  assert.equal(recorded.length, 80, 'at most 80 files of test output are recorded');
  assert(!recorded.some(f => f.path.includes('deep.txt')), 'nothing deeper than six folders is recorded');
  assertRecordedHonestly(e);
});

test('a binary holding a credential under a name holding an identifier is removed, and its record names neither', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'],
    tests: [smoke(`fs.writeFileSync(path.join(d,u+'.bin'),Buffer.concat([Buffer.from([0,0xff]),Buffer.from(e.API_TOKEN)]));`)] }), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.deepEqual(readdirSync(join(ctx.evidenceDir, 'tests/smoke')), []);
  assert.deepEqual(e.omitted.map(o => [o.path.slice(ctx.evidenceDir.length), o.reason]), [['/tests/smoke/redacted.bin', 'omitted: contains a declared credential']]);
  assert(!e.files.some(f => f.path.includes('/tests/')));
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('physical evidence preserves the test root, scrubs app metadata, and separates omitted and kept names', async () => {
  const phone = { ...PHONE, name: 'tests' };
  const s = appRepo(), p = fakePhone({ devices: [phone], apps: { [PHONE.udid]: [{ ...FOREIGN, name: PHONE.serial }] } });
  const ctx = context(s, p, withToken(s, p));
  const output = `fs.writeFileSync(path.join(d,'redacted.bin'),Buffer.from([0,1,2]));
    fs.writeFileSync(path.join(d,u+'.bin'),Buffer.concat([Buffer.from([0]),Buffer.from(e.API_TOKEN)]));`;
  const run = await runAppleDevice(options({ device: { name: phone.name }, requiredEnv: ['API_TOKEN'], tests: [smoke(output)] }), ctx);
  const evidence = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.equal(evidence.deviceApp?.name, '[redacted]');
  const kept = join(ctx.evidenceDir, 'tests/smoke/redacted.bin');
  assert(evidence.files.some(f => f.path === kept));
  assert.equal(evidence.omitted.length, 1);
  assert.notEqual(evidence.omitted[0]!.path, kept);
});

test('allocating a device log neither recreates an identifier nor overwrites a test output', async () => {
  const phone = { ...PHONE, name: '2-test' };
  const s = appRepo(), p = fakePhone({ devices: [phone] });
  const ctx = context(s, p);
  const seed = "require('node:fs').writeFileSync(require('node:path').resolve(process.env.YARDMASTER_ARTIFACT_DIR,'../../test-case-redacted-smoke.log'),'test-owned');";
  const tests = ['case-2-test-smoke', 'case-redacted-smoke'].map((name, i) => ({
    name, runner: 'command', command: [process.execPath, '-e', i === 0 ? seed : "console.log('second')"],
  }));
  const run = await runAppleDevice(options({ device: { name: phone.name }, tests }), ctx);
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.equal(readFileSync(join(ctx.evidenceDir, 'test-case-redacted-smoke.log'), 'utf8'), 'test-owned');
  const paths = run.result.data.evidence.checks.flatMap(check => check.log ? [check.log] : []);
  assert.equal(new Set(paths).size, 2);
  assert(paths.every(path => !path.includes(phone.name)));
});

test('physical output is redacted before shortening details and even in tool-owned root files', async () => {
  const s = appRepo(), p = fakePhone();
  const secret = 'credential-example-'.repeat(45);
  const script = "fs.mkdirSync(path.resolve(d,'../../device-evidence.json'));fs.writeFileSync(path.resolve(d,'../../device-evidence.json/tool.log'),e.API_TOKEN);console.error(e.API_TOKEN); process.stderr.write(e.API_TOKEN+'x'.repeat(65000)); process.exitCode=3;";
  const env = { PATH: p.PATH, HOME: s.home, API_TOKEN: secret, NAME_TOKEN: 'tool-output' };
  const ctx = context(s, p, { env });
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN', 'NAME_TOKEN'], tests: [smoke(script)] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(e.status.overall, 'failed');
  assert.equal(readFileSync(join(ctx.evidenceDir, '2-device-evidence.json/tool.log'), 'utf8'), '[redacted]');
  assert(!e.files.some(f => f.path === join(ctx.evidenceDir, 'device-evidence.json')));
  assertRecordedHonestly(e);
  assertNothingUnsafe(ctx.evidenceDir, ['credential-example', 'tool-output']);
  p.set({ fail: 'device info lockState', failureMessage: 'Could not connect: ' + secret });
  const unavailable = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'] }), context(s, p, { env }));
  const receipt = DeviceEvidenceSchema.parse(unavailable.result.data.evidence);
  assert.match(receipt.checks[0]!.detail, /Could not connect: \[redacted\]/);
  assert(!receipt.summary.includes('credential-example'));
});

test('an omitted launch screenshot and a retained final screenshot have different paths', async () => {
  const s = appRepo(), p = fakePhone({ config: { screenshotSecret: 'launch' } });
  const ctx = context(s, p, { env: { PATH: p.PATH, HOME: s.home, LAUNCH_TOKEN: 'launch', FINAL_TOKEN: 'final' } });
  const run = await runAppleDevice(options({ requiredEnv: ['LAUNCH_TOKEN', 'FINAL_TOKEN'] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  const kept = e.files.find(f => f.kind === 'screenshot');
  assert.equal(e.omitted.length, 1);
  assert.equal(e.status.overall, 'passed');
  assert.match(e.summary, /was omitted by evidence redaction/);
  assert(kept && e.omitted[0]!.path !== kept.path);
  assert(!existsSync(e.omitted[0]!.path));
  assertRecordedHonestly(e);
});

test('an unreadable output folder does not replace a failed physical check with an exception', { skip: process.getuid?.() === 0 }, async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  try {
    const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'],
      tests: [smoke("const folder=path.join(d,u);fs.mkdirSync(folder);fs.writeFileSync(path.join(folder,'output.txt'),e.API_TOKEN);fs.chmodSync(folder,0);process.exit(3);")] }), ctx);
    assert.equal(run.result.status, 'failed');
    assert.equal(run.result.data.evidence.status.physical, 'failed');
    assert.match(run.result.summary, /could not be made safe/);
  } finally {
    for (const name of [PHONE.udid, 'redacted']) {
      const folder = join(ctx.evidenceDir, 'tests', 'smoke', name);
      if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) chmodSync(folder, 0o700);
    }
  }
});

test('fixed names are never matched: a phone named like one of them loses no file from the record', async () => {
  for (const name of ['crashes', 'app-console', 'launch']) {
    const s = appRepo(), p = fakePhone({ devices: [{ ...PHONE, name }], config: { crashAfterMs: 1500 } });
    const ctx = context(s, p);
    const run = await runAppleDevice(options({ settleSeconds: 0.5, tests: [smoke(`fs.writeFileSync(path.join(d,'report.txt'),${JSON.stringify(`on ${name}`)});setTimeout(()=>{},2000);`)] }), ctx);
    const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
    assert.equal(e.status.physical, 'failed', run.result.summary);
    const recorded = e.files.map(f => f.path.slice(ctx.evidenceDir.length + 1));
    for (const path of ['app-console.log', 'launch.png', 'tests/smoke/report.txt']) assert(recorded.includes(path), `${name}: ${path} in ${recorded.join(', ')}`);
    assert(recorded.some(path => path.startsWith('crashes/') && path.endsWith('.ips')), `${name}: ${recorded.join(', ')}`);
    assert.equal(readFileSync(join(ctx.evidenceDir, 'tests/smoke/report.txt'), 'utf8'), 'on [redacted]');
    assertRecordedHonestly(e);
  }
});

test('a test whose name holds an identifier gets its folder and log named by position, from the start', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p);
  const ecid = String(PHONE.ecid);
  const run = await runAppleDevice(options({ tests: [smoke(`fs.writeFileSync(path.join(d,'where.txt'),path.basename(d));`), smoke(`fs.writeFileSync(path.join(d,'where.txt'),path.basename(d));`, `on-${ecid}`)] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'passed', run.result.summary);
  // The folder the test was given is the folder in the record: nothing Yardmaster named is renamed afterwards.
  assert.deepEqual(readdirSync(join(ctx.evidenceDir, 'tests')).sort(), ['smoke', 'test_2']);
  assert.equal(readFileSync(join(ctx.evidenceDir, 'tests/test_2/where.txt'), 'utf8'), 'test_2');
  assert.deepEqual(e.checks.flatMap(c => c.log ? [c.log.slice(ctx.evidenceDir.length + 1)] : []), ['test-smoke.log', 'test_2.log']);
  assertRecordedHonestly(e);
  assertNoHardwareIds(ctx.evidenceDir);
});

test('files a test left under names Yardmaster uses are kept as they are, and the run saves its own beside them', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p);
  const names = ['app-console.log', 'final.png', 'test-smoke.log'];
  const run = await runAppleDevice(options({ tests: [smoke(`for(const n of ${JSON.stringify(names)})fs.writeFileSync(path.resolve(d,'../..',n),'by the test: '+n);`)] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'passed', run.result.summary);
  for (const name of names) assert.equal(readFileSync(join(ctx.evidenceDir, name), 'utf8'), `by the test: ${name}`);
  for (const name of ['app-console_2.log', 'final_2.png', 'test_1.log']) assert(e.files.some(f => f.path === join(ctx.evidenceDir, name)), name);
  assert.equal(e.checks.find(c => c.name === 'smoke')!.log, join(ctx.evidenceDir, 'test_1.log'));
  assertRecordedHonestly(e);
});

test('every omitted entry gets a label of its own that no file on disk or in the record has', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`const leak=Buffer.concat([Buffer.from([0]),Buffer.from(e.API_TOKEN)]);
    for(const n of [u,'${PHONE.serial}'])fs.writeFileSync(path.join(d,n+'.bin'),leak);
    for(const n of ['redacted','2-redacted'])fs.writeFileSync(path.join(d,n+'.bin'),Buffer.from([0,1]));`)] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'passed', run.result.summary);
  const labels = e.omitted.map(o => o.path);
  assert.equal(new Set(labels).size, 2, labels.join(', '));
  assert.deepEqual(readdirSync(join(ctx.evidenceDir, 'tests/smoke')).sort(), ['2-redacted.bin', 'redacted.bin']);
  for (const label of labels) assert(!existsSync(label) && !e.files.some(f => f.path === label), label);
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('unreadable and read-only folders leave nothing unsafe behind, and the failed check stands', { skip: process.getuid?.() === 0 ? 'root can read any file' : false }, async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`for(const [n,mode] of [['closed-'+u,0],['bundle',0o555]]){const f=path.join(d,n,'inner');fs.mkdirSync(f,{recursive:true});fs.writeFileSync(path.join(f,u+'.txt'),u+e.API_TOKEN);fs.chmodSync(f,mode);fs.chmodSync(path.dirname(f),mode);}process.exit(3);`)] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'failed', run.result.summary);
  assert.match(run.result.summary, /Checks failed on .*: smoke\. .*could not be made safe \(1 entry\)/);
  assert.deepEqual(readdirSync(join(ctx.evidenceDir, 'tests/smoke')), ['bundle'], 'the folder nobody could read is gone');
  assert.equal(readFileSync(join(ctx.evidenceDir, 'tests/smoke/bundle/inner/redacted.txt'), 'utf8'), '[redacted]');
  assertRecordedHonestly(e);
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('a test that closes the evidence folder itself loses neither its failure nor the sanitation', { skip: process.getuid?.() === 0 ? 'root can read any file' : false }, async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`fs.writeFileSync(path.join(d,u+'.txt'),u+e.API_TOKEN);fs.chmodSync(path.resolve(d,'../..'),0);process.exit(3);`)] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'failed', run.result.summary);
  assert.equal(e.checks.find(c => c.name === 'smoke')!.status, 'failed');
  assert.equal(readFileSync(join(ctx.evidenceDir, 'tests/smoke/redacted.txt'), 'utf8'), '[redacted]');
  assert.equal(leasesNow().length, 0);
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('output that can be neither made safe nor removed is reported, never recorded, and never a pass', { skip: process.platform !== 'darwin' && 'needs the macOS immutable flag' }, async () => {
  for (const code of [0, 3]) {
    const s = appRepo(), p = fakePhone();
    const ctx = context(s, p);
    try {
      const run = await runAppleDevice(options({ tests: [smoke(`const f=path.join(d,u+'.txt');fs.writeFileSync(f,u);require('node:child_process').execFileSync('/usr/bin/chflags',['uchg',f]);process.exit(${code});`)] }), ctx);
      const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
      assert.equal(run.result.status, code ? 'failed' : 'unknown', run.result.summary);
      assert.match(run.result.summary, /could not be made safe \(1 entry\)\. .*redacted\.txt \(EPERM\), and removing it failed \(EPERM\)/);
      assert(!e.files.some(f => f.path.includes('/tests/')));
      assert(!JSON.stringify(run.result).includes(PHONE.udid));
    } finally { execFileSync('/usr/bin/chflags', ['-R', 'nouchg', ctx.evidenceDir]); }
  }
});

test('a run that throws while building still ends in a result, with its evidence made safe', { skip: process.getuid?.() === 0 ? 'root can read any file' : false }, async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  // Copying the build throws; by then the build has left its own output in the evidence folder.
  const command = [process.execPath, '-e', `${BUILD}fs.chmodSync('build/Smoke.app/Smoke',0);fs.writeFileSync(${JSON.stringify(join(ctx.evidenceDir, `${PHONE.udid}.txt`))},${JSON.stringify(PHONE.serial)}+process.env.API_TOKEN);`];
  const run = await runAppleDevice(built({ requiredEnv: ['API_TOKEN'], build: { command, app: 'build/Smoke.app' } }), ctx);
  assert.equal(run.result.status, 'unknown');
  assert.match(run.result.summary, /Device run failed: .*EACCES/);
  assert.equal(readFileSync(join(ctx.evidenceDir, 'redacted.txt'), 'utf8'), '[redacted]');
  assert.equal(leasesNow().length, 0);
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('the receipt its caller keeps in the same folder is neither evidence nor changed', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p);
  const receipt = join(ctx.evidenceDir, 'result.json'), body = JSON.stringify({ state: 'running', cwd: `/work/${PHONE.name}` });
  writeFileSync(receipt, body);
  const run = await runAppleDevice(options(), ctx);
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.equal(readFileSync(receipt, 'utf8'), body);
  assert(!run.result.artifacts.includes(receipt), 'its caller rewrites it after the run, so no hash of it would hold');
});

test('the artifact path and every phone this Mac knows are redacted too', async () => {
  const other = { ...PHONE, identifier: 'ECED681C-0000-4000-8000-0000000000BB', udid: '00008150-0001632136400BB2', serial: 'G037TESTSER2', ecid: 390469271994002, name: 'iPhone' };
  const s = appRepo(), p = fakePhone({ devices: [PHONE, other] });
  const list = smoke(`fs.writeFileSync(path.join(d,'${other.udid}.txt'),${JSON.stringify([other.udid, other.identifier, other.serial, other.ecid, 'iPhone'].join(' '))});`);
  const values = [...HARDWARE_IDS, other.udid, other.identifier, other.serial, String(other.ecid)];
  const installed = context(s, p);
  const run = await runAppleDevice(options({ device: { udid: PHONE.udid }, tests: [list] }), installed);
  assert.equal(run.result.status, 'passed', run.result.summary);
  // "iPhone" is part of every model name, so as a device name it identifies nobody and stays readable.
  assert.match(run.result.summary, /passed on iPhone 17 /);
  assert.match(readFileSync(join(installed.evidenceDir, 'tests/smoke/redacted.txt'), 'utf8'), / iPhone$/);
  assertNothingUnsafe(installed.evidenceDir, values);
  const app = `build/${PHONE.name}/Smoke.app`, own = context(s, p);
  const command = [process.execPath, '-e', `${BUILD}fs.mkdirSync(${JSON.stringify(`build/${PHONE.name}`)});fs.renameSync('build/Smoke.app',${JSON.stringify(app)});`];
  const second = await runAppleDevice(built({ device: { udid: PHONE.udid }, tests: [], build: { command, app } }), own);
  assert.equal(second.result.status, 'passed', second.result.summary);
  assert.match(second.result.data.evidence.artifact!.path, /build\/\[redacted\]\/Smoke\.app$/);
  assertNothingUnsafe(own.evidenceDir, values);
});

test('a device error is redacted before it is shortened, so no piece of an identifier is left at the cut', async () => {
  const s = appRepo();
  for (const lead of [270, 290, 299]) {
    const p = fakePhone({ config: { fail: 'device install app', failureMessage: 'x'.repeat(lead) + PHONE.udid } });
    const run = await runAppleDevice(built({ tests: [] }), context(s, p));
    assert.equal(run.result.status, 'failed', run.result.summary);
    const { detail } = run.result.data.evidence.checks.find(c => c.name === 'install')!;
    assert.match(detail, /x+(\[[a-z\]]*)?\.?$/);
    assert(!/0000|8150/.test(detail), detail);
  }
});

test('an evidence folder a test swapped for a link or another folder is left alone, and the run is not a pass', async () => {
  for (const [swap, code] of [['link', 0], ['link', 3], ['folder', 0]] as const) {
    const s = appRepo(), p = fakePhone();
    const ctx = context(s, p, withToken(s, p));
    const outside = join(s.home, 'outside');
    mkdirSync(join(outside, 'tests'), { recursive: true });
    for (const name of [`${PHONE.udid}.txt`, 'notes.log', 'tests/keep.log']) writeFileSync(join(outside, name), `mine ${PHONE.udid} ${TOKEN}`);
    chmodSync(outside, 0o755);
    const place = swap === 'link' ? `fs.symlinkSync(${JSON.stringify(outside)},root)` : `fs.renameSync(${JSON.stringify(outside)},root)`;
    const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`const root=path.resolve(d,'../..');fs.renameSync(root,root+'-moved');${place};process.exit(${code});`)] }), ctx);
    const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
    assert.equal(run.result.status, code ? 'failed' : 'unknown', run.result.summary);
    assert.match(run.result.summary, /evidence folder was moved or replaced during the run/);
    assert.deepEqual([e.files, run.result.artifacts], [[], []]);
    // Through the link or in the folder now standing there: same names, same bytes, same permissions, nothing added.
    const now = swap === 'link' ? outside : ctx.evidenceDir;
    assert.deepEqual(readdirSync(now, { recursive: true }).sort(), [`${PHONE.udid}.txt`, 'notes.log', 'tests', 'tests/keep.log']);
    for (const name of [`${PHONE.udid}.txt`, 'notes.log', 'tests/keep.log']) assert.equal(readFileSync(join(now, name), 'utf8'), `mine ${PHONE.udid} ${TOKEN}`);
    assert.equal(lstatSync(now).mode & 0o777, 0o755);
    assert.deepEqual(p.state().running, []); assert.equal(leasesNow().length, 0);
  }
});

test('a link in place of the tests folder never leads a later test outside the evidence', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p), outside = join(s.home, 'outside');
  mkdirSync(outside);
  const run = await runAppleDevice(options({ tests: [smoke(`const t=path.dirname(d);fs.renameSync(t,t+'-old');fs.symlinkSync(${JSON.stringify(outside)},t);`), smoke(`fs.writeFileSync(path.join(d,'out.txt'),u);`, 'later')] }), ctx);
  assert.equal(run.result.status, 'unknown');
  assert.match(run.result.summary, /a link replaced tests in the evidence folder/);
  assert(!existsSync(join(outside, 'later/out.txt')));
  assertNoHardwareIds(ctx.evidenceDir);
});

const deviceServices = (over: Record<string, unknown>) => ServicesConfigSchema.parse({
  providers: { 'apple-device': { options: { bundleId: FOREIGN.bundleIdentifier, settleSeconds: 0, ...over } } }, routes: { 'device.test': { prefer: ['apple-device'] } } });

test('a folder a test leaves at the caller\'s receipt is made safe, and the caller still writes its receipt', async () => {
  const s = appRepo(), p = fakePhone();
  const script = `const r=path.resolve(d,'../../result.json');fs.rmSync(r,{force:true});fs.mkdirSync(r);fs.writeFileSync(path.join(r,u+'.txt'),u);`;
  // Directly: nothing rewrites the caller's file between the test and the pass.
  const ctx = context(s, p);
  writeFileSync(join(ctx.evidenceDir, 'result.json'), '{}');
  const direct = await runAppleDevice(options({ tests: [smoke(script)] }), ctx);
  assert.equal(direct.result.status, 'passed', direct.result.summary);
  assert.equal(readFileSync(join(ctx.evidenceDir, '2-result.json/redacted.txt'), 'utf8'), '[redacted]');
  assert(!existsSync(join(ctx.evidenceDir, 'result.json')), 'the name is free for its caller');
  assertNoHardwareIds(ctx.evidenceDir);
  // Through the caller, which rewrites its receipt for every command it starts.
  const run = await runService('device.test', {}, deviceServices({ tests: [smoke(script)] }), builtinProviders(), { cwd: s.repo, env: { PATH: p.PATH, HOME: s.home } });
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.equal(JSON.parse(readFileSync(run.receiptPath, 'utf8')).state, 'completed');
  assert.deepEqual(p.state().running, []);
  assertNoHardwareIds(dirname(run.receiptPath));
});

test('a folder link swapped in under the caller changes nothing where it leads', async () => {
  const s = appRepo(), p = fakePhone(), outside = join(s.home, 'outside');
  mkdirSync(outside); writeFileSync(join(outside, 'result.json'), 'mine');
  const script = `const root=path.resolve(d,'../..');fs.renameSync(root,root+'-moved');fs.symlinkSync(${JSON.stringify(outside)},root);`;
  const run = await runService('device.test', {}, deviceServices({ tests: [smoke(script)] }), builtinProviders(), { cwd: s.repo, env: { PATH: p.PATH, HOME: s.home } });
  assert.equal(run.result.status, 'unknown', run.result.summary);
  assert.deepEqual(readdirSync(outside), ['result.json']);
  assert.equal(readFileSync(join(outside, 'result.json'), 'utf8'), 'mine');
  assert.equal(JSON.parse(readFileSync(run.receiptPath, 'utf8')).state, 'completed');
});

test('the stored evidence is the saved evidence, even when a credential equals one of our own words', async () => {
  const s = appRepo(), p = fakePhone();
  const env = { PATH: p.PATH, HOME: s.home, LAUNCH_TOKEN: 'launch', STATUS_TOKEN: 'passed', API_TOKEN: TOKEN };
  const services = deviceServices({ requiredEnv: ['LAUNCH_TOKEN', 'STATUS_TOKEN', 'API_TOKEN'], tests: [smoke(`fs.writeFileSync(path.join(d,'out.txt'),e.API_TOKEN);`)] });
  const run = await runService('device.test', {}, services, builtinProviders(), { cwd: s.repo, env });
  const e = DeviceEvidenceSchema.parse((run.result as { data: { evidence: unknown } }).data.evidence);
  assert.equal(e.status.overall, 'passed');
  assert(e.files.some(f => f.path === join(dirname(run.receiptPath), 'launch.png')));
  assertRecordedHonestly(e);
  assert.deepEqual(e, JSON.parse(readFileSync(join(dirname(run.receiptPath), 'device-evidence.json'), 'utf8')));
  assertNothingUnsafe(dirname(run.receiptPath), [...HARDWARE_IDS, TOKEN]);
  // Any other provider's evidence is still redacted here: nothing else has done it.
  const script = `console.log(JSON.stringify({status:'passed',summary:process.env.API_TOKEN,artifacts:[process.env.API_TOKEN],data:{evidence:{note:process.env.API_TOKEN}}}))`;
  const local = ServicesConfigSchema.parse({ local: { 'device.test': { service: 'device', command: [process.execPath, '-e', script], protocol: 'json', locality: 'local', cost: 'free', requiredEnv: ['API_TOKEN'] } } });
  const other = await runService('device.test', {}, local, [], { cwd: s.repo, env });
  assert.deepEqual((other.result as { data: { evidence: unknown } }).data.evidence, { note: '[redacted]' });
  assert(!JSON.stringify(other).includes(TOKEN));
});

test('where letter case does not matter, another spelling takes neither the record\'s place nor an omitted label', async t => {
  const s = appRepo(), p = fakePhone({ config: { screenshotSecret: TOKEN } });
  if (!existsSync(s.home.toUpperCase())) return t.skip('this file system tells letter case apart');
  const ctx = context(s, p, withToken(s, p));
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`const root=path.resolve(d,'../..');fs.writeFileSync(path.join(root,'Device-Evidence.json'),'by the test '+u);fs.writeFileSync(path.join(root,'Launch.png'),'by the test');`)] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.equal(run.result.artifacts[0], join(ctx.evidenceDir, 'device-evidence.json'));
  assert.deepEqual(JSON.parse(readFileSync(run.result.artifacts[0]!, 'utf8')), e);
  assert.equal(readFileSync(join(ctx.evidenceDir, '2-device-evidence.json'), 'utf8'), 'by the test [redacted]');
  assert.equal(e.omitted.length, 1);
  assert(!existsSync(e.omitted[0]!.path), e.omitted[0]!.path);
  assertRecordedHonestly(e);
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('a record that cannot be saved is said in the result, which keeps a failure and drops a pass', { skip: process.getuid?.() === 0 ? 'root can write anywhere' : false }, async () => {
  const s = appRepo(), p = fakePhone();
  const record = DeviceEvidenceSchema.parse((await runAppleDevice(options(), context(s, p))).result.data.evidence);
  const dir = join(s.home, 'closed'); mkdirSync(dir);
  const folder = new EvidenceFolder(dir, { secrets: [], identifiers: [] });
  chmodSync(dir, 0o500);
  try {
    for (const before of ['passed', 'failed'] as const) {
      const e = { ...record, status: { ...record.status, physical: before, overall: before } };
      assert.deepEqual(folder.saveReceipt(e), []);
      const after = before === 'passed' ? 'unknown' : 'failed';
      assert.deepEqual([e.status.physical, e.status.overall], [after, after]);
      assert.match(e.summary, /^The evidence record could not be saved \(EACCES\), so this run cannot pass\. /);
    }
  } finally { chmodSync(dir, 0o700); }
});

test('a file a test writes where a screenshot is missing is not recorded as the screenshot', async () => {
  const s = appRepo(), p = fakePhone({ config: { screenshotFailures: 2 } });
  const ctx = context(s, p);
  const run = await runAppleDevice(options({ tests: [smoke(`fs.writeFileSync(path.resolve(d,'../../launch.png'),'by the test');`)] }), ctx);
  const e = DeviceEvidenceSchema.parse(run.result.data.evidence);
  assert.match(run.result.summary, /launch\.png missing after 2 attempts/);
  assert.deepEqual(e.files.filter(f => f.kind === 'screenshot').map(f => f.path), [join(ctx.evidenceDir, 'final.png')]);
  assert.equal(e.files.find(f => f.path === join(ctx.evidenceDir, 'launch.png'))?.kind, 'report');
});

test('links in test output are removed without being followed, and recorded under a safe name', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  const outside = join(s.home, `outside-${PHONE.serial}.txt`);
  writeFileSync(outside, `kept outside ${TOKEN}`);
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`fs.symlinkSync(${JSON.stringify(outside)},path.join(d,u+'.txt'));fs.symlinkSync(${JSON.stringify(s.home)},path.join(d,'home-'+e.API_TOKEN));`)] }), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'passed', run.result.summary);
  assert.deepEqual(readdirSync(join(ctx.evidenceDir, 'tests/smoke')), []);
  assert.deepEqual(e.omitted.map(o => [o.path.slice(ctx.evidenceDir.length), o.reason]).sort(), [
    ['/tests/smoke/home-redacted', 'omitted: a link; links in test output are never followed'],
    ['/tests/smoke/redacted.txt', 'omitted: a link; links in test output are never followed']]);
  assert.equal(readFileSync(outside, 'utf8'), `kept outside ${TOKEN}`, 'the link target was not touched');
  assert(lstatSync(s.home).isDirectory());
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('test output is made safe when a test fails, and the failure stands', async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`fs.mkdirSync(path.join(d,u));fs.writeFileSync(path.join(d,u,'out.txt'),u+e.API_TOKEN);process.exit(3);`)] }), ctx);
  assert.equal(run.result.status, 'failed', run.result.summary);
  assert.equal(run.result.data.evidence.status.physical, 'failed');
  assert.match(run.result.summary, /Checks failed on iPhone 17 .*: smoke\./);
  assert.equal(readFileSync(join(ctx.evidenceDir, 'tests/smoke/redacted/out.txt'), 'utf8'), '[redacted]');
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('test output is made safe when the run is canceled, and the run stays canceled', async () => {
  const s = appRepo(), p = fakePhone(), marker = join(s.home, 'test-started');
  const abort = new AbortController();
  const ctx = context(s, p, { ...withToken(s, p), signal: abort.signal });
  const running = runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`fs.writeFileSync(path.join(d,u+'.log'),u+' '+e.API_TOKEN);{${hang(marker)}}`)] }), ctx);
  await until(() => existsSync(marker), Boolean, 20_000, 'the smoke test to start');
  abort.abort('canceled by test');
  const run = await running;
  assert.equal(run.result.status, 'unknown'); assert.match(run.result.summary, /canceled/);
  assert.equal(readFileSync(join(ctx.evidenceDir, 'tests/smoke/redacted.log'), 'utf8'), '[redacted] [redacted]');
  assert.equal(leasesNow().length, 0);
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('test output that cannot be made safe is removed, and the run says so instead of passing', { skip: process.getuid?.() === 0 ? 'root can read any file' : false }, async () => {
  const s = appRepo(), p = fakePhone();
  const ctx = context(s, p, withToken(s, p));
  // Unreadable, so it can be neither checked for the credential nor hashed.
  const run = await runAppleDevice(options({ requiredEnv: ['API_TOKEN'], tests: [smoke(`const f=path.join(d,u+'.txt');fs.writeFileSync(f,u+e.API_TOKEN);fs.chmodSync(f,0);`)] }), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'unknown', run.result.summary);
  assert.notEqual(e.status.physical, 'passed');
  assert.match(run.result.summary, /could not be made safe \(1 entry\)\. .*tests\/smoke\/redacted\.txt \(EACCES\)/);
  assert.deepEqual(readdirSync(join(ctx.evidenceDir, 'tests/smoke')), []);
  assert.deepEqual(e.omitted.map(o => [o.path.slice(ctx.evidenceDir.length), o.reason]), [['/tests/smoke/redacted.txt', 'removed: could not be made safe (EACCES)']]);
  assertNothingUnsafe(ctx.evidenceDir, [...HARDWARE_IDS, TOKEN]);
});

test('a configured device is chosen by UDID or name; an unknown one is reported by its hashed key', () => {
  const a = { identifier: 'A', udid: '00008150-AAAAAAAAAAAAAAAA', name: 'Lab A', model: 'iPhone 17', modelIdentifier: 'iPhone18,3', platform: 'iOS', osVersion: '27.0', osBuild: null,
    pairing: 'paired', developerMode: 'enabled', bootState: 'booted', transport: 'wired', serial: null, ecid: null, connection: 'disconnected' } satisfies PhysicalDevice;
  const b = { ...a, identifier: 'B', udid: '00008150-BBBBBBBBBBBBBBBB', name: 'Lab B' };
  assert.equal((chooseDevice([a, b], { udid: b.udid.toLowerCase() }) as { device: PhysicalDevice }).device.name, 'Lab B');
  assert.equal((chooseDevice([a, b], { name: 'Lab A' }) as { device: PhysicalDevice }).device.udid, a.udid);
  const missing = chooseDevice([a], { udid: '00008150-CCCCCCCCCCCCCCCC' }) as { unavailable: string };
  assert.match((chooseDevice([{ ...a, connection: 'unavailable' }], {}) as { unavailable: string }).unavailable, /not reachable now/);
  assert.match(missing.unavailable, /^device d-[a-f0-9]{20} is not known/); assert(!missing.unavailable.includes('CCCC'));
  assert.equal(deviceKey(a.udid), deviceKey(a.udid.toLowerCase()), 'the key is stable whatever the case');
});

test('a run that neither launches nor tests anything is not a pass', async () => {
  const s = appRepo(), p = fakePhone();
  const run = await runAppleDevice(options({ launch: false, tests: [] }), context(s, p));
  assert.equal(run.result.status, 'unknown'); assert.equal(run.result.data.evidence.status.physical, 'unknown');
  assert.match(run.result.summary, /did not complete/);
  assert.equal(leasesNow().length, 0);
});

test('a failing smoke test fails the physical check, and the app is still stopped and the lease released', async () => {
  const s = appRepo(), p = fakePhone();
  const run = await runAppleDevice(options({ tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', 'process.exit(3)'] }] }), context(s, p));
  assert.equal(run.result.status, 'failed'); assert.equal(run.result.data.evidence.status.physical, 'failed');
  assert.deepEqual(p.state().running, []); assert.equal(leasesNow().length, 0);
});

test('an app that cannot be confirmed stopped makes the run unknown, never a pass', async () => {
  const s = appRepo(), p = fakePhone({ config: { fail: 'device process terminate' } });
  const run = await runAppleDevice(options({ tests: [] }), context(s, p));
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'unknown'); assert.equal(e.status.physical, 'unknown');
  assert.match(e.checks.find(c => c.name === 'stop')!.detail, /terminating pid \d+: devicectl failed .*still attached 20 s after terminate/);
  assert.equal(run.execution.reaped, true, 'the local console process was stopped');
  assert.equal(leasesNow().length, 0);
});

test('a crash during the run is a failure, and its crash report is kept without hardware identifiers', async () => {
  const s = appRepo(), p = fakePhone({ config: { crashAfterMs: 300 } });
  const ctx = context(s, p);
  const run = await runAppleDevice(options({ settleSeconds: 1, tests: [] }), ctx);
  const e = run.result.data.evidence;
  assert.equal(run.result.status, 'failed', run.result.summary);
  assert.equal(e.checks.find(c => c.name === 'crash-reports')!.status, 'failed');
  const crash = e.files.find(f => f.path.endsWith('.ips'))!;
  assert.match(readFileSync(crash.path, 'utf8'), /EXC_CRASH/);
  assertNoHardwareIds(ctx.evidenceDir);
  assert.equal(leasesNow().length, 0);
});

test('the physical lease is held for the whole run and records the device; cancellation stops the app and releases it', async () => {
  const s = appRepo(), p = fakePhone(), marker = join(s.home, 'test-started');
  const abort = new AbortController();
  const running = runAppleDevice(options({ tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', hang(marker)] }] }), context(s, p, { signal: abort.signal }));
  await until(() => existsSync(marker), Boolean, 20_000, 'the smoke test to start');
  const [held] = leasesNow();
  assert.equal(held!.pool, 'physical'); assert.equal(held!.state, 'held');
  assert.deepEqual(held!.owned, [{ kind: 'device', key: deviceKey(PHONE.udid) }]);
  assert.equal(describeOwned(held!.owned[0]!), `device ${deviceKey(PHONE.udid)}`, 'status surfaces name the device by its key');
  abort.abort('canceled by test');
  const run = await running;
  assert.equal(run.result.status, 'unknown'); assert.match(run.result.summary, /canceled/);
  assert.equal(run.result.data.evidence.status.physical, 'unknown');
  assert.equal(run.execution.reaped, true);
  assert.deepEqual(p.state().running, [], 'the launched app was terminated after the cancel');
  assert.equal(leasesNow().length, 0);
});

test('two leases in a pool with room for several phones never share one phone', async () => {
  sandbox();
  const lease = () => acquireLease({ pool: 'physical', capacity: 2, holder: `cli-${randomUUID().slice(0, 4)}`, ttlMs: 60_000, waitMs: 5000, pollMs: 50, cleanup: async () => ({ ok: true, detail: '' }) });
  const [one, two] = [await lease(), await lease()];
  const key = deviceKey(PHONE.udid);
  assert.equal(one.lease!.claimDevice(key), null);
  assert.match(two.lease!.claimDevice(key)!, /^cli-/);
  assert.equal(two.lease!.claimDevice(deviceKey('00008150-000000000000OTHER')), null, 'another phone is free');
  one.lease!.release();
  assert.equal(two.lease!.claimDevice(key), null, 'free once the first run releases it');
  two.lease!.release();
});

test('ym providers run drives the phone end to end, records evidence for ym devices evidence, and exits as soon as it is done', async () => {
  const s = appRepo(), p = fakePhone();
  writeFileSync(join(s.repo, 'yardmaster.json'), JSON.stringify({ services: {
    providers: { 'apple-device': { options: { bundleId: FOREIGN.bundleIdentifier, settleSeconds: 0, tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', SMOKE] }] } } },
    routes: { 'device.test': { prefer: ['apple-device'] } } } }));
  sh(s.repo, 'git', ['add', '-A']); sh(s.repo, 'git', ['commit', '-q', '-m', 'device config']);
  const cli = join(import.meta.dirname, '../src/cli.ts');
  const ym = (args: string[]) => new Promise<{ code: number | null; out: string; ms: number }>(resolve => {
    const started = Date.now();
    const child = spawn(process.execPath, [cli, ...args], { cwd: s.repo, env: { ...process.env, PATH: p.PATH, YARDMASTER_HOME: s.home, YARDMASTER_HUB: '', YARDMASTER_TOKEN: '' } });
    let out = ''; child.stdout.on('data', chunk => { out += chunk; });
    child.once('exit', code => resolve({ code, out, ms: Date.now() - started }));
  });
  const run = await ym(['providers', 'run', 'device.test', '--json']);
  assert.equal(run.code, 0, run.out);
  const e = JSON.parse(run.out).result.data.evidence;
  assert.equal(e.status.physical, 'passed');
  // Nothing (a pending timer included) keeps the process alive once the run has finished.
  const runMs = Date.parse(e.completedAt) - Date.parse(e.startedAt);
  assert(run.ms < runMs + 10_000, `the CLI exited ${run.ms - runMs} ms after the run finished`);
  const listed = await ym(['devices', 'evidence']);
  assert.match(listed.out, /PASSED [a-f0-9]{12}: code checks not run, simulator not run, physical device passed \[iPhone 17, iOS 27\.0 \(physical\)\] installed app 1\.0\.0 \(20\)/);
  assert(!listed.out.includes(PHONE.udid));
});

test('apple-device is opt-in and eligible only with xcrun present and valid options', () => {
  const s = appRepo(), p = fakePhone(), plugins = builtinProviders();
  const cfg = (o: unknown) => ServicesConfigSchema.parse({ providers: { 'apple-device': { options: o } }, routes: { 'device.test': { prefer: ['apple-device'] } } });
  assert.equal(planService('device.test', cfg({ bundleId: 'com.owner.app' }), plugins, s.repo, { PATH: p.PATH }).selected, 'apple-device');
  assert.match(planService('device.test', cfg({ bundleId: 'com.owner.app' }), plugins, s.repo, { PATH: '/nonexistent' }).candidates[0]!.reasons.join(' '), /xcrun is missing/);
  assert.match(planService('device.test', cfg({ bundleId: 'com.owner.app', device: { udid: '00008150-0001632136400AA1', name: 'x' } }), plugins, s.repo, { PATH: p.PATH }).candidates[0]!.reasons.join(' '), /not both/);
  assert.throws(() => AppleDeviceOptionsSchema.parse({ bundleId: 'a.b', tests: [{ name: 'crash-reports', runner: 'command', command: ['true'] }] }), /reserved/);
  assert.throws(() => AppleDeviceOptionsSchema.parse({ bundleId: 'a.b', tests: [{ name: 'flow', runner: 'maestro', flow: 'f.yaml' }] }), /Maestro does not support physical/);
});
