import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sh, tempDir } from './helpers.ts';
import { appRepo, assertForeignUntouched, BUILD, cli, context, fakeMachine, options, runCli, SMOKE } from './devices-helpers.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { runAppleSimulator } from '../src/device-provider.ts';
import { artifactSha256, captureScreenshot, deviceEvidence, DeviceEvidenceSchema, evidenceProblem, fileSha256, redactText, scrubFile, type DeviceEvidence } from '../src/device-evidence.ts';
import { ServicesConfigSchema } from '../src/provider-contract.ts';
import { verifyArtifact } from '../src/verification.ts';
import { runAttempt, Semaphore } from '../src/runner.ts';
import { Hub } from '../src/hub.ts';

function claimed(sha: string, over: { requirement?: string; status?: Record<string, string>; device?: Record<string, unknown> | null }) {
  return { kind: 'yardmaster.device-evidence', version: 1, requestId: null, projectId: null, taskId: null, commit: sha, requirement: over.requirement ?? 'simulator',
    status: { code: 'not-run', simulator: 'passed', physical: 'untested', overall: 'passed', ...over.status },
    artifact: null, environment: { machineId: 'm', os: 'darwin', arch: 'arm64', xcode: null },
    device: over.device === undefined ? { kind: 'simulator', name: 'n', model: 'iPhone 17', modelIdentifier: null, runtime: 'iOS 26.5', runtimeIdentifier: 'rt', udid: 'U', createdByYardmaster: false } : over.device,
    checks: [], files: [], lease: null, startedAt: '', completedAt: '', summary: 'provider says ok' };
}
function deviceProvider(payload: unknown, input: unknown) {
  // Like a real provider, its evidence names the request, project and task it answers.
  const script = `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const r=JSON.parse(s),p=${JSON.stringify(payload)};
if(p.data&&p.data.evidence)Object.assign(p.data.evidence,{requestId:r.requestId,projectId:r.context.projectId??null,taskId:r.context.taskId??null});console.log(JSON.stringify(p))})`;
  return ServicesConfigSchema.parse({ local: { 'device.test': { service: 'device', command: [process.execPath, '-e', script], protocol: 'json', locality: 'local', cost: 'free' } },
    verify: [{ capability: 'device.test', input }] });
}

test('a physical-device requirement stays untested after a simulator pass and is not accepted', async () => {
  const s = appRepo(), m = fakeMachine();
  const run = await runAppleSimulator(options(), context(s, m, { input: { requires: 'physical' } }));
  const e = run.result.data.evidence;
  assert.equal(e.status.simulator, 'passed'); assert.equal(e.status.physical, 'untested');
  assert.equal(e.status.overall, 'unknown'); assert.equal(run.result.status, 'unknown');
  assert.match(e.summary, /does not satisfy this physical-device requirement/);
});

