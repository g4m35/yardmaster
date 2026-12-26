import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runsJoinedWorker, serviceStatus } from '../src/service.ts';
import { ensureWorker, removeWorker, runningWorker, stopWorker, workerLog } from '../src/worker-process.ts';
import { serviceManager } from './fake-service-manager.ts';
import { cliFile } from './joined-processes.ts';
import { joinedComputer } from './joined-service.ts';
import { sandbox } from './helpers.ts';

/** A person's own service file that runs something else, or cannot start this computer's worker. */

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
    assert.match(same.why, /your own service file .* does not run it now\. To try it, run: .* worker restart$/);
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
