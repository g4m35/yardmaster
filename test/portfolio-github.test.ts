import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHub } from '../src/ci/github.ts';
import {
  DeploymentMemory, readGitHub, readRecentRepos, REFUSAL_MS, repoName, summarizeWorkflowRuns, type WorkflowRunInput,
} from '../src/portfolio/github.ts';
import { ENVIRONMENTS_CUT_OFF, OLDER_PRODUCTION_UNREAD, SOME_RECORDS_UNREAD } from '../src/portfolio/deployments.ts';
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

interface Pages {
  first: unknown[];
  second?: unknown[];
  deployments?: unknown[];
  environments?: string[];
  /** GitHub has more environments than the page it sent. */
  moreEnvironments?: boolean;
  /** The answer to the follow-up for older production records, given the environments it asked for. */
  older?: (environments: string[]) => { status: number; body: unknown };
}

function repoRoutes(pages: Pages, runsStatus = 200) {
  return (call: Call) => {
    const u = new URL(call.url);
    if (u.pathname === '/graphql') {
      const { query, variables } = JSON.parse(call.body!) as { query: string; variables: { environments?: string[] } };
      if (query.includes('$environments')) {
        return pages.older ? pages.older(variables.environments ?? []) : { status: 200, body: { data: { repository: { deployments: { nodes: [] } } } } };
      }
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
        ...(query.includes('environments(') ? { environments: { pageInfo: { hasNextPage: Boolean(pages.moreEnvironments) },
          nodes: (pages.environments ?? []).map((name) => ({ name })) } } : {}),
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

const graphqlBodies = (calls: Call[]) => calls.filter((c) => c.url.endsWith('/graphql')).map((c) => JSON.parse(c.body!) as { query: string; variables: Record<string, unknown> });
const previews = (count: number, from: number) => Array.from({ length: count }, (_, i) =>
  deploymentNode(from - i, 'Preview – web', 'INACTIVE', 0.01 * (i + 1), { creator: { login: 'vercel' }, ref: null }));

test('a production environment too quiet to be among the newest 20 records is read with one more query', async () => {
  let asked: string[] = [];
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(20, 100), environments: ['Preview – web', 'Production – web', 'Production – docs', 'staging-prod'],
    older: (environments) => {
      asked = environments;
      return { status: 200, body: { data: { repository: { deployments: { nodes: [
        deploymentNode(7, 'Production – web', 'FAILURE', 3, { creator: { login: 'vercel' } }),
        deploymentNode(6, 'Production – docs', 'ACTIVE', 4, { creator: { login: 'vercel' } }),
        deploymentNode(100, 'Preview – web', 'INACTIVE', 0.01),
      ] } } } } };
    } }));
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    assert.equal(section.state, 'ready');
    if (section.state !== 'ready') return;
    const bodies = graphqlBodies(fake.calls);
    assert.equal(bodies.length, 2, 'one overview query and one follow-up');
    assert.match(bodies[0]!.query, /environments\(first: 100\) \{ pageInfo \{ hasNextPage \} nodes \{ name \} \}/);
    assert.match(bodies[1]!.query, /deployments\(first: 20, environments: \$environments, orderBy: \{ field: CREATED_AT, direction: DESC \}\)/);
    // Only production environments with no record among the newest are asked for; "staging-prod" is not production.
    assert.deepEqual(asked, ['Production – web', 'Production – docs']);
    const d = section.deployments;
    assert.equal(d.state, 'ready');
    if (d.state !== 'ready') return;
    assert.deepEqual(d.productionEnvironments, ['Production – web', 'Production – docs']);
    assert.equal(d.note, null);
    assert.deepEqual([d.latestProduction?.environment, d.latestProduction?.state], ['Production – web', 'failed']);
    assert.deepEqual(d.production.map((x) => x.id), ['gh-7', 'gh-6']);
    // The record both reads returned is counted once; the newest still lead the recent list.
    assert.equal(d.deployments.filter((x) => x.id === 'gh-100').length, 1);
    assert.equal(d.deployments[0]?.id, 'gh-100');
  } finally {
    fake.restore();
  }
});

