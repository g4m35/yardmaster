import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, sh, tempDir } from './helpers.ts';
import { runnerKind, jobCost, billedMinutes } from '../src/ci/cost.ts';
import { analyze } from '../src/ci/analyze.ts';
import type { RepoHistory, RunRec, JobRec } from '../src/ci/history.ts';
import { lintWorkflow } from '../src/ci/workflows.ts';
import { createGitHub } from '../src/ci/github.ts';
import { decide, record, testedContext, type GuardContext } from '../src/ci/guard.ts';
import { budgetIsStale, computeBudget, currentMonth, verdict, writeBudget, type BudgetState } from '../src/ci/budget.ts';
import { runCi } from '../src/ci/cli.ts';
import { loadJobs } from '../src/ci/history.ts';
import { parsePushInput, runGate, type GateResult } from '../src/ci/gate.ts';
import { installGateHook, uninstallGateHook } from '../src/ci/hookfile.ts';
import { rememberChecked } from '../src/ci/verified.ts';
import { ship } from '../src/ci/ship.ts';
import { loadConfig } from '../src/config.ts';
import { repoSlugFromUrl } from '../src/ci/github.ts';

/** CI cost control: cost model, audit, workflow advice, the guard Action, the budget, the push gate, ship. */

// Every GitHub call in this file goes to a local mock; no real token or network is ever used.
process.env.GH_TOKEN = 'test-token';
process.env.YM_CI_NO_BACKGROUND = '1';

type Handler = (req: IncomingMessage, body: unknown, url: URL) => { status?: number; body?: unknown; headers?: Record<string, string> } | undefined;

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

async function mockGitHub(routes: Record<string, Handler>, authorization: string | null = 'Bearer test-token') {
  const calls: string[] = [];
  const posts: { path: string; body: unknown }[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const key = `${req.method} ${url.pathname}`;
      calls.push(key);
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.method === 'POST') posts.push({ path: url.pathname, body });
      assert.equal(req.headers.authorization, authorization ?? undefined);
      const h = routes[key];
      const r = h ? h(req, body, url) : undefined;
      if (!r) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ message: 'Not Found' }));
      }
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...(r.headers ?? {}) });
      res.end(JSON.stringify(r.body ?? {}));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, calls, posts, gh: createGitHub('test-token', { base, retryDelayMs: 1 }) };
}

// ---------- cost model ----------

test('runner labels map to GitHub rates; rounding is per job', () => {
  assert.equal(runnerKind(['ubuntu-latest']), 'linux');
  assert.equal(runnerKind(['ubuntu-24.04']), 'linux');
  assert.equal(runnerKind(['ubuntu-24.04-arm']), 'linux-arm');
  assert.equal(runnerKind(['ubuntu-slim']), 'linux-slim');
  assert.equal(runnerKind(['macos-15']), 'macos');
  assert.equal(runnerKind(['macos-latest-xlarge']), 'macos-xlarge');
  assert.equal(runnerKind(['macos-15-large']), 'macos-large');
  assert.equal(runnerKind(['xcode-27']), 'macos');
  assert.equal(runnerKind(['windows-2025-vs2026']), 'windows');
  assert.equal(runnerKind(['windows-11-vs2026-arm']), 'windows-arm');
  assert.equal(runnerKind(['windows-11-arm']), 'windows-arm');
  assert.equal(runnerKind(['windows-2025']), 'windows');
  assert.equal(runnerKind(['self-hosted', 'linux']), 'other');
  assert.equal(runnerKind(['blacksmith-2vcpu-ubuntu-2404']), 'other');
  const job = (sec: number, labels = ['ubuntu-latest']) => ({ labels, startedAt: '2026-11-01T00:00:00Z', completedAt: new Date(Date.parse('2026-11-01T00:00:00Z') + sec * 1000).toISOString() });
  assert.equal(billedMinutes(job(61)), 2);
  assert.equal(billedMinutes(job(60)), 1);
  assert.equal(billedMinutes(job(0)), 0);
  assert.equal(jobCost(job(61), true).usd, 0.012);
  assert.equal(jobCost(job(61), false).usd, 0, 'standard runners are free in public repos');
  assert.equal(jobCost(job(30, ['macos-latest']), true).usd, 0.062);
  assert.equal(jobCost(job(600, ['self-hosted']), true).usd, 0);
});

// ---------- audit analysis ----------

function fixtureHistory(): RepoHistory {
  const t0 = Date.parse('2026-10-01T10:00:00Z');
  const m = 60_000;
  const run = (id: number, p: Partial<RunRec>): RunRec => ({ id, workflow: 'CI', path: '.github/workflows/ci.yml', event: 'pull_request', branch: 'feat', sha: `s${id}`, tree: `t${id}`, status: 'completed', conclusion: 'success', actor: 'dev', createdAt: t0, updatedAt: t0 + 5 * m, url: '', ...p });
  const jobs = (runId: number, start: number, minutesEach: number[], labels = ['ubuntu-latest']): JobRec[] =>
    minutesEach.map((mm, i) => ({ runId, name: `j${i}`, labels, startedAt: new Date(start).toISOString(), completedAt: new Date(start + mm * m).toISOString(), conclusion: 'success' }));
  const runs = [
    run(1, { tree: 'TA', createdAt: t0, updatedAt: t0 + 5 * m }),
    run(2, { event: 'push', branch: 'main', tree: 'TA', createdAt: t0 + 10 * m, updatedAt: t0 + 15 * m }), // re-tests TA
    run(3, { tree: 'TC', conclusion: 'failure', createdAt: t0 + 20 * m, updatedAt: t0 + 30 * m }), // fails, then outdated
    run(4, { sha: 'D', tree: 'TD', createdAt: t0 + 25 * m, updatedAt: t0 + 27 * m }),
    run(5, { event: 'push', sha: 'D', tree: 'TD', createdAt: t0 + 26 * m, updatedAt: t0 + 28 * m }), // same commit twice
    run(6, { event: 'dynamic', workflow: 'npm in /', path: '', actor: 'dependabot[bot]', branch: 'dependabot/npm/x' }),
    run(7, { event: 'schedule', branch: 'main', tree: 'TA', createdAt: t0 + 40 * m, updatedAt: t0 + 45 * m }), // deliberate
    run(8, { branch: 'claude/fix-login', tree: 'TZ', createdAt: t0 + 50 * m, updatedAt: t0 + 52 * m }),
  ];
  const jobMap = new Map<number, JobRec[]>([
    [1, jobs(1, t0, [3.5, 3.5])],
    [2, jobs(2, t0 + 10 * m, [4])],
    [3, jobs(3, t0 + 20 * m, [10])],
    [4, jobs(4, t0 + 25 * m, [2])],
    [5, jobs(5, t0 + 26 * m, [2])],
    [6, jobs(6, t0, [1])],
    [7, jobs(7, t0 + 40 * m, [4])],
    [8, jobs(8, t0 + 50 * m, [1.5], ['self-hosted'])],
  ]);
  return { repo: 'acme/app', private: true, defaultBranch: 'main', since: t0, runs, jobs: jobMap };
}

