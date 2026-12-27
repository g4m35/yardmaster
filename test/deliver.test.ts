import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { Coordinator } from '../src/coordinator.ts';
import { buildMethods, localClient } from '../src/api.ts';
import { Deliveries } from '../src/deliver.ts';
import { Integrator } from '../src/integrator.ts';
import { Semaphore } from '../src/runner.ts';
import { Supervisor } from '../src/supervisor.ts';
import { allowsDashboardRpc } from '../src/dashboard-auth.ts';
import type { GitHub } from '../src/ci/github.ts';
import { sandbox, sh, tempDir, until } from './helpers.ts';

const noGitHub = async () => ({ authenticated: false }) as unknown as GitHub;

async function fixture(config: Record<string, unknown> = {}) {
  const box = sandbox();
  writeFileSync(join(box.repo, 'yardmaster.json'), JSON.stringify({ verify: ['node check.mjs'], ...config }));
  sh(box.repo, 'git', ['commit', '-qam', 'config']);
  const coord = new Coordinator(openDb(join(box.home, 'y.db')));
  const project = await coord.registerProject(box.repo);
  /** A task whose change is merged and checked, as the merge queue leaves it. */
  const finish = (title: string, file: string) => {
    const task = coord.addTasks(project.id, [{ title }], 'test').created[0]!;
    const branch = 'yardmaster/integration', known = sh(box.repo, 'git', ['branch', '--list', branch]);
    sh(box.repo, 'git', ['worktree', 'add', '-q', ...(known ? [join(box.root, 'w-' + file), branch] : ['-b', branch, join(box.root, 'w-' + file)])]);
    const at = join(box.root, 'w-' + file);
    writeFileSync(join(at, file), title);
    sh(at, 'git', ['add', '-A']);
    sh(at, 'git', ['commit', '-qm', `yardmaster: ${title} (${task.id})`]);
    sh(box.repo, 'git', ['worktree', 'remove', '--force', at]);
    coord.db.prepare("UPDATE tasks SET status = 'done', finished_at = ? WHERE id = ?").run(Date.now() - 10, task.id);
    return task;
  };
  const api = (deliveries: Deliveries) => localClient(buildMethods(coord, { machineId: 'm-hub', deliveries }));
  return { ...box, coord, project, finish, api };
}

/** origin looks like GitHub, and pushes go to a folder. */
function onGitHub(repo: string) {
  const bare = tempDir('ym-remote-');
  sh(bare, 'git', ['init', '-q', '--bare', '-b', 'main']);
  sh(repo, 'git', ['remote', 'add', 'origin', 'https://github.com/example/shop.git']);
  sh(repo, 'git', ['config', `url.${bare}.pushInsteadOf`, 'https://github.com/example/shop.git']);
  sh(repo, 'git', ['push', '-q', 'origin', 'main']);
  sh(repo, 'git', ['update-ref', 'refs/remotes/origin/main', 'main']);
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const gh = { authenticated: true, get: async () => [], post: async (path: string, body: Record<string, unknown>) => { posts.push({ path, body }); return { html_url: 'https://github.com/example/shop/pull/7' }; } } as unknown as GitHub;
  return { bare, posts, github: async () => gh };
}

test('finished work goes into the project’s own branch from the dashboard, once', async () => {
  const f = await fixture();
  const first = f.finish('Show stock on product pages', 'stock.txt'), second = f.finish('Dark mode', 'dark.txt');
  const api = f.api(new Deliveries(f.coord, { github: noGitHub }));
  assert.deepEqual(await api['work.finished']({}), [{ projectId: f.project.id, name: f.project.name, way: 'branch', branch: 'main', count: 2, sending: false, problem: null,
    tasks: [{ id: second.id, title: 'Dark mode' }, { id: first.id, title: 'Show stock on product pages' }] }]);
  assert.deepEqual(await api['work.deliver']({ projectId: f.project.id }), { state: 'delivered', way: 'branch', count: 2, url: null });
  assert.ok(existsSync(join(f.repo, 'stock.txt')) && existsSync(join(f.repo, 'dark.txt')));
  assert.ok(f.coord.getTask(first.id)!.landed_at);
  assert.deepEqual(await api['work.finished']({}), []);
  assert.deepEqual(await api['work.deliver']({ projectId: f.project.id }), { state: 'nothing', way: null, count: 0, url: null });
});

