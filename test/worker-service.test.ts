import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { joinedByLink } from '../src/fleet-client.ts';
import type { JoinResult } from '../src/join.ts';
import { runsJoinedWorker, serviceFiles, serviceStatus } from '../src/service.ts';
import { checkWorkerRestart, ensureWorker, removeWorker, runningWorker, stopWorker, workerLog } from '../src/worker-process.ts';
import { serviceManager } from './fake-service-manager.ts';
import { cliFile, world } from './joined-processes.ts';
import { sandbox } from './helpers.ts';

/** The worker's service keeps the promises of the hub's: real worker processes, and a stand-in for the service manager. */

async function joinedComputer(t: TestContext, platform: 'darwin' | 'linux') {
  const before = { ...process.env };
  const w = await world(t);
  const { home, ymHome, env, ym } = w.far;
  const joined = JSON.parse(await w.ok(ym(['start', '--join', (await w.invite('--only-work')).link, '--no-service', '--json'], w.clone))) as JoinResult;
  assert.equal(joined.worker.keepsRunning, 'background');
  Object.assign(process.env, env);
  const wrapper = join(home, 'bin', 'ym');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, '../src/cli.ts')}" "$@"\n`, { mode: 0o755 });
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

for (const platform of ['linux', 'darwin'] as const) {
  test(`${platform}: a worker service file a person wrote is used, and never changed, disabled or removed`, { timeout: 120_000 }, async (t) => {
    const c = await joinedComputer(t, platform);
    const { os } = c;
    const text = c.ownFile(['worker']);
    c.write(text);
    const kept = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([kept.by, kept.ownFile, kept.changed, kept.state?.connected], ['service', os.path, [], true]);
    const pid = await c.pid();
    assert.equal((await serviceStatus(os.deps)).pid, pid);
    assert.equal((await ensureWorker({ service: true }, os.deps)).state?.pid, pid, 'one that serves everything is left alone');
    const starts = os.state.starts;
    assert.equal((await stopWorker(os.deps)).worker, true);
    await new Promise((r) => setTimeout(r, 1000));
    assert.deepEqual([await c.pid(), os.state.starts], [null, starts], 'a service that always restarts does not bring a stopped worker back');
    assert.notEqual((await ensureWorker({ service: true, restart: true }, os.deps)).state?.pid, pid);
    const notes = await removeWorker(os.deps);
    assert.match(notes.join(), /Your own service file .* was not changed.*To remove it, run: .* rm /);
    assert.equal(await c.pid(), null);
    assert.equal(c.file(), text);
    c.only();
    assert.ok(!os.calls.some((x) => x === 'enable' || x === 'disable'), os.calls.join(' '));

    // One that cannot start leaves the work to a worker in the background, and stays as it is too.
    const broken = text.replace(c.wrapper, join(dirname(c.wrapper), 'missing'));
    c.write(broken);
    const instead = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([instead.by, instead.state?.connected], ['background', true]);
    assert.match(instead.why, /your own service file .* did not start it/);
    assert.equal(c.file(), broken);
  });

  test(`${platform}: a failed update of the worker service brings the earlier file back, and a working one keeps a copy`, { timeout: 120_000 }, async (t) => {
    const c = await joinedComputer(t, platform);
    const { os } = c;
    const first = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([first.by, first.changed, first.copy], ['service', [os.path], null]);
    const ours = serviceFiles({}, os.deps).content;
    assert.equal(c.file(), ours);
    assert.deepEqual((await ensureWorker({ service: true, restart: true }, os.deps)).changed, [], 'a restart leaves the file alone');

    // A person's own wrapper around the program, which only shows in the command.
    const edited = platform === 'linux' ? ours.replace(/^ExecStart=.*$/m, `ExecStart=${c.wrapper} worker`)
      : ours.replace(/<array>[\s\S]*<string>worker</, `<array>\n    <string>${c.wrapper}</string>\n    <string>worker<`);
    assert.notEqual(edited, ours);
    c.write(edited);
    await stopWorker(os.deps);
    os.start();
    const failing = { ...os.deps, run: async (cmd: string, args: string[]) => (/^(?:restart|bootstrap)$/.test(args.find((a) => a !== '--user')!) && c.file() !== edited ? { code: 1, stdout: '', stderr: 'it broke' } : os.deps.run(cmd, args)) };
    const undone = await ensureWorker({ service: true }, failing);
    assert.equal(undone.by, 'service');
    assert.match(undone.undone!, /it broke/);
    assert.deepEqual([undone.copy, undone.state?.connected], [null, true]);
    assert.equal(c.file(), edited);
    c.only();
    assert.equal((await serviceStatus(os.deps)).running, true);

    const updated = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([updated.by, updated.undone, updated.copy], ['service', null, `${os.path}.yardmaster-backup`]);
    assert.deepEqual(updated.changed, [os.path, updated.copy]);
    assert.equal(readFileSync(updated.copy!, 'utf8'), edited);
    assert.equal(c.file(), ours);

    c.write(ours.replace(process.env.PATH!, `/srv/added:${process.env.PATH}`));
    assert.match((await removeWorker(os.deps)).join(), /A copy is in .*\.yardmaster-backup-2/);
    assert.deepEqual([existsSync(os.path), await c.pid()], [false, null]);
  });

  test(`${platform}: a worker keeps running when its service file, environment file or service manager is in the way`, { timeout: 120_000 }, async (t) => {
    const c = await joinedComputer(t, platform);
    const { os } = c;
    const background = await c.pid();
    chmodSync(c.folder, 0o555);
    const refused = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([refused.by, refused.state?.pid], ['background', background]);
    assert.match(refused.why, /could not be written/);
    chmodSync(c.folder, 0o755);

    // A service that names its own hub is somebody's other setup.
    const other = c.ownFile(['worker', '--hub', 'https://other.example']);
    c.write(other);
    os.calls.length = 0;
    const beside = await ensureWorker({ service: true, restart: true }, os.deps);
    assert.equal(beside.by, 'background');
    assert.match(beside.why, /takes tasks for https:\/\/other\.example/);
    assert.deepEqual([c.file(), os.calls], [other, []]);
    rmSync(os.path);

    const pid = (await ensureWorker({ service: true }, os.deps)).state!.pid;
    const env = join(c.ymHome, 'env');
    writeFileSync(env, 'A=1\nfixture secret-value\n', { mode: 0o600 });
    for (const act of [() => checkWorkerRestart(os.deps), () => ensureWorker({ service: true, restart: true }, os.deps)]) {
      await assert.rejects(act, (err: Error) => /line 2 is not NAME=value/.test(err.message) && !err.message.includes('secret-value'));
    }
    const said = await c.w.far.ym(['worker', 'restart'], c.w.clone);
    assert.equal(said.code, 1);
    assert.match(said.err, /line 2 is not NAME=value[\s\S]*It keeps running as before/);
    rmSync(env);

    os.state.reachable = false;
    await assert.rejects(checkWorkerRestart(os.deps), /A worker service is installed, but (systemctl|launchctl) cannot be reached.* worker$/);
    await assert.rejects(ensureWorker({ service: true, restart: true }, os.deps), /cannot be reached/);
    const unknown = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([unknown.by, unknown.state?.pid], ['unknown', pid]);
    assert.match(unknown.why, /cannot be reached/);
    await assert.rejects(removeWorker(os.deps), /Nothing was changed\. A worker service is installed/);
    assert.deepEqual([await c.pid(), joinedByLink().length, existsSync(os.path)], [pid, 1, true]);
  });
}