test('no follow-up when production is among the newest records or the repository lists no production environment', async () => {
  for (const [environments, deployments, productionEnvironments] of [
    [['Preview', 'Production'], [deploymentNode(2, 'Production', 'ACTIVE', 1), deploymentNode(1, 'Preview', 'ACTIVE', 2)], ['Production']],
    [['Preview', 'staging'], previews(3, 10), []],
  ] as const) {
    const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: [...deployments], environments: [...environments] }));
    try {
      const section = await readGitHub(github(), 'acme/app', DEC_1);
      assert.equal(graphqlBodies(fake.calls).length, 1);
      assert.deepEqual(section.state === 'ready' && section.deployments.state === 'ready' && section.deployments.productionEnvironments, productionEnvironments);
    } finally {
      fake.restore();
    }
  }
});

test('a failed follow-up keeps the newest records and says older production ones are missing, never that there are none', async () => {
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(20, 100), environments: ['Preview – web', 'Production'],
    older: () => ({ status: 502, body: { message: 'Bad gateway' } }) }));
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    assert.equal(section.state, 'ready');
    const d = section.state === 'ready' ? section.deployments : null;
    assert.equal(d?.state, 'ready');
    if (d?.state !== 'ready') return;
    assert.equal(d.note, OLDER_PRODUCTION_UNREAD);
    assert.deepEqual(d.productionEnvironments, ['Production']);
    assert.equal(d.latestProduction, null);
    assert.equal(d.deployments.length, 10);
    assert.equal(graphqlBodies(fake.calls).length, 2, 'the follow-up is tried once');
  } finally {
    fake.restore();
  }
});

test('an error inside one record keeps every other record; a record that does not fit is skipped on its own', async () => {
  const fake = fakeFetch((call) => {
    const answer = repoRoutes({ first: [pr(1)], deployments: [
      deploymentNode(3, 'Production', 'ACTIVE', 0.1, { creator: null }),
      deploymentNode(2, 'Preview', 'ACTIVE', 0.2),
      { databaseId: 1, environment: 'Preview', state: 'ACTIVE' },
    ], environments: ['Production', 'Preview'] })(call);
    if (new URL(call.url).pathname !== '/graphql' || !answer) return answer;
    return { status: 200, body: { ...(answer.body as object),
      errors: [{ type: 'FORBIDDEN', path: ['repository', 'deployments', 'nodes', 0, 'creator'], message: 'Resource not accessible by integration' }] } };
  });
  try {
    const memory = new DeploymentMemory();
    const section = await readGitHub(github(), 'acme/app', DEC_1, { memory });
    assert.equal(section.state, 'ready');
    const d = section.state === 'ready' ? section.deployments : null;
    assert.equal(d?.state, 'ready');
    if (d?.state !== 'ready') return;
    assert.deepEqual(d.deployments.map((x) => x.id), ['gh-3', 'gh-2']);
    assert.deepEqual([d.latestProduction?.id, d.latestProduction?.state], ['gh-3', 'live']);
    // The records that remain are shown, and the section says some could not be read.
    assert.equal(d.note, SOME_RECORDS_UNREAD);
    // A refusal inside one record is not a refusal of deployments, so the next read asks for them again.
    assert.deepEqual(memory.extras('acme/app', DEC_1), ['deployments', 'environments']);
  } finally {
    fake.restore();
  }
});

