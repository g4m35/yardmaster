import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { joinedByLink } from '../src/fleet-client.ts';
import { runsJoinedWorker, serviceFiles, serviceStatus } from '../src/service.ts';
import { checkWorkerRestart, ensureWorker, removeWorker, stopWorker } from '../src/worker-process.ts';
import { joinedComputer } from './joined-service.ts';

/** The worker's service keeps the promises of the hub's: real worker processes, and a stand-in for the service manager. */

for (const platform of ['linux', 'darwin'] as const) {
  test(`${platform}: a worker service file a person wrote is used, and never changed, disabled or removed`, { timeout: 120_000 }, async (t) => {
    const c = await joinedComputer(t, platform);
    const { os } = c;
    const text = c.ownFile(['worker']);
    c.write(text);
    const background = await c.pid();
    const alone = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([alone.by, alone.state?.pid, os.state.starts], ['background', background, 0], 'its tasks are not interrupted to change to the service');
    assert.match(alone.why, /your own service file .* does not run it now\. To try it, run: .* worker restart$/);
    const kept = await ensureWorker({ service: true, restart: true }, os.deps);
    assert.deepEqual([kept.by, kept.ownFile, kept.changed, kept.state?.connected], ['service', os.path, [], true]);
    const pid = await c.pid();
    assert.equal((await serviceStatus(os.deps)).pid, pid);
    assert.equal((await ensureWorker({ service: true }, os.deps)).state?.pid, pid, 'one that serves everything is left alone');
    const starts = os.state.starts;
    assert.equal((await stopWorker(os.deps)).worker, true);
    await new Promise((r) => setTimeout(r, 1000));
    assert.deepEqual([await c.pid(), os.state.starts], [null, starts], 'a service that always restarts does not bring a stopped worker back');
    const again = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([again.by, again.state?.connected], ['service', true], 'without a worker, the service starts one');
    assert.notEqual(again.state?.pid, pid);
    const notes = await removeWorker(os.deps);
    assert.match(notes.join(), /Your own service file .* was not changed.*To remove it, run: .* rm /);
    assert.equal(await c.pid(), null);
    assert.equal(c.file(), text);
    c.only();
    assert.ok(!os.calls.some((x) => x === 'enable' || x === 'disable'), os.calls.join(' '));

    // One that cannot start leaves the work to a worker in the background, and stays as it is too.
    const broken = text.replace(c.wrapper, join(dirname(c.wrapper), 'gone', 'ym'));
    c.write(broken);
    assert.equal(runsJoinedWorker(os.deps), true, 'its command is plainly ym worker');
    const instead = await ensureWorker({ service: true }, os.deps);
    assert.deepEqual([instead.by, instead.state?.connected], ['background', true]);
    assert.match(instead.why, /your own service file .* did not start it/);
    // Setting up again does not interrupt that worker to try the service, whether the service is off or keeps failing.
    os.calls.length = 0;
    for (const on of [false, true]) {
      if (on) os.start();
      const same = await ensureWorker({ service: true }, os.deps);
      assert.deepEqual([same.by, same.state?.pid], ['background', instead.state?.pid]);
      assert.match(same.why, /does not run it now\. To try it, run: .* worker restart$/);
    }
    assert.ok(!os.calls.some((x) => /^(?:stop|start|restart|bootstrap|kickstart|bootout)$/.test(x)), os.calls.join(' '));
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
