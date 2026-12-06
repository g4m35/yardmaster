import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHub } from '../src/ci/github.ts';
import { readGitHub, readRecentRepos, repoName, summarizeWorkflowRuns, type WorkflowRunInput } from '../src/portfolio/github.ts';
import { TtlCache } from '../src/portfolio/cache.ts';

// ---------------- summarizeWorkflowRuns (ported from Project Hub's test/project-state.test.mjs) ----------------

const run = (id: number, workflow: number, branch: string, conclusion: string | null, day: string, event = 'push'): WorkflowRunInput => ({
  id, workflow_id: workflow, name: 'Workflow ' + workflow, head_branch: branch, conclusion,
  status: conclusion ? 'completed' : 'in_progress', created_at: `2026-10-${day}T12:00:00Z`, event,
  html_url: 'https://github.com/example/repo/actions/runs/' + id,
});

test('superseded failures, other branches and pull request runs do not mark the default branch broken', () => {
  const result = summarizeWorkflowRuns('main', [
    run(1, 10, 'main', 'failure', '14'), run(2, 10, 'main', 'success', '16'),
    run(3, 10, 'feature', 'failure', '16'), run(4, 20, 'main', 'failure', '16', 'pull_request'),
  ]);
  assert.equal(result.tone, 'good');
  assert.deepEqual(result.runs.map((r) => r.id), [2]);
});

test('each workflow keeps its latest run; failures in a different workflow remain visible', () => {
  const result = summarizeWorkflowRuns('main', [run(1, 10, 'main', 'failure', '15'), run(2, 20, 'main', 'success', '16')]);
  assert.equal(result.tone, 'bad');
  assert.equal(result.runs.length, 2);
});

test('running, canceled and missing workflows are never presented as passed', () => {
  for (const runs of [[], [run(1, 10, 'main', null, '16')], [run(1, 10, 'main', 'cancelled', '16')]]) {
    const result = summarizeWorkflowRuns('main', runs);
    assert.equal(result.tone, 'neutral');
    assert.notEqual(result.label, 'Recent builds passed');
  }
});

test('missing active workflow coverage and a truncated workflow list cannot turn green', () => {
  const runs = [run(2, 10, 'main', 'success', '16')];
  const missing = summarizeWorkflowRuns('main', runs, [10, 20]);
  assert.equal(missing.tone, 'neutral');
  assert.equal(missing.coverageComplete, false);
  assert.equal(missing.label, 'Build coverage incomplete');
  assert.equal(summarizeWorkflowRuns('main', runs, [10], false).tone, 'neutral');
});

test('inactive workflows cannot leave stale failure warnings', () => {
  const result = summarizeWorkflowRuns('main', [run(1, 20, 'main', 'failure', '15'), run(2, 10, 'main', 'success', '16')], [10]);
  assert.equal(result.tone, 'good');
  assert.deepEqual(result.runs.map((r) => r.id), [2]);
});

test('repository names accept owner/name and github.com addresses only', () => {
  assert.equal(repoName('git@github.com:example/notes-app.git'), 'example/notes-app');
  assert.equal(repoName('https://github.com/org/repo.git'), 'org/repo');
  for (const bad of ['https://secret@github.com/org/repo', 'https://evil.com/org/repo', '../repo', 'org/..', '$(touch x)', '--help']) {
    assert.equal(repoName(bad), null, bad);
  }
});

// ---------------- GitHub mapping with a fake fetch ----------------

const pr = (number: number, over: Record<string, unknown> = {}) => ({
  number, title: 'PR ' + number, url: `https://github.com/acme/app/pull/${number}`, createdAt: '2026-11-20T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z', isDraft: false, reviewDecision: null, reviewRequests: { totalCount: 0 },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }, ...over,
});

interface Call { method: string; url: string; auth: string | null; body: string | null }

function fakeFetch(routes: (call: Call) => { status: number; body: unknown } | undefined) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const call = { method: init?.method ?? 'GET', url, auth: headers.get('authorization'), body: typeof init?.body === 'string' ? init.body : null };
    calls.push(call);
    const answer = routes(call);
    if (!answer) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const github = () => createGitHub('fixture-token', { base: 'https://api.github.com', retries: 0, timeoutMs: 2000 });

function repoRoutes(pages: { first: unknown[]; second?: unknown[] }, runsStatus = 200) {
  return (call: Call) => {
    const u = new URL(call.url);
    if (u.pathname === '/graphql') {
      const query = JSON.parse(call.body!).query as string;
      if (query.includes('$after')) {
        return { status: 200, body: { data: { repository: { pullRequests: {
          totalCount: 3, pageInfo: { hasNextPage: false, endCursor: null }, nodes: pages.second ?? [] } } } } };
      }
      return { status: 200, body: { data: { repository: {
        nameWithOwner: 'acme/app', defaultBranchRef: { name: 'main' },
        issues: { totalCount: 7, nodes: [{ number: 9, title: 'Broken link', url: 'https://github.com/acme/app/issues/9', updatedAt: '2026-12-02T00:00:00Z',
          labels: { nodes: [{ name: 'bug' }, null] } }, null] },
        pullRequests: { totalCount: 3, pageInfo: { hasNextPage: Boolean(pages.second), endCursor: pages.second ? 'c1' : null }, nodes: pages.first },
      } } } };
    }
    if (u.pathname === '/repos/acme/app/actions/workflows') return { status: 200, body: { total_count: 1, workflows: [{ id: 10, state: 'active' }] } };
    if (u.pathname === '/repos/acme/app/actions/runs' && u.searchParams.get('branch') === 'main') {
      return { status: runsStatus, body: runsStatus === 200 ? { total_count: 1, workflow_runs: [run(5, 10, 'main', 'failure', '20')] } : { message: 'Forbidden' } };
    }
    if (u.pathname === '/repos/acme/app/actions/runs') return { status: 200, body: { total_count: 1, workflow_runs: [run(6, 10, 'feature', 'success', '21')] } };
    return undefined;
  };
}