test('refused deployments are remembered for an hour, so each read is one query; "Read again" asks afresh', async () => {
  const fake = fakeFetch((call) => {
    if (new URL(call.url).pathname === '/graphql' && (JSON.parse(call.body!).query as string).includes('deployments(')) {
      return { status: 200, body: { data: { repository: null }, errors: [{ type: 'FORBIDDEN', path: ['repository', 'deployments'], message: 'Resource not accessible by personal access token' }] } };
    }
    return repoRoutes({ first: [pr(1)] })(call);
  });
  const refused = { state: 'error', message: 'Your GitHub login is not allowed to read this repository\'s deployments.' };
  try {
    const memory = new DeploymentMemory();
    const read = async (at: number, fresh = false) => {
      const before = graphqlBodies(fake.calls).length;
      const section = await readGitHub(github(), 'acme/app', at, { memory, fresh });
      assert.equal(section.state, 'ready');
      assert.deepEqual(section.state === 'ready' && section.deployments, refused);
      assert.equal(section.state === 'ready' && section.pullRequests.length, 1);
      return graphqlBodies(fake.calls).slice(before).map((b) => b.query.includes('deployments('));
    };
    assert.deepEqual(await read(DEC_1), [true, false]);
    assert.deepEqual(await read(DEC_1 + 60_000), [false], 'within the hour: one query, without deployments');
    assert.deepEqual(await read(DEC_1 + 120_000, true), [true, false], 'Read again asks afresh');
    assert.deepEqual(await read(DEC_1 + 120_000 + REFUSAL_MS - 1), [false]);
    assert.deepEqual(await read(DEC_1 + 120_000 + REFUSAL_MS), [true, false], 'after an hour it is asked again');
    // Without a shared memory every read asks twice, as before.
    assert.deepEqual(await readGitHub(github(), 'acme/app', DEC_1).then(() => graphqlBodies(fake.calls).slice(-2).map((b) => b.query.includes('deployments('))), [true, false]);
  } finally {
    fake.restore();
  }
});

test('a login refused environments alone keeps its deployments, and is asked without environments for an hour', async () => {
  const fake = fakeFetch((call) => {
    if (new URL(call.url).pathname === '/graphql' && (JSON.parse(call.body!).query as string).includes('environments(')) {
      return { status: 200, body: { data: { repository: null }, errors: [{ type: 'FORBIDDEN', path: ['repository', 'environments'], message: 'Resource not accessible by personal access token' }] } };
    }
    return repoRoutes({ first: [pr(1)], deployments: [deploymentNode(1, 'Production', 'FAILURE', 0.1)] })(call);
  });
  try {
    const memory = new DeploymentMemory();
    const section = await readGitHub(github(), 'acme/app', DEC_1, { memory });
    const d = section.state === 'ready' ? section.deployments : null;
    assert.equal(d?.state === 'ready' && d.latestProduction?.state, 'failed');
    assert.equal(d?.state === 'ready' && d.productionEnvironments, null);
    assert.deepEqual(graphqlBodies(fake.calls).map((b) => [b.query.includes('deployments('), b.query.includes('environments(')]), [[true, true], [true, false]]);
    assert.deepEqual(memory.extras('acme/app', DEC_1 + 60_000), ['deployments']);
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

// ---------------- deployments: second review ----------------

const forbidden = (part: string) => ({ status: 200, body: { data: { repository: null },
  errors: [{ type: 'FORBIDDEN', path: ['repository', part], message: 'Resource not accessible by personal access token' }] } });
const prNames = (count: number) => Array.from({ length: count }, (_, i) => `pr-${i + 1}`);
const countQueries = async (calls: Call[], read: () => Promise<unknown>) => {
  const before = graphqlBodies(calls).length;
  await read();
  return graphqlBodies(calls).length - before;
};

test('with more environments than one page holds, production is looked for by common names and monorepo pairs', async () => {
  let asked: string[] = [];
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(20, 100), environments: [...prNames(99), 'prod-eu'], moreEnvironments: true,
    older: (environments) => {
      asked = environments;
      return { status: 200, body: { data: { repository: { deployments: { nodes: [deploymentNode(7, 'Production', 'ACTIVE', 3, { creator: { login: 'vercel' } })] } } } } };
    } }));
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    const d = section.state === 'ready' ? section.deployments : null;
    assert.equal(d?.state, 'ready');
    if (d?.state !== 'ready') return;
    assert.equal(graphqlBodies(fake.calls).length, 2, 'still one follow-up at most');
    assert.deepEqual(asked, ['prod-eu', 'production', 'Production', 'prod', 'Prod', 'PRODUCTION', 'github-pages', 'Production – web']);
    // The set of production environments is unknown, so it is not claimed.
    assert.equal(d.productionEnvironments, null);
    assert.deepEqual([d.latestProduction?.environment, d.latestProduction?.state], ['Production', 'live']);
    assert.equal(d.note, null);
  } finally {
    fake.restore();
  }
});

