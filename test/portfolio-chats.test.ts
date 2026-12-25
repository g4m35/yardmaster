import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CHAT_LIMIT, chatTitle, readChats, toMillis } from '../src/portfolio/chat-readers.ts';
import { ChatService, matchChat, runChatReader, type ReaderAnswer } from '../src/portfolio/chats.ts';
import { READER_REFUSED, type ChatRequest } from '../src/portfolio/chat-child.ts';
import { Portfolio } from '../src/portfolio/service.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { sandbox, sh, tempDir } from './helpers.ts';

const NOW = Date.parse('2026-12-05T12:00:00Z');

function gitRepo(dir: string, remote: string) {
  mkdirSync(dir, { recursive: true });
  sh(dir, 'git', ['init', '-q', '-b', 'main']);
  sh(dir, 'git', ['remote', 'add', 'origin', remote]);
}

function codexDb(file: string, opts: { withCwd?: boolean; filler?: number } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, ${opts.withCwd === false ? '' : 'cwd TEXT,'} git_origin_url TEXT,
    updated_at INTEGER NOT NULL, archived INTEGER NOT NULL, source TEXT NOT NULL, rollout_path TEXT, first_user_message TEXT);
    CREATE INDEX idx_threads_updated_at ON threads(updated_at, id);`);
  return db;
}

function fixtureCodex(root: string) {
  const file = join(root, 'codex', 'state_5.sqlite');
  mkdirSync(join(root, 'codex'), { recursive: true });
  const db = codexDb(file);
  const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run('c-null-title', null, null, '/nowhere', 'git@github.com:Acme/App.git', Math.floor((NOW - 10_000) / 1000), 0, 'cli', null, 'SECRET PROMPT TEXT');
  insert.run('c-archived', 'Archived', null, '/nowhere', null, Math.floor(NOW / 1000), 1, 'cli', null, '');
  insert.run('c-helper', 'Helper', null, '/nowhere', null, Math.floor(NOW / 1000), 0, '{"subagent":{"thread_spawn":{}}}', null, '');
  insert.run('c-ms', 'Fix the header\nwith more detail', 'Named chat', join(root, 'projects', 'web', 'src'), null, NOW - 3_600_000, 0, 'vscode', null, '');
  for (let i = 0; i < 250; i++) insert.run(`c-old-${i}`, `Old ${i}`, null, '/nowhere', null, 1_600_000_000 - i, 0, 'cli', null, '');
  db.close();
  return file;
}

function fixtureT3(root: string, worktree: string) {
  const file = join(root, 't3', 'statev2.sqlite');
  mkdirSync(join(root, 't3'), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT, updated_at TEXT NOT NULL,
      archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, status TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, text TEXT);`);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?)').run('p1', 'Project', join(root, 'projects', 'web'));
  const thread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)');
  const at = (ms: number) => new Date(ms).toISOString();
  thread.run('t-asks', 'p1', 'Needs an answer', at(NOW - 60_000), null, null, JSON.stringify({ worktreePath: worktree }));
  thread.run('t-runs', 'p1', 'Running', at(NOW - 600_000), null, null, '{}');
  thread.run('t-failed', 'p1', null, at(NOW - 700_000), null, null, 'not json');
  thread.run('t-sub', 'p1', 'Sub', at(NOW), null, null, JSON.stringify({ lineage: { relationshipToParent: 'subagent' } }));
  thread.run('t-arch', 'p1', 'Archived', at(NOW), at(NOW), null, '{}');
  thread.run('thread:provider:x', 'p1', 'Provider', at(NOW), null, null, '{}');
  const runs = db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)');
  runs.run('r1', 't-runs', 1, 'completed');
  runs.run('r2', 't-runs', 2, 'running');
  runs.run('r3', 't-failed', 1, 'failed');
  runs.run('r4', 't-asks', 1, 'running');
  db.prepare('INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?)').run('q1', 't-asks', 'pending');
  db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?)').run('t-asks', 'SECRET MESSAGE TEXT');
  db.close();
  return file;
}

test('timestamps become milliseconds explicitly, whatever the app stored', () => {
  assert.equal(toMillis(1_764_936_000), 1_764_936_000_000);
  assert.equal(toMillis(1_764_936_000_123), 1_764_936_000_123);
  assert.equal(toMillis(1_764_936_000n), 1_764_936_000_000);
  assert.equal(toMillis('1764936000'), 1_764_936_000_000);
  assert.equal(toMillis('2026-12-05T12:00:00Z'), NOW);
  for (const bad of [null, '', 'soon', 0, -5, Number.NaN]) assert.equal(toMillis(bad), null);
});