test('audit finds re-tested trees, failures, outdated runs, duplicates and rounding', () => {
  const a = analyze(fixtureHistory(), 30);
  assert.equal(a.runs, 8);
  assert.deepEqual([a.retested.runs, a.retested.minutes], [1, 4], 'the push to main re-tested tree TA');
  assert.deepEqual([a.failed.runs, a.failed.minutes], [1, 10]);
  assert.deepEqual([a.superseded.runs, a.superseded.minutes], [1, 10], 'run 3 was still going when commit D was pushed');
  assert.deepEqual([a.duplicate.runs, a.duplicate.minutes], [1, 2], 'commit D ran on push and pull_request');
  assert.deepEqual([a.avoidable.runs, a.avoidable.minutes], [3, 16], 'each avoidable run counted once');
  assert.equal(a.dependabot.runs, 1);
  assert.equal(a.agentBranches.runs, 1);
  assert.equal(a.otherRunnerJobs, 1, 'self-hosted job is not billed by GitHub');
  // 3.5 + 3.5 round to 4 + 4: one minute of rounding there.
  assert.equal(a.rounding.minutes, 1);
  assert.equal(a.minutes, 8 + 4 + 10 + 2 + 2 + 1 + 4);
  assert.ok(Math.abs(a.usd - a.minutes * 0.006) < 1e-9);
  assert.equal(a.workflows[0]!.retestedMinutes, 4);
});

// ---------- workflow advice ----------

test('workflow lint flags what wastes minutes and stays quiet on a tuned workflow', () => {
  const wasteful = `name: CI
on: [push, pull_request]
jobs:
  test:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test
`;
  const codes = lintWorkflow({ path: '.github/workflows/ci.yml', text: wasteful }).map((f) => f.code).sort();
  assert.deepEqual(codes, ['double-trigger', 'drafts', 'no-cancel', 'no-guard', 'no-timeout', 'pricey-os-on-pr']);

  const tuned = `name: CI
on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
concurrency:
  group: ci-\${{ github.head_ref || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
jobs:
  guard:
    runs-on: ubuntu-slim
    timeout-minutes: 5
    steps:
      - id: guard
        uses: g4m35/yardmaster@v0.4.0
  test:
    needs: guard
    if: needs.guard.outputs.skip != 'true' && github.event.pull_request.draft != true
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - run: npm test
`;
  assert.deepEqual(lintWorkflow({ path: '.github/workflows/ci.yml', text: tuned }), []);
  const summary = tuned + `  summary:
    needs: test
    if: always()
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: test "\${{ needs.test.result }}" = success
`;
  assert.deepEqual(lintWorkflow({ path: '.github/workflows/ci.yml', text: summary }).map((f) => f.code), ['slim'], 'a shell-only summary job belongs on a 1-core runner');
  const stats = { name: 'CI', path: '.github/workflows/ci.yml', runs: 10, minutes: 100, usd: 0.6, jobsPerRun: 12, avgJobMinutes: 1.2, retestedMinutes: 40 };
  const withStats = lintWorkflow({ path: '.github/workflows/ci.yml', text: tuned.replace('uses: g4m35/yardmaster@v0.4.0', 'run: echo') }, stats);
  assert.ok(withStats.some((f) => f.code === 'no-guard' && f.level === 'high' && f.message.includes('40 minutes')));
  assert.ok(withStats.some((f) => f.code === 'small-jobs'));
});

// ---------- GitHub client ----------

test('GitHub client retries server errors on reads, paginates, and never sends the token elsewhere', async () => {
  let n = 0;
  const m = await mockGitHub({
    'GET /flaky': () => (++n < 3 ? { status: 502, body: { message: 'bad gateway' } } : { body: { ok: true } }),
    'GET /items': (_r, _b, url) => url.searchParams.get('page') === '2' ? { body: [3] } : { body: [1, 2], headers: { link: `<${m.base}/items?page=2>; rel="next"` } },
    'GET /evil': () => ({ body: [1], headers: { link: '<https://attacker.example/steal>; rel="next"' } }),
  });
  assert.deepEqual(await m.gh.get('/flaky'), { ok: true });
  assert.equal(n, 3);
  assert.deepEqual(await m.gh.paginate('/items', null), [1, 2, 3]);
  await assert.rejects(m.gh.paginate('/evil', null), /Refusing to call https:\/\/attacker\.example/);
  assert.equal(repoSlugFromUrl('git@github.com:acme/app.git'), 'acme/app');
  assert.equal(repoSlugFromUrl('https://github.com/acme/app'), 'acme/app');
  assert.equal(repoSlugFromUrl('ssh://git@github.com/acme/app.git'), 'acme/app');
  assert.equal(repoSlugFromUrl('https://gitlab.com/acme/app.git'), null);
});

// ---------- the guard Action ----------


const [BASE, HEAD, MERGE, TREE, PUSH, OTHER] = ['a', 'b', 'c', 'd', 'e', 'f'].map(ch => ch.repeat(40)) as [string, string, string, string, string, string];
const WORKFLOW = '.github/workflows/ci.yml';
const WORKFLOW_SHA = '1'.repeat(40);
const REPO = 'acme/app';
const RUN_URL = 'https://github.com/acme/app/actions/runs/7';
const at = (sec: number) => new Date(Date.parse('2026-11-05T20:00:00Z') + sec * 1000).toISOString();

function guardCtx(p: Partial<GuardContext> = {}): GuardContext {
  return { repo: REPO, sha: MERGE, event: 'pull_request', ref: 'refs/pull/8/merge', runId: 99, runAttempt: 1,
    payload: { pull_request: { number: 8, head: { sha: HEAD }, base: { ref: 'main', sha: BASE } } },
    workflowPath: WORKFLOW, workflowSha: WORKFLOW_SHA, serverUrl: 'https://github.com', ...p };
}
function pushCtx(): GuardContext {
  return guardCtx({ sha: PUSH, event: 'push', ref: 'refs/heads/main', payload: { before: BASE, after: PUSH, head_commit: { tree_id: TREE } } });
}
const status = (context: string, description: string, login: string, extra: Record<string, unknown> = {}) =>
  ({ state: 'success', context, description, target_url: RUN_URL, created_at: at(100), creator: { login }, ...extra });
const evidenceStep = (merge = MERGE, workflow = WORKFLOW_SHA, attempt = 1) =>
  ({ name: `Yardmaster evidence ${merge} ${workflow} ${attempt}`, status: 'completed', conclusion: 'success' });
const job = (name: string, sha = HEAD, conclusion = 'success') => ({
  name, run_id: 7, head_sha: sha, status: 'completed', conclusion,
  started_at: at(name === 'done' ? 96 : 12), completed_at: at(name === 'done' ? 104 : 95), steps: [evidenceStep()],
});
const requiredJobs = ['guard', 'test (ubuntu-latest, 22)', 'test (macos-latest, 22)', 'done'];
const goodJobs = () => requiredJobs.map(name => job(name));
const goodRun = () => ({
  id: 7, path: WORKFLOW, event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1, head_sha: HEAD,
  run_started_at: at(0), html_url: RUN_URL, repository: { full_name: REPO },
  pull_requests: [{ number: 8, head: { sha: HEAD }, base: { ref: 'main', sha: BASE, repo: { url: 'https://api.github.com/repos/acme/app' } } }],
});
const evidence = (tree = TREE, merge = MERGE, base = BASE, attempt = 1) => ['v2', tree, merge, base, attempt].join(' ');
const inputs = { trustLocal: false, trustedUsers: [], waitSeconds: 0, requiredJobs, recorderJob: 'done' };