for (const requires of ['simulator', 'physical'] as const) test(`managed task acceptance with a ${requires} requirement records device evidence for the dashboard`, async () => {
  const m = fakeMachine();
  const services = { providers: { 'apple-simulator': { options: { bundleId: 'dev.yardmaster.smoke', requires,
    build: { command: [process.execPath, '-e', BUILD], app: 'build/Smoke.app' }, tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', SMOKE] }] } } },
    routes: { 'device.test': { prefer: ['apple-simulator'] } }, verify: [{ capability: 'device.test' }] };
  const s = appRepo({ services, review: { mode: 'never' }, worktree: { warmStart: 'off' }, integration: { trainSize: 1, syncBase: false } });
  const previous = process.env.PATH; process.env.PATH = m.PATH;
  const hub = new Hub({ db: openDb(), token: 'fixture', machineId: 'm-fixture', includeMock: true });
  try {
    const project = await hub.coord.registerProject(s.repo);
    const task = hub.coord.addTasks(project.id, [{ title: 'Change the smoke app', prompt: '@mock write result.txt correct', agent: 'mock' }], 'test').created[0]!;
    const claim = hub.coord.claimNext({ machineId: 'm-fixture', agents: ['mock'], repos: { [project.id]: s.repo }, runningByAgent: {} })!;
    const outcome = await runAttempt({ api: hub.client, machineId: 'm-fixture', task: claim.task, project, repoPath: s.repo,
      agent: 'mock', model: null, config: loadConfig(s.repo), startPoint: (await hub.integrator.head(project.id))!, verifySlots: new Semaphore(1), installed: ['mock'] });
    assert.equal(outcome.status, requires === 'simulator' ? 'ready' : 'needs_human');
    const detail = await hub.client['task.get']({ id: task.id });
    const e = detail.devices[0]!.evidence as DeviceEvidence;
    assert.equal(e.taskId, task.id); assert.equal(e.projectId, project.id);
    assert.equal(e.commit, hub.coord.getTask(task.id)!.head_sha);
    assert.equal(e.status.code, 'passed', 'acceptance ran the shell checks before the device check');
    assert.equal(e.status.simulator, 'passed'); assert.equal(e.status.physical, 'untested');
    assert.equal(e.status.overall, requires === 'simulator' ? 'passed' : 'unknown');
    assert(detail.devices[0]!.receiptPath?.endsWith('result.json'));
    if (requires === 'physical') assert.match(hub.coord.getTask(task.id)!.attention ?? '', /physical device untested/i);
    const status = await hub.client['devices.status']({ projectId: project.id });
    assert.equal(status.evidence.length, 1); assert.equal(status.leases.length, 0);
    assertForeignUntouched(m);
  } finally { process.env.PATH = previous; await hub.integrator.stop(); hub.coord.db.close(); }
});

test('ym verify gates on device evidence for HEAD and records it for ym devices evidence', async () => {
  const m = fakeMachine();
  const s = appRepo();
  writeFileSync(join(s.repo, 'yardmaster.json'), JSON.stringify({ verify: ['node check.mjs'], services: {
    providers: { 'apple-simulator': { options: { bundleId: 'dev.yardmaster.smoke', build: { command: [process.execPath, '-e', BUILD], app: 'build/Smoke.app' } } } },
    routes: { 'device.test': { prefer: ['apple-simulator'] } }, verify: [{ capability: 'device.test' }] } }));
  sh(s.repo, 'git', ['add', '-A']); sh(s.repo, 'git', ['commit', '-q', '-m', 'device acceptance']);
  const head = sh(s.repo, 'git', ['rev-parse', 'HEAD']);
  const run = (args: string[]) => new Promise<{ code: number | null; out: string }>(resolve => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: s.repo, env: { ...process.env, PATH: m.PATH, YARDMASTER_HOME: s.home } });
    let out = ''; child.stdout.on('data', chunk => { out += chunk; });
    child.once('exit', code => resolve({ code, out }));
  });
  const verified = await run(['verify', '--json']);
  assert.equal(verified.code, 0, verified.out);
  assert.equal(JSON.parse(verified.out).sha, head);
  const listed = await run(['devices', 'evidence', '--json']);
  const [item] = JSON.parse(listed.out) as { evidence: DeviceEvidence }[];
  assert.equal(item!.evidence.commit, head); assert.equal(item!.evidence.status.simulator, 'passed'); assert.equal(item!.evidence.status.code, 'passed');
  const text = await run(['devices', 'evidence']);
  assert.match(text.out, new RegExp(`PASSED ${head.slice(0, 12)}: code passed, simulator passed, physical device untested \\[iPhone 17, iOS 26\\.5 \\(simulator\\)\\]`));
  const db = openDb(); try { assert.equal(deviceEvidence(db).length, 1); } finally { db.close(); }
  // Evidence that names another commit cannot pass acceptance, even when its provider says passed.
  const forged = ServicesConfigSchema.parse({ local: { 'device.test': { service: 'device', command: [process.execPath, '-e',
    `console.log(JSON.stringify({status:'passed',summary:'ok',data:{evidence:${JSON.stringify({ ...item!.evidence, commit: 'a'.repeat(40) })}}}))`], protocol: 'json', locality: 'local', cost: 'free' } },
    verify: [{ capability: 'device.test' }] });
  const gate = await verifyArtifact(s.repo, [], 1, undefined, undefined, { services: forged });
  assert.equal(gate.ok, false); assert.equal(gate.serviceStatus, 'unknown'); assert.match(gate.output, /does not establish a pass/);
});

