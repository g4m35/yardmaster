import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, sh, tempDir, until } from './helpers.ts';
import { appRepo, assertForeignUntouched, BUILD, cli, context, created, devices, fakeMachine, FOREIGN, leasesNow, options, runCli, SMOKE } from './devices-helpers.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { runAppleSimulator } from '../src/device-provider.ts';
import { acquireLease, reapLeases } from '../src/leases.ts';
import { cleanupOwnedSimulators, exec, hostCleanup } from '../src/simctl.ts';
import { linuxAvailableMb, meminfoAvailableMb, memoryHold, type MemorySample } from '../src/machine-pressure.ts';
import { WorkerLoop } from '../src/worker.ts';
import { Semaphore } from '../src/runner.ts';
import { Hub } from '../src/hub.ts';
import { machineId } from '../src/paths.ts';
import type { Client } from '../src/api.ts';

// Waits until told to stop, and exits by itself if its parent disappears (so a killed holder leaves nothing behind).
const hang = (marker: string) => `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},process.env.YARDMASTER_DEVICE_UDID||'held');const p=process.ppid;setInterval(()=>{if(process.ppid!==p)process.exit(0)},100);setTimeout(()=>process.exit(0),60000);`;

function insertLease(over: { pid: number; procStarted: number | null; bootId: string | null; expiresAt: number; owned?: unknown[] }) {
  const db = openDb();
  try {
    db.prepare(`INSERT INTO resource_leases (id, pool, state, holder, host, pid, proc_started, boot_id, queued_at, acquired_at, expires_at, owned)
      VALUES (?, 'simulator', 'held', 'old-holder', ?, ?, ?, ?, ?, ?, ?, ?)`).run(`l-${randomUUID()}`, machineId(), over.pid, over.procStarted, over.bootId,
      Date.now(), Date.now(), over.expiresAt, JSON.stringify(over.owned ?? []));
  } finally { db.close(); }
  return leasesNow().at(-1)!;
}