test('guard requires an exact successful PR merge, base, run attempt and every named job', async () => {
  const context = testedContext(WORKFLOW);
  let statuses: unknown[], run: Record<string, unknown>, jobs: unknown[], count: number, parents: string[];
  const reset = () => {
    statuses = [status(context, evidence(), 'github-actions[bot]')];
    run = goodRun();
    jobs = goodJobs();
    count = jobs.length;
    parents = [BASE, HEAD];
  };
  reset();
  const m = await mockGitHub({
    ['GET /repos/acme/app/git/commits/' + MERGE]: () => ({ body: { tree: { sha: TREE }, parents: parents.map(sha => ({ sha })) } }),
    ['GET /repos/acme/app/git/commits/' + HEAD]: () => ({ body: { tree: { sha: TREE } } }),
    ['GET /repos/acme/app/commits/' + HEAD + '/statuses']: () => ({ body: statuses }),
    ['GET /repos/acme/app/commits/' + MERGE + '/statuses']: () => ({ body: [] }),
    'GET /repos/acme/app/actions/runs/7': () => ({ body: run }),
    'GET /repos/acme/app/actions/runs/7/attempts/1/jobs': () => ({ body: { total_count: count, jobs } }),
  });
  const decision = () => decide(m.gh, guardCtx(), inputs);
  assert.deepEqual(await decision(), { skip: true, reason: 'this exact file tree already passed this workflow (recorded pass)', tree: TREE, url: RUN_URL });

  for (const [name, mutate] of [
    ['legacy tree-only claim', () => { statuses = [status(context, 'tree ' + TREE, 'github-actions[bot]')]; }],
    ['different tree', () => { statuses = [status(context, evidence(OTHER), 'github-actions[bot]')]; }],
    ['different merge', () => { statuses = [status(context, evidence(TREE, OTHER), 'github-actions[bot]')]; }],
    ['different base', () => { statuses = [status(context, evidence(TREE, MERGE, OTHER), 'github-actions[bot]')]; }],
    ['user claim', () => { statuses = [status(context, evidence(), 'alice')]; }],
    ['other host', () => { statuses = [status(context, evidence(), 'github-actions[bot]', { target_url: 'https://example.invalid/acme/app/actions/runs/7' })]; }],
    ['claim before start', () => { statuses = [status(context, evidence(), 'github-actions[bot]', { created_at: at(-10) })]; }],
    ['other workflow', () => { run.path = '.github/workflows/other.yml'; }],
    ['other repo', () => { run.repository = { full_name: 'other/app' }; }],
    ['different head', () => { run.head_sha = OTHER; }],
    ['different attempt', () => { run.run_attempt = 2; }],
    ['different PR', () => { run.pull_requests = [{ ...goodRun().pull_requests[0], number: 9 }]; }],
    ['missing GitHub base link', () => { run.pull_requests = []; }],
    ['linked base reflects the current PR but the prior attempt checked out an older merge', () => {
      jobs[2] = { ...job(requiredJobs[2]!), steps: [evidenceStep(OTHER)] };
    }],
    ['checkout happened under another workflow revision', () => { jobs[2] = { ...job(requiredJobs[2]!), steps: [evidenceStep(MERGE, OTHER)] }; }],
    ['checkout happened on another attempt', () => { jobs[2] = { ...job(requiredJobs[2]!), steps: [evidenceStep(MERGE, WORKFLOW_SHA, 2)] }; }],
    ['missing checkout evidence for one matrix job', () => { jobs[2] = { ...job(requiredJobs[2]!), steps: [] }; }],
    ['evidence step was skipped', () => { jobs[2] = { ...job(requiredJobs[2]!), steps: [{ ...evidenceStep(), conclusion: 'skipped' }] }; }],
    ['ambiguous evidence steps', () => { jobs[2] = { ...job(requiredJobs[2]!), steps: [evidenceStep(), evidenceStep()] }; }],
    ['wrong merge parents', () => { parents = [OTHER, HEAD]; }],
    ['failed run', () => { run.conclusion = 'failure'; }],
    ['open run', () => { run.status = 'in_progress'; }],
    ['unfinished required job after the other jobs', () => { jobs[jobs.length - 1] = { ...job('done'), status: 'in_progress', started_at: at(103), completed_at: null }; }],
    ['queued recorder', () => { jobs[jobs.length - 1] = { ...job('done'), status: 'queued', completed_at: null }; }],
    ['required matrix leg missing', () => { jobs.splice(2, 1); count = jobs.length; }],
    ['late finished test cannot impersonate recorder', () => { jobs[1] = { ...job(requiredJobs[1]!), completed_at: at(101) }; }],
    ['recorder started after the claim', () => { jobs[jobs.length - 1] = { ...job('done'), started_at: at(102) }; }],
    ['incomplete listing', () => { count++; }],
    ['jobs from a different run', () => { jobs[1] = { ...job(requiredJobs[1]!), run_id: 8 }; }],
  ] as const) {
    reset();
    mutate();
    assert.equal((await decision()).skip, false, name);
  }

  reset();
  jobs[1] = job(requiredJobs[1]!, HEAD, 'skipped');
  const optional = { ...inputs, allowSkipped: ['test', 'performance'] };
  assert.equal((await decide(m.gh, guardCtx(), optional)).skip, false, 'allow-skipped cannot override a named requirement');
  reset();
  jobs.push(job('performance', HEAD, 'skipped'));
  count++;
  assert.equal((await decide(m.gh, guardCtx(), optional)).skip, true, 'an explicitly optional completed skip counts');
  assert.equal((await decide(m.gh, guardCtx(), { ...optional, requiredJobs: [] })).skip, false);
  assert.equal((await decide(m.gh, guardCtx({ workflowSha: undefined }), optional)).skip, false);
  assert.equal((await decide(m.gh, guardCtx(), { ...optional, recorderJob: undefined })).skip, false, 'only a named, completed recorder may finish after the record');
});

test('push and merge queue run history cannot establish the previous event base', async () => {
  const pushRun = { ...goodRun(), event: 'push', head_sha: PUSH, head_branch: 'main', head_commit: { tree_id: TREE } };
  const jobs = requiredJobs.map(name => job(name, PUSH));
  const groupRef = 'refs/heads/gh-readonly-queue/main/pr-8-fixture';
  const groupRun = { ...pushRun, event: 'merge_group', head_branch: groupRef.slice('refs/heads/'.length) };
  const m = await mockGitHub({
    ['GET /repos/acme/app/git/commits/' + PUSH]: () => ({ body: { tree: { sha: TREE }, parents: [{ sha: BASE }] } }),
    'GET /repos/acme/app/actions/workflows/ci.yml/runs': () => ({ body: { workflow_runs: [pushRun, groupRun] } }),
    'GET /repos/acme/app/actions/runs/7/attempts/1/jobs': () => ({ body: { jobs, total_count: jobs.length } }),
    ['GET /repos/acme/app/commits/' + PUSH + '/statuses']: () => ({ body: [status(testedContext(WORKFLOW), evidence(), 'github-actions[bot]')] }),
  });
  assert.equal((await decide(m.gh, pushCtx(), inputs)).skip, false);
  const mergeGroup = guardCtx({ sha: PUSH, event: 'merge_group', ref: groupRef,
    payload: { merge_group: { head_sha: PUSH, base_ref: 'refs/heads/main', base_sha: BASE } } });
  assert.equal((await decide(m.gh, mergeGroup, inputs)).skip, false);
  assert.deepEqual(m.calls, ['GET /repos/acme/app/git/commits/' + PUSH]);
});

