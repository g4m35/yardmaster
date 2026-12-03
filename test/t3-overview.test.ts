import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hub } from '../src/hub.ts';
import { openDb } from '../src/db.ts';
import { createT3Overview, T3_OVERVIEW_MAX_BYTES } from '../src/t3-overview.ts';
import { t3ActionState } from '../src/t3-overview-types.ts';
import { sandbox, tempDir } from './helpers.ts';

const now = Date.parse('2026-12-03T18:00:00Z');
const at = new Date(now).toISOString();
const projectId = 'mcp:project';
const threadId = 'mcp:launch:fixture';
const link = 'https://app.t3.codes/threads/fixture-env/mcp%3Alaunch%3Afixture';
const project = { id: projectId, title: 'Fixture project' };
const row = { id: threadId, projectId, title: 'Release fixture', link, runState: 'waiting',
  settled: true, pinned: false, updatedAt: at, openPullRequestCount: 1 };
const annotation = { threadId, priority: 'P1' as const, goal: 'Release the fixture', state: 'blocked' as const, owner: 'Fixture owner',
  nextAction: 'Verify the release', blocker: 'Waiting on tests', verifiedAt: at };
const sample = { version: 1, generatedAt: at, projects: [project], threads: [row], nextActions: [annotation] };
const save = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data), { mode: 0o600 });

test('missing, corrupt, oversize, non-private and redirected imports fail closed', async () => {
  const root = tempDir('ym-t3-overview-');
  const file = join(root, 't3-overview.json');
  const read = createT3Overview(() => file, undefined, () => now);
  assert.deepEqual(await read(), { state: 'unavailable', reason: 'missing' });
  writeFileSync(file, '{bad json', { mode: 0o600 });
  assert.deepEqual(await read(), { state: 'unavailable', reason: 'invalid' });
  writeFileSync(file, ' '.repeat(T3_OVERVIEW_MAX_BYTES + 1));
  assert.deepEqual(await read(), { state: 'unavailable', reason: 'oversize' });
  save(file, { ...sample, nextActions: [annotation, annotation] });
  assert.deepEqual(await read(), { state: 'unavailable', reason: 'invalid' });
  save(file, sample);
  chmodSync(file, 0o640);
  assert.deepEqual(await read(), { state: 'unavailable', reason: 'private-file' });
  chmodSync(file, 0o600);
  const alias = join(root, 'alias');
  symlinkSync(file, alias);
  assert.deepEqual(await createT3Overview(() => alias)(), { state: 'unavailable', reason: 'private-file' });
  const directory = join(root, 'directory');
  mkdirSync(directory, { mode: 0o700 });
  assert.deepEqual(await createT3Overview(() => directory)(), { state: 'unavailable', reason: 'private-file' });
});

test('snapshot keeps only allowed metadata and links that identify the same T3 thread', async () => {
  const file = join(tempDir('ym-t3-links-'), 't3-overview.json');
  const unsafe = [
    'javascript:alert(1)', 'https://app.t3.codes.evil.test/threads/env/evil',
    'https://app.t3.codes/threads/env/wrong', 'https://app.t3.codes/threads/env/evil?secret=fixture',
    'https://app.t3.codes/threads/env/evil#fragment', 'https://user@app.t3.codes/threads/env/evil',
    't3-thread://v2/env/%0Aevil', 't3-thread://v2/env/evil/extra',
  ];
  const nativeLink = 't3-thread://v2/fixture-env/native';
  save(file, { ...sample, projects: [project, ...Array.from({ length: 28 }, (_, i) => ({ id: 'other-' + i, title: 'Other project ' + i }))], threads: [
    { ...row, messages: ['secret fixture'], pendingBackgroundTasks: [{ command: 'fixture command' }] },
    { ...row, id: 'native', link: '[Open fixture](' + nativeLink + ')' },
    { ...row, id: 'control%0A', link: 't3-thread://v2/env/control%0A' },
    ...unsafe.map((link, index) => ({ ...row, id: 'evil-' + index, link: link.replaceAll('/evil', '/evil-' + index) })),
  ] });
  const read = await createT3Overview(() => file, undefined, () => now)();
  assert.equal(read.state, 'ready');
  if (read.state !== 'ready') throw new Error('Expected import');
  assert.deepEqual(read.threads.map(t => t.link), [link, nativeLink, null, ...unsafe.map(() => null)]);
  assert.equal(JSON.stringify(read).includes('fixture command'), false);
  assert.equal(JSON.stringify(read).includes('secret fixture'), false);
  assert.equal(t3ActionState(read.threads[0]!, read.nextActions[0]), 'follow-up');
  const done = { ...annotation, state: 'done' as const, nextAction: 'Check annually' };
  assert.equal(t3ActionState(read.threads[0]!, { ...done, blocker: null }), 'done');
  assert.equal(t3ActionState(read.threads[0]!, done), 'follow-up');
  assert.equal(t3ActionState(read.threads[1]!), 'unknown');
});