test('with more environments than one page holds and no production found, the note says production could not be confirmed', async () => {
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(3, 10), environments: prNames(100), moreEnvironments: true }));
  try {
    const memory = new DeploymentMemory();
    let section = await readGitHub(github(), 'acme/app', DEC_1, { memory });
    const check = () => {
      const d = section.state === 'ready' ? section.deployments : null;
      assert.equal(d?.state, 'ready');
      if (d?.state !== 'ready') return;
      assert.equal(d.productionEnvironments, null);
      assert.equal(d.latestProduction, null);
      assert.equal(d.note, ENVIRONMENTS_CUT_OFF);
    };
    check();
    assert.equal(graphqlBodies(fake.calls).length, 2);
    // The guessed names found nothing, so for an hour they are not asked again; the note stays.
    assert.equal(await countQueries(fake.calls, async () => { section = await readGitHub(github(), 'acme/app', DEC_1 + 60_000, { memory }); }), 1);
    check();
    assert.equal(await countQueries(fake.calls, async () => { section = await readGitHub(github(), 'acme/app', DEC_1 + 120_000, { memory, fresh: true }); }), 2,
      'Read again asks afresh');
    check();
  } finally {
    fake.restore();
  }
});

test('a production environment set up but never deployed to costs the follow-up once an hour, not on every read', async () => {
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(5, 10), environments: ['Preview – web', 'Production'] }));
  try {
    const memory = new DeploymentMemory();
    const read = (at: number, fresh = false) => countQueries(fake.calls, () => readGitHub(github(), 'acme/app', at, { memory, fresh }));
    assert.equal(await read(DEC_1), 2);
    assert.equal(await read(DEC_1 + 60_000), 1);
    assert.equal(await read(DEC_1 + 120_000, true), 2, 'Read again asks afresh');
    assert.equal(await read(DEC_1 + 120_000 + REFUSAL_MS - 1), 1);
    assert.equal(await read(DEC_1 + 120_000 + REFUSAL_MS), 2, 'after an hour it is asked again');
  } finally {
    fake.restore();
  }
  // A full page of older records may have left an environment out, so nothing is remembered from it.
  const asked: string[][] = [];
  const full = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(20, 100), environments: ['Production – web', 'Production – docs'],
    older: (environments) => {
      asked.push(environments);
      const nodes = Array.from({ length: 20 }, (_, i) => deploymentNode(50 - i, 'Production – web', 'ACTIVE', 2 + i));
      return { status: 200, body: { data: { repository: { deployments: { nodes } } } } };
    } }));
  try {
    const memory = new DeploymentMemory();
    await readGitHub(github(), 'acme/app', DEC_1, { memory });
    await readGitHub(github(), 'acme/app', DEC_1 + 60_000, { memory });
    assert.deepEqual(asked, [['Production – web', 'Production – docs'], ['Production – web', 'Production – docs']]);
  } finally {
    full.restore();
  }
});

test('Vercel\'s "Skipped" records are not deployments: each environment counts by its last real one', async () => {
  const skipped = (id: number, environment: string, daysAgo: number) => deploymentNode(id, environment, 'INACTIVE', daysAgo,
    { creator: { login: 'vercel' }, latestStatus: { state: 'INACTIVE', description: 'Skipped – Not affected', environmentUrl: null, logUrl: null } });
  let asked: string[] = [];
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: [
    skipped(5, 'Production – docs', 0.01),
    deploymentNode(4, 'Production – web', 'ACTIVE', 0.02, { creator: { login: 'vercel' } }),
    skipped(2, 'Production – api', 0.03),
    deploymentNode(3, 'Production – docs', 'ACTIVE', 1, { creator: { login: 'vercel' } }),
  ], environments: ['Production – web', 'Production – docs', 'Production – api'],
  older: (environments) => {
    asked = environments;
    return { status: 200, body: { data: { repository: { deployments: { nodes: [skipped(1, 'Production – api', 2)] } } } } };
  } }));
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    const d = section.state === 'ready' ? section.deployments : null;
    assert.equal(d?.state, 'ready');
    if (d?.state !== 'ready') return;
    // "Production – api" has only skipped records among the newest, so its last real one is looked for; it has none.
    assert.deepEqual(asked, ['Production – api']);
    assert.deepEqual(d.production.map((x) => [x.id, x.state]), [['gh-4', 'live'], ['gh-3', 'live']]);
    assert.equal(d.latestProduction?.state, 'live');
    assert.deepEqual(d.deployments.map((x) => x.id), ['gh-4', 'gh-3']);
  } finally {
    fake.restore();
  }
});