test('two projects contend for one simulator slot in queue order without overlapping', async () => {
  const s = appRepo(), m = fakeMachine();
  const other = join(s.root, 'second-project'); mkdirSync(other);
  sh(other, 'git', ['init', '-q', '-b', 'main']); writeFileSync(join(other, '.gitignore'), 'build/\n');
  sh(other, 'git', ['add', '-A']); sh(other, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'second']);
  const slow = options({ tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', `${SMOKE}setTimeout(()=>{},700)`] }] });
  const waits: string[] = [];
  const [a, b] = await Promise.all([
    runAppleSimulator(slow, context(s, m, { context: { sha: s.sha, projectId: 'p-one' } })),
    runAppleSimulator(slow, { ...context({ ...s, repo: other, sha: sh(other, 'git', ['rev-parse', 'HEAD']) }, m, { context: { sha: sh(other, 'git', ['rev-parse', 'HEAD']), projectId: 'p-two' } }) }),
    until(() => leasesNow(), leases => { for (const l of leases) if (l.state === 'waiting') waits.push(l.projectId!); return leases.some(l => l.state === 'waiting'); }, 20_000, 'a queued contender'),
  ]);
  assert.equal(a.result.status, 'passed', a.result.summary); assert.equal(b.result.status, 'passed', b.result.summary);
  const [first, second] = [a.result.data.evidence.lease!, b.result.data.evidence.lease!].sort((x, y) => x.acquiredAt! - y.acquiredAt!);
  assert(first.releasedAt! <= second.acquiredAt!, 'the second project started only after the first released its slot');
  assert(second.waitedMs > 0);
  // Each simulator's create..delete window is disjoint from the other's.
  const window = (udid: string) => m.log().filter(e => e.args.includes(udid)).map(e => e.t);
  const [wa, wb] = [window(a.result.data.evidence.device!.udid), window(b.result.data.evidence.device!.udid)];
  assert(Math.max(...wa) < Math.min(...wb) || Math.max(...wb) < Math.min(...wa));
  assert(waits.length > 0); assertForeignUntouched(m);
});

test('cancellation stops the test, deletes only the simulator it created and releases the lease', async () => {
  const s = appRepo(), m = fakeMachine(), marker = join(s.home, 'test-started');
  const abort = new AbortController();
  const running = runAppleSimulator(options({ tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', hang(marker)] }] }), context(s, m, { signal: abort.signal }));
  await until(() => existsSync(marker), Boolean, 20_000, 'the test to start');
  const udid = readFileSync(marker, 'utf8');
  assert.equal(leasesNow()[0]!.owned[0]!.udid, udid, 'the lease records what it created before the test runs');
  abort.abort('canceled by test');
  const run = await running;
  assert.equal(run.result.status, 'unknown'); assert.match(run.result.summary, /canceled/);
  assert.equal(run.result.data.evidence.checks.find(c => c.name === 'smoke')!.status, 'unknown');
  assert.equal(run.execution.reaped, true);
  assert.deepEqual(m.state().devices.map(d => d.udid), [FOREIGN.udid]);
  assert.equal(leasesNow().length, 0); assertForeignUntouched(m);
});

test('a crashed holder is detected by PID and start identity; reaping cleans only its recorded simulator', async () => {
  const s = appRepo(), m = fakeMachine(), marker = join(s.home, 'crash-test-started');
  writeFileSync(join(s.repo, 'yardmaster.json'), JSON.stringify({ services: {
    providers: { 'apple-simulator': { options: { bundleId: 'dev.yardmaster.smoke', build: { command: [process.execPath, '-e', BUILD], app: 'build/Smoke.app' },
      tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', hang(marker)] }] } } },
    routes: { 'device.test': { prefer: ['apple-simulator'] } } } }));
  sh(s.repo, 'git', ['add', '-A']); sh(s.repo, 'git', ['commit', '-q', '-m', 'device config']);
  const child = spawn(process.execPath, [cli, 'providers', 'run', 'device.test', '--json'], { cwd: s.repo, env: { ...process.env, PATH: m.PATH, YARDMASTER_HOME: s.home }, stdio: 'ignore' });
  try {
    await until(() => existsSync(marker), Boolean, 30_000, 'the CLI holder to start its test');
    const held = leasesNow().find(l => l.pool === 'simulator')!;
    assert.equal(held.state, 'held'); assert.equal(held.pid, child.pid);
    assert.equal(held.owned[0]!.udid, readFileSync(marker, 'utf8'));
    // A live holder is never reaped.
    assert.deepEqual(await reapLeases(hostCleanup({ PATH: m.PATH })), []);
    child.kill('SIGKILL');
    await new Promise(resolve => child.once('exit', resolve));
    const reap = spawn(process.execPath, [cli, 'devices', 'reap', '--json'], { cwd: s.repo, env: { ...process.env, PATH: m.PATH, YARDMASTER_HOME: s.home } });
    let out = ''; reap.stdout.on('data', chunk => { out += chunk; });
    await new Promise(resolve => reap.once('exit', resolve));
    const results = JSON.parse(out) as { outcome: string; pool: string }[];
    assert.deepEqual(results.map(r => `${r.pool}:${r.outcome}`), ['simulator:released']);
    assert.deepEqual(m.state().devices.map(d => d.udid), [FOREIGN.udid]);
    assert.equal(leasesNow().length, 0); assertForeignUntouched(m);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});

test('an expired lease of a live holder keeps its slot; only a dead holder identity frees it and its simulator', async () => {
  const s = appRepo(), m = fakeMachine();
  const cleanup = hostCleanup({ PATH: m.PATH });
  const build = await acquireLease({ pool: 'build', capacity: 1, holder: 'stalled-build', ttlMs: 60_000, waitMs: 0, cleanup });
  const sim = await acquireLease({ pool: 'simulator', capacity: 1, holder: 'stalled-test', ttlMs: 60_000, waitMs: 0, cleanup });
  assert(build.lease && sim.lease);
  const name = 'ym-expired-0001';
  sim.lease.own({ kind: 'simulator', name, udid: null });
  sh(s.repo, join(m.bin, 'xcrun'), ['simctl', 'create', name, 'com.apple.CoreSimulator.SimDeviceType.iPhone-17', 'com.apple.CoreSimulator.SimRuntime.iOS-26-5']);
  // A stalled or suspended controller stops renewing, but its process (and its xcodebuild) is still alive.
  const expire = () => { const db = openDb(); try { db.prepare('UPDATE resource_leases SET expires_at = ?').run(Date.now() - 1000); } finally { db.close(); } };
  expire();
  assert.deepEqual(await reapLeases(cleanup), [], 'expiry alone is not proof of death');
  assert.equal(build.lease.holds(), true); assert.equal(sim.lease.holds(), true);
  const contender = await acquireLease({ pool: 'build', capacity: 1, holder: 'next', ttlMs: 60_000, waitMs: 300, pollMs: 250, cleanup });
  assert.equal(contender.lease, null, 'nobody else gets the build slot while its holder lives');
  assert.equal(m.state().devices.length, 2, 'the live holder keeps its simulator');
  // Once the recorded holder identity is dead, the slot is reclaimed and only its recorded simulator removed.
  const dead = spawn(process.execPath, ['-e', '']); await new Promise(resolve => dead.once('exit', resolve));
  const db = openDb(); try { db.prepare('UPDATE resource_leases SET pid = ?, proc_started = NULL').run(dead.pid!); } finally { db.close(); }
  const results = await reapLeases(cleanup);
  assert.deepEqual(results.map(r => `${r.pool}:${r.outcome}`).sort(), ['build:released', 'simulator:released']);
  assert.deepEqual(m.state().devices.map(d => d.udid), [FOREIGN.udid]);
  assertForeignUntouched(m);
});

test('cleanup refuses a recorded UDID whose simulator no longer carries the recorded name', async () => {
  const s = appRepo(), m = fakeMachine();
  const r = await cleanupOwnedSimulators({ xcrun: join(m.bin, 'xcrun'), cwd: s.repo, env: { PATH: m.PATH } }, [{ kind: 'simulator', name: 'ym-not-the-foreign-one', udid: FOREIGN.udid }]);
  assert.equal(r.ok, false); assert.match(r.detail, /left untouched/);
  assertForeignUntouched(m);
});

test('memory pressure holds heavy device work before any simulator is created, then admits it', async () => {
  const s = appRepo(), m = fakeMachine();
  const warn = async (): Promise<MemorySample> => ({ availableMb: 9000, pressure: 'warn', sampledAt: Date.now() });
  const held = await runAppleSimulator(options(), context(s, m, { sampleMemory: warn, devices: devices({ waitMinutes: 0 }) }));
  assert.equal(held.result.status, 'unknown'); assert.match(held.result.summary, /memory pressure is warn/);
  assert.equal(created(m).length, 0); assert.equal(leasesNow().length, 0);
  let calls = 0;
  const easing = async (): Promise<MemorySample> => ({ availableMb: 9000, pressure: ++calls > 3 ? 'normal' : 'critical', sampledAt: Date.now() });
  const admitted = await runAppleSimulator(options(), context(s, m, { sampleMemory: easing }));
  assert.equal(admitted.result.status, 'passed', admitted.result.summary);
  assert(admitted.result.data.evidence.lease!.waitedMs > 0);
  assert.equal(memoryHold({ availableMb: 500, pressure: 'normal', sampledAt: 0 }, { minFreeMemMb: 1024, holdAtPressure: 'critical' }), '500 MB memory available (minimum 1024 MB)');
  assert.equal(memoryHold({ availableMb: 9000, pressure: 'warn', sampledAt: 0 }, { minFreeMemMb: 0, holdAtPressure: 'off' }), null);
});

test('the first task waits for memory pressure, not only tasks after one is already running', async () => {
  const s = sandbox();
  const calls: string[] = [];
  const client = new Proxy({}, { get: (_t, name: string) => name === 'then' ? undefined : async () => { calls.push(name); return null; } }) as Client;
  let pressure: MemorySample['pressure'] = 'critical';
  const loop = new WorkerLoop({ client, machineId: 'm-admission', repos: () => ({}), agents: () => ['mock'], localConfig: () => loadConfig(s.repo),
    verifySlots: new Semaphore(1), loadPerCpu: () => 0, sampleMemory: async () => ({ availableMb: 9000, pressure, sampledAt: Date.now() }) });
  await loop.tick();
  assert.equal(loop.active.size, 0);
  assert(!calls.includes('worker.claim'), 'no claim while memory pressure is critical');
  assert(calls.includes('task.event'));
  pressure = 'normal';
  await loop.tick();
  assert(calls.includes('worker.claim'));
});

test('a high load average does not hold the first task, so a busy machine with nothing running still makes progress', async () => {
  const s = sandbox({ resources: { maxLoadPerCpu: 0.9, minFreeMemMb: 0 } });
  const calls: string[] = [];
  const client = new Proxy({}, { get: (_t, name: string) => name === 'then' ? undefined : async () => { calls.push(name); return null; } }) as Client;
  const loop = new WorkerLoop({ client, machineId: 'm-load', repos: () => ({}), agents: () => ['mock'], localConfig: () => loadConfig(s.repo),
    verifySlots: new Semaphore(1), loadPerCpu: () => 20, sampleMemory: async () => ({ availableMb: 9000, pressure: 'normal', sampledAt: Date.now() }) });
  await loop.tick();
  assert(calls.includes('worker.claim'), 'an idle machine claims work even when its load average is high');
  assert(!calls.includes('task.event'), 'no busy notice while nothing is running');
});

test('a worker with a task running still holds further work under high load', async () => {
  const s = sandbox({ resources: { maxLoadPerCpu: 0.9, minFreeMemMb: 0 } });
  const calls: string[] = [];
  const client = new Proxy({}, { get: (_t, name: string) => name === 'then' ? undefined : async () => { calls.push(name); return null; } }) as Client;
  const loop = new WorkerLoop({ client, machineId: 'm-busy', repos: () => ({}), agents: () => ['mock'], localConfig: () => loadConfig(s.repo),
    verifySlots: new Semaphore(1), loadPerCpu: () => 20, sampleMemory: async () => ({ availableMb: 9000, pressure: 'normal', sampledAt: Date.now() }) });
  (loop.active as unknown as Map<string, unknown>).set('t-running', { task: { id: 't-running' }, agent: 'mock' });
  await loop.tick();
  assert(!calls.includes('worker.claim'), 'one running task under load 20/cpu must not admit another (maxParallel is 3)');
  assert(calls.includes('task.event'), 'the busy notice explains the hold');
});

test('a process held for recovery is not idle: high load still holds new work', async () => {
  const s = sandbox({ resources: { maxLoadPerCpu: 0.9, minFreeMemMb: 0 } });
  const calls: string[] = [];
  const client = new Proxy({}, { get: (_t, name: string) => name === 'then' ? undefined : async () => { calls.push(name); return null; } }) as Client;
  const loop = new WorkerLoop({ client, machineId: 'm-held', repos: () => ({}), agents: () => ['mock'], localConfig: () => loadConfig(s.repo),
    verifySlots: new Semaphore(1), loadPerCpu: () => 20, sampleMemory: async () => ({ availableMb: 9000, pressure: 'normal', sampledAt: Date.now() }) });
  // Recovery leaves a process it could not confirm stopped here; it may still be running.
  (loop as unknown as { held: Set<string> }).held = new Set(['t-unconfirmed']);
  await loop.tick();
  assert(!calls.includes('worker.claim'), 'no claim while a held process may still be running under high load');
});

test('leases survive hub restarts: a live holder keeps its slot, a crashed one is freed by the next hub', async () => {
  const s = appRepo(), marker = join(s.home, 'holder-ready'), release = join(s.home, 'holder-release');
  const wait = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},'1');const p=process.ppid;setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})||process.ppid!==p)process.exit(0)},50);`;
  const holder = spawn(process.execPath, [cli, 'devices', 'lease', 'simulator', '--wait-minutes', '0', '--', process.execPath, '-e', wait],
    { cwd: s.repo, env: { ...process.env, YARDMASTER_HOME: s.home }, stdio: 'ignore' });
  const contend = () => acquireLease({ pool: 'simulator', capacity: 1, holder: 'other-project', projectId: 'p-other', ttlMs: 60_000, waitMs: 200, pollMs: 50, cleanup: async () => ({ ok: true, detail: '' }) });
  try {
    await until(() => existsSync(marker), Boolean, 30_000, 'the CLI to hold a lease');
    for (const round of [1, 2]) {
      const hub = new Hub({ token: 'fixture', machineId: `m-hub-${round}`, includeMock: true, port: 0, quiet: true, tickMs: 60_000 });
      await hub.start();
      try {
        const status = await hub.client['devices.status']({});
        assert.equal(status.leases.filter(l => l.state === 'held').length, 1, `restart ${round} keeps the live holder's lease`);
        const blocked = await contend();
        assert.equal(blocked.lease, null);
        assert.match((blocked as { reason: string }).reason, /queue position 1/);
      } finally { await hub.stop(); hub.coord.db.close(); }
    }
    holder.kill('SIGKILL');
    await new Promise(resolve => holder.once('exit', resolve));
    const hub = new Hub({ token: 'fixture', machineId: 'm-hub-3', includeMock: true, port: 0, quiet: true, tickMs: 60_000 });
    await hub.start();
    try {
      assert.equal(leasesNow().length, 0, 'the hub start reaped the crashed holder');
      assert(hub.coord.eventsSince(0, null, 50).some(e => e.kind === 'device.lease_reaped'));
      const granted = await contend();
      assert(granted.lease); granted.lease.release();
    } finally { await hub.stop(); hub.coord.db.close(); }
  } finally { writeFileSync(release, '1'); if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL'); }
});