test('a project on GitHub gets one pull request, into main also when its work starts from origin/main', async () => {
  const f = await fixture({ baseBranch: 'origin/main' });
  const hub = onGitHub(f.repo);
  const task = f.finish('Email a receipt', 'receipt.txt');
  const api = f.api(new Deliveries(f.coord, { github: hub.github }));
  const [listed] = await api['work.finished']({});
  assert.deepEqual([listed!.way, listed!.branch, listed!.count], ['pull_request', 'main', 1]);
  assert.deepEqual(await api['work.deliver']({ projectId: f.project.id }), { state: 'delivered', way: 'pull_request', count: 1, url: 'https://github.com/example/shop/pull/7' });
  assert.deepEqual([hub.posts[0]!.path, hub.posts[0]!.body.base, hub.posts[0]!.body.title], ['/repos/example/shop/pulls', 'main', 'Email a receipt']);
  assert.equal(sh(hub.bare, 'git', ['rev-parse', 'yardmaster/integration']), sh(f.repo, 'git', ['rev-parse', 'yardmaster/integration']));
  assert.ok(!existsSync(join(f.repo, 'receipt.txt')), 'the owner’s own copy is left alone');
  assert.ok(f.coord.getTask(task.id)!.landed_at);
  assert.equal((await api['board.status']({ projectId: null })).recentDone[0]!.sentUrl, 'https://github.com/example/shop/pull/7');
  assert.match(f.coord.eventsSince(0, null, 100).find((e) => e.kind === 'feature.landed')!.message, /1 finished piece is sent to GitHub in one pull request/);
});

test('work that cannot be added says why, stays listed, and can be tried again', async () => {
  const f = await fixture();
  f.finish('Dark mode', 'dark.txt');
  writeFileSync(join(f.repo, 'README.md'), 'not saved yet');
  const api = f.api(new Deliveries(f.coord, { github: noGitHub }));
  await assert.rejects(api['work.deliver']({ projectId: f.project.id }), /uncommitted changes/);
  const [waiting] = await api['work.finished']({});
  assert.match(waiting!.problem!, /uncommitted changes/);
  assert.equal(sh(f.repo, 'git', ['show', 'HEAD:README.md']), '# demo', 'nothing was overwritten');
  sh(f.repo, 'git', ['checkout', '-q', 'README.md']);
  assert.equal((await api['work.deliver']({ projectId: f.project.id })).state, 'delivered');
});

test('a slow delivery answers soon, goes on, and a second press does not start another', async () => {
  const f = await fixture();
  f.finish('Dark mode', 'dark.txt');
  let release = () => {}, starts = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const deliveries = new Deliveries(f.coord, { github: noGitHub, answerWithinMs: 20, locked: async (_, fn) => { starts++; await gate; return fn(); } });
  const api = f.api(deliveries);
  const answers = await Promise.all([api['work.deliver']({ projectId: f.project.id }), api['work.deliver']({ projectId: f.project.id })]);
  assert.deepEqual(answers.map((a) => a.state), ['sending', 'sending']);
  assert.equal((await api['work.finished']({}))[0]!.sending, true);
  release();
  await deliveries.settled();
  assert.equal(starts, 1);
  assert.ok(existsSync(join(f.repo, 'dark.txt')));
  assert.deepEqual(await api['work.finished']({}), []);
});

test('a merge that is not checked yet never goes out with the finished work', async () => {
  const f = await fixture();
  const task = f.finish('Dark mode', 'dark.txt');
  const api = f.api(new Deliveries(f.coord, { github: noGitHub }));
  for (const marker of ['integrating', 'integration_process']) {
    f.coord.setMeta(`${marker}:${f.project.id}`, 'held');
    await assert.rejects(api['work.deliver']({ projectId: f.project.id }), /still checking another change/);
    f.coord.setMeta(`${marker}:${f.project.id}`, null);
  }
  assert.ok(!existsSync(join(f.repo, 'dark.txt')));
  assert.equal(f.coord.getTask(task.id)!.landed_at, null);
});