test('GitHub data maps draft, review and check states, counts and both pull request pages', async () => {
  const fake = fakeFetch(repoRoutes({
    first: [
      pr(1, { isDraft: true, reviewDecision: 'REVIEW_REQUIRED' }),
      pr(2, { reviewDecision: 'REVIEW_REQUIRED', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] } }),
      null,
    ],
    second: [pr(3, { reviewDecision: null, reviewRequests: { totalCount: 1 }, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }),
      pr(4, { reviewDecision: 'APPROVED', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] } })],
  }));
  try {
    const section = await readGitHub(github(), 'acme/app', 1000);
    assert.equal(section.state, 'ready');
    if (section.state !== 'ready') return;
    assert.equal(section.openIssueCount, 7);
    assert.deepEqual(section.issues, [{ number: 9, title: 'Broken link', url: 'https://github.com/acme/app/issues/9', updatedAt: '2026-12-02T00:00:00Z', labels: ['bug'] }]);
    assert.deepEqual(section.pullRequests.map((p) => [p.number, p.draft, p.reviewDecision, p.checks, p.waitingForReview]), [
      [1, true, 'review_required', 'passing', false],
      [2, false, 'review_required', 'failing', true],
      [3, false, 'none', 'none', true],
      [4, false, 'approved', 'pending', false],
    ]);
    assert.equal(section.openPullRequestCount, 3);
    assert.equal(section.build.state === 'ready' && section.build.tone, 'bad');
    assert.equal(section.recentRuns.state === 'ready' && section.recentRuns.runs[0]?.branch, 'feature');
    // The token only ever goes to the GitHub API host.
    assert.ok(fake.calls.every((c) => new URL(c.url).origin === 'https://api.github.com' && c.auth === 'Bearer fixture-token'));
    assert.equal(fake.calls.filter((c) => c.url.endsWith('/graphql')).length, 2);
  } finally {
    fake.restore();
  }
});

test('a failed Actions read keeps the rest of the GitHub data and says what failed', async () => {
  const fake = fakeFetch(repoRoutes({ first: [pr(1)] }, 403));
  try {
    const section = await readGitHub(github(), 'acme/app', 1000);
    assert.equal(section.state, 'ready');
    if (section.state !== 'ready') return;
    assert.deepEqual(section.build, { state: 'error', message: 'Your GitHub login is not allowed to read this repository.' });
    assert.equal(section.pullRequests.length, 1);
  } finally {
    fake.restore();
  }
});

test('GitHub errors become a plain error state; no login is "off"', async () => {
  assert.equal((await readGitHub(null, 'acme/app')).state, 'off');
  assert.equal((await readRecentRepos(null)).state, 'off');
  const cases: [(call: Call) => { status: number; body: unknown } | undefined, RegExp][] = [
    [() => ({ status: 200, body: { data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }] } }), /could not find this repository/],
    [() => ({ status: 401, body: { message: 'Bad credentials' } }), /did not accept your login/],
    [() => ({ status: 200, body: { data: { repository: { nameWithOwner: 5 } } } }), /did not expect/],
    [() => ({ status: 502, body: { message: 'Bad gateway' } }), /error 502/],
  ];
  for (const [route, message] of cases) {
    const fake = fakeFetch(route);
    try {
      const section = await readGitHub(github(), 'acme/app');
      assert.equal(section.state, 'error');
      assert.match(section.state === 'error' ? section.message : '', message);
      assert.doesNotMatch(section.state === 'error' ? section.message : '', /fixture-token/);
    } finally {
      fake.restore();
    }
  }
});

test('the cache keeps one request in flight per key and never keeps a failure', async () => {
  let now = 0;
  const cache = new TtlCache<{ state: string; n: number }>(60_000, () => now);
  let loads = 0;
  const load = (state: string) => async () => ({ state, n: ++loads });
  const keep = (v: { state: string }) => v.state === 'ready';
  const [a, b] = await Promise.all([cache.get('k', load('ready'), { keep }), cache.get('k', load('ready'), { keep })]);
  assert.equal(loads, 1);
  assert.equal(a, b);
  assert.equal((await cache.get('k', load('ready'), { keep })).n, 1);
  assert.equal((await cache.get('k', load('ready'), { keep, refresh: true })).n, 2);
  now = 61_000;
  assert.equal((await cache.get('k', load('error'), { keep })).state, 'error');
  assert.equal((await cache.get('k', load('ready'), { keep })).n, 4);
});