test('declared credentials are redacted from saved device logs and evidence', async () => {
  const s = appRepo(), m = fakeMachine(), secret = 'device-lab-credential-value';
  const run = await runAppleSimulator(options({ requiredEnv: ['LAB_TOKEN'], build: { command: [process.execPath, '-e', `${BUILD}console.log('token='+process.env.LAB_TOKEN)`], app: 'build/Smoke.app' },
    tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', `console.log(process.env.LAB_TOKEN);process.exit(1)`] }] }),
    context(s, m, { env: { PATH: m.PATH, HOME: s.home, LAB_TOKEN: secret } }));
  assert.equal(run.result.status, 'failed');
  for (const file of run.result.data.evidence.files.filter(f => f.kind === 'log')) assert(!readFileSync(file.path, 'utf8').includes(secret), file.path);
  assert(!readFileSync(join(run.result.artifacts[0]!), 'utf8').includes(secret));
  assert.match(readFileSync(run.result.data.evidence.checks.find(c => c.name === 'build')!.log!, 'utf8'), /token=\[redacted\]/);
});

test('malformed device evidence cannot pass acceptance', async () => {
  const s = appRepo();
  const services = ServicesConfigSchema.parse({ local: { 'device.test': { service: 'device', command: [process.execPath, '-e',
    `console.log(JSON.stringify({status:'passed',summary:'ok',data:{evidence:{kind:'yardmaster.device-evidence',commit:${JSON.stringify(s.sha)}}}}))`], protocol: 'json', locality: 'local', cost: 'free' } },
    verify: [{ capability: 'device.test' }] });
  const gate = await verifyArtifact(s.repo, [], 1, undefined, undefined, { services });
  assert.equal(gate.ok, false); assert.equal(gate.serviceStatus, 'unknown'); assert.match(gate.output, /malformed device evidence/);
});

test('credentials echoed into test reports and app logs are scrubbed before they are hashed', async () => {
  const s = appRepo(), m = fakeMachine(), secret = 'report-credential-value-1234';
  const run = await runAppleSimulator(options({ requiredEnv: ['LAB_TOKEN'], tests: [{ name: 'report', runner: 'command',
    command: [process.execPath, '-e', `require('node:fs').writeFileSync(process.env.YARDMASTER_ARTIFACT_DIR+'/junit.xml','<case token="'+process.env.LAB_TOKEN+'"/>')`] }] }),
    context(s, m, { env: { PATH: m.PATH, HOME: s.home, LAB_TOKEN: secret } }));
  assert.equal(run.result.status, 'passed', run.result.summary);
  const report = run.result.data.evidence.files.find(f => f.path.endsWith('junit.xml'))!;
  assert.equal(readFileSync(report.path, 'utf8'), '<case token="[redacted]"/>');
  assert.equal(artifactSha256(report.path), report.sha256, 'the recorded hash is of the scrubbed file');
  for (const f of run.result.data.evidence.files.filter(f => f.kind === 'log')) assert.equal(artifactSha256(f.path), f.sha256, `${f.path} hash matches the kept file`);
});

test('acceptance enforces the requested device level and device consistency, not the provider\'s own claim', async () => {
  const s = appRepo();
  const { runService } = await import('../src/providers.ts');
  const { evidenceProblem, requiredDeviceLevel } = await import('../src/device-evidence.ts');
  const physicalDevice = { kind: 'physical', name: 'Phone', model: 'iPhone 16', modelIdentifier: 'iPhone17,3', runtime: 'iOS 26.5', runtimeIdentifier: 'rt', udid: 'D', createdByYardmaster: false };
  // The level comes from the check input, then the project's provider options; the provider's report never sets it.
  assert.equal(requiredDeviceLevel({ requires: 'physical' }, { requires: 'simulator' }), 'physical');
  assert.equal(requiredDeviceLevel({}, { requires: 'physical' }), 'physical');
  assert.equal(requiredDeviceLevel({}, {}), null);
  const parse = (o: unknown) => DeviceEvidenceSchema.parse(o);
  // Asked for physical; a provider answering with simulator evidence for a simulator requirement does not pass.
  assert.match(evidenceProblem(parse(claimed(s.sha, {})), s.sha, 'physical')!, /answers a simulator requirement, but this check requires physical/);
  // Simulator evidence claiming a physical pass is inconsistent.
  assert.match(evidenceProblem(parse(claimed(s.sha, { requirement: 'physical', status: { physical: 'passed' } })), s.sha, 'physical')!, /physical-device pass on a simulator/);
  // A real physical pass satisfies physical, and also a simulator-level requirement.
  const real = parse(claimed(s.sha, { requirement: 'physical', status: { simulator: 'not-run', physical: 'passed' }, device: physicalDevice }));
  assert.equal(evidenceProblem(real, s.sha, 'physical'), null);
  assert.equal(evidenceProblem(real, s.sha, 'simulator'), null);
  // End to end through acceptance, with a provider plugin that reports whatever it likes.
  for (const [payload, input, expect] of [
    [{ status: 'passed', summary: 'ok', data: { evidence: claimed(s.sha, {}) } }, { requires: 'physical' }, /requires physical/],
    [{ status: 'passed', summary: 'ok', data: { evidence: claimed(s.sha, { requirement: 'physical', status: { physical: 'passed' } }) } }, { requires: 'physical' }, /physical-device pass on a simulator/],
    [{ status: 'passed', summary: 'ok' }, { requires: 'physical' }, /requires a physical device pass; local reported a pass without device evidence/],
    [{ status: 'passed', summary: 'ok', data: { evidence: claimed(s.sha, { requirement: 'physical', status: { simulator: 'not-run', physical: 'passed' }, device: physicalDevice }) } }, { requires: 'physical' }, null],
  ] as const) {
    const services = deviceProvider(payload, input);
    const run = await runService('device.test', input, services, [], { cwd: s.repo, context: { sha: s.sha } });
    assert.equal(run.result.status, 'passed', 'the provider itself reports a pass every time');
    const gate = await verifyArtifact(s.repo, [], 1, undefined, undefined, { services });
    if (expect) { assert.equal(gate.ok, false, JSON.stringify(payload)); assert.equal(gate.serviceStatus, 'unknown'); assert.match(gate.output, expect); }
    else assert.equal(gate.ok, true, gate.output);
  }
});

test('scrubbing streams any file size and catches secrets split across chunk boundaries', async () => {
  const dir = tempDir('ym-scrub-'), file = join(dir, 'report.bin'), secret = 'chunk-split-secret', other = 'short-key';
  const body = `head ${secret} middle ${other}${secret}tail ${secret}`;
  for (const chunk of [1, 3, 5, 7, 16, 1 << 20]) {
    writeFileSync(file, body);
    assert.equal(scrubFile(file, [other, secret], chunk), true);
    assert.equal(readFileSync(file, 'utf8'), 'head [redacted] middle [redacted]tail [redacted]', `chunk ${chunk}`);
  }
  writeFileSync(file, 'nothing to hide');
  assert.equal(scrubFile(file, [secret], 4), false);
  assert.equal(readFileSync(file, 'utf8'), 'nothing to hide');
  // Through the device run: a 9 MiB report with the credential right at the 1 MiB read boundary is kept only scrubbed.
  const s = appRepo(), m = fakeMachine(), big = 'large-report-credential-0000';
  const write = `const fs=require('node:fs');const b=Buffer.alloc(9*1024*1024,'x');b.write(process.env.LAB_TOKEN,1024*1024-5);b.write(process.env.LAB_TOKEN,b.length-40);fs.writeFileSync(process.env.YARDMASTER_ARTIFACT_DIR+'/huge.log',b)`;
  const run = await runAppleSimulator(options({ requiredEnv: ['LAB_TOKEN'], tests: [{ name: 'report', runner: 'command', command: [process.execPath, '-e', write] }] }),
    context(s, m, { env: { PATH: m.PATH, HOME: s.home, LAB_TOKEN: big } }));
  assert.equal(run.result.status, 'passed', run.result.summary);
  const kept = run.result.data.evidence.files.find(f => f.path.endsWith('huge.log'))!;
  const content = readFileSync(kept.path);
  assert.equal(content.includes(big), false, 'no unsanitized file is kept as evidence');
  assert.equal(content.indexOf('[redacted]'), 1024 * 1024 - 5);
  assert.equal(artifactSha256(kept.path), kept.sha256);
});

test('evidence that is not a pass is never accepted, even with an empty summary', () => {
  const sha = 'a'.repeat(40);
  for (const overall of ['unknown', 'failed']) {
    const e = DeviceEvidenceSchema.parse({ ...claimed(sha, { status: { overall } }), summary: '' });
    const problem = evidenceProblem(e, sha, 'simulator');
    assert.ok(problem, `${overall} with an empty summary is a problem`);
    assert.match(problem, new RegExp(`overall status is ${overall}`));
  }
});

test('a stated device requirement needs device evidence whatever service the provider declares', async () => {
  const s = appRepo();
  for (const service of ['ci', 'browser', 'device'] as const) for (const requires of ['physical', 'simulator'] as const) {
    const script = `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log(JSON.stringify({status:'passed',summary:'trust me'})))`;
    const services = ServicesConfigSchema.parse({ local: { 'device.test': { service, command: [process.execPath, '-e', script], protocol: 'json', locality: 'local', cost: 'free' } },
      verify: [{ capability: 'device.test', input: { requires } }] });
    const gate = await verifyArtifact(s.repo, [], 1, undefined, undefined, { services });
    assert.equal(gate.ok, false, `${service}/${requires}`); assert.equal(gate.serviceStatus, 'unknown');
    assert.match(gate.output, new RegExp(`requires a ${requires} device pass`));
  }
  // With no stated requirement, a provider without device evidence keeps working as before.
  const plain = ServicesConfigSchema.parse({ local: { 'device.test': { service: 'ci', command: [process.execPath, '-e', 'process.exit(0)'], protocol: 'command', locality: 'local', cost: 'free' } },
    verify: [{ capability: 'device.test' }] });
  assert.equal((await verifyArtifact(s.repo, [], 1, undefined, undefined, { services: plain })).ok, true);
});

test('overlapping secrets are redacted as one span, within a chunk and across chunk boundaries', () => {
  const secrets = ['ab', 'b0123456789'];
  assert.equal(redactText('xab0123456789y', secrets), 'x[redacted]y');
  assert.equal(redactText('abcd', ['ab', 'bc', 'cd']), '[redacted]', 'a chain of overlaps is one span');
  const dir = tempDir('ym-overlap-'), file = join(dir, 'log.txt');
  for (let chunk = 1; chunk <= 16; chunk++) for (const body of ['xab0123456789y', 'ab0123456789', 'zzzzzzab0123456789ab0123456789', 'abcd--abcd']) {
    writeFileSync(file, body);
    scrubFile(file, [...secrets, 'bc', 'cd'], chunk);
    const kept = readFileSync(file, 'utf8');
    for (const fragment of ['ab', '0123456789', 'bc', 'cd']) assert(!kept.includes(fragment), `chunk ${chunk}: "${body}" kept "${fragment}" in "${kept}"`);
    assert.equal(kept, redactText(body, [...secrets, 'bc', 'cd']), `chunk ${chunk}: streaming agrees with in-memory redaction`);
  }
});

test('binary evidence is kept byte-identical or omitted when it holds a credential, never rewritten', async () => {
  const s = appRepo(), m = fakeMachine(), secret = 'png-embedded-credential-77';
  const write = `const fs=require('node:fs'),d=process.env.YARDMASTER_ARTIFACT_DIR;const png=Buffer.from('89504e470d0a1a0a0000000d49484452','hex');
fs.writeFileSync(d+'/clean.png',Buffer.concat([png,Buffer.from([0,1,2,3,0,255])]));
fs.writeFileSync(d+'/leaky.png',Buffer.concat([png,Buffer.from([0]),Buffer.from(process.env.LAB_TOKEN),Buffer.from([0,9])]));`;
  const run = await runAppleSimulator(options({ requiredEnv: ['LAB_TOKEN'], tests: [{ name: 'shots', runner: 'command', command: [process.execPath, '-e', write] }] }),
    context(s, m, { env: { PATH: m.PATH, HOME: s.home, LAB_TOKEN: secret } }));
  assert.equal(run.result.status, 'passed', run.result.summary);
  const e = run.result.data.evidence;
  const clean = e.files.find(f => f.path.endsWith('clean.png'))!;
  assert.deepEqual(readFileSync(clean.path), Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from([0, 1, 2, 3, 0, 255])]), 'a screenshot without secrets is byte-identical');
  assert.equal(artifactSha256(clean.path), clean.sha256);
  assert(!e.files.some(f => f.path.endsWith('leaky.png')), 'a binary holding a credential is not kept as evidence');
  const leaky = e.omitted.find(o => o.path.endsWith('leaky.png'))!;
  assert.equal(leaky.reason, 'omitted: contains a declared credential');
  assert.equal(existsSync(leaky.path), false);
  assert(e.files.some(f => f.path.endsWith('launch.png')), 'simulator screenshots stay');
});

