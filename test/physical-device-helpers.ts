import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, sh, tempDir } from './helpers.ts';
import { resolveConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { AppleDeviceOptionsSchema } from '../src/apple-device-provider.ts';
import type { DeviceRunContext } from '../src/device-provider.ts';
import { artifactSha256 } from '../src/device-evidence.ts';
import { listLeases } from '../src/leases.ts';
import type { MemorySample } from '../src/machine-pressure.ts';

export const PHONE = { identifier: 'ECED681C-0000-4000-8000-0000000000AA', udid: '00008150-0001632136400AA1', name: "Owner's iPhone", model: 'iPhone 17', productType: 'iPhone18,3',
  os: '27.0', build: '24A435', serial: 'G037TESTSER1', ecid: 390469271994001, pairing: 'paired', developerMode: true, locked: false };
/** An app someone else installed. A run may launch and stop it, never install over it (unless configured to) or remove it. */
export const FOREIGN = { bundleIdentifier: 'com.owner.app', name: 'Owner App', version: '1.0.0', bundleVersion: '20', url: 'file:///private/var/containers/Bundle/Application/OWN/Owner.app/' };
export const normal = async (): Promise<MemorySample> => ({ availableMb: 8000, pressure: 'normal', sampledAt: Date.now() });

export function fakePhone(over: { devices?: unknown[]; apps?: Record<string, unknown[]>; config?: Record<string, unknown> } = {}) {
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
export type Phone = ReturnType<typeof fakePhone>;
export const devicectlCalls = (p: Phone, sub: string) => p.log().filter(a => a[0] === 'devicectl' && a.slice(1, 4).join(' ').startsWith(sub));

export const plist = (bundleId: string) => `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`;
export const BUILD = `const fs=require('node:fs');fs.mkdirSync('build/Smoke.app',{recursive:true});fs.writeFileSync('build/Smoke.app/Info.plist',${JSON.stringify(plist('dev.yardmaster.smoke'))});fs.writeFileSync('build/Smoke.app/Smoke','device build of '+require('node:child_process').execSync('git rev-parse HEAD'));`;
/** Passes only when given the real device UDID, the physical kind and the bundle ID; echoes the UDID so redaction is tested. */
export const SMOKE = `const e=process.env;if(e.YARDMASTER_DEVICE_KIND!=='physical'||e.YARDMASTER_DEVICE_UDID!==${JSON.stringify(PHONE.udid)}||!e.YARDMASTER_BUNDLE_ID)process.exit(9);console.log('smoke on '+e.YARDMASTER_DEVICE_UDID+' serial ${PHONE.serial}');console.log(${JSON.stringify('device name ' + PHONE.name)});require('node:fs').writeFileSync(e.YARDMASTER_ARTIFACT_DIR+'/result.txt','ok '+e.YARDMASTER_DEVICE_UDID);`;
export const hang = (marker: string) => `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},'held');const p=process.ppid;setInterval(()=>{if(process.ppid!==p)process.exit(0)},100);setTimeout(()=>process.exit(0),60000);`;

export function appRepo() {
  const s = sandbox({ devices: { holdAtPressure: 'off', minFreeMemMb: 0, waitMinutes: 1 } });
  writeFileSync(join(s.repo, '.gitignore'), 'build/\n');
  sh(s.repo, 'git', ['add', '-A']); sh(s.repo, 'git', ['commit', '-q', '-m', 'ignore build output']);
  return { ...s, sha: sh(s.repo, 'git', ['rev-parse', 'HEAD']) };
}
export const options = (over: Record<string, unknown> = {}) => AppleDeviceOptionsSchema.parse({ bundleId: FOREIGN.bundleIdentifier, settleSeconds: 0,
  tests: [{ name: 'smoke', runner: 'command', command: [process.execPath, '-e', SMOKE] }], ...over });
export const built = (over: Record<string, unknown> = {}) => options({ bundleId: 'dev.yardmaster.smoke', build: { command: [process.execPath, '-e', BUILD], app: 'build/Smoke.app' }, ...over });
export function context(s: { repo: string; home: string; sha: string }, p: Phone, over: Partial<DeviceRunContext> = {}): DeviceRunContext {
  const evidenceDir = join(s.home, 'evidence-' + randomUUID()); mkdirSync(evidenceDir, { recursive: true });
  return { cwd: s.repo, env: { PATH: p.PATH, HOME: s.home }, evidenceDir, input: {}, requestId: randomUUID(),
    context: { sha: s.sha, projectId: 'p-one' }, devices: resolveConfig([{ devices: { minFreeMemMb: 0, waitMinutes: 1 } }]).devices, sampleMemory: normal, pollMs: 100, ...over };
}
export const leasesNow = () => { const db = openDb(); try { return listLeases(db); } finally { db.close(); } };
export const HARDWARE_IDS = [PHONE.udid, PHONE.identifier, PHONE.serial, String(PHONE.ecid), PHONE.name];
/** A declared credential (`requiredEnv: ["API_TOKEN"]`) that smoke commands write into their output. */
export const TOKEN = 'tok-9f3a7c1e5b2d';
export const withToken = (s: { home: string }, p: Phone) => ({ env: { PATH: p.PATH, HOME: s.home, API_TOKEN: TOKEN } });
/**
 * The guarantee itself: no path under the evidence folder, no link target and no byte of any file there (the evidence
 * record included) holds a hardware identifier or a declared credential.
 */
export function assertNothingUnsafe(dir: string, values: string[] = HARDWARE_IDS) {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name), at = path.slice(dir.length);
    const body = entry.isFile() ? readFileSync(path) : entry.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : Buffer.alloc(0);
    for (const value of values) {
      assert(!at.includes(value), `${at} must not hold ${value}`);
      assert(!body.includes(value), `${at} must not contain ${value}`);
    }
  }
}
export const assertNoHardwareIds = (dir: string) => assertNothingUnsafe(dir);
export const smoke = (script: string, name = 'smoke') => ({ name, runner: 'command', command: [process.execPath, '-e', `const fs=require('node:fs'),path=require('node:path'),e=process.env,d=e.YARDMASTER_ARTIFACT_DIR,u=e.YARDMASTER_DEVICE_UDID;${script}`] });
/** Every recorded file is where the evidence says, and its hash describes the bytes there now. */
export const assertRecordedHonestly = (e: { files: { path: string; sha256: string }[] }) => {
  for (const file of e.files) assert.equal(artifactSha256(file.path), file.sha256, `${file.path} hash`);
};