test('trust-local remains explicit and waits only for a signoff on the tested tree', async () => {
  let signer = 'alice', reads = 0;
  const m = await mockGitHub({
    ['GET /repos/acme/app/git/commits/' + MERGE]: () => ({ body: { tree: { sha: TREE } } }),
    ['GET /repos/acme/app/git/commits/' + HEAD]: () => ({ body: { tree: { sha: OTHER } } }),
    ['GET /repos/acme/app/commits/' + HEAD + '/statuses']: () => ({ body: (reads++, []) }),
    ['GET /repos/acme/app/commits/' + MERGE + '/statuses']: () => ({ body: [] }),
    ['GET /repos/acme/app/commits/' + PUSH + '/statuses']: () => ({ body: [
      status('yardmaster/verified', 'tree ' + TREE, signer),
    ] }),
  });
  assert.equal((await decide(m.gh, pushCtx(), inputs)).skip, false);
  const local = { ...inputs, trustLocal: true, trustedUsers: ['alice', 'renovate[bot]'] };
  assert.equal((await decide(m.gh, pushCtx(), local)).skip, true);
  assert.equal((await decide(m.gh, pushCtx(), { ...local, trustedUsers: [] })).skip, false);
  signer = 'renovate[bot]';
  assert.equal((await decide(m.gh, pushCtx(), local)).skip, false);
  assert.equal((await decide(m.gh, guardCtx(), { ...local, waitSeconds: 2, pollMs: 20 })).skip, false);
  assert.equal(reads, 1, 'no wait when the signoff could never match');
  assert.equal((await decide(m.gh, guardCtx({ event: 'pull_request_target' }), local)).skip, false);
});

test('recorder writes the exact merge, base and attempt, and rejects a different merge', async () => {
  let blocked = false, parents = [BASE, HEAD];
  const m = await mockGitHub({
    ['GET /repos/acme/app/git/commits/' + MERGE]: () => ({ body: { tree: { sha: TREE }, parents: parents.map(sha => ({ sha })) } }),
    ['POST /repos/acme/app/statuses/' + HEAD]: () => ({ status: blocked ? 403 : 201, body: {} }),
  });
  const ctx = guardCtx({ runAttempt: 2 });
  assert.equal((await record(m.gh, ctx)).posted, true);
  assert.deepEqual(m.posts[0], { path: '/repos/acme/app/statuses/' + HEAD, body: {
    state: 'success', context: testedContext(WORKFLOW), description: evidence(TREE, MERGE, BASE, 2),
    target_url: 'https://github.com/acme/app/actions/runs/99',
  } });
  blocked = true;
  assert.equal((await record(m.gh, ctx)).posted, false, 'fork PR tokens cannot write statuses');
  parents = [OTHER, HEAD];
  assert.equal((await record(m.gh, ctx)).posted, false);
  assert.equal((await record(m.gh, pushCtx())).posted, false);
  assert.equal((await record(m.gh, guardCtx({ event: 'pull_request_target' }))).posted, false);
  assert.equal(m.posts.length, 2);
});