for (const fits of [true, false]) test(`new changes of the owner are checked together with the finished work first, and ${fits ? 'then both go out' : 'nothing goes out when that fails'}`, async () => {
  const f = await fixture();
  const integrator = new Integrator(f.coord, new Semaphore(1));
  try {
    const task = f.finish('Dark mode', 'dark.txt');
    if (!fits) writeFileSync(join(f.repo, 'check.mjs'), "import { existsSync } from 'node:fs';\nif (existsSync('dark.txt')) { console.error('dark mode breaks the new menu'); process.exit(1); }\n");
    writeFileSync(join(f.repo, 'menu.txt'), 'new menu');
    sh(f.repo, 'git', ['add', '-A']);
    sh(f.repo, 'git', ['commit', '-qm', 'A new menu']);
    const mine = sh(f.repo, 'git', ['rev-parse', 'main']);
    await integrator.head(f.project.id);
    assert.notEqual(sh(f.repo, 'git', ['rev-parse', 'yardmaster/integration']), mine, 'both are combined on the branch before anyone checked them');

    const api = f.api(new Deliveries(f.coord, { github: noGitHub, answerWithinMs: 60_000, prove: (id) => integrator.prove(id), locked: (id, fn) => integrator.withLock(id, fn) }));
    if (fits) {
      assert.equal((await api['work.deliver']({ projectId: f.project.id })).state, 'delivered');
      assert.ok(existsSync(join(f.repo, 'dark.txt')) && existsSync(join(f.repo, 'menu.txt')));
      assert.equal(f.coord.getMeta(`integration_checked:${f.project.id}`), sh(f.repo, 'git', ['rev-parse', 'main']));
    } else {
      await assert.rejects(api['work.deliver']({ projectId: f.project.id }), /checks failed on the finished work together with the newest changes.*dark mode breaks the new menu/s);
      assert.equal(sh(f.repo, 'git', ['rev-parse', 'main']), mine);
      assert.equal(f.coord.getTask(task.id)!.landed_at, null);
      assert.match((await api['work.finished']({}))[0]!.problem!, /Nothing was sent/);
    }
    const checks = f.coord.eventsSince(0, f.project.id, 100).filter((e) => e.kind === 'integration.reverify').length;
    assert.equal(checks, 1);
  } finally { await integrator.stop(); f.coord.db.close(); }
});

test('while the checks run before sending, new work still starts and a stop waits for them', async () => {
  const f = await fixture();
  const integrator = new Integrator(f.coord, new Semaphore(1));
  try {
    f.finish('Dark mode', 'dark.txt');
    writeFileSync(join(f.repo, 'check.mjs'), "setTimeout(() => {}, 60_000);\n");
    sh(f.repo, 'git', ['commit', '-qam', 'Slow checks']);
    const head = await integrator.head(f.project.id);
    let ended = false;
    const sending = integrator.prove(f.project.id).then(() => 'sent', (err: Error) => err.message).finally(() => { ended = true; });
    await until(() => f.coord.getMeta(`integration_process:${f.project.id}`) ?? '', (process) => /"pid":\d/.test(process), 20_000, 'the checks to run');
    const asked = Date.now();
    assert.equal(await integrator.head(f.project.id), head);
    assert.ok(Date.now() - asked < 1000, 'a new claim does not wait for the checks');
    await integrator.stop();
    assert.ok(ended, 'the stop waited until the checks were gone');
    assert.match(await sending, /stopped before the checks ended/i);
    assert.equal(f.coord.getMeta(`integration_process:${f.project.id}`), null);
  } finally { await integrator.stop(); f.coord.db.close(); }
});

