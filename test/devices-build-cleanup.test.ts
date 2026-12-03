import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './helpers.ts';
import { appRepo, context, created, fakeMachine, leasesNow, options, runCli } from './devices-helpers.ts';
import { runAppleSimulator } from '../src/device-provider.ts';
import { acquireLease, reapLeases } from '../src/leases.ts';
import { hostCleanup } from '../src/simctl.ts';

/** A ps whose process census fails while `flag` holds a positive count: ownership inspection then cannot complete. */
function failingCensus(flag: string, failures: number) {
  const bin = tempDir('ym-census-');
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "-U" ]; then n=$(cat "${flag}" 2>/dev/null || echo 0); if [ "$n" -gt 0 ]; then echo $((n - 1)) > "${flag}"; exit 1; fi; fi; done\nexec /bin/ps "$@"\n`, { mode: 0o755 });
  writeFileSync(flag, String(failures));
  return bin;
}

test('fix 1: a build not confirmed stopped keeps its build slot until the reaper confirms it gone', async () => {
  const s = appRepo(), m = fakeMachine(), flag = join(s.home, 'census-failures');
  // The census fake goes in front of the fake Xcode: ownership inspection reads ps -U (both Linux and macOS).
  const census = failingCensus(flag, 1_000_000);
  const previous = process.env.PATH; process.env.PATH = `${census}:${m.PATH}`;
  try {
    const run = await runAppleSimulator(options(), context(s, m, { reinspectDelayMs: 10, env: { PATH: process.env.PATH, HOME: s.home } }));
    // The build really ran (it needs the fake xcrun), and only its cleanup is unconfirmed.
    assert.equal(run.result.data.evidence.checks.find(c => c.name === 'build')?.status, 'unknown');
    assert.match(run.result.data.evidence.checks.find(c => c.name === 'build')!.detail, /process cleanup unverified/);
    assert.equal(run.result.status, 'unknown'); assert.equal(run.execution.reaped, false);
    const held = leasesNow().find(l => l.pool === 'build')!;
    assert.equal(held.state, 'cleanup_failed', 'the slot is not released');
    assert.equal(held.owned.length, 1); assert.equal(held.owned[0]!.kind, 'process');
    assert.equal(created(m).length, 0, 'no simulator for a build that may still be running');
    // The recorded process is the only resource: an empty simulator list must not let the reaper free it.
    const blocked = await acquireLease({ pool: 'build', capacity: 1, holder: 'other-project', ttlMs: 60_000, waitMs: 4000, pollMs: 250, cleanup: hostCleanup({ PATH: m.PATH }) });
    assert.equal(blocked.lease, null, 'a contender waits while the build is not confirmed stopped');
    // Once inspection works again the reaper confirms the process is gone, and the contender gets the slot.
    writeFileSync(flag, '0');
    const granted = await acquireLease({ pool: 'build', capacity: 1, holder: 'other-project', ttlMs: 60_000, waitMs: 20_000, pollMs: 250, cleanup: hostCleanup({ PATH: m.PATH }) });
    assert(granted.lease, 'the slot is freed after the recorded process is confirmed stopped');
    granted.lease.release();
  } finally { process.env.PATH = previous; }
});

test('fix 1: ym devices lease keeps its slot when its command is not confirmed stopped', async () => {
  const s = appRepo(), flag = join(s.home, 'census-failures');
  const bin = failingCensus(flag, 1_000_000);
  const r = await runCli(s.repo, ['devices', 'lease', 'build', '--wait-minutes', '0', '--', process.execPath, '-e', ''], { ...process.env, PATH: `${bin}:${process.env.PATH}`, YARDMASTER_HOME: s.home });
  assert.match(r.err, /could not be confirmed stopped\. Its build slot stays held/);
  const held = leasesNow();
  assert.equal(held.length, 1); assert.equal(held[0]!.state, 'cleanup_failed'); assert.equal(held[0]!.owned[0]!.kind, 'process');
  assert.deepEqual(await reapLeases(async () => ({ ok: true, detail: '' }), Date.now() + 10_000).then(rs => rs.map(x => x.outcome)), ['released'],
    'the reaper frees it once the recorded process is confirmed gone (ps works again in this process)');
});