test('simulator scope recognizes only edited standalone docs on the exact tested base', () => {
  const { repo } = sandbox();
  const base = sh(repo, 'git', ['rev-parse', 'HEAD']);
  const commit = () => sh(repo, 'git', ['commit', '-qam', 'fixture change']);
  const scope = (parent: string, head = sh(repo, 'git', ['rev-parse', 'HEAD'])) => {
    const output = join(tempDir('ym-simulator-scope-'), 'github-output');
    const script = new URL('../scripts/simulator-scope.mjs', import.meta.url);
    const result = spawnSync(process.execPath, [decodeURIComponent(script.pathname), parent, head], {
      cwd: repo, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(output, 'utf8').trim();
  };
  sh(repo, 'mkdir', ['-p', 'docs']);
  writeFileSync(join(repo, 'docs/DASHBOARD.md'), 'fixture docs');
  writeFileSync(join(repo, 'native.swift'), 'fixture input');
  sh(repo, 'git', ['add', '-A']);
  commit();
  const previous = sh(repo, 'git', ['rev-parse', 'HEAD']);

  writeFileSync(join(repo, 'docs/DASHBOARD.md'), 'edited docs');
  commit();
  const docs = sh(repo, 'git', ['rev-parse', 'HEAD']);
  assert.equal(scope(previous), 'docs-only=true');
  assert.equal(scope(base), 'docs-only=false', 'base moved');
  assert.equal(scope(previous, previous), 'docs-only=false', 'checked out the wrong commit');

  writeFileSync(join(repo, 'native.swift'), 'native behavior changed');
  writeFileSync(join(repo, 'docs/DASHBOARD.md'), 'docs edited with native code');
  commit();
  assert.equal(scope(docs), 'docs-only=false');
  const native = sh(repo, 'git', ['rev-parse', 'HEAD']);
  chmodSync(join(repo, 'docs/DASHBOARD.md'), 0o755);
  commit();
  assert.equal(scope(native), 'docs-only=false', 'mode change');
});

test('the bundled Action is up to date with its source', () => {
  const r = spawnSync(process.execPath, ['scripts/build-action.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

// ---------- budget ----------

test('budget uses GitHub billing numbers when allowed, estimates otherwise', async () => {
  sandbox();
  const now = new Date();
  const m = await mockGitHub({
    'GET /users/acme': () => ({ body: { type: 'User', login: 'acme' } }),
    'GET /users/acme/settings/billing/usage/summary': () => ({ body: { usageItems: [
      { product: 'Actions', sku: 'actions_linux', unitType: 'Minutes', grossQuantity: 1500, grossAmount: 9, netAmount: 0 },
      { product: 'Actions', sku: 'actions_storage', unitType: 'GigabyteHours', grossQuantity: 10, grossAmount: 0.5, netAmount: 0 },
    ] } }),
    'GET /users/solo': () => ({ body: { type: 'User', login: 'solo' } }),
    'GET /user': () => ({ body: { login: 'solo' } }),
    'GET /user/repos': () => ({ body: [{ full_name: 'solo/app' }] }),
    'GET /repos/solo/app/actions/runs': () => ({ body: { total_count: 1, workflow_runs: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: 'a', head_commit: { tree_id: 't' }, status: 'completed', conclusion: 'success', actor: { login: 'solo' }, created_at: now.toISOString(), updated_at: now.toISOString(), html_url: '' }] } }),
    'GET /repos/solo/app/actions/runs/1/jobs': () => ({ body: { jobs: [0, 1].map(() => ({ run_id: 1, name: 'test', labels: ['ubuntu-latest'], status: 'completed', conclusion: 'success', started_at: '2026-11-01T00:00:00Z', completed_at: '2026-11-01T00:02:30Z' })) } }),
  });
  const cfg = loadConfig().ci.budget;
  const billed = await computeBudget(m.gh, 'acme', cfg, { now });
  assert.equal(billed.source, 'billing');
  assert.equal(billed.spentUsd, 9, 'storage has its own allowance and is left out');
  assert.equal(billed.minutes, 1500);
  const est = await computeBudget(m.gh, 'solo', cfg, { now });
  assert.equal(est.source, 'estimate');
  assert.ok(Math.abs(est.spentUsd - 6 * 0.006) < 1e-9, `2 jobs x 3 billed minutes, got ${est.spentUsd}`);
  assert.equal(verdict({ ...est, spentUsd: 12.5 }, cfg).level, 'over');
  assert.notEqual(verdict({ ...est, spentUsd: 12.5, projectedUsd: 12.5 }, { ...cfg, extraUsd: 10 }).level, 'over', 'raising extraUsd takes effect without waiting for a refresh');
  assert.equal(verdict({ ...est, spentUsd: 15, includedUsd: 100 }, cfg).level, 'over', 'the allowance comes from current settings, not the cached state');
  assert.equal(est.plan, null, 'no plan in the /user reply: assume Free');
  assert.notEqual(verdict({ ...est, spentUsd: 15, projectedUsd: 15, plan: 'pro' }, cfg).level, 'over', 'a Pro plan includes $18');
  assert.equal(verdict({ ...billed, overageUsd: 0.4 }, cfg).level, 'over', "GitHub's own overage figure counts even when our sum says otherwise");
  assert.equal(verdict({ ...est, spentUsd: 1, projectedUsd: 11 }, cfg).level, 'warn');
  assert.equal(verdict({ ...est, spentUsd: 1, projectedUsd: 2 }, cfg).level, 'ok');
  assert.equal(budgetIsStale(billed, cfg, billed.at + 30 * 60_000), true);
  assert.equal(budgetIsStale(est, cfg, est.at + 30 * 60_000), false);
  assert.equal(budgetIsStale(est, cfg, est.at + 61 * 60_000), true);
});

test('budget takes the allowance from the GitHub plan when the token can see it', async () => {
  sandbox();
  const m = await mockGitHub({
    'GET /users/pat': () => ({ body: { type: 'User', login: 'pat' } }),
    'GET /user': () => ({ body: { login: 'pat', plan: { name: 'pro' } } }),
    'GET /users/pat/settings/billing/usage/summary': () => ({ body: { usageItems: [] } }),
  });
  const cfg = loadConfig().ci.budget;
  const s = await computeBudget(m.gh, 'pat', cfg);
  assert.equal(s.plan, 'pro');
  assert.equal(s.includedUsd, 18);
  const pinned = await computeBudget(m.gh, 'pat', { ...cfg, includedUsd: 50 });
  assert.equal(pinned.includedUsd, 50, 'a configured allowance wins');
  assert.ok(!m.calls.slice(3).includes('GET /user'), 'no plan lookup when the allowance is configured');
});

test('job cache notices a re-run: same run id, new attempt', async () => {
  sandbox();
  let attempts = 1;
  let fetches = 0;
  const job = (n: number) => ({ run_id: 7, name: `attempt ${n}`, labels: ['ubuntu-latest'], status: 'completed', conclusion: 'success', started_at: '2026-11-01T00:00:00Z', completed_at: '2026-11-01T00:01:00Z' });
  const m = await mockGitHub({
    'GET /repos/acme/app/actions/runs/7/jobs': () => {
      fetches++;
      return { body: { jobs: Array.from({ length: attempts }, (_, i) => job(i + 1)) } };
    },
  });
  const run = (updatedAt: number): RunRec => ({ id: 7, workflow: 'CI', path: '.github/workflows/ci.yml', event: 'push', branch: 'main', sha: 'a', tree: 't', status: 'completed', conclusion: 'success', actor: 'x', createdAt: 1, updatedAt, url: '' });
  assert.equal((await loadJobs(m.gh, 'acme/app', [run(1000)])).get(7)!.length, 1);
  assert.equal((await loadJobs(m.gh, 'acme/app', [run(1000)])).get(7)!.length, 1);
  assert.equal(fetches, 1, 'an unchanged finished run comes from the cache');
  attempts = 2;
  assert.equal((await loadJobs(m.gh, 'acme/app', [run(2000)])).get(7)!.length, 2, 'the re-run attempt is billed too');
  assert.equal(fetches, 2);
});

// ---------- the push gate ----------

function gitPush(cwd: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync('git', ['push', ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
}

function commitFile(repo: string, file: string, text: string, msg: string) {
  writeFileSync(join(repo, file), text);
  sh(repo, 'git', ['add', '-A']);
  sh(repo, 'git', ['commit', '-q', '-m', msg]);
}

function overLimitPush() {
  const box = sandbox({ ci: { coalesce: 'off' } });
  const state = { owner: 'acme', at: Date.now(), month: currentMonth(), source: 'estimate', spentUsd: 12.4, overageUsd: null, includedUsd: 12, extraUsd: 0, projectedUsd: 30, minutes: 2000, repos: [] } satisfies BudgetState;
  writeBudget(state);
  const ci = join(box.home, 'ci');
  const push = (remoteUrl = 'https://github.com/acme/app.git') => {
    const sha = sh(box.repo, 'git', ['rev-parse', 'HEAD']);
    return runGate({ cwd: box.repo, remoteUrl, stdin: `refs/heads/main ${sha} refs/heads/main ${'0'.repeat(40)}\n` });
  };
  return { ...box, ci, state, push };
}

function assertFallbackHold(result: GateResult) {
  assert.equal(result.code, 1, result.lines.join('\n'));
  assert.match(result.lines.join('\n'), /last known private visibility/);
}

function useGateApi(t: TestContext, key: 'YM_GITHUB_API' | 'GITHUB_API_URL', value?: string) {
  const prior = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  });
}

test('push gate: failing checks stop the push, a passing tree is checked once, and it cleans up after itself', () => {
  const box = sandbox();
  const bare = tempDir('ym-remote-');
  sh(bare, 'git', ['init', '-q', '--bare']);
  sh(box.repo, 'git', ['remote', 'add', 'origin', bare]);
  const count = join(box.root, 'checks-ran');
  const counter = join(box.root, 'count.mjs');
  writeFileSync(counter, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(count)}, 'x');\n`);
  writeFileSync(join(box.repo, 'yardmaster.json'), JSON.stringify({ verify: ['node check.mjs', `node ${counter}`] }));
  sh(box.repo, 'git', ['add', '-A']);
  sh(box.repo, 'git', ['commit', '-q', '-m', 'checks']);
  return installGateHook(box.repo).then(() => {
    const marker = 'BRO' + 'KEN';
    commitFile(box.repo, 'a.txt', `${marker}\n`, 'bad');
    const bad = gitPush(box.repo, ['origin', 'main']);
    assert.notEqual(bad.status, 0, 'push should be refused');
    assert.match(bad.stderr, /checks failed/);
    assert.match(bad.stderr, new RegExp(`${marker} found in a.txt`));
    assert.ok(!existsSync(count));

    commitFile(box.repo, 'a.txt', 'fine\n', 'fix');
    const good = gitPush(box.repo, ['origin', 'main']);
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stderr, /checks passed/);
    assert.equal(readFileSync(count, 'utf8'), 'x');

    const again = gitPush(box.repo, ['origin', 'main:other']);
    assert.equal(again.status, 0, again.stderr);
    assert.doesNotMatch(again.stderr, /running checks/);
    assert.equal(readFileSync(count, 'utf8'), 'x', 'same tree is never checked twice');

    // A new commit pushed while the checkout has stray files is checked in a clean temporary worktree.
    commitFile(box.repo, 'b.txt', 'more\n', 'more');
    writeFileSync(join(box.repo, 'scratch.txt'), `${marker} but untracked, so not part of the push\n`);
    const dirty = gitPush(box.repo, ['origin', 'main']);
    assert.equal(dirty.status, 0, dirty.stderr);
    assert.equal(readFileSync(count, 'utf8'), 'xx');
    assert.equal(sh(box.repo, 'git', ['worktree', 'list']).split('\n').length, 1, 'temporary worktree removed');

    commitFile(box.repo, 'c.txt', `${marker}\n`, 'bad again');
    const skipped = gitPush(box.repo, ['origin', 'main'], { YM_CI_SKIP: '1' });
    assert.equal(skipped.status, 0, 'YM_CI_SKIP lets a person push anyway');
  });
});

test('push gate keeps an existing pre-push hook and restores it on uninstall', async () => {
  const box = sandbox();
  const bare = tempDir('ym-remote-');
  sh(bare, 'git', ['init', '-q', '--bare']);
  sh(box.repo, 'git', ['remote', 'add', 'origin', bare]);
  const hookFile = join(box.repo, '.git', 'hooks', 'pre-push');
  const seen = join(box.root, 'their-hook-saw');
  const theirs = `#!/bin/sh\ncat > ${JSON.stringify(seen)}\nexit 0\n`;
  writeFileSync(hookFile, theirs);
  chmodSync(hookFile, 0o755);
  const r = await installGateHook(box.repo);
  assert.equal(r.chained, true);
  const p = gitPush(box.repo, ['origin', 'main']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(readFileSync(seen, 'utf8'), /refs\/heads\/main [0-9a-f]{40} refs\/heads\/main/, 'their hook still gets the refs');
  assert.match(p.stderr, /checks passed/);
  const u = await uninstallGateHook(box.repo);
  assert.deepEqual(u, { removed: true, restored: true });
  assert.equal(readFileSync(hookFile, 'utf8'), theirs);
});

for (const [cachedPrivate, currentPrivate] of [[false, true], [true, false]]) {
  test(`push gate rechecks cached ${cachedPrivate ? 'private' : 'public'} visibility when the repo is now ${currentPrivate ? 'private' : 'public'}`, async (t) => {
    const box = overLimitPush();
    let available = true;
    const m = await mockGitHub({ 'GET /repos/acme/app': () => available ? { body: { private: currentPrivate } } : { status: 503 } });
    useGateApi(t, 'YM_GITHUB_API', m.base);
    const cache = join(box.ci, 'repos.json');
    writeFileSync(cache, JSON.stringify({ 'acme/app': { private: cachedPrivate, at: Date.now() - 60_000 } }));

    const result = await box.push();
    assert.equal(result.code, currentPrivate ? 1 : 0, result.lines.join('\n'));
    assert.deepEqual(m.calls, ['GET /repos/acme/app']);
    if (!currentPrivate) assert.match(result.lines.join('\n'), /checks passed/, 'clearing the budget hold still requires verification');
    available = false;
    const failedRecheck = await box.push();
    if (currentPrivate) assertFallbackHold(failedRecheck);
    else {
      assert.equal(failedRecheck.code, 0);
      assert.match(failedRecheck.lines.join('\n'), /visibility is unknown/, 'a fresh public result supersedes the legacy private flag');
    }
    assert.equal(JSON.parse(readFileSync(cache, 'utf8'))['acme/app'].private, cachedPrivate, 'legacy cache remains read-only');
  });
}

test('push gate keeps a github.com private hold when the API points at another host', async (t) => {
  const box = overLimitPush();
  sh(box.repo, 'git', ['remote', 'add', 'origin', 'https://github.com/elsewhere/app.git']);
  sh(box.repo, 'git', ['remote', 'set-url', '--push', 'origin', 'https://github.com/acme/app.git']);
  const cache = join(box.ci, 'repos.json');
  const legacy = JSON.stringify({ 'ACME/App': { private: true, at: Date.now() } });
  writeFileSync(cache, legacy);
  useGateApi(t, 'YM_GITHUB_API');
  useGateApi(t, 'GITHUB_API_URL', 'https://github.enterprise.invalid/api/v3');
  const fetch = t.mock.method(globalThis, 'fetch', async (..._args: Parameters<typeof globalThis.fetch>) => Response.json({ private: false }));
  const held = await box.push(sh(box.repo, 'git', ['remote', 'get-url', '--push', 'origin']));
  assertFallbackHold(held);
  assert.match(held.lines.join('\n'), /Run `ym ci budget acme` to refresh usage/);
  assert.equal(fetch.mock.callCount(), 0, 'the gate sends no token to an unrelated API');
  assert.equal(readFileSync(cache, 'utf8'), legacy);
  assert.equal(existsSync(join(box.ci, 'repos')), false);
});

test('following the budget refresh instruction cannot replace a github.com hold with Enterprise usage', async (t) => {
  const box = overLimitPush();
  writeFileSync(join(box.ci, 'repos.json'), JSON.stringify({ 'acme/app': { private: true, at: Date.now() } }));
  useGateApi(t, 'YM_GITHUB_API');
  useGateApi(t, 'GITHUB_API_URL', 'https://enterprise.invalid/api/v3');
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) =>
    Response.json(String(url).includes('/usage/summary') ? { usageItems: [] } : { login: 'acme', type: 'Organization' }));
  const before = readFileSync(join(box.ci, 'budget-acme.json'), 'utf8');
  assertFallbackHold(await box.push());
  const plain = (s: string) => s;
  const ui = { red: plain, green: plain, yellow: plain, cyan: plain, bold: plain, dim: plain };
  for (const quiet of [false, true]) {
    await assert.rejects(runCi('budget', {
      positional: ['acme'], flag: () => undefined, has: (k) => quiet && k === 'quiet',
    }, ui), /github\.com/i);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(readFileSync(join(box.ci, 'budget-acme.json'), 'utf8'), before);
  assertFallbackHold(await box.push());
});

test('unavailable refresh lock leaves public verification and private holds intact', async (t) => {
  const box = overLimitPush();
  const old = Date.now() - 2 * 60 * 60_000;
  writeBudget({ ...box.state, at: old });
  // Simulate a failed lock write even under test runners that ignore file modes.
  const lock = join(box.ci, 'budget-acme.lock');
  mkdirSync(lock);
  utimesSync(lock, new Date(old), new Date(old));
  let isPrivate = false;
  const server = await mockGitHub({ 'GET /repos/acme/app': () => ({ body: { private: isPrivate } }) });
  useGateApi(t, 'YM_GITHUB_API', server.base);
  delete process.env.YM_CI_NO_BACKGROUND;
  t.after(() => { process.env.YM_CI_NO_BACKGROUND = '1'; });
  const publicPush = await box.push();
  assert.equal(publicPush.code, 0, publicPush.lines.join('\n'));
  assert.match(publicPush.lines.join('\n'), /checks passed/);
  assert.match(publicPush.lines.join('\n'), /refresh could not start/);
  isPrivate = true;
  const privatePush = await box.push();
  assert.equal(privatePush.code, 1);
  assert.match(privatePush.lines.join('\n'), /Push held by the Actions budget policy/);
  assert.deepEqual(server.calls, ['GET /repos/acme/app', 'GET /repos/acme/app']);
});

test('push gate only trusts the dotcom API or the explicit loopback mock', async (t) => {
  const box = overLimitPush();
  writeFileSync(join(box.ci, 'repos.json'), JSON.stringify({ 'acme/app': { private: true, at: Date.now() } }));
  useGateApi(t, 'YM_GITHUB_API');
  useGateApi(t, 'GITHUB_API_URL');
  const fetch = t.mock.method(globalThis, 'fetch', async (..._args: Parameters<typeof globalThis.fetch>) => Response.json({ private: false }));
  for (const base of ['http://127.0.0.1:8000', 'https://api.github.com.other.invalid', 'https://api.github.com@other.invalid', 'http://api.github.com']) {
    process.env.GITHUB_API_URL = base;
    assertFallbackHold(await box.push());
  }
  process.env.YM_GITHUB_API = 'https://other.invalid';
  assertFallbackHold(await box.push());
  assert.equal(fetch.mock.callCount(), 0);

  delete process.env.YM_GITHUB_API;
  process.env.GITHUB_API_URL = 'https://api.github.com/';
  const publicPush = await box.push();
  assert.equal(publicPush.code, 0);
  assert.match(publicPush.lines.join('\n'), /checks passed/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0]?.arguments[0], 'https://api.github.com/repos/acme/app');
});

test('push gate rejects redirected visibility metadata', async (t) => {
  const box = overLimitPush();
  writeFileSync(join(box.ci, 'repos.json'), JSON.stringify({ 'acme/app': { private: true, at: Date.now() } }));
  const target = await mockGitHub({ 'GET /repos/acme/app': () => ({ body: { private: false } }) }, null);
  const source = await mockGitHub({ 'GET /repos/acme/app': () => ({ status: 302, headers: { location: `${target.base}/repos/acme/app` } }) });
  useGateApi(t, 'YM_GITHUB_API', source.base);
  assertFallbackHold(await box.push());
  assert.deepEqual(source.calls, ['GET /repos/acme/app']);
  assert.deepEqual(target.calls, []);
});

test('push gate preserves concurrent private visibility results by canonical repository', { timeout: 10_000 }, async (t) => {
  const box = overLimitPush();
  const otherRemote = 'git@github.com:acme/other.git';
  let available = true;
  const response = () => available ? { body: { private: true } } : { status: 503 };
  const m = await mockGitHub({
    'GET /repos/acme/app': response,
    'GET /repos/acme/other': response,
    'GET /repos/ACME/APP': response,
  });
  useGateApi(t, 'YM_GITHUB_API', m.base);
  const start = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    if (++attempts === 2) start.resolve();
    await start.promise;
    return fetch(...args);
  });
  const pushes = await Promise.all([box.push(), box.push(otherRemote)]);
  assert.deepEqual(pushes.map(({ code }) => code), [1, 1]);
  assert.equal(readdirSync(join(box.ci, 'repos')).length, 2);
  available = false;
  assertFallbackHold(await box.push('ssh://git@github.com/ACME/APP.git'));
  assertFallbackHold(await box.push(otherRemote));
});