test('a project cannot raise the machine-wide simulator limit set in the global config', async () => {
  const s = appRepo({ devices: { holdAtPressure: 'off', minFreeMemMb: 0, limits: { simulator: 1 } } }), m = fakeMachine();
  writeFileSync(join(s.repo, 'yardmaster.json'), JSON.stringify({ verify: ['node check.mjs'], devices: { limits: { simulator: 2 }, waitMinutes: 0 } }));
  sh(s.repo, 'git', ['commit', '-qam', 'project asks for two simulators']);
  const other = await acquireLease({ pool: 'simulator', capacity: 1, holder: 'other-project', ttlMs: 60_000, waitMs: 0, cleanup: async () => ({ ok: true, detail: '' }) });
  assert(other.lease);
  try {
    const run = await runAppleSimulator(options(), { ...context(s, m), devices: undefined });
    assert.equal(run.result.status, 'unknown');
    assert.match(run.result.summary, /No simulator slot: waiting in queue position 1/);
    assert.equal(created(m).length, 0);
  } finally { other.lease.release(); }
});

test('two reapers racing over one crashed holder clean its simulator once', async () => {
  appRepo();
  const dead = spawn(process.execPath, ['-e', '']); await new Promise(resolve => dead.once('exit', resolve));
  const db = openDb();
  try {
    db.prepare(`INSERT INTO resource_leases (id, pool, state, holder, host, pid, proc_started, queued_at, acquired_at, expires_at, owned)
      VALUES ('l-crashed', 'simulator', 'held', 'gone', ?, ?, NULL, ?, ?, ?, ?)`).run((await import('../src/paths.ts')).machineId(), dead.pid!, Date.now(), Date.now(), Date.now() + 60_000,
      JSON.stringify([{ kind: 'simulator', name: 'ym-crashed-0001', udid: null }]));
  } finally { db.close(); }
  let cleanups = 0;
  const cleanup = async () => { cleanups++; await new Promise(resolve => setTimeout(resolve, 100)); return { ok: true, detail: 'removed' }; };
  const results = (await Promise.all([reapLeases(cleanup), reapLeases(cleanup)])).flat();
  assert.equal(cleanups, 1);
  assert.deepEqual(results.map(r => r.outcome), ['released']);
  assert.equal(leasesNow().length, 0);
});

