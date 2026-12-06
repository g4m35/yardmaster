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

function repoRoutes(pages: { first: unknown[]; second?: unknown[]; deployments?: unknown[] }, runsStatus = 200) {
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
        ...(query.includes('deployments(') ? { deployments: { nodes: pages.deployments ?? [] } } : {}),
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
    assert.deepEqual(section.deployments.state === 'ready' && [section.deployments.source, section.deployments.latest], ['github', null]);
  } finally {
    fake.restore();
  }
});

// ---------------- deployments from GitHub's records ----------------

const deploymentNode = (id: number, environment: string, state: string, daysAgo: number, over: Record<string, unknown> = {}) => ({
  databaseId: id, environment, latestEnvironment: environment, createdAt: new Date(Date.parse('2026-12-01T12:00:00Z') - daysAgo * 86_400_000).toISOString(),
  state, commitOid: 'abcdef1234567', description: null, ref: { name: 'main' }, creator: { login: 'someone' }, commit: { messageHeadline: 'Deploy ' + id },
  latestStatus: { state, environmentUrl: null, logUrl: `https://github.com/acme/app/actions/runs/${id}` }, ...over,
});
const DEC_1 = Date.parse('2026-12-01T12:00:00Z');

test('deployments ride in the overview query: no extra request, and every kind of record maps', async () => {
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: [
    deploymentNode(5, 'cloudflare-production', 'FAILURE', 0.1),
    deploymentNode(4, 'cloudflare-production', 'ACTIVE', 1),
    deploymentNode(3, 'Production', 'ACTIVE', 0.2, { ref: null, creator: { login: 'vercel' },
      latestStatus: { state: 'SUCCESS', environmentUrl: 'https://app-abc.vercel.app', logUrl: 'https://app-abc.vercel.app' } }),
    deploymentNode(2, 'Preview – web', 'INACTIVE', 0.3, { ref: null, creator: { login: 'vercel' }, latestStatus: null }),
    deploymentNode(1, 'Production', 'SOMETHING_NEW', 0.4, { creator: { login: 'vercel' } }),
    null,
  ] }));
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    assert.equal(section.state, 'ready');
    if (section.state !== 'ready') return;
    const graphql = fake.calls.filter((c) => c.url.endsWith('/graphql'));
    assert.equal(graphql.length, 1, 'deployments add no request');
    assert.match(JSON.parse(graphql[0]!.body!).query as string, /deployments\(first: 20, orderBy: \{ field: CREATED_AT, direction: DESC \}\)/);
    const d = section.deployments;
    assert.equal(d.state, 'ready');
    if (d.state !== 'ready') return;
    assert.equal(d.source, 'github');
    // Two production environments: the Cloudflare one failed most recently, so it decides over Vercel's live one.
    assert.deepEqual(d.production.map((x) => [x.environment, x.state, x.host]), [['cloudflare-production', 'failed', 'Cloudflare'], ['Production', 'live', 'Vercel']]);
    assert.equal(d.latestProduction?.url, 'https://github.com/acme/app/actions/runs/5');
    assert.deepEqual(d.deployments.map((x) => x.state), ['failed', 'live', 'replaced', 'unknown', 'live']);
    assert.equal(d.deployments.find((x) => x.id === 'gh-3')?.siteUrl, 'https://app-abc.vercel.app/');
    assert.equal(d.deployments.find((x) => x.id === 'gh-1')?.providerState, 'SOMETHING_NEW');
  } finally {
    fake.restore();
  }
});

test('a login that may not read deployments keeps issues and pull requests, and says what it could not read', async () => {
  const fake = fakeFetch((call) => {
    if (new URL(call.url).pathname === '/graphql' && (JSON.parse(call.body!).query as string).includes('deployments(')) {
      return { status: 200, body: { data: { repository: null }, errors: [{ type: 'FORBIDDEN', path: ['repository', 'deployments'], message: 'Resource not accessible by personal access token' }] } };
    }
    return repoRoutes({ first: [pr(1)] })(call);
  });
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    assert.equal(section.state, 'ready');
    if (section.state !== 'ready') return;
    assert.equal(section.pullRequests.length, 1);
    assert.equal(section.openIssueCount, 7);
    assert.deepEqual(section.deployments, { state: 'error', message: 'Your GitHub login is not allowed to read this repository\'s deployments.' });
    const queries = fake.calls.filter((c) => c.url.endsWith('/graphql')).map((c) => JSON.parse(c.body!).query as string);
    assert.deepEqual(queries.map((q) => q.includes('deployments(')), [true, false]);
  } finally {
    fake.restore();
  }
});

test('a deployments error that left the repository in the answer is not asked again; any other error fails the whole read', async () => {
  const partial = fakeFetch((call) => {
    const answer = repoRoutes({ first: [pr(1)] })(call);
    if (new URL(call.url).pathname !== '/graphql' || !answer) return answer;
    const body = answer.body as { data: { repository: Record<string, unknown> } };
    return { status: 200, body: { data: { repository: { ...body.data.repository, deployments: null } },
      errors: [{ type: 'SERVICE_UNAVAILABLE', path: ['repository', 'deployments'], message: 'Try later' }] } };
  });
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    assert.equal(section.state === 'ready' && section.deployments.state, 'error');
    assert.equal(section.state === 'ready' && section.pullRequests.length, 1);
    assert.equal(partial.calls.filter((c) => c.url.endsWith('/graphql')).length, 1);
  } finally {
    partial.restore();
  }
  const other = fakeFetch(() => ({ status: 200, body: { data: { repository: null }, errors: [
    { type: 'FORBIDDEN', path: ['repository', 'deployments'], message: 'no' }, { type: 'FORBIDDEN', path: ['repository', 'issues'], message: 'no' }] } }));
  try {
    assert.equal((await readGitHub(github(), 'acme/app', DEC_1)).state, 'error');
    assert.equal(other.calls.length, 1);
  } finally {
    other.restore();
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