test('push gate reads the latest cached visibility after an overlapping lookup fails', { timeout: 10_000 }, async (t) => {
  const box = overLimitPush();
  writeFileSync(join(box.ci, 'repos.json'), JSON.stringify({ 'acme/app': { private: true, at: Date.now() } }));
  const m = await mockGitHub({ 'GET /repos/acme/app': () => ({ body: { private: false } }) });
  useGateApi(t, 'YM_GITHUB_API', m.base);
  const failureStarted = Promise.withResolvers<void>();
  const releaseFailure = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]).endsWith('/repos/ACME/APP')) {
      failureStarted.resolve();
      await releaseFailure.promise;
      return new Response(null, { status: 503 });
    }
    return fetch(...args);
  });
  const failing = box.push('ssh://git@github.com/ACME/APP.git');
  try {
    await failureStarted.promise;
    assert.equal((await box.push()).code, 0);
  } finally {
    releaseFailure.resolve();
  }
  const fallback = await failing;
  assert.equal(fallback.code, 0);
  assert.match(fallback.lines.join('\n'), /visibility is unknown/);
});

test('push gate uses a live public result when the visibility cache cannot be written', async (t) => {
  const box = overLimitPush();
  const cache = join(box.ci, 'repos.json');
  const legacy = JSON.stringify({ 'acme/app': { private: true, at: Date.now() } });
  writeFileSync(cache, legacy, { mode: 0o444 });
  writeFileSync(join(box.ci, 'repos'), 'unavailable cache directory');
  chmodSync(box.ci, 0o555);
  t.after(() => chmodSync(box.ci, 0o755));
  let available = true;
  const m = await mockGitHub({ 'GET /repos/acme/app': () => available ? { body: { private: false } } : { status: 503 } });
  useGateApi(t, 'YM_GITHUB_API', m.base);

  const passing = await box.push();
  assert.equal(passing.code, 0, passing.lines.join('\n'));
  assert.match(passing.lines.join('\n'), /checks passed/);
  commitFile(box.repo, 'broken.txt', 'BROKEN\n', 'fail verification');
  const failing = await box.push();
  assert.equal(failing.code, 1);
  assert.match(failing.lines.join('\n'), /checks failed/);
  assert.doesNotMatch(failing.lines.join('\n'), /Push held by the Actions budget policy/);
  available = false;
  assertFallbackHold(await box.push());
  assert.deepEqual(m.calls, Array(3).fill('GET /repos/acme/app'));
  assert.equal(readFileSync(cache, 'utf8'), legacy);
});