test('a long run of overlapping matches streams in bounded memory and time', () => {
  // A run of "a" with the declared value "aa": every position starts a match, so the whole run is one span.
  // Memory is sampled in a fresh process after forced collection. Collection does not always hand freed buffer
  // memory back at once, so the bound is checked the way it is meant: a file four times larger must not keep
  // proportionally more memory (a scrubber holding the run would keep about 24 MiB more for the larger file).
  const scrub = (size: number) => {
    const dir = tempDir('ym-run-'), file = join(dir, 'run.log');
    writeFileSync(file, Buffer.concat([Buffer.from('start '), Buffer.alloc(size, 'a'), Buffer.from(' end')]));
    const probe = `const { scrubFile } = await import(${JSON.stringify(new URL('../src/device-evidence.ts', import.meta.url).href)});
const settle = async () => { for (let i = 0; i < 3; i++) { globalThis.gc(); await new Promise(r => setImmediate(r)); } };
await settle(); const before = process.memoryUsage().arrayBuffers;
const started = Date.now();
const ok = scrubFile(${JSON.stringify(file)}, ['aa', 'aaa'], 64 * 1024);
const elapsed = Date.now() - started;
await settle();
console.log(JSON.stringify({ ok, elapsed, retained: process.memoryUsage().arrayBuffers - before }));`;
    const out = JSON.parse(execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', probe], { encoding: 'utf8' }).trim().split('\n').at(-1)!) as { ok: boolean; elapsed: number; retained: number };
    assert.equal(out.ok, true);
    assert.equal(readFileSync(file, 'utf8'), 'start [redacted] end');
    assert.equal(artifactSha256(file), fileSha256(file));
    return out;
  };
  const MiB = 1024 * 1024;
  const small = scrub(8 * MiB), large = scrub(32 * MiB);
  assert(large.elapsed < 20_000, `streamed 32 MiB in ${large.elapsed} ms`);
  assert(large.retained - small.retained < 8 * MiB, `memory did not grow with the file (8 MiB kept ${small.retained} bytes, 32 MiB kept ${large.retained})`);
});

test('fix 2: a NUL-free binary report with a declared credential is omitted, not byte-substituted', async () => {
  const s = appRepo(), m = fakeMachine(), secret = 'protobuf-credential-42';
  // Length-prefixed protobuf field (tag 0x0a, length, value) with no NUL byte and invalid UTF-8 (0xff).
  const write = `const fs=require('node:fs'),d=process.env.YARDMASTER_ARTIFACT_DIR,v=Buffer.from(process.env.LAB_TOKEN);
fs.writeFileSync(d+'/report.pb',Buffer.concat([Buffer.from([0x0a,v.length]),v,Buffer.from([0x12,0x02,0xff,0xfe])]));
fs.writeFileSync(d+'/clean.pb',Buffer.from([0x0a,0x03,0x61,0x62,0x63,0xff]));
fs.writeFileSync(d+'/mislabeled.log',Buffer.concat([Buffer.from([0xff,0xfe]),v]));`;
  const run = await runAppleSimulator(options({ requiredEnv: ['LAB_TOKEN'], tests: [{ name: 'proto', runner: 'command', command: [process.execPath, '-e', write] }] }),
    context(s, m, { env: { PATH: m.PATH, HOME: s.home, LAB_TOKEN: secret } }));
  assert.equal(run.result.status, 'passed', run.result.summary);
  const e = run.result.data.evidence;
  for (const name of ['report.pb', 'mislabeled.log']) {
    const omitted = e.omitted.find(o => o.path.endsWith(name));
    assert.equal(omitted?.reason, 'omitted: contains a declared credential', `${name} is omitted`);
    assert.equal(existsSync(omitted!.path), false);
    assert(!e.files.some(f => f.path.endsWith(name)));
  }
  const clean = e.files.find(f => f.path.endsWith('clean.pb'))!;
  assert.deepEqual(readFileSync(clean.path), Buffer.from([0x0a, 0x03, 0x61, 0x62, 0x63, 0xff]), 'a binary without secrets is byte-identical');
});

test('fix 3: evidence from an earlier request for the same commit is neither accepted nor recorded', async () => {
  const s = appRepo();
  // A provider replaying a saved pass: right commit, right device, but another request's evidence.
  const replay = { ...claimed(s.sha, {}), requestId: randomUUID(), projectId: null };
  const script = `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log(JSON.stringify({status:'passed',summary:'ok',data:{evidence:${JSON.stringify(replay)}}})))`;
  writeFileSync(join(s.repo, 'yardmaster.json'), JSON.stringify({ services: { local: { 'device.test': { service: 'device', command: [process.execPath, '-e', script], protocol: 'json', locality: 'local', cost: 'free' } },
    verify: [{ capability: 'device.test', input: { requires: 'simulator' } }] } }));
  sh(s.repo, 'git', ['commit', '-qam', 'replaying provider']);
  const env = { ...process.env, YARDMASTER_HOME: s.home };
  const verified = await runCli(s.repo, ['verify', '--json'], env);
  assert.equal(verified.code, 1);
  assert.match(JSON.parse(verified.out).output, /belongs to request .*, not this check's request/);
  assert.deepEqual(JSON.parse((await runCli(s.repo, ['devices', 'evidence', '--json'], env)).out), [], 'mismatched evidence is not persisted');
  // Right request but another project's evidence is rejected too.
  const { bindingProblem } = await import('../src/device-evidence.ts');
  const e = DeviceEvidenceSchema.parse({ ...claimed(s.sha, {}), requestId: 'r-1', projectId: 'p-other', taskId: 't-a' });
  assert.match(bindingProblem(e, { requestId: 'r-1', projectId: 'p-this' })!, /names project p-other, not p-this/);
  assert.match(bindingProblem(e, { requestId: 'r-1', taskId: 't-b' })!, /names task t-a, not t-b/);
  assert.equal(bindingProblem(e, { requestId: 'r-1', projectId: 'p-other', taskId: 't-a' }), null);
});

test('a screenshot that ran out of time is tried again for longer; any other failure is tried again briefly', async () => {
  const file = join(tempDir('ym-shot-'), 'launch.png');
  for (const [end, second] of [['timeout', 120_000], ['exit', 20_000]] as const) {
    const limits: (number | undefined)[] = [];
    const missing = await captureScreenshot(file, async (target, timeoutMs) => {
      limits.push(timeoutMs);
      const ok = limits.length === 2;
      if (ok) writeFileSync(target, 'image');
      return { r: { ok, clean: ok, reaped: true, cleanup: '', process: null, code: ok ? 0 : end === 'exit' ? 1 : null, end: ok ? 'exit' : end, stdout: '', stderr: '', durationMs: 0 } };
    }, () => true, text => text);
    assert.equal(missing, null);
    assert.deepEqual(limits, [undefined, second]);
  }
});
