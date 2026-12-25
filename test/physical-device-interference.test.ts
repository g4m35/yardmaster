import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { until } from './helpers.ts';
import { PHONE, FOREIGN, fakePhone, BUILD, hang, appRepo, options, built, context, leasesNow, HARDWARE_IDS, TOKEN, withToken, assertNothingUnsafe, assertNoHardwareIds, smoke, assertRecordedHonestly } from './physical-device-helpers.ts';
import { runAppleDevice } from '../src/apple-device-provider.ts';
import { DeviceEvidenceSchema, EvidenceFolder } from '../src/device-evidence.ts';
import { builtinProviders } from '../src/provider-builtins.ts';
import { runService } from '../src/providers.ts';
import { ServicesConfigSchema } from '../src/provider-contract.ts';

const deviceServices = (over: Record<string, unknown>) => ServicesConfigSchema.parse({
  providers: { 'apple-device': { options: { bundleId: FOREIGN.bundleIdentifier, settleSeconds: 0, ...over } } }, routes: { 'device.test': { prefer: ['apple-device'] } } });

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