test('push gate holds on an old estimate and cached private visibility when the recheck fails', async (t) => {
  const box = sandbox({ ci: { coalesce: 'off' } });
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-15T12:00:00Z') });
  const secret = 'synthetic-credential';
  let response: ReturnType<Handler>;
  const m = await mockGitHub({ 'GET /repos/acme/app': () => response });
  useGateApi(t, 'YM_GITHUB_API', m.base);
  const sha = sh(box.repo, 'git', ['rev-parse', 'HEAD']);
  const stdin = `refs/heads/main ${sha} refs/heads/main ${'0'.repeat(40)}\n`;
  const remoteUrl = `https://user:${secret}@github.com/acme/app.git`;
  const state = { owner: 'acme', at: Date.now() - 120 * 60_000, month: currentMonth(), source: 'estimate' as const, spentUsd: 12.4, overageUsd: null, includedUsd: 12, extraUsd: 0, projectedUsd: 30, minutes: 2000, repos: [] };
  writeBudget(state);
  const cache = join(box.home, 'ci', 'repos.json');
  const knownPrivate = JSON.stringify({ 'acme/app': { private: true, at: Date.now() - 8 * 86_400_000 } });
  writeFileSync(cache, knownPrivate);

  for (response of [{ status: 503, body: { message: secret } }, { body: {} }, { body: { private: 'false' } }]) {
    const held = await runGate({ cwd: box.repo, remoteUrl, stdin });
    const output = held.lines.join('\n');
    assert.equal(held.code, 1);
    assert.match(output, /list-price estimate, stale cache \(120 min old\)/);
    assert.match(output, /last known private visibility/);
    assert.match(output, /stop and ask the user.*ym ci budget.*With user approval/);
    assert.doesNotMatch(output, /synthetic-credential|test-token|are paid|invoice/);
    assert.equal(readFileSync(cache, 'utf8'), knownPrivate);
  }
  assert.deepEqual(m.calls, Array(3).fill('GET /repos/acme/app'), 'one metadata attempt per decision and no billing refresh');

  for (const cached of [{ 'acme/app': { private: false, at: Date.now() } }, {}]) {
    writeFileSync(cache, JSON.stringify(cached));
    response = { status: 404 };
    const unknown = await runGate({ cwd: box.repo, remoteUrl, stdin });
    assert.equal(unknown.code, 0, 'unknown visibility warns and allows the normal checks to run');
    assert.match(unknown.lines.join('\n'), /visibility is unknown/);
  }

  response = { body: { private: false } };
  const publicRepo = await runGate({ cwd: box.repo, remoteUrl, stdin });
  assert.equal(publicRepo.code, 0);
  assert.doesNotMatch(publicRepo.lines.join('\n'), /Actions allowance|Push held/);

  const callsBefore = m.calls.length;
  const enterprise = await runGate({ cwd: box.repo, remoteUrl: 'https://github.enterprise.invalid/acme/app.git', stdin });
  assert.equal(enterprise.code, 0);
  assert.equal(m.calls.length, callsBefore, 'an enterprise remote does not use the dotcom budget and visibility lookup');
  writeBudget({ ...state, month: '2026-10' });
  assert.equal((await runGate({ cwd: box.repo, remoteUrl, stdin })).code, 0);
  assert.equal(m.calls.length, callsBefore, 'last month’s cache triggers no synchronous budget or visibility lookup');
});