test('a Send that waits for a merge keeps new work from waiting for its checks after that merge fails', async () => {
  const f = await fixture();
  const integrator = new Integrator(f.coord, new Semaphore(1));
  const release = (integrator as unknown as { occupy(id: string): () => void }).occupy.bind(integrator);
  const busy = (integrator as unknown as { busy: Map<string, number> }).busy;
  const merge = release(f.project.id), send = release(f.project.id);
  merge();
  assert.ok(busy.has(f.project.id), 'the end of one leaves the other in place');
  send();
  assert.equal(busy.size, 0);
  f.coord.db.close();
});

for (const left of ['a new file', 'a commit'] as const) test(`checks before sending that leave ${left} hold merging until that is settled`, async () => {
  const f = await fixture();
  const integrator = new Integrator(f.coord, new Semaphore(1));
  try {
    f.finish('Dark mode', 'dark.txt');
    writeFileSync(join(f.repo, 'check.mjs'), "import { writeFileSync } from 'node:fs';\nimport { execFileSync } from 'node:child_process';\nwriteFileSync('report.txt', 'by the checks');\n" +
      (left === 'a commit' ? "execFileSync('git', ['add', 'report.txt']); execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'by the checks']);\n" : ''));
    sh(f.repo, 'git', ['commit', '-qam', 'Checks that write']);
    await assert.rejects(integrator.prove(f.project.id), /changed the integration checkout/);
    const held = () => new Supervisor(f.coord).check().some((w) => w.kind === 'integration_hold');
    const path = integrator.integrationPath(f.project, f.coord.configFor(f.project.id));
    assert.ok(held());
    await integrator.step(f.project.id);
    assert.ok(held() && existsSync(join(path, 'report.txt')), 'nothing was removed or taken over');
    if (left === 'a new file') rmSync(join(path, 'report.txt'));
    else sh(path, 'git', ['reset', '-q', '--hard', 'HEAD~1']);
    await integrator.step(f.project.id);
    assert.equal(held(), false);
  } finally { await integrator.stop(); f.coord.db.close(); }
});

test('the merge queue goes on while finished work is sent, and only the checked commit is sent', async () => {
  const f = await fixture({ baseBranch: 'origin/main' });
  const hub = onGitHub(f.repo);
  f.finish('First', 'first.txt');
  const checked = sh(f.repo, 'git', ['rev-parse', 'yardmaster/integration']);
  let held = false;
  const later = { ...await hub.github(), post: async () => { assert.equal(held, false, 'the lock is free while GitHub answers'); return { html_url: 'https://github.com/example/shop/pull/8' }; } } as unknown as GitHub;
  const deliveries = new Deliveries(f.coord, { github: async () => later, locked: async (_, fn) => { held = true; try { return await fn(); } finally { held = false; f.finish('Merged meanwhile', 'later.txt'); } } });
  assert.equal((await f.api(deliveries)['work.deliver']({ projectId: f.project.id })).state, 'delivered');
  assert.equal(sh(hub.bare, 'git', ['rev-parse', 'yardmaster/integration']), checked);
});

test('a project whose folder is gone says so and does not hide the others', async () => {
  const f = await fixture();
  f.finish('Dark mode', 'dark.txt');
  const gone = tempDir('ym-gone-');
  sh(gone, 'git', ['init', '-q', '-b', 'main']);
  sh(gone, 'git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const other = await f.coord.registerProject(gone);
  const task = f.coord.addTasks(other.id, [{ title: 'Lost' }], 'test').created[0]!;
  f.coord.db.prepare("UPDATE tasks SET status = 'done', finished_at = 1 WHERE id = ?").run(task.id);
  rmSync(gone, { recursive: true });
  const list = await f.api(new Deliveries(f.coord, { github: noGitHub }))['work.finished']({});
  assert.deepEqual(list.map((w) => [w.name === f.project.name, /Could not open/.test(w.problem ?? '')]), [[false, true], [true, false]]);
});

test('a paired phone may add finished work; no other new call opened with it', () => {
  assert.ok(allowsDashboardRpc('work.deliver', { projectId: 'p-1' }) && allowsDashboardRpc('work.finished', {}));
  assert.ok(!allowsDashboardRpc('features.landed', { projectId: 'p-1' }));
});
