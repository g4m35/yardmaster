import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, sh, tempDir } from './helpers.ts';
import { resolveConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { AppleSimulatorOptionsSchema, type DeviceRunContext } from '../src/device-provider.ts';
import { listLeases } from '../src/leases.ts';
import type { MemorySample } from '../src/machine-pressure.ts';

export const cli = join(import.meta.dirname, '../src/cli.ts');
/** Another session's booted simulator. Nothing in these tests may touch it. */
export const FOREIGN = { udid: 'F0F0F0F0-0000-4000-8000-000000000001', name: 'iPhone 17', state: 'Booted', installed: [] as string[] };
const normal = async (): Promise<MemorySample> => ({ availableMb: 8000, pressure: 'normal', sampledAt: Date.now() });

export function fakeMachine(screenshotFailures = 0, createUdid?: string) {
  const bin = tempDir('ym-fake-xcrun-');
  copyFileSync(join(import.meta.dirname, 'fixtures/fake-xcrun.mjs'), join(bin, 'fake-xcrun.mjs'));
  writeFileSync(join(bin, 'xcrun'), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'fake-xcrun.mjs')}" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'sim-state.json'), JSON.stringify({ devices: [FOREIGN], config: { screenshotFailures, ...(createUdid ? { createUdid } : {}) } }));
  const PATH = `${bin}:${process.env.PATH}`;
  return { bin, PATH,
    state: () => JSON.parse(readFileSync(join(bin, 'sim-state.json'), 'utf8')) as { devices: typeof FOREIGN[]; config: { fail?: string; screenshotFailures: number } },
    log: () => existsSync(join(bin, 'sim-log.jsonl')) ? readFileSync(join(bin, 'sim-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { t: number; args: string[] }) : [],
    fail(cmd: string) { const s = this.state(); s.config.fail = cmd; writeFileSync(join(bin, 'sim-state.json'), JSON.stringify(s)); } };
}
export function assertForeignUntouched(m: ReturnType<typeof fakeMachine>) {
  assert.deepEqual(m.state().devices.find(d => d.udid === FOREIGN.udid), FOREIGN);
  assert(!m.log().some(entry => entry.args.includes(FOREIGN.udid)), 'no command ever named the foreign simulator');
}

export const BUILD = `const fs=require('node:fs');fs.mkdirSync('build/Smoke.app',{recursive:true});fs.writeFileSync('build/Smoke.app/Smoke','binary for '+require('node:child_process').execSync('git rev-parse HEAD'));fs.appendFileSync(process.env.BUILD_COUNT||'/dev/null','b');`;
export const SMOKE = `const fs=require('node:fs');if(!/^[0-9A-F-]{36}$/.test(process.env.YARDMASTER_DEVICE_UDID)||process.env.YARDMASTER_DEVICE_UDID===${JSON.stringify(FOREIGN.udid)})process.exit(9);fs.writeFileSync(process.env.YARDMASTER_ARTIFACT_DIR+'/smoke.txt',process.env.YARDMASTER_BUNDLE_ID);`;

export function appRepo(extra: Record<string, unknown> = {}) {
  const s = sandbox({ devices: { holdAtPressure: 'off', minFreeMemMb: 0, waitMinutes: 1 }, ...extra });
  writeFileSync(join(s.repo, '.gitignore'), 'build/\n');
  sh(s.repo, 'git', ['add', '-A']); sh(s.repo, 'git', ['commit', '-q', '-m', 'ignore build output']);
  return { ...s, sha: sh(s.repo, 'git', ['rev-parse', 'HEAD']) };
}
export const options = (over: Record<string, unknown> = {}) => AppleSimulatorOptionsSchema.parse({ bundleId: 'dev.yardmaster.smoke',
  build: { command: [process.execPath, '-e', BUILD], app: 'build/Smoke.app' },
  tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', SMOKE] }], ...over });
export const devices = (over: Record<string, unknown> = {}) => resolveConfig([{ devices: { minFreeMemMb: 0, waitMinutes: 1, ...over } }]).devices;
export function context(s: { repo: string; home: string; sha: string }, m: ReturnType<typeof fakeMachine>, over: Partial<DeviceRunContext> = {}): DeviceRunContext {
  const evidenceDir = join(s.home, 'evidence-' + randomUUID()); mkdirSync(evidenceDir, { recursive: true });
  return { cwd: s.repo, env: { PATH: m.PATH, HOME: s.home }, evidenceDir, input: {}, requestId: randomUUID(),
    context: { sha: s.sha, projectId: 'p-one' }, devices: devices(), sampleMemory: normal, pollMs: 250, ...over };
}
export const leasesNow = () => { const db = openDb(); try { return listLeases(db); } finally { db.close(); } };
export const created = (m: ReturnType<typeof fakeMachine>) => m.log().filter(e => e.args[1] === 'create');

export const runCli = (cwd: string, args: string[], env: NodeJS.ProcessEnv) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
  const child = spawn(process.execPath, [cli, ...args], { cwd, env });
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { err += chunk; });
  child.once('exit', code => resolve({ code, out, err }));
});
