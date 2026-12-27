import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { JoinResult } from '../src/join.ts';
import { runningWorker, stopWorker } from '../src/worker-process.ts';
import { serviceManager } from './fake-service-manager.ts';
import { cliFile, world } from './joined-processes.ts';

/** A computer that joined a hub and works in the background, with a stand-in for the service manager. */
export async function joinedComputer(t: TestContext, platform: 'darwin' | 'linux') {
  const before = { ...process.env };
  const w = await world(t);
  const { home, ymHome, env, ym } = w.far;
  const joined = JSON.parse(await w.ok(ym(['start', '--join', (await w.invite('--only-work')).link, '--no-service', '--json'], w.clone))) as JoinResult;
  assert.equal(joined.worker.keepsRunning, 'background');
  Object.assign(process.env, env);
  const wrapper = join(home, 'bin', 'ym');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${cliFile}" "$@"\n`, { mode: 0o755 });
  const os = serviceManager(platform, home, ymHome, 'worker');
  const folder = dirname(os.path);
  mkdirSync(folder, { recursive: true });
  t.after(async () => {
    os.state.reachable = true;
    if (existsSync(folder)) chmodSync(folder, 0o755);
    await stopWorker(os.deps);
    await os.stop();
    for (const name of Object.keys(env)) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
  });
  const ownFile = (args: string[], restart = 'always') => (platform === 'linux'
    ? `[Unit]\nDescription=My worker\n\n[Service]\nEnvironment=YARDMASTER_HOME=${ymHome}\nExecStart=${[wrapper, ...args].join(' ')}\nRestart=${restart}\n`
    : `<plist version="1.0"><dict>\n  <key>Label</key>\n  <string>dev.yardmaster.worker</string>\n  <key>ProgramArguments</key>\n  <array>${[wrapper, ...args].map((a) => `<string>${a}</string>`).join('')}</array>\n  <key>EnvironmentVariables</key><dict><key>YARDMASTER_HOME</key><string>${ymHome}</string></dict>\n  <key>KeepAlive</key>\n  <true/>\n</dict></plist>\n`);
  return { w, os, folder, ownFile, wrapper, ymHome, write: (text: string) => writeFileSync(os.path, text), file: () => readFileSync(os.path, 'utf8'), pid: async () => (await runningWorker())?.pid ?? null, only: () => assert.deepEqual(readdirSync(folder), [basename(os.path)]) };
}