test('Codex: newest 200 non-archived, non-helper chats; null titles are safe; seconds and milliseconds agree; no message text', () => {
  const root = tempDir('ym-codex-');
  const result = readChats('codex', fixtureCodex(root), NOW);
  assert.equal(result.state, 'ready');
  if (result.state !== 'ready') return;
  assert.equal(result.chats.length, CHAT_LIMIT);
  const first = result.chats.find((c) => c.id === 'c-null-title');
  const second = result.chats.find((c) => c.id === 'c-ms');
  assert.deepEqual(first, { id: 'c-null-title', app: 'codex', title: 'Untitled chat', state: 'working', updatedAt: NOW - 10_000,
    cwd: '/nowhere', repo: 'Acme/App' });
  assert.deepEqual([second?.id, second?.title, second?.state, second?.updatedAt], ['c-ms', 'Named chat', 'idle', NOW - 3_600_000]);
  assert.ok(!result.chats.some((c) => c.id === 'c-archived' || c.id === 'c-helper'));
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
});

test('T3 (current shape): states from pending requests and the latest run; helpers, archived and provider threads left out', () => {
  const root = tempDir('ym-t3-');
  const worktree = join(root, 'worktrees', 'feature');
  gitRepo(join(root, 'main-checkout'), 'https://github.com/acme/app.git');
  sh(join(root, 'main-checkout'), 'git', ['commit', '-q', '--allow-empty', '-m', 'init']);
  sh(join(root, 'main-checkout'), 'git', ['worktree', 'add', '-q', worktree]);
  const result = readChats('t3', fixtureT3(root, worktree), NOW);
  assert.equal(result.state, 'ready');
  if (result.state !== 'ready') return;
  assert.deepEqual(result.chats.map((c) => [c.id, c.title, c.state]), [
    ['t-asks', 'Needs an answer', 'needs_you'], ['t-runs', 'Running', 'working'], ['t-failed', 'Untitled chat', 'error'],
  ]);
  // A linked worktree resolves to its main repository's remote through git's own files.
  assert.equal(result.chats[0]?.repo, 'acme/app');
  assert.equal(result.chats[1]?.cwd, join(root, 'projects', 'web'));
  assert.equal(result.chats[0]?.updatedAt, NOW - 60_000);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
});