test('push gate holds pushes to a private repo once the allowance is gone, and warns about CI still running', async () => {
  const box = sandbox();
  let live = false;
  const m = await mockGitHub({
    'GET /repos/acme/app': () => ({ body: { private: true } }),
    'GET /repos/acme/app/actions/runs': () => ({ body: { workflow_runs: live ? [{ head_sha: 'f'.repeat(40), status: 'in_progress', created_at: new Date(Date.now() - 4 * 60_000).toISOString() }] : [] } }),
  });
  process.env.YM_GITHUB_API = m.base;
  try {
    const sha = sh(box.repo, 'git', ['rev-parse', 'HEAD']);
    const stdin = `refs/heads/main ${sha} refs/heads/main ${'0'.repeat(40)}\n`;
    writeBudget({ owner: 'acme', at: Date.now(), month: currentMonth(), source: 'estimate', spentUsd: 12.4, overageUsd: null, includedUsd: 12, extraUsd: 0, projectedUsd: 30, minutes: 2000, repos: [] });
    const held = await runGate({ cwd: box.repo, remoteUrl: 'https://github.com/acme/app.git', stdin });
    assert.equal(held.code, 1);
    assert.match(held.lines.join('\n'), /list-price estimate.*may incur charges/);
    assert.match(held.lines.join('\n'), /Push held by the Actions budget policy/);
    writeBudget({ owner: 'acme', at: Date.now(), month: currentMonth(), source: 'billing', spentUsd: 10, overageUsd: 0.5, includedUsd: 12, extraUsd: 0, projectedUsd: 15, minutes: 1700, repos: [] });
    const billed = await runGate({ cwd: box.repo, remoteUrl: 'https://github.com/acme/app.git', stdin });
    assert.equal(billed.code, 1);
    assert.match(billed.lines.join('\n'), /GitHub billing API.*may incur charges/);
    assert.match(billed.lines.join('\n'), /\$0\.50 in net Actions usage against \$0\.00 in approved extra usage/);
    const forced = await runGate({ cwd: box.repo, remoteUrl: 'https://github.com/acme/app.git', stdin, env: { ...process.env, YM_CI_FORCE: '1' } });
    assert.equal(forced.code, 0, forced.lines.join('\n'));
    assert.match(forced.lines.join('\n'), /checks passed/, 'force still runs verification');
    writeFileSync(join(box.repo, 'yardmaster.json'), JSON.stringify({ verify: ['node check.mjs'], ci: { budget: { blockPushes: false } } }));
    const configured = await runGate({ cwd: box.repo, remoteUrl: 'https://github.com/acme/app.git', stdin });
    assert.equal(configured.code, 0);
    assert.match(configured.lines.join('\n'), /GitHub billing API/);
    assert.equal(m.calls.filter((call) => call === 'GET /repos/acme/app').length, 2, 'overrides use the normal visibility cache');
    writeBudget({ owner: 'acme', at: Date.now(), month: '1999-01', source: 'estimate', spentUsd: 99, overageUsd: null, includedUsd: 12, extraUsd: 0, projectedUsd: 99, minutes: 9000, repos: [] });
    const newMonth = await runGate({ cwd: box.repo, remoteUrl: 'https://github.com/acme/app.git', stdin });
    assert.equal(newMonth.code, 0, 'last month\'s spending never holds a push after the allowance resets');

    writeBudget({ owner: 'acme', at: Date.now(), month: currentMonth(), source: 'estimate', spentUsd: 1, overageUsd: null, includedUsd: 12, extraUsd: 0, projectedUsd: 2, minutes: 100, repos: [] });
    live = true;
    const warned = await runGate({ cwd: box.repo, remoteUrl: 'https://github.com/acme/app.git', stdin });
    assert.equal(warned.code, 0);
    assert.match(warned.lines.join('\n'), /CI is still running on main/);
    writeFileSync(join(box.repo, 'yardmaster.json'), JSON.stringify({ verify: ['node check.mjs'], ci: { coalesce: 'block' } }));
    const blocked = await runGate({ cwd: box.repo, remoteUrl: 'https://github.com/acme/app.git', stdin });
    assert.equal(blocked.code, 1);
  } finally {
    delete process.env.YM_GITHUB_API;
  }
  assert.deepEqual(parsePushInput(`refs/heads/x ${'0'.repeat(40)} refs/heads/x abc\nrefs/tags/v1 abc refs/tags/v1 ${'0'.repeat(40)}\n`), [], 'deletes and tags are not checked');
});

// ---------- ship ----------

test('ship pushes the checked integration branch once, without re-running checks', async () => {
  const box = sandbox();
  const bare = tempDir('ym-remote-');
  sh(bare, 'git', ['init', '-q', '--bare']);
  sh(box.repo, 'git', ['remote', 'add', 'origin', bare]);
  sh(box.repo, 'git', ['checkout', '-q', '-b', 'yardmaster/integration']);
  for (const t of ['Add login (t-1)', 'Fix footer (t-2)']) {
    sh(box.repo, 'git', ['checkout', '-q', '-b', `w-${t.length}`, 'main']);
    commitFile(box.repo, `${t.length}.txt`, t, t);
    sh(box.repo, 'git', ['checkout', '-q', 'yardmaster/integration']);
    sh(box.repo, 'git', ['merge', '-q', '--no-ff', '-m', `yardmaster: ${t}`, `w-${t.length}`]);
  }
  sh(box.repo, 'git', ['checkout', '-q', 'main']);
  await installGateHook(box.repo);
  const config = loadConfig(box.repo);
  // What the merge train does after its checks pass:
  await rememberChecked(box.repo, 'yardmaster/integration', config.verify);
  const r = await ship({ root: box.repo, config, gh: null, remote: 'origin', base: 'main' });
  assert.equal(r.pushed, true);
  assert.deepEqual(r.tasks, ['Fix footer (t-2)', 'Add login (t-1)']);
  assert.doesNotMatch(r.gateOutput, /running checks/, 'the merge train already checked this tree');
  assert.equal(sh(bare, 'git', ['rev-parse', 'yardmaster/integration']), sh(box.repo, 'git', ['rev-parse', 'yardmaster/integration']));
});