test('when no deployment record could be read, the section says so instead of saying there are none', async () => {
  const withErrors = (nodes: unknown[], errors: unknown[]) => fakeFetch((call) => {
    const answer = repoRoutes({ first: [pr(1)], deployments: nodes })(call);
    if (new URL(call.url).pathname !== '/graphql' || !answer) return answer;
    return { status: 200, body: { ...(answer.body as object), ...(errors.length ? { errors } : {}) } };
  });
  const cases: [unknown[], unknown[]][] = [
    [[{ databaseId: 1, environment: 'Production', state: 'ACTIVE' }, null], []],
    [[], [{ type: 'SERVICE_UNAVAILABLE', path: ['repository', 'deployments', 'nodes', 0], message: 'Try later' }]],
  ];
  for (const [nodes, errors] of cases) {
    const fake = withErrors(nodes, errors);
    try {
      const section = await readGitHub(github(), 'acme/app', DEC_1);
      assert.equal(section.state === 'ready' && section.pullRequests.length, 1);
      assert.deepEqual(section.state === 'ready' && section.deployments, { state: 'error', message: 'GitHub\'s deployment records could not be read.' });
    } finally {
      fake.restore();
    }
  }
  // No records and no error: a repository that never deployed, said as such.
  const empty = withErrors([], []);
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    const d = section.state === 'ready' ? section.deployments : null;
    assert.deepEqual(d?.state === 'ready' && [d.latest, d.note], [null, null]);
  } finally {
    empty.restore();
  }
});

test('a long environment name is compared in full, so a production environment among the newest records costs no follow-up', async () => {
  const long = 'Production – ' + 'a-very-long-project-name-'.repeat(6);
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: [deploymentNode(1, long, 'ACTIVE', 0.1)], environments: [long, 'Preview'] }));
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    assert.ok(long.length > 100);
    assert.equal(graphqlBodies(fake.calls).length, 1);
    const d = section.state === 'ready' ? section.deployments : null;
    const shown = d?.state === 'ready' ? d.latestProduction?.environment ?? '' : '';
    assert.equal(shown.length, 100);
    assert.ok(shown.startsWith(long.slice(0, 91)), 'the name shown is the start of the full name, then its short code');
  } finally {
    fake.restore();
  }
});

test('a deployments refusal after a remembered environments refusal is remembered too, so later reads cost one query', async () => {
  let refuseDeployments = false;
  const fake = fakeFetch((call) => {
    if (new URL(call.url).pathname === '/graphql') {
      const query = JSON.parse(call.body!).query as string;
      if (query.includes('environments(')) return forbidden('environments');
      if (refuseDeployments && query.includes('deployments(')) return forbidden('deployments');
    }
    return repoRoutes({ first: [pr(1)] })(call);
  });
  try {
    const memory = new DeploymentMemory();
    const read = (at: number) => countQueries(fake.calls, () => readGitHub(github(), 'acme/app', at, { memory }));
    assert.equal(await read(DEC_1), 2);
    refuseDeployments = true;
    assert.equal(await read(DEC_1 + 60_000), 2);
    assert.equal(await read(DEC_1 + 120_000), 1, 'both refusals are remembered');
    assert.deepEqual(memory.extras('acme/app', DEC_1 + 120_000), []);
  } finally {
    fake.restore();
  }
});