test('Linux admission counts reclaimable cache through MemAvailable, not only free pages', () => {
  // A healthy machine whose RAM is mostly page cache: about 403 MB "free" but 11.3 GB available.
  const available = linuxAvailableMb(join(import.meta.dirname, 'fixtures/meminfo-cache-heavy.txt'))!;
  assert.equal(Math.round(available), 11596);
  assert.equal(memoryHold({ availableMb: available, pressure: null, sampledAt: 0 }, { minFreeMemMb: 1024, holdAtPressure: 'critical' }), null);
  assert.notEqual(memoryHold({ availableMb: 412880 / 1024, pressure: null, sampledAt: 0 }, { minFreeMemMb: 1024, holdAtPressure: 'critical' }), null, 'free pages alone would hold all work');
  assert.equal(meminfoAvailableMb('MemTotal: 1 kB\nMemFree: 1 kB\n'), null, 'old kernels without MemAvailable fall back to freemem');
  assert.equal(linuxAvailableMb(join(import.meta.dirname, 'fixtures/no-such-meminfo')), null);
});

test('device commands re-inspect cleanup that could not be verified before reporting it unconfirmed', async () => {
  appRepo();
  // A ps whose process census fails, like an ownership inspection missing its deadline on a loaded machine.
  const bin = tempDir('ym-slow-ps-'), flag = join(bin, 'failures');
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "-U" ]; then n=$(cat "${flag}" 2>/dev/null || echo 0); if [ "$n" -gt 0 ]; then echo $((n - 1)) > "${flag}"; exit 1; fi; fi; done\nexec /bin/ps "$@"\n`, { mode: 0o755 });
  const previous = process.env.PATH; process.env.PATH = `${bin}:${previous}`;
  try {
    const ctx = { cwd: bin, env: { PATH: process.env.PATH, HOME: process.env.HOME } };
    writeFileSync(flag, '1');
    const once = await exec(ctx, process.execPath, ['-e', ''], { timeoutMs: 30_000, reinspectDelayMs: 10 });
    assert.equal(once.reaped, true, `a single failed inspection is re-checked: ${once.cleanup}`);
    assert.equal(once.cleanup, ''); assert.equal(once.ok, true);
    writeFileSync(flag, '99');
    const always = await exec(ctx, process.execPath, ['-e', ''], { timeoutMs: 30_000, reinspectDelayMs: 10 });
    assert.equal(always.reaped, false, 'inspection that never completes stays unconfirmed');
    assert.match(always.cleanup, /^unverified/);
  } finally { process.env.PATH = previous; }
});

test('no lease is granted without a readable holder start time', { skip: process.platform === 'linux' && 'Linux reads start times from /proc, without ps' }, async () => {
  const s = appRepo();
  const bin = tempDir('ym-no-lstart-');
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\nif [ "$1" = "-o" ] && [ "$2" = "lstart=" ]; then exit 1; fi\nexec /bin/ps "$@"\n', { mode: 0o755 });
  const r = await runCli(s.repo, ['devices', 'lease', 'build', '--wait-minutes', '0', '--', process.execPath, '-e', ''], { ...process.env, PATH: `${bin}:${process.env.PATH}`, YARDMASTER_HOME: s.home });
  assert.equal(r.code, 1);
  assert.match(r.err, /Cannot read this process's start time, so it cannot hold a device lease safely/);
  assert.equal(leasesNow().length, 0, 'nothing was recorded without an identity');
});

test('a holder PID from an earlier boot is never treated as alive, even if the PID is in use now', async () => {
  appRepo(); const m = fakeMachine();
  const { selfIdentity } = await import('../src/leases.ts');
  const me = await selfIdentity();
  assert.ok(me.bootId, 'this platform reports a boot identity');
  const name = 'ym-old-boot-0001';
  execFileSync(join(m.bin, 'xcrun'), ['simctl', 'create', name, 'com.apple.CoreSimulator.SimDeviceType.iPhone-17', 'com.apple.CoreSimulator.SimRuntime.iOS-26-5']);
  // Same PID and start time as a live process (this one), but recorded during a previous boot.
  insertLease({ pid: me.pid, procStarted: me.startedAt, bootId: 'previous-boot', expiresAt: Date.now() + 60_000, owned: [{ kind: 'simulator', name, udid: null }] });
  const results = await reapLeases(hostCleanup({ PATH: m.PATH }));
  assert.deepEqual(results.map(r => r.outcome), ['released']);
  assert.deepEqual(m.state().devices.map(d => d.udid), [FOREIGN.udid]);
  assertForeignUntouched(m);
});

test('owners can recover a stale claim whose holder cannot be identified; verifiable holders are refused', async () => {
  const s = appRepo(), m = fakeMachine();
  const env = { ...process.env, PATH: m.PATH, YARDMASTER_HOME: s.home };
  const name = 'ym-unidentified-01';
  execFileSync(join(m.bin, 'xcrun'), ['simctl', 'create', name, 'com.apple.CoreSimulator.SimDeviceType.iPhone-17', 'com.apple.CoreSimulator.SimRuntime.iOS-26-5']);
  // A legacy claim with no start identity on a PID that is in use (this test process): never presumed dead.
  const stale = insertLease({ pid: process.pid, procStarted: null, bootId: null, expiresAt: Date.now() - 1000, owned: [{ kind: 'simulator', name, udid: null }] });
  assert.deepEqual(await reapLeases(hostCleanup({ PATH: m.PATH })), [], 'an unverifiable holder is not reaped automatically');
  const short = await runCli(s.repo, ['devices', 'recover', stale.id, '--note', 'short'], env);
  assert.equal(short.code, 1);
  const recovered = await runCli(s.repo, ['devices', 'recover', stale.id, '--note', 'host rebooted; old controller is gone', '--json'], env);
  assert.equal(recovered.code, 0, recovered.err);
  assert.equal(JSON.parse(recovered.out).outcome, 'released');
  assert.equal(leasesNow().length, 0);
  assert.deepEqual(m.state().devices.map(d => d.udid), [FOREIGN.udid], 'only the recorded simulator was deleted');
  assertForeignUntouched(m);
  // A verifiable live holder, and a lease still being renewed, are refused.
  const { selfIdentity } = await import('../src/leases.ts');
  const me = await selfIdentity();
  const live = insertLease({ pid: me.pid, procStarted: me.startedAt, bootId: me.bootId, expiresAt: Date.now() - 1000 });
  assert.match((await runCli(s.repo, ['devices', 'recover', live.id, '--note', 'trying to take a live slot'], env)).err, /is alive with the recorded identity; stop it first/);
  const fresh = insertLease({ pid: process.pid, procStarted: null, bootId: null, expiresAt: Date.now() + 60_000 });
  assert.match((await runCli(s.repo, ['devices', 'recover', fresh.id, '--note', 'trying to take a renewed slot'], env)).err, /still being renewed/);
});

test('reaping an empty lease table needs no process identity, so Yardmaster runs where ps is unavailable', async () => {
  const s = appRepo();
  const bin = tempDir('ym-no-ps-');
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const r = await runCli(s.repo, ['devices', 'reap', '--json'], { ...process.env, PATH: `${bin}:${process.env.PATH}`, YARDMASTER_HOME: s.home });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), []);
});

test('Linux start times come from /proc/<pid>/stat, even with spaces and parentheses in the command name', async () => {
  const { procStartMs } = await import('../src/leases.ts');
  // pid (comm) state ppid ... field 22 (starttime) = 123456 ticks after boot.
  const fields = ['S', '1', ...Array.from({ length: 17 }, (_, i) => String(i + 10)), '123456', '0', '0'];
  const stat = `4242 (node (worker) x) ${fields.join(' ')}`;
  assert.equal(procStartMs(stat, 1_794_700_000), 1_794_700_000_000 + 1_234_560);
  assert.equal(procStartMs('4242 (broken)', 1_794_700_000), null);
  if (process.platform === 'linux') {
    const { selfIdentity } = await import('../src/leases.ts');
    const me = await selfIdentity();
    assert.ok(Math.abs(me.startedAt! - (Date.now() - process.uptime() * 1000)) < 5000, 'this process started about when Node says it did');
  }
});