test('T3 (older shape) is read too', () => {
  const file = join(tempDir('ym-t3-old-'), 'state.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT,
      worktree_path TEXT, pending_approval_count INTEGER, pending_user_input_count INTEGER);
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT);
    CREATE TABLE projection_thread_sessions (thread_id TEXT PRIMARY KEY, status TEXT);
    INSERT INTO projection_projects VALUES ('p', '/work');
    INSERT INTO projection_threads VALUES ('a', 'p', 'Asks', '2026-12-05T11:00:00Z', NULL, NULL, NULL, 0, 1);
    INSERT INTO projection_threads VALUES ('b', 'p', 'Busy', '2026-12-05T10:00:00Z', NULL, NULL, '/work/tree', 0, 0);
    INSERT INTO projection_threads VALUES ('c', 'p', 'Gone', '2026-12-05T12:00:00Z', NULL, '2026-12-05T12:00:00Z', NULL, 0, 0);
    INSERT INTO projection_thread_sessions VALUES ('b', 'running');`);
  db.close();
  const result = readChats('t3', file, NOW);
  assert.deepEqual(result.state === 'ready' && result.chats.map((c) => [c.id, c.state, c.cwd]), [['a', 'needs_you', '/work'], ['b', 'working', '/work/tree']]);
});

test('a database that changed shape is reported plainly; a missing one is "missing"', () => {
  const root = tempDir('ym-shape-');
  const codex = join(root, 'codex.sqlite');
  codexDb(codex, { withCwd: false }).close();
  assert.deepEqual(readChats('codex', codex, NOW), { state: 'error', message: 'The Codex chat database changed shape; update Yardmaster.' });
  const t3 = join(root, 't3.sqlite');
  new DatabaseSync(t3).exec('CREATE TABLE something_else (x TEXT)');
  assert.deepEqual(readChats('t3', t3, NOW), { state: 'error', message: 'The T3 Code chat database changed shape; update Yardmaster.' });
  const partial = join(root, 't3-partial.sqlite');
  new DatabaseSync(partial).exec('CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT)');
  assert.equal(readChats('t3', partial, NOW).state, 'error');
  assert.deepEqual(readChats('codex', join(root, 'absent.sqlite'), NOW), { state: 'missing' });
  const broken = join(root, 'broken.sqlite');
  writeFileSync(broken, 'this is not a database at ' + root);
  const unreadable = readChats('codex', broken, NOW);
  assert.equal(unreadable.state, 'error');
  assert.doesNotMatch(unreadable.state === 'error' ? unreadable.message : '', new RegExp(root));
});

test('matching: the exact repository wins, then the deepest listed folder; nothing else', () => {
  const targets = [
    { id: 'outer', repo: null, path: '/work' },
    { id: 'inner', repo: null, path: '/work/site' },
    { id: 'byrepo', repo: 'Acme/App', path: '/elsewhere' },
    { id: 'lookalike', repo: null, path: '/work/site-old' },
  ];
  assert.deepEqual(matchChat({ repo: 'acme/app', cwd: '/work/site/src' }, targets), { projectId: 'byrepo', matchedBy: 'repo' });
  assert.deepEqual(matchChat({ repo: 'acme/other', cwd: '/work/site/src' }, targets), { projectId: 'inner', matchedBy: 'folder' });
  assert.deepEqual(matchChat({ repo: null, cwd: '/work/site-older' }, targets), { projectId: 'outer', matchedBy: 'folder' });
  assert.deepEqual(matchChat({ repo: null, cwd: '/tmp/x' }, targets), { projectId: null, matchedBy: null });
  assert.deepEqual(matchChat({ repo: null, cwd: null }, targets), { projectId: null, matchedBy: null });
});

const ready = (chats: object[]): ReaderAnswer => ({ pid: 1, result: { state: 'ready', chats: chats as never } });
const raw = (id: string, app: 'codex' | 't3', over: object = {}) => ({ id, app, title: id, state: 'idle', updatedAt: NOW, cwd: null, repo: null, ...over });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('chat reading is off by default and the snapshot is read on a timer, never inside the request', async () => {
  const box = tempDir('ym-chat-off-');
  process.env.YARDMASTER_HOME = join(box, 'home');
  const coord = new Coordinator(openDb(join(box, 'y.db')));
  let reads = 0;
  const read = async (request: ChatRequest) => {
    reads++;
    return request.app === 'codex' ? ready([raw('c1', 'codex', { repo: 'acme/app' }), raw('c2', 'codex', { cwd: '/x' })]) : ready([]);
  };
  const off = new Portfolio(coord, { github: async () => null, config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }), chats: { read } });
  try {
    assert.equal(off.chatsFor().state, 'off');
    await sleep(30);
    assert.equal(reads, 0, 'nothing is read while chat reading is off');
    const project = off.registry.addRepo('acme/app');
    let includeUnmatched = false;
    const on = new Portfolio(coord, {
      github: async () => null, config: () => ({ roots: [], chats: { enabled: true, includeUnmatched } }),
      chats: { read, intervalMs: 20, demandWindowMs: 80, overviewFile: join(box, 'none.json') },
    });
    assert.equal(on.chatsFor().state, 'loading');
    assert.equal(reads, 0, 'the request only records that it asked');
    // The first read runs on a timer right after the ask; give a loaded machine time for it.
    for (let i = 0; i < 100 && on.chatsFor().state !== 'ready'; i++) await sleep(20);
    const view = on.chatsFor();
    assert.equal(view.state, 'ready');
    assert.deepEqual(view.state === 'ready' && view.chats.map((c) => [c.id, c.projectId, c.matchedBy, c.openUrl]), [['c1', project.id, 'repo', 'codex://threads/c1']]);
    includeUnmatched = true;
    const all = on.chatsFor();
    assert.deepEqual(all.state === 'ready' && all.chats.map((c) => c.id), ['c1', 'c2']);
    assert.deepEqual(on.chatsFor(project.id).state === 'ready' && (on.chatsFor(project.id) as { chats: { id: string }[] }).chats.map((c) => c.id), ['c1']);
    // Without a page asking, the poller stops.
    await sleep(250);
    const settled = reads;
    await sleep(150);
    assert.equal(reads, settled);
    assert.ok(settled >= 2 && settled % 2 === 0, `each refresh reads both apps (${settled} reads)`);
    on.stop();
  } finally {
    off.stop();
    coord.db.close();
  }
});

test('a fresh T3 overview adds goals and next steps to the matching T3 chat', async () => {
  const dir = tempDir('ym-chat-enrich-');
  const overviewFile = join(dir, 't3-overview.json');
  const at = new Date(NOW).toISOString();
  writeFileSync(overviewFile, JSON.stringify({
    version: 1, generatedAt: at, projects: [{ id: 'p', title: 'P' }],
    threads: [{ id: 't-asks', projectId: 'p', title: 'T', link: 'https://app.t3.codes/threads/env/t-asks', runState: 'waiting', settled: false, pinned: false, updatedAt: at, openPullRequestCount: 0 }],
    nextActions: [{ threadId: 't-asks', state: 'blocked', goal: 'Ship it', nextAction: 'Answer the question', blocker: 'Needs a decision' }],
  }), { mode: 0o600 });
  const service = new ChatService({ now: () => NOW, overviewFile, read: async (r) => ready(r.app === 't3' ? [raw('t-asks', 't3', { state: 'needs_you', cwd: '/w' }), raw('t-other', 't3', { cwd: '/w' })] : []) });
  await service.refresh();
  const view = service.view({ enabled: true, includeUnmatched: false }, [{ id: 'pp', repo: null, path: '/w' }]);
  service.stop();
  assert.equal(view.state, 'ready');
  if (view.state !== 'ready') return;
  assert.deepEqual(view.chats.find((c) => c.id === 't-asks'), {
    id: 't-asks', app: 't3', title: 't-asks', state: 'needs_you', updatedAt: NOW, projectId: 'pp', matchedBy: 'folder',
    openUrl: 'https://app.t3.codes/threads/env/t-asks', goal: 'Ship it', nextAction: 'Answer the question', blocker: 'Needs a decision', actionState: 'blocked',
  });
  assert.equal(view.chats.find((c) => c.id === 't-other')?.openUrl, null);
  assert.deepEqual(view.sources, { codex: { state: 'ready', count: 0 }, t3: { state: 'ready', count: 2 } });
});

test('when every source fails the section is an error; one failing source is reported beside the other', async () => {
  const both = new ChatService({ now: () => NOW, overviewFile: '/nonexistent', read: async (r) => ({ pid: null, result: { state: 'error', message: `${r.app} broke.` } }) });
  await both.refresh();
  assert.deepEqual(both.view({ enabled: true, includeUnmatched: false }, []), { state: 'error', message: 'codex broke. t3 broke.' });
  const one = new ChatService({ now: () => NOW, overviewFile: '/nonexistent', read: async (r) => (r.app === 't3' ? { pid: null, result: { state: 'missing' } } : ready([])) });
  await one.refresh();
  const view = one.view({ enabled: true, includeUnmatched: false }, []);
  assert.deepEqual(view.state === 'ready' && view.sources, { codex: { state: 'ready', count: 0 }, t3: { state: 'missing' } });
  both.stop();
  one.stop();
});

test('the reader runs in its own process with a hard time limit, and the hub keeps running meanwhile', async () => {
  sandbox({ portfolio: { chats: { enabled: true } } });
  const root = tempDir('ym-child-');
  const file = fixtureCodex(root);
  const answer = await runChatReader({ app: 'codex', file, now: NOW, limit: 5 });
  assert.equal(answer.result.state, 'ready');
  assert.ok(answer.pid !== null && answer.pid !== process.pid, 'read in another process');
  assert.equal(answer.result.state === 'ready' && answer.result.chats.length, 5);

  let ticks = 0;
  const ticker = setInterval(() => ticks++, 10);
  const started = Date.now();
  const hung = await runChatReader({ app: 't3', file, now: NOW, limit: 5 }, { command: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'], timeoutMs: 300 });
  clearInterval(ticker);
  assert.deepEqual(hung, { pid: null, result: { state: 'error', message: 'Reading the T3 Code chats took too long and was stopped. It is tried again shortly.' } });
  assert.ok(Date.now() - started < 5000);
  assert.ok(ticks >= 10, `the event loop kept turning (${ticks} ticks)`);

  const garbage = await runChatReader({ app: 'codex', file, now: NOW, limit: 5 }, { command: [process.execPath, '-e', 'process.stdout.write("{}")'] });
  assert.equal(garbage.result.state === 'error' && garbage.result.message, 'The Codex chat reader gave an answer Yardmaster could not use.');
  const crashed = await runChatReader({ app: 'codex', file, now: NOW, limit: 5 }, { command: [process.execPath, '-e', 'process.exit(3)'] });
  assert.equal(crashed.result.state === 'error' && crashed.result.message, 'The Codex chat reader stopped unexpectedly.');
  const stop = new AbortController();
  const pending = runChatReader({ app: 'codex', file, now: NOW, limit: 5 }, { command: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'], signal: stop.signal });
  stop.abort();
  assert.match((await pending).result.state === 'error' ? ((await pending).result as { message: string }).message : '', /shutting down/);
});

test('titles are one line of at most 80 characters; a named Codex chat shows its name', () => {
  const prompt = 'Please refactor the billing module so that every invoice is recalculated from the ledger and also tidy the tests';
  const title = chatTitle(null, `\n  ${prompt}\nsecond line`);
  assert.equal(title.length, 80);
  assert.ok(title.endsWith('…') && prompt.startsWith(title.slice(0, -1)));
  assert.equal(chatTitle('Billing cleanup', prompt), 'Billing cleanup');
  assert.equal(chatTitle('tabs\tand   spaces'), 'tabs and spaces');
});

test('the hidden reader command reads nothing when chat reading is off, whoever starts it', async () => {
  const file = fixtureCodex(tempDir('ym-child-off-'));
  sandbox();
  const refused = await runChatReader({ app: 'codex', file, now: NOW, limit: 5 });
  assert.deepEqual(refused.result, { state: 'error', message: READER_REFUSED });
  sandbox({ portfolio: { chats: { enabled: true } } });
  assert.equal((await runChatReader({ app: 'codex', file, now: NOW, limit: 5 })).result.state, 'ready');
});

test('a snapshot older than one interval and one read is not served as current', async () => {
  let clock = NOW;
  let reads = 0;
  const service = new ChatService({
    now: () => clock, intervalMs: 15_000, timeoutMs: 20_000, overviewFile: '/nonexistent',
    read: async (r) => { reads++; return ready(r.app === 't3' ? [raw('t-asks', 't3', { state: 'needs_you', cwd: '/w' })] : []); },
  });
  try {
    await service.refresh();
    const config = { enabled: true, includeUnmatched: true };
    assert.equal(service.view(config, []).state, 'ready');
    clock += 35_000;
    assert.equal(service.view(config, []).state, 'ready', 'within one interval and one read it is current');
    clock += 1;
    assert.deepEqual(service.view(config, []), { state: 'loading' }, 'hours-old answers would say a chat still needs you');
    await service.settled();
    const before = reads;
    await service.refresh();
    assert.ok(reads > before);
    assert.equal(service.view(config, []).state, 'ready');
  } finally {
    service.stop();
  }
});

test('stopping the service stops a reader that is still running, and its timer never keeps the process alive', async () => {
  sandbox({ portfolio: { chats: { enabled: true } } });
  const dir = tempDir('ym-child-stop-');
  const pidFile = join(dir, 'pid');
  const coord = new Coordinator(openDb(join(dir, 'y.db')));
  const hang = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`;
  const portfolio = new Portfolio(coord, {
    github: async () => null, config: () => ({ roots: [], chats: { enabled: true, includeUnmatched: false } }),
    chats: { readerCommand: [process.execPath, '-e', hang], timeoutMs: 60_000, overviewFile: join(dir, 'none.json') },
  });
  try {
    const refresh = portfolio.chats.refresh();
    // The file exists a moment before the pid is in it.
    for (let i = 0; i < 250 && !(existsSync(pidFile) && readFileSync(pidFile, 'utf8')); i++) await sleep(20);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0);
    const started = Date.now();
    portfolio.stop();
    await refresh;
    assert.ok(Date.now() - started < 5000, 'stop does not wait for the read');
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try { process.kill(pid, 0); await sleep(20); } catch { alive = false; }
    }
    assert.equal(alive, false, 'the reader process was stopped');
    // The poller's timer is unref'd: a scheduled read never holds the process open on its own.
    const idle = new ChatService({ read: async () => ready([]), overviewFile: join(dir, 'none.json'), intervalMs: 60_000 });
    idle.demand();
    const timer = (idle as unknown as { timer: NodeJS.Timeout | null }).timer;
    assert.equal(timer?.hasRef(), false);
    idle.stop();
  } finally {
    portfolio.stop();
    coord.db.close();
  }
});