test('an error about deployments that is not a refusal is not remembered, and the memory ignores the repository\'s case', async () => {
  const unavailable = fakeFetch((call) => {
    if (new URL(call.url).pathname === '/graphql' && (JSON.parse(call.body!).query as string).includes('deployments(')) {
      return { status: 200, body: { data: { repository: null }, errors: [{ type: 'SERVICE_UNAVAILABLE', path: ['repository', 'deployments'], message: 'Try later' }] } };
    }
    return repoRoutes({ first: [pr(1)] })(call);
  });
  try {
    const memory = new DeploymentMemory();
    const read = (at: number) => countQueries(unavailable.calls, () => readGitHub(github(), 'acme/app', at, { memory }));
    assert.equal(await read(DEC_1), 2);
    assert.deepEqual(memory.extras('acme/app', DEC_1), ['deployments', 'environments']);
    assert.equal(await read(DEC_1 + 60_000), 2, 'deployments are asked for again');
  } finally {
    unavailable.restore();
  }
  const refused = fakeFetch((call) => new URL(call.url).pathname === '/graphql' && (JSON.parse(call.body!).query as string).includes('deployments(')
    ? forbidden('deployments') : repoRoutes({ first: [pr(1)] })(call));
  try {
    const memory = new DeploymentMemory();
    assert.equal(await countQueries(refused.calls, () => readGitHub(github(), 'Acme/App', DEC_1, { memory })), 2);
    assert.equal(await countQueries(refused.calls, () => readGitHub(github(), 'acme/app', DEC_1 + 60_000, { memory })), 1);
    memory.recordFollowUp('ACME/app', ['production'], [], DEC_1);
    assert.deepEqual([...memory.unusedEnvironments('acme/APP', DEC_1)], ['production']);
    memory.forget('acme/APP');
    assert.deepEqual([memory.extras('acme/app', DEC_1), memory.unusedEnvironments('acme/app', DEC_1).size], [['deployments', 'environments'], 0]);
  } finally {
    refused.restore();
  }
});

test('a full follow-up page that leaves a known production environment out says older ones may be missing', async () => {
  const busy = Array.from({ length: 20 }, (_, i) => deploymentNode(50 - i, 'Production – web', 'ACTIVE', 2 + i));
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(20, 100), environments: ['Production – web', 'Production – docs'],
    older: () => ({ status: 200, body: { data: { repository: { deployments: { nodes: busy } } } } }) }));
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    const d = section.state === 'ready' ? section.deployments : null;
    assert.equal(d?.state, 'ready');
    if (d?.state !== 'ready') return;
    // "Production – docs" may have failed further back than the page reaches, so the page must not read as the whole story.
    assert.equal(d.note, OLDER_PRODUCTION_UNREAD);
    assert.equal(d.latestProduction?.environment, 'Production – web');
  } finally {
    fake.restore();
  }
  // A page of nothing but Vercel's "Skipped" records found no real deployment for its environment either.
  const skipped = Array.from({ length: 20 }, (_, i) => deploymentNode(50 - i, 'Production – docs', 'INACTIVE', 1 + i,
    { creator: { login: 'vercel' }, latestStatus: { state: 'INACTIVE', description: 'Skipped – Not affected', environmentUrl: null, logUrl: null } }));
  const quiet = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(20, 100), environments: ['Production – docs'],
    older: () => ({ status: 200, body: { data: { repository: { deployments: { nodes: skipped } } } } }) }));
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    const d = section.state === 'ready' ? section.deployments : null;
    assert.equal(d?.state === 'ready' ? d.note : 'not ready', OLDER_PRODUCTION_UNREAD);
  } finally {
    quiet.restore();
  }
  // Guessed names (the environments list was cut off) that a full page does not hold are only guesses: no such note.
  const guessed = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(20, 100), environments: prNames(100), moreEnvironments: true,
    older: () => ({ status: 200, body: { data: { repository: { deployments: { nodes:
      Array.from({ length: 20 }, (_, i) => deploymentNode(50 - i, 'production', 'ACTIVE', 2 + i)) } } } } }) }));
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    const d = section.state === 'ready' ? section.deployments : null;
    assert.equal(d?.state === 'ready' ? d.note : 'not ready', null);
  } finally {
    guessed.restore();
  }
});