test('a worker for another hub that runs from a person\'s own service file is left alone, also when only its process shows it', { timeout: 120_000 }, async (t) => {
  const c = await joinedComputer(t, 'linux'), { os } = c;
  const bin = join(dirname(c.wrapper), 'office'), env = join(c.ymHome, 'office.env');
  writeFileSync(bin, '#!/bin/sh\nexec sleep 600\n', { mode: 0o755 });
  const alone = async (why: RegExp) => {
    os.calls.length = 0;
    const office = (await serviceStatus(os.deps)).pid ?? (await os.deps.run('systemctl', ['--user', 'show'])).stdout.match(/MainPID=(\d+)/)![1], text = c.file();
    for (const restart of [false, true]) {
      const kept = await ensureWorker({ service: true, restart }, os.deps);
      assert.deepEqual([kept.by, kept.state?.connected], ['background', true]);
      assert.match(kept.why, why);
    }
    const mine = await c.pid();
    assert.equal((await ensureWorker({ service: true }, os.deps)).state?.pid, mine, 'a worker that serves everything goes on');
    assert.equal(await workerLog((await runningWorker())!, await serviceStatus(os.deps), os.deps), join(c.ymHome, 'worker.log'));
    assert.equal((await stopWorker(os.deps)).worker, true);
    assert.equal(await c.pid(), null);
    const notes = (await removeWorker(os.deps)).join();
    assert.deepEqual([c.file(), String((/MainPID=(\d+)/.exec((await os.deps.run('systemctl', ['--user', 'show'])).stdout))![1])], [text, String(office)]);
    assert.ok(!os.calls.some((x) => /^(?:stop|start|restart|enable|disable)$/.test(x)), os.calls.join(' '));
    return notes;
  };
  // Its command says nothing about the hub, and neither does a file that cannot be read.
  c.write(`[Service]\nEnvironmentFile=${env}\nEnvironment=YARDMASTER_HOME=${c.ymHome}\nExecStart=${bin} worker\nRestart=always\n`);
  os.start();
  assert.match(await alone(/your own service file .*yardmaster-worker\.service runs something else, so it was left alone/), /did not start this computer's worker just now, so it was left running/);

  writeFileSync(env, '# office\nYARDMASTER_TOKEN=fixture\nYARDMASTER_HUB="https://office.example"\n');
  await alone(/takes tasks for https:\/\/office\.example/);
  c.write(`[Service]\nEnvironment=YARDMASTER_HOME=${c.ymHome}\nExecStart=${bin} worker --repo /srv/app --token=fixture\n`);
  await alone(/has options of its own \(--repo, --token\)$/);
});

test('a person\'s own service that is between two starts goes on after the worker is set up, stopped or removed', { timeout: 180_000 }, async (t) => {
  const c = await joinedComputer(t, 'linux'), { os } = c;
  const bin = join(dirname(c.wrapper), 'office'), reachable = join(c.ymHome, 'vpn');
  // Its hub is out of reach, so it exits at once and is started again, until the hub is back.
  writeFileSync(bin, `#!/bin/sh\n[ -e ${reachable} ] || exit 1\nexec sleep 600\n`, { mode: 0o755 });
  const text = `[Service]\nEnvironment=YARDMASTER_HOME=${c.ymHome}\nExecStart=${bin} worker\nRestart=always\nRestartSec=1\n`;
  c.write(text);
  os.start();
  const goesOn = async () => {
    const { starts } = os.state;
    await new Promise((r) => setTimeout(r, 3000));
    assert.ok(os.state.starts > starts, 'it is still started again');
  };
  // A worker that serves everything goes on, and the service is not touched to find out what it runs.
  const mine = await c.pid();
  for (let i = 0; i < 2; i++) {
    const same = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([same.by, same.state?.pid], ['background', mine]);
    assert.match(same.why, /your own service file .* is on but does not run it now, so it was left alone/);
  }
  assert.ok(!os.calls.some((x) => /^(?:stop|start|restart)$/.test(x)), os.calls.join(' '));
  const kept = await ensureWorker({ service: true, restart: true }, os.deps);
  assert.deepEqual([kept.by, kept.state?.connected, kept.log], ['background', true, join(c.ymHome, 'worker.log')]);
  assert.notEqual(kept.state?.pid, mine);
  assert.match(kept.why, /your own service file .* did not start it.* It was on before, so it was left running/);
  await goesOn();
  assert.deepEqual(await stopWorker(os.deps), { worker: true, left: os.path });
  assert.equal(await c.pid(), null);
  await goesOn();
  assert.match((await removeWorker(os.deps)).join(), /did not start this computer's worker just now, so it was left running\. If you do not need it, run: /);
  writeFileSync(reachable, '');
  await new Promise((r) => setTimeout(r, 2000));
  assert.deepEqual([(await serviceStatus(os.deps)).running, c.file()], [true, text]);
  assert.ok(!os.calls.some((x) => x === 'enable' || x === 'disable'), os.calls.join(' '));

  // The same file, when what it starts now and then is this computer's worker after all: stopping it stops it.
  await os.stop();
  writeFileSync(bin, `#!/bin/sh\n[ -e ${reachable} ] || exit 1\nexec ${c.wrapper} worker\n`, { mode: 0o755 });
  rmSync(reachable);
  os.start();
  await new Promise((r) => setTimeout(r, 300));
  const stopped = stopWorker(os.deps);
  writeFileSync(reachable, '');
  assert.equal((await stopped).left, null);
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual([await c.pid(), (await serviceStatus(os.deps)).running], [null, false]);
});

test('a person\'s own service that keeps failing to start this computer\'s worker stays stopped after ym worker stop and ym leave', { timeout: 120_000 }, async (t) => {
  const c = await joinedComputer(t, 'linux'), { os } = c;
  await stopWorker(os.deps);
  c.write(c.ownFile(['worker']) + 'RestartSec=1\n');
  // The worker refuses a file that others may read, so it ends at once and is started again.
  const env = join(c.ymHome, 'env');
  writeFileSync(env, 'A=1\n');
  for (const act of [async () => assert.deepEqual(await stopWorker(os.deps), { worker: false, left: null }), async () => assert.match((await removeWorker(os.deps)).join(), /was not changed, and would start a worker again at your next login/)]) {
    chmodSync(env, 0o644);
    os.start();
    await new Promise((r) => setTimeout(r, 1500));
    await act();
    const { starts } = os.state;
    chmodSync(env, 0o600);
    await new Promise((r) => setTimeout(r, 3000));
    assert.deepEqual([os.state.starts, await c.pid(), (await serviceStatus(os.deps)).running], [starts, null, false]);
  }
});

test('only a service file that shows nothing else counts as one that runs this computer\'s worker', () => {
  const { root } = sandbox();
  for (const platform of ['linux', 'darwin'] as const) {
    const home = join(root, platform), os = serviceManager(platform, home, join(home, '.yardmaster'), 'worker');
    mkdirSync(dirname(os.path), { recursive: true });
    const plain = (command: string[], more = '') => {
      writeFileSync(os.path, platform === 'linux' ? `[Service]\nExecStart=${command.join(' ')}\n${more}`
        : `<plist version="1.0"><dict><key>ProgramArguments</key><array>${command.map((a) => `<string>${a}</string>`).join('')}</array></dict></plist>\n`);
      return runsJoinedWorker(os.deps);
    };
    for (const command of [['/opt/ym', 'worker'], [process.execPath, cliFile, 'worker']]) assert.equal(plain(command), true, command.join(' '));
    for (const command of [['/opt/office', 'worker'], ['/opt/with-office', '/opt/ym', 'worker'], [process.execPath, join(root, 'cli.js'), 'worker'],
      ['/opt/ym', 'worker', '--hub', 'https://office.example'], ['/opt/ym', 'worker', 'status'], ['/opt/ym']]) assert.equal(plain(command), false, command.join(' '));
    if (platform === 'darwin') continue;
    const env = join(root, 'worker.env');
    assert.equal(plain(['/opt/ym', 'worker'], `EnvironmentFile=${env}\n`), false, 'variables that cannot be read');
    writeFileSync(env, 'A=1\n');
    assert.equal(plain(['/opt/ym', 'worker'], `EnvironmentFile=${env}\n`), true);
    writeFileSync(env, 'YARDMASTER_HUB=https://office.example\n');
    assert.equal(plain(['/opt/ym', 'worker'], `EnvironmentFile=${env}\n`), false);
    mkdirSync(`${os.path}.d`);
    assert.equal(plain(['/opt/ym', 'worker']), false, 'a drop-in can add to it');
  }
});