test('refresh reads only declared projects and exposes stale or unavailable T3 explicitly', async () => {
  const file = join(tempDir('ym-t3-refresh-'), 't3-overview.json');
  save(file, sample);
  const seen: string[] = [];
  let situation: 'offline' | 'good' | 'other-project' = 'offline';
  const read = createT3Overview(() => file, async id => {
    seen.push(id);
    if (situation === 'offline') throw new Error('private CLI failure fixture');
    return [{ ...row, threadId, projectId: situation === 'good' ? projectId : 'not-allowed', status: 'running',
      settled: false, pendingBackgroundTasks: [{ command: 'private CLI fixture' }] }];
  }, () => now + 60 * 60_000);
  const imported = await read();
  assert.equal(imported.state, 'stale');
  assert.equal(seen.length, 0);
  const unreachable = await read(true);
  assert.equal(unreachable.state, 'stale');
  if (unreachable.state !== 'stale') throw new Error('Expected stale fallback');
  assert.equal(unreachable.reason, 'unreachable');
  assert.equal(unreachable.generatedAt, at);
  situation = 'good';
  const [live, same] = await Promise.all([read(true), read(true)]);
  assert.equal(live, same);
  assert.equal(live.state, 'ready');
  if (live.state !== 'ready') throw new Error('Expected live response');
  assert.equal(live.source, 'live');
  assert.equal(live.threads[0]?.runState, 'running');
  assert.equal(live.nextActions[0]?.state, 'blocked');
  assert.equal(JSON.stringify(live).includes('private CLI fixture'), false);
  situation = 'other-project';
  assert.equal((await read(true)).state, 'stale');
  assert.deepEqual(seen, [projectId, projectId, projectId]);
});

test('the HTTP overview is non-cacheable and refuses anonymous and paired-worker reads', async () => {
  const box = sandbox({ cleanup: { auto: false } });
  save(join(box.home, 't3-overview.json'), { ...sample, generatedAt: new Date().toISOString() });
  const db = openDb(join(box.home, 't3-test.db'));
  const hub = new Hub({ db, token: 'fixture-owner', machineId: 'm-hub', host: '127.0.0.1', port: 0, includeMock: false, quiet: true });
  try {
    const url = await hub.start();
    const project = await hub.coord.registerProject(box.repo);
    const invite = await hub.client['fleet.invite']({ projectId: project.id });
    const response = await fetch(url + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: invite.code, machineId: 'm-worker' }) });
    assert.equal(response.status, 200);
    const worker = (await response.json()).result.token;
    const rpc = (token?: string, params: object = {}) => fetch(url + '/api/rpc/owner.t3Overview', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(params), signal: AbortSignal.timeout(3000),
    });
    const guest = await rpc();
    assert.equal(guest.status, 401);
    await guest.text();
    const denied = await rpc(worker, { refresh: true });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error, 'The T3 overview requires owner access.');
    const owner = await rpc(hub.token);
    assert.equal(owner.headers.get('cache-control'), 'no-store');
    const result = (await owner.json()).result;
    assert.equal(result.state, 'ready');
    assert.equal(result.threads[0].id, threadId);
    const override = await rpc(hub.token, { projectId: 'not-allowed' });
    assert.equal((await override.json()).ok, false);
  } finally {
    await hub.stop();
    db.close();
  }
});
