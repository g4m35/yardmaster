import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PHONE, FOREIGN, fakePhone, BUILD, appRepo, options, built, context, HARDWARE_IDS, TOKEN, withToken, assertNothingUnsafe, assertNoHardwareIds, smoke, assertRecordedHonestly } from './physical-device-helpers.ts';
import { runAppleDevice } from '../src/apple-device-provider.ts';
import { DeviceEvidenceSchema } from '../src/device-evidence.ts';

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