test('an environment remembered as never deployed to is forgotten once a record of it shows up', async () => {
  const pages: Pages = { first: [pr(1)], deployments: previews(5, 10), environments: ['Preview – web', 'Production'],
    older: () => ({ status: 200, body: { data: { repository: { deployments: { nodes: [] } } } } }) };
  const fake = fakeFetch((call) => repoRoutes(pages)(call));
  try {
    const memory = new DeploymentMemory();
    const read = (at: number) => countQueries(fake.calls, () => readGitHub(github(), 'acme/app', at, { memory }));
    assert.equal(await read(DEC_1), 2, 'the follow-up finds nothing and that is remembered');
    assert.equal(await read(DEC_1 + 60_000), 1);
    // Production deploys for the first time and fails; it is among the newest records, so no follow-up is needed.
    pages.deployments = [deploymentNode(30, 'Production', 'FAILURE', 0), ...previews(5, 10)];
    assert.equal(await read(DEC_1 + 120_000), 1);
    // Previews push that record out of the newest 20. The failure must still be found, well within the hour.
    pages.deployments = previews(20, 100);
    pages.older = () => ({ status: 200, body: { data: { repository: { deployments: { nodes: [deploymentNode(30, 'Production', 'FAILURE', 0)] } } } } });
    let section: Awaited<ReturnType<typeof readGitHub>> | null = null;
    assert.equal(await countQueries(fake.calls, async () => { section = await readGitHub(github(), 'acme/app', DEC_1 + 180_000, { memory }); }), 2);
    const got = section as Awaited<ReturnType<typeof readGitHub>> | null;
    const d = got?.state === 'ready' ? got.deployments : null;
    assert.deepEqual(d?.state === 'ready' ? [d.latestProduction?.id, d.latestProduction?.state] : null, ['gh-30', 'failed']);
  } finally {
    fake.restore();
  }
});

test('"Read again" forgets by the name as typed, even when GitHub answers with another name for the repository', async () => {
  // The mock answers as acme/app whatever was asked, the way GitHub follows a renamed repository.
  const fake = fakeFetch(repoRoutes({ first: [pr(1)], deployments: previews(5, 10), environments: ['Preview – web', 'Production'] }));
  try {
    const memory = new DeploymentMemory();
    const read = (at: number, fresh = false) => countQueries(fake.calls, () => readGitHub(github(), 'Old-Name/App', at, { memory, fresh }));
    assert.equal(await read(DEC_1), 2);
    assert.equal(await read(DEC_1 + 60_000), 1);
    assert.equal(await read(DEC_1 + 120_000, true), 2);
  } finally {
    fake.restore();
  }
});

test('a refusal of one field inside a record leaves every record read, so nothing is said to be missing', async () => {
  const fake = fakeFetch((call) => {
    const answer = repoRoutes({ first: [pr(1)], deployments: [deploymentNode(3, 'Production', 'ACTIVE', 0.1, { creator: null }), deploymentNode(2, 'Preview', 'ACTIVE', 0.2)],
      environments: ['Production', 'Preview'] })(call);
    if (new URL(call.url).pathname !== '/graphql' || !answer) return answer;
    return { status: 200, body: { ...(answer.body as object),
      errors: [{ type: 'FORBIDDEN', path: ['repository', 'deployments', 'nodes', 0, 'creator'], message: 'Resource not accessible by integration' }] } };
  });
  try {
    const section = await readGitHub(github(), 'acme/app', DEC_1);
    const d = section.state === 'ready' ? section.deployments : null;
    assert.equal(d?.state, 'ready');
    if (d?.state !== 'ready') return;
    assert.deepEqual(d.deployments.map((x) => x.id), ['gh-3', 'gh-2']);
    assert.equal(d.note, null);
  } finally {
    fake.restore();
  }
});
