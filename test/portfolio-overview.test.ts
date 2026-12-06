import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createGitHub } from '../src/ci/github.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { Hub } from '../src/hub.ts';
import { authorizeWorkerRpc, PairingStore } from '../src/pairing.ts';
import { projectHealth, type HealthSignals } from '../src/portfolio/health.ts';
import { localDate, addMonths } from '../src/portfolio/renewals.ts';
import { CACHE_MS, Portfolio } from '../src/portfolio/service.ts';
import type { FetchLike } from '../src/portfolio/vercel.ts';
import { sandbox } from './helpers.ts';

const calm: HealthSignals = {
  featuresWaiting: 0, buildFailing: false, productionFailed: null, productionUnknown: null, chatsNeedYou: 0, renewalSoon: null, renewalOverdue: null, longestReviewWaitDays: null,
  connected: { github: true, deployments: false, chats: false, renewals: false }, problems: [],
};

test('health rules apply in order: needs you, then at risk, then on track, then unknown', () => {
  const all = { ...calm, buildFailing: true, productionFailed: { environment: null }, chatsNeedYou: 2, renewalSoon: { name: 'Domain', days: 1 }, longestReviewWaitDays: 9 };
  assert.deepEqual(projectHealth(all), { health: 'needs_you', why: 'The latest build on the main branch failed.' });
  assert.deepEqual(projectHealth({ ...all, buildFailing: false }), { health: 'needs_you', why: 'The latest live deployment failed.' });
  assert.deepEqual(projectHealth({ ...all, buildFailing: false, productionFailed: null }), { health: 'needs_you', why: '2 chats are waiting for your answer.' });
  assert.equal(projectHealth({ ...calm, chatsNeedYou: 1 }).why, 'A chat is waiting for your answer.');
  const risky = { ...all, buildFailing: false, productionFailed: null, chatsNeedYou: 0 };
  assert.deepEqual(projectHealth(risky), { health: 'at_risk', why: '"Domain" renews tomorrow.' });
  assert.equal(projectHealth({ ...calm, renewalSoon: { name: 'Domain', days: 0 } }).why, '"Domain" renews today.');
  assert.equal(projectHealth({ ...calm, renewalSoon: { name: 'Domain', days: 3 } }).health, 'at_risk');
  assert.equal(projectHealth({ ...calm, renewalSoon: { name: 'Domain', days: 4 } }).health, 'on_track');
  assert.deepEqual(projectHealth({ ...risky, renewalSoon: null }), { health: 'at_risk', why: 'A pull request has waited 9 days for a review.' });
  assert.equal(projectHealth({ ...calm, longestReviewWaitDays: 3 }).health, 'on_track');
  assert.deepEqual(projectHealth(calm), { health: 'on_track', why: 'Nothing needs you right now.' });
  assert.equal(projectHealth({ ...calm, problems: ['Vercel could not be reached.'] }).why, 'Nothing needs you in what could be checked. Vercel could not be reached.');
  const none = { ...calm, connected: { github: false, deployments: false, chats: false, renewals: false } };
  assert.deepEqual(projectHealth(none), { health: 'unknown', why: 'Nothing is connected for this project yet.' });
  assert.deepEqual(projectHealth({ ...none, problems: ['GitHub could not be reached.'] }), { health: 'unknown', why: 'GitHub could not be reached.' });
  // A renewal due soon is a signal, not a connection: only the project having renewals counts as connected.
  assert.equal(projectHealth({ ...none, renewalSoon: { name: 'x', days: 10 } }).health, 'unknown');
  // Deployments that answered are a signal on their own.
  assert.deepEqual(projectHealth({ ...none, connected: { ...none.connected, deployments: true } }), { health: 'on_track', why: 'Nothing needs you right now.' });
});

test('a failed production deployment read from GitHub names its environment', () => {
  assert.deepEqual(projectHealth({ ...calm, productionFailed: { environment: 'cloudflare-production' } }),
    { health: 'needs_you', why: 'The latest deployment to cloudflare-production failed.' });
  assert.equal(projectHealth({ ...calm, productionFailed: { environment: null } }).why, 'The latest live deployment failed.');
  // A failing build still comes first.
  assert.equal(projectHealth({ ...calm, buildFailing: true, productionFailed: { environment: 'Production – web' } }).why, 'The latest build on the main branch failed.');
});

test('a production state Yardmaster does not recognize is at risk, never on track, and comes before other risks', () => {
  const unknown = { ...calm, productionUnknown: { environment: 'Production', providerState: 'SOMETHING_NEW' } };
  assert.deepEqual(projectHealth(unknown),
    { health: 'at_risk', why: 'Yardmaster does not recognize the state of the latest deployment to Production (SOMETHING_NEW).' });
  assert.equal(projectHealth({ ...unknown, productionUnknown: { environment: null, providerState: 'X' } }).why,
    'Yardmaster does not recognize the state of the latest deployment (X).');
  assert.equal(projectHealth({ ...unknown, renewalSoon: { name: 'Domain', days: 1 }, longestReviewWaitDays: 9 }).why,
    'Yardmaster does not recognize the state of the latest deployment to Production (SOMETHING_NEW).');
  // Anything that needs the owner still comes first.
  assert.equal(projectHealth({ ...unknown, chatsNeedYou: 1 }).health, 'needs_you');
});

test('Yardmaster\'s own work waiting for the owner comes first for a project it manages', () => {
  const everything = { ...calm, buildFailing: true, productionFailed: { environment: null }, chatsNeedYou: 1, renewalOverdue: { name: 'Domain', daysAgo: 3 } };
  assert.deepEqual(projectHealth({ ...everything, featuresWaiting: 1 }), { health: 'needs_you', why: '1 feature is waiting for you.' });
  assert.deepEqual(projectHealth({ ...calm, renewalSoon: { name: 'Domain', days: 1 }, featuresWaiting: 3 }), { health: 'needs_you', why: '3 features are waiting for you.' });
  assert.equal(projectHealth({ ...everything, featuresWaiting: 0 }).why, 'The latest build on the main branch failed.');
});

test('an overdue renewal needs you, and a project whose only signal is a renewal far off says nothing else is connected', () => {
  const none = { ...calm, connected: { github: false, deployments: false, chats: false, renewals: false } };
  const renewalsOnly = { ...none, connected: { ...none.connected, renewals: true } };
  assert.deepEqual(projectHealth({ ...renewalsOnly, renewalOverdue: { name: 'Domain', daysAgo: 4 } }), { health: 'needs_you', why: '"Domain" was due 4 days ago.' });
  assert.equal(projectHealth({ ...renewalsOnly, renewalOverdue: { name: 'Domain', daysAgo: 1 } }).why, '"Domain" was due yesterday.');
  // Overdue outranks due soon; due within 3 days stays at risk.
  assert.equal(projectHealth({ ...renewalsOnly, renewalOverdue: { name: 'Old', daysAgo: 2 }, renewalSoon: { name: 'Soon', days: 1 } }).health, 'needs_you');
  assert.deepEqual(projectHealth({ ...renewalsOnly, renewalSoon: { name: 'Soon', days: 2 } }), { health: 'at_risk', why: '"Soon" renews in 2 days.' });
  // Only a renewal far in the future: nothing tells how the project itself is doing, so it is not called on track.
  assert.deepEqual(projectHealth(renewalsOnly), { health: 'unknown', why: 'Nothing due soon. Nothing else is connected.' });
  assert.deepEqual(projectHealth({ ...renewalsOnly, renewalSoon: { name: 'Far', days: 10 } }), { health: 'unknown', why: 'Nothing due soon. Nothing else is connected.' });
  assert.equal(projectHealth({ ...renewalsOnly, problems: ['GitHub could not be reached.'] }).why, 'Nothing due soon. GitHub could not be reached.');
  // A failing build still comes first.
  assert.equal(projectHealth({ ...renewalsOnly, buildFailing: true, renewalOverdue: { name: 'Domain', daysAgo: 4 } }).why, 'The latest build on the main branch failed.');
});

const DAY = 86_400_000;

/** Deployment records per repository, as GitHub's GraphQL API sends them; names are invented. */
const DEPLOYMENTS: Record<string, unknown[]> = {};
const record = (id: number, environment: string, state: string, at: number, over: Record<string, unknown> = {}) => ({
  databaseId: id, environment, latestEnvironment: environment, createdAt: new Date(at).toISOString(), state, commitOid: 'abcdef1234567', description: null,
  ref: { name: 'main' }, creator: { login: 'someone' }, commit: { messageHeadline: 'Ship ' + id },
  latestStatus: { state, environmentUrl: null, logUrl: `https://github.com/acme/x/actions/runs/${id}` }, ...over,
});

function githubFetch(now: number) {
  let active = new Set<string>();
  let maxActive = 0;
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls++;
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { variables: { name: string } } : null;
    const repo = body ? body.variables.name : url.pathname.split('/')[3]!;
    active = new Set(active).add(repo);
    maxActive = Math.max(maxActive, active.size);
    await new Promise((r) => setTimeout(r, 15));
    active.delete(repo);
    const reply = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (body) {
      const waiting = repo === 'slow-review';
      return reply({ data: { repository: {
        nameWithOwner: 'acme/' + repo, defaultBranchRef: { name: 'main' },
        issues: { totalCount: 2, nodes: [] },
        pullRequests: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
          number: 1, title: 'PR', url: 'https://github.com/acme/x/pull/1', createdAt: new Date(now - (waiting ? 5 : 1) * DAY).toISOString(),
          updatedAt: new Date(now).toISOString(), isDraft: false, reviewDecision: 'REVIEW_REQUIRED', reviewRequests: { totalCount: 1 },
          commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
        }] },
        deployments: { nodes: DEPLOYMENTS[repo] ?? [] },
      } } });
    }
    if (url.pathname.endsWith('/actions/workflows')) return reply({ total_count: 1, workflows: [{ id: 1, state: 'active' }] });
    const conclusion = repo === 'broken' ? 'failure' : 'success';
    return reply({ total_count: 1, workflow_runs: [{ id: 1, workflow_id: 1, name: 'CI', head_branch: 'main', event: 'push', status: 'completed',
      conclusion, created_at: new Date(now).toISOString(), html_url: 'https://github.com/acme/x/actions/runs/1' }] });
  }) as typeof fetch;
  return { stats: () => ({ maxActive, calls }), restore: () => { globalThis.fetch = original; } };
}

test('the overview reads providers at most three at a time, uses the caches, and labels each project', async () => {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'overview.db')));
  const now = Date.now();
  const fake = githubFetch(now);
  const vercelFetch: FetchLike = async (url) => {
    const prod = new URL(url).searchParams.get('target') === 'production';
    return new Response(JSON.stringify({ deployments: [{ uid: 'dpl_1', state: prod ? 'READY' : 'BUILDING', target: prod ? 'production' : null, createdAt: now }] }));
  };
  const portfolio = new Portfolio(coord, {
    github: async () => createGitHub('fixture-token', { base: 'https://api.github.com', retries: 0, timeoutMs: 5000 }),
    vercelFetch, env: { YARDMASTER_VERCEL_TOKEN: 'fixture-vercel' }, home: box.root,
    config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }),
  });
  try {
    const add = (repo: string) => portfolio.registry.addRepo('acme/' + repo);
    const broken = add('broken');
    const slow = add('slow-review');
    for (const name of ['ok-1', 'ok-2', 'ok-3', 'ok-4']) add(name);
    const hosted = portfolio.registry.addRepo('acme/hosted-only');
    portfolio.updateProject(hosted.id, { repo: null, vercel: { projectId: 'prj_site', teamId: null, name: 'site' } });
    const bare = portfolio.registry.addRepo('acme/bare');
    portfolio.updateProject(bare.id, { repo: null });
    const soon = addMonths(localDate(now), 0);
    portfolio.saveRenewal({ name: 'Domain', amount: 12, currency: 'USD', nextDue: soon, interval: 'yearly', projectId: bare.id, notes: '' });
    // A one-time renewal four days past its date, on a project with nothing else connected.
    const late = portfolio.registry.addRepo('acme/late');
    portfolio.updateProject(late.id, { repo: null });
    portfolio.saveRenewal({ name: 'Audit', amount: 40, currency: 'USD', nextDue: localDate(now - 4 * DAY), interval: 'one-time', projectId: late.id, notes: '' });

    const overview = await portfolio.overview();
    assert.ok(fake.stats().maxActive <= 3 && fake.stats().maxActive >= 2, `max concurrent provider reads ${fake.stats().maxActive}`);
    const byId = new Map(overview.rows.map((r) => [r.project.id, r]));
    assert.deepEqual([byId.get(broken.id)?.health, byId.get(broken.id)?.why], ['needs_you', 'The latest build on the main branch failed.']);
    assert.deepEqual([byId.get(slow.id)?.health, byId.get(slow.id)?.why], ['at_risk', 'A pull request has waited 5 days for a review.']);
    assert.deepEqual(byId.get(slow.id)?.github, { state: 'ready', fetchedAt: byId.get(slow.id)?.github.state === 'ready' ? (byId.get(slow.id)!.github as { fetchedAt: number }).fetchedAt : 0, openIssues: 2, openPullRequests: 1, waitingForReview: 1 });
    const hostedRow = byId.get(hosted.id)!;
    assert.equal(hostedRow.health, 'on_track');
    assert.equal(hostedRow.deployment.state === 'ready' && hostedRow.deployment.latestProduction?.state, 'live');
    assert.equal(hostedRow.deployment.state === 'ready' && hostedRow.deployment.source, 'vercel');
    assert.equal(hostedRow.build.state, 'off');
    const bareRow = byId.get(bare.id)!;
    assert.deepEqual([bareRow.health, bareRow.nextRenewal?.name], ['at_risk', 'Domain']);
    assert.equal(bareRow.chats, null);
    assert.deepEqual([byId.get(late.id)?.health, byId.get(late.id)?.why], ['needs_you', '"Audit" was due 4 days ago.']);

    const before = fake.stats().calls;
    await portfolio.overview();
    assert.equal(fake.stats().calls, before, 'a second overview within a minute uses the caches');
    await portfolio.overview(true);
    assert.ok(fake.stats().calls > before, 'refresh asks again');

    const detail = await portfolio.project(slow.id);
    assert.equal(detail.github.state === 'ready' && detail.github.pullRequests[0]?.waitingForReview, true);
    // No Vercel link: deployments come from GitHub's records, which this repository has none of.
    assert.equal(detail.deployments.state === 'ready' && detail.deployments.source, 'github');
    assert.equal(detail.deployments.state === 'ready' && detail.deployments.latest, null);
    assert.equal(detail.chats.state, 'off');
    assert.equal(detail.health, 'at_risk');

    const connections = await portfolio.connections();
    assert.equal(connections.github.connected, true);
    assert.equal(connections.vercel.connected, true);
    assert.equal(connections.chats.connected, false);
    // The sentence is plain; the setting it needs is its own field, for the page to keep behind Details.
    assert.deepEqual(connections.chats, { connected: false, detail: 'Chat reading is off. Turn it on in the Yardmaster settings to see chat titles and activity.', setting: 'portfolio.chats.enabled: true' });
    assert.doesNotMatch(connections.chats.detail, /portfolio\./);
    assert.doesNotMatch(JSON.stringify(connections), /fixture-token|fixture-vercel/);
  } finally {
    fake.restore();
    portfolio.stop();
    coord.db.close();
  }
});

test('with no Vercel token, deployments come from GitHub\'s records whatever the host, in the same request as issues', async () => {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'deploys.db')));
  const now = Date.now();
  DEPLOYMENTS['cf-worker'] = [record(3, 'cloudflare-production', 'FAILURE', now - 3_600_000), record(2, 'cloudflare-production', 'ACTIVE', now - DAY)];
  DEPLOYMENTS['monorepo'] = [
    record(13, 'Preview – web', 'FAILURE', now - 600_000, { creator: { login: 'vercel' }, ref: null }),
    record(12, 'Production – web', 'ACTIVE', now - 3_600_000, { creator: { login: 'vercel' }, ref: null }),
    record(11, 'Production – docs', 'IN_PROGRESS', now - 7_200_000, { creator: { login: 'vercel' }, ref: null }),
    record(10, 'Production – old', 'FAILURE', now - 45 * DAY, { creator: { login: 'vercel' }, ref: null }),
  ];
  DEPLOYMENTS['staging-only'] = [record(20, 'staging', 'FAILURE', now - 3_600_000)];
  DEPLOYMENTS['approval'] = [record(30, 'prod', 'WAITING', now - 3_600_000)];
  DEPLOYMENTS['mystery'] = [record(40, 'Production', 'SOMETHING_NEW', now - 3_600_000)];
  // A deploy that never reported back 20 days ago, next to a live one: the live one decides, and nothing is raised.
  DEPLOYMENTS['stuck'] = [record(61, 'Production – web', 'ACTIVE', now - 2 * DAY), record(60, 'Production – docs', 'PENDING', now - 20 * DAY)];
  DEPLOYMENTS['stuck-alone'] = [record(62, 'Production', 'IN_PROGRESS', now - 3 * DAY)];
  // Names that hold "prod" without being production: their failures do not raise the label.
  DEPLOYMENTS['previews'] = [record(70, 'Preview – productivity', 'FAILURE', now - 600_000), record(71, 'staging-prod', 'FAILURE', now - 900_000),
    record(72, 'Production', 'ACTIVE', now - DAY)];
  const names = ['cf-worker', 'monorepo', 'staging-only', 'approval', 'mystery', 'stuck', 'stuck-alone', 'previews'];
  const fake = githubFetch(now);
  let vercelCalls = 0;
  const portfolio = new Portfolio(coord, {
    github: async () => createGitHub('fixture-token', { base: 'https://api.github.com', retries: 0, timeoutMs: 5000 }),
    vercelFetch: async () => { vercelCalls++; return new Response('{}', { status: 500 }); },
    env: {}, home: box.root, config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }),
  });
  try {
    const ids: Record<string, string> = {};
    for (const name of names) ids[name] = portfolio.registry.addRepo('acme/' + name).id;
    // A linked Vercel project without a token is not read: GitHub's records answer instead.
    portfolio.updateProject(ids['monorepo']!, { vercel: { projectId: 'prj_mono', teamId: null, name: 'mono' } });
    const overview = await portfolio.overview();
    assert.equal(vercelCalls, 0);
    const graphqlPerRepo = fake.stats().calls / names.length - 3;
    assert.equal(graphqlPerRepo, 1, 'one GraphQL query per repository, deployments included');
    const row = (name: string) => overview.rows.find((r) => r.project.id === ids[name])!;

    const cf = row('cf-worker');
    assert.deepEqual([cf.health, cf.why], ['needs_you', 'The latest deployment to cloudflare-production failed.']);
    assert.ok(cf.deployment.state === 'ready');
    if (cf.deployment.state !== 'ready') return;
    assert.deepEqual([cf.deployment.source, cf.deployment.latestProduction?.host, cf.deployment.latestProduction?.environment, cf.deployment.latestProduction?.state],
      ['github', 'Cloudflare', 'cloudflare-production', 'failed']);
    assert.equal(cf.deployment.latestProduction?.url, 'https://github.com/acme/x/actions/runs/3');

    // Deploying beats live, and a production environment quiet for 45 days no longer counts: nothing needs you.
    const mono = row('monorepo');
    assert.deepEqual([mono.health, mono.why], ['on_track', 'Nothing needs you right now.']);
    assert.equal(mono.deployment.state === 'ready' && mono.deployment.latestProduction?.environment, 'Production – docs');
    assert.equal(mono.deployment.state === 'ready' && mono.deployment.latestProduction?.state, 'building');

    // No production environment: the latest deployment is shown, and its failure does not raise health.
    const staging = row('staging-only');
    assert.equal(staging.health, 'on_track');
    assert.equal(staging.deployment.state === 'ready' && staging.deployment.latestProduction, null);
    assert.equal(staging.deployment.state === 'ready' && staging.deployment.latest?.environment, 'staging');

    assert.deepEqual([row('approval').health, row('approval').why], ['on_track', 'Nothing needs you right now.']);
    // A state Yardmaster does not know is never healthy: the project is at risk and the reason says why.
    assert.deepEqual([row('mystery').health, row('mystery').why],
      ['at_risk', 'Yardmaster does not recognize the state of the latest deployment to Production (SOMETHING_NEW).']);

    // A deploy that never finished is not unknown: it raises nothing, and never outranks a live environment.
    const stuck = row('stuck');
    assert.deepEqual([stuck.health, stuck.why], ['on_track', 'Nothing needs you right now.']);
    assert.deepEqual(stuck.deployment.state === 'ready' && [stuck.deployment.latestProduction?.environment, stuck.deployment.latestProduction?.state],
      ['Production – web', 'live']);
    const alone = row('stuck-alone');
    assert.deepEqual([alone.health, alone.why], ['on_track', 'Nothing needs you right now.']);
    assert.equal(alone.deployment.state === 'ready' && alone.deployment.latestProduction?.state, 'unfinished');

    const previews = row('previews');
    assert.deepEqual([previews.health, previews.why], ['on_track', 'Nothing needs you right now.']);
    assert.equal(previews.deployment.state === 'ready' && previews.deployment.latestProduction?.environment, 'Production');

    const detail = await portfolio.project(ids['cf-worker']!);
    assert.equal(detail.deployments.state === 'ready' && detail.deployments.source, 'github');
    assert.equal(detail.why, 'The latest deployment to cloudflare-production failed.');
    const connections = await portfolio.connections();
    assert.equal(connections.vercel.connected, false);
    // The badge says Optional; the sentence starts with what a token adds, so "Optional" is not said twice.
    assert.match(connections.vercel.detail, /^Adds build detail for projects hosted on Vercel\. Deployments already come from GitHub\./);
    assert.doesNotMatch(connections.vercel.detail, /optional/i);
  } finally {
    for (const key of Object.keys(DEPLOYMENTS)) delete DEPLOYMENTS[key];
    fake.restore();
    portfolio.stop();
    coord.db.close();
  }
});

test('a linked Vercel project with a token reads Vercel; when Vercel fails, GitHub\'s records answer with a note saying so', async () => {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'fallback.db')));
  const now = Date.now();
  DEPLOYMENTS['site'] = [record(50, 'Production', 'ACTIVE', now - 3_600_000, { creator: { login: 'vercel' } })];
  const fake = githubFetch(now);
  let vercelStatus = 200;
  const vercelFetch: FetchLike = async () => vercelStatus === 200
    ? new Response(JSON.stringify({ deployments: [{ uid: 'dpl_1', state: 'ERROR', target: 'production', createdAt: now }] }))
    : new Response('{}', { status: vercelStatus });
  const portfolio = new Portfolio(coord, {
    github: async () => createGitHub('fixture-token', { base: 'https://api.github.com', retries: 0, timeoutMs: 5000 }),
    vercelFetch, env: { YARDMASTER_VERCEL_TOKEN: 'fixture-vercel' }, home: box.root,
    config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }),
  });
  try {
    const site = portfolio.registry.addRepo('acme/site');
    portfolio.updateProject(site.id, { vercel: { projectId: 'prj_site', teamId: null, name: 'site' } });
    const hostedOnly = portfolio.registry.addRepo('acme/hosted');
    portfolio.updateProject(hostedOnly.id, { repo: null, vercel: { projectId: 'prj_hosted', teamId: null, name: 'hosted' } });
    const bare = portfolio.registry.addRepo('acme/bare');
    portfolio.updateProject(bare.id, { repo: null });

    const first = await portfolio.project(site.id);
    assert.equal(first.deployments.state === 'ready' && first.deployments.source, 'vercel');
    assert.deepEqual([first.health, first.why], ['needs_you', 'The latest live deployment failed.']);

    vercelStatus = 503;
    const fellBack = await portfolio.project(site.id, true);
    assert.equal(fellBack.deployments.state === 'ready' && fellBack.deployments.source, 'github');
    // GitHub's records answer, and the owner is told Vercel failed: Vercel's own words in the deployments section's note,
    // one fixed sentence in the reason.
    const fellBackSentence = 'Vercel could not be read, so deployments come from GitHub\'s records.';
    const note = `${fellBackSentence} Vercel had a problem (error 503). Try again in a minute.`;
    assert.equal(fellBack.deployments.state === 'ready' && fellBack.deployments.note, note);
    assert.deepEqual([fellBack.health, fellBack.why], ['on_track', `Nothing needs you in what could be checked. ${fellBackSentence}`]);
    const fellBackRow = (await portfolio.overview()).rows.find((r) => r.project.id === site.id)!;
    assert.equal(fellBackRow.why, `Nothing needs you in what could be checked. ${fellBackSentence}`);
    // With no repository there is nothing to fall back to, so Vercel's problem is said.
    const hosted = await portfolio.project(hostedOnly.id, true);
    assert.equal(hosted.deployments.state, 'error');
    assert.match(hosted.why, /Vercel had a problem \(error 503\)/);
    // A refused token names the setting to fix: the panel keeps it, the reason never carries it.
    vercelStatus = 401;
    const refusedToken = await portfolio.project(site.id, true);
    assert.match(refusedToken.deployments.state === 'ready' ? refusedToken.deployments.note ?? '' : '', /Setting name: YARDMASTER_VERCEL_TOKEN/);
    assert.equal(refusedToken.why, `Nothing needs you in what could be checked. ${fellBackSentence}`);
    const hostedRefused = await portfolio.project(hostedOnly.id, true);
    assert.match(hostedRefused.why, /Vercel did not accept the token\./);
    assert.doesNotMatch(hostedRefused.why, /Setting name|YARDMASTER_VERCEL_TOKEN|portfolio\.vercelToken/);
    // Nothing linked at all: one plain sentence, with no token asked for.
    const nothing = await portfolio.project(bare.id);
    assert.deepEqual(nothing.deployments, { state: 'off', reason: 'Link a GitHub repository to see deployments.' });
  } finally {
    for (const key of Object.keys(DEPLOYMENTS)) delete DEPLOYMENTS[key];
    fake.restore();
    portfolio.stop();
    coord.db.close();
  }
});

test('renaming one project forgets only its own GitHub answer; answers are reused for five minutes', async () => {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'cache.db')));
  let clock = Date.now();
  const fake = githubFetch(clock);
  const portfolio = new Portfolio(coord, {
    github: async () => createGitHub('fixture-token', { base: 'https://api.github.com', retries: 0, timeoutMs: 5000 }),
    env: {}, home: box.root, now: () => clock,
    config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }),
  });
  try {
    const first = portfolio.registry.addRepo('acme/ok-1');
    portfolio.registry.addRepo('acme/ok-2');
    portfolio.registry.addRepo('acme/ok-3');
    await portfolio.overview();
    const perRepo = fake.stats().calls / 3;
    let before = fake.stats().calls;
    portfolio.updateProject(first.id, { name: 'Renamed' });
    await portfolio.overview();
    assert.equal(fake.stats().calls - before, perRepo, 'only the renamed project reads GitHub again');

    before = fake.stats().calls;
    clock += 4 * 60_000;
    await portfolio.overview();
    assert.equal(fake.stats().calls, before, 'a background reread within five minutes uses the cache');
    clock += 2 * 60_000;
    await portfolio.overview();
    assert.equal(fake.stats().calls - before, 3 * perRepo, 'after five minutes every repository is read again');
  } finally {
    fake.restore();
    portfolio.stop();
    coord.db.close();
  }
});

test('when GitHub says the request limit is used up, the reset time is shown and GitHub is not asked again', async () => {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'limited.db')));
  const reset = Math.floor(Date.now() / 1000) + 1800;
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ message: 'API rate limit exceeded for user.' }), {
      status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
    });
  }) as typeof fetch;
  const portfolio = new Portfolio(coord, {
    github: async () => createGitHub('fixture-token', { base: 'https://api.github.com', retries: 2, retryDelayMs: 1, timeoutMs: 5000 }),
    env: {}, home: box.root, config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }),
  });
  try {
    portfolio.registry.addRepo('acme/one');
    portfolio.registry.addRepo('acme/two');
    const overview = await portfolio.overview();
    const expected = `GitHub's request limit is used up. It resets at ${new Date(reset * 1000).toLocaleTimeString()}, and Yardmaster waits until then.`;
    assert.ok(overview.rows.every((r) => r.github.state === 'error' && r.github.message === expected), JSON.stringify(overview.rows.map((r) => r.github)));
    assert.ok(calls <= 2, `no retries against the limit (${calls} calls)`);
    const seen = calls;
    await portfolio.overview(true);
    const detail = await portfolio.project(overview.rows[0]!.project.id, true);
    assert.equal(calls, seen, 'even Read again waits for the pause to end');
    assert.equal(detail.github.state === 'error' && detail.github.message, expected);
  } finally {
    globalThis.fetch = original;
    portfolio.stop();
    coord.db.close();
  }
});

test('a used-up GitHub limit pauses reads until its reset time, at least five minutes and at most an hour', async () => {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'limit-pause.db')));
  let clock = Date.now();
  let resetIn = 30 * 60_000;
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ message: 'API rate limit exceeded for user.' }), {
      status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor((clock + resetIn) / 1000)) },
    });
  }) as typeof fetch;
  const portfolio = new Portfolio(coord, {
    github: async () => createGitHub('fixture-token', { base: 'https://api.github.com', retries: 0, timeoutMs: 5000 }),
    env: {}, home: box.root, now: () => clock, config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }),
  });
  const asks = async (minutes: number) => {
    clock += minutes * 60_000;
    const before = calls;
    await portfolio.overview(true);
    return calls > before;
  };
  try {
    portfolio.registry.addRepo('acme/one');
    assert.equal(await asks(0), true);
    assert.equal(await asks(6), false, 'six minutes in, GitHub still has not reset, so it is not asked');
    // Each answer below is the limit again, with the reset time set before it.
    resetIn = 3 * 60 * 60_000;
    assert.equal(await asks(25), true, 'after the reset time it is asked again');
    assert.equal(await asks(59), false);
    resetIn = 60_000;
    assert.equal(await asks(2), true, 'a reset hours away still waits no more than an hour');
    assert.equal(await asks(4), false, 'a reset a minute away still waits five minutes');
    assert.equal(await asks(2), true);
  } finally {
    globalThis.fetch = original;
    portfolio.stop();
    coord.db.close();
  }
});

test('a GitHub refusal that is not the rate limit does not pause reads', async () => {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'forbidden.db')));
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ message: 'Resource not accessible' }), { status: 403 }); }) as typeof fetch;
  const portfolio = new Portfolio(coord, {
    github: async () => createGitHub('fixture-token', { base: 'https://api.github.com', retries: 0, timeoutMs: 5000 }),
    env: {}, home: box.root, config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }),
  });
  try {
    portfolio.registry.addRepo('acme/one');
    await portfolio.overview(true);
    const seen = calls;
    await portfolio.overview(true);
    assert.ok(calls > seen, 'Read again asks GitHub again');
  } finally {
    globalThis.fetch = original;
    portfolio.stop();
    coord.db.close();
  }
});

test('deployments GitHub refused are left out of background rereads for an hour; Read again asks for them afresh', async () => {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'refused.db')));
  let clock = Date.now();
  const fake = githubFetch(clock);
  const answer = globalThis.fetch;
  const asked: boolean[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const query = typeof init?.body === 'string' ? (JSON.parse(init.body) as { query: string }).query : null;
    if (query !== null) asked.push(query.includes('deployments('));
    if (query?.includes('deployments(')) {
      return new Response(JSON.stringify({ data: { repository: null },
        errors: [{ type: 'FORBIDDEN', path: ['repository', 'deployments'], message: 'Resource not accessible by personal access token' }] }), { status: 200 });
    }
    return answer(input, init);
  }) as typeof fetch;
  const portfolio = new Portfolio(coord, {
    github: async () => createGitHub('fixture-token', { base: 'https://api.github.com', retries: 0, timeoutMs: 5000 }),
    env: {}, home: box.root, now: () => clock, config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }),
  });
  try {
    const one = portfolio.registry.addRepo('acme/one');
    const read = async (refresh: boolean) => {
      asked.length = 0;
      const detail = await portfolio.project(one.id, refresh);
      assert.deepEqual(detail.deployments, { state: 'error', message: 'Your GitHub login is not allowed to read this repository\'s deployments.' });
      assert.equal(detail.github.state === 'ready' && detail.github.openIssueCount, 2);
      return [...asked];
    };
    assert.deepEqual(await read(false), [true, false]);
    clock += CACHE_MS + 1;
    assert.deepEqual(await read(false), [false], 'a background reread is one query, without deployments');
    assert.deepEqual(await read(true), [true, false], 'Read again asks for deployments afresh');
  } finally {
    globalThis.fetch = answer;
    fake.restore();
    portfolio.stop();
    coord.db.close();
  }
});

test('a managed project with work waiting for the owner needs you, and the overview names shared renewals by urgency', async () => {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'own-work.db')));
  const now = Date.now();
  const portfolio = new Portfolio(coord, {
    github: async () => null, env: {}, home: box.root, config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false } }),
  });
  try {
    const managed = await coord.registerProject(box.repo);
    const [task] = coord.addTasks(managed.id, [{ title: 'Add the toggle', feature: 'Dark mode' }], 'test').created;
    coord.updateTask(task!.id, { status: 'ready', attempts: 1, attention: 'Waiting for your approval to merge', ready_at: now });
    const day = (n: number) => localDate(now + n * DAY);
    portfolio.saveRenewal({ name: 'Old audit', amount: 40, currency: 'USD', nextDue: day(-2), interval: 'one-time', projectId: null, notes: '' });
    portfolio.saveRenewal({ name: 'Domain', amount: 12, currency: 'USD', nextDue: day(2), interval: 'one-time', projectId: null, notes: '' });
    portfolio.saveRenewal({ name: 'Far off', amount: 5, currency: 'USD', nextDue: day(40), interval: 'one-time', projectId: null, notes: '' });

    const overview = await portfolio.overview();
    const row = overview.rows.find((r) => r.project.yardProjectId === managed.id)!;
    assert.deepEqual([row.health, row.why], ['needs_you', '1 feature is waiting for you.']);
    assert.deepEqual(row.withoutFeatures, { health: 'unknown', why: 'Nothing is connected for this project yet.' });
    assert.deepEqual(overview.sharedRenewals.overdue.map((r) => r.name), ['Old audit']);
    assert.deepEqual(overview.sharedRenewals.soon.map((r) => r.name), ['Domain']);
    const detail = await portfolio.project(row.project.id);
    assert.deepEqual([detail.health, detail.why], ['needs_you', '1 feature is waiting for you.']);

    // Approved and merging: nothing waits, and the field that tells the home apart goes away.
    coord.updateTask(task!.id, { status: 'merging', attention: null });
    const after = (await portfolio.overview()).rows.find((r) => r.project.yardProjectId === managed.id)!;
    assert.equal(after.health, 'unknown');
    assert.equal(after.withoutFeatures, undefined);

    // A hidden managed project keeps its renewals; while it is not listed, its overdue one is counted as shared.
    portfolio.saveRenewal({ name: 'Own audit', amount: 30, currency: 'USD', nextDue: day(-1), interval: 'one-time', projectId: row.project.id, notes: '' });
    portfolio.removeProject(row.project.id);
    const hidden = await portfolio.overview();
    assert.equal(hidden.rows.length, 0);
    assert.deepEqual(hidden.sharedRenewals.overdue.map((r) => r.name), ['Old audit', 'Own audit']);
  } finally {
    portfolio.stop();
    coord.db.close();
  }
});

test('paired workers cannot call any portfolio method, over the policy or over HTTP', async () => {
  const box = sandbox({ cleanup: { auto: false } });
  const db = openDb(join(box.home, 'owner-only.db'));
  const hub = new Hub({ db, token: 'fixture-owner', machineId: 'm-hub', host: '127.0.0.1', port: 0, includeMock: false, quiet: true });
  try {
    const url = await hub.start();
    const project = await hub.coord.registerProject(box.repo);
    const invite = await hub.client['fleet.invite']({ projectId: project.id });
    const paired = await fetch(url + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: invite.code, machineId: 'm-worker' }) });
    const worker = (await paired.json()).result.token as string;
    const identity = new PairingStore(hub.coord.db, { ownerId: 'personal' }).authenticate(worker)!;
    // Every registered portfolio method, so one added later is covered without editing this list.
    const methods = Object.keys(hub.methods).filter((m) => m.startsWith('portfolio.'));
    assert.ok(methods.length >= 14, methods.join(', '));
    for (const method of methods) {
      assert.throws(() => authorizeWorkerRpc(hub.coord, identity, method, { projectId: project.id }), undefined, method);
    }
    const rpc = (method: string, token?: string, body: object = {}) => fetch(`${url}/api/rpc/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    for (const method of methods) {
      const answer = await rpc(method, worker);
      assert.equal(answer.status, 403, method);
      await answer.text();
    }
    const guest = await rpc('portfolio.projects');
    assert.equal(guest.status, 401);
    await guest.text();
    const denied = await rpc('portfolio.renewals', worker);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('cache-control'), 'no-store');
    assert.equal((await denied.json()).error, 'Projects need owner access.');
    const owner = await rpc('portfolio.projects', hub.token);
    assert.equal(owner.headers.get('cache-control'), 'no-store');
    const listed = (await owner.json()) as { ok: boolean; result: { yardProjectId: string }[] };
    assert.equal(listed.ok, true);
    assert.equal(listed.result[0]?.yardProjectId, project.id);
    const renewals = await (await rpc('portfolio.renewals', hub.token)).json();
    assert.deepEqual(renewals, { ok: true, result: { renewals: [], monthlyTotals: [] } });

    // Changes on the owner's side name nothing, and a worker reading its project's events never sees them.
    const added = await (await rpc('portfolio.addProject', hub.token, { repo: 'acme/secret-launch', name: 'Secret launch' })).json() as { ok: boolean; result: { id: string } };
    assert.equal(added.ok, true);
    await (await rpc('portfolio.saveRenewal', hub.token, { name: 'Stealth domain', amount: 9, currency: 'USD', nextDue: '2030-01-01', interval: 'yearly', projectId: added.result.id })).text();
    hub.coord.event(project.id, null, 'info', 'task.note', 'A project event the worker may read.');
    const own = (await (await rpc('events.since', hub.token, { after: 0 })).json()).result as { kind: string; message: string; data: unknown }[];
    const changes = own.filter((e) => e.kind === 'portfolio.changed');
    // The add, the renewal, and the managed project's background scan; each names only which list changed.
    assert.ok(changes.length >= 2 && changes.every((e) => e.message === 'Projects changed.'), JSON.stringify(changes));
    assert.deepEqual([...new Set(changes.map((e) => JSON.stringify(e.data)))].sort(), [JSON.stringify({ kind: 'project' }), JSON.stringify({ kind: 'renewal' })]);
    for (const query of [{ projectId: project.id }, { projectId: project.id, after: 0, limit: 1000 }]) {
      const seen = await (await rpc('events.since', worker, query)).json() as { ok: boolean; result: { kind: string; message: string }[] };
      assert.equal(seen.ok, true, JSON.stringify(seen));
      assert.ok(seen.result.some((e) => e.kind === 'task.note'), 'the worker still reads its project\'s events');
      assert.ok(!seen.result.some((e) => e.kind.startsWith('portfolio.')), JSON.stringify(seen.result.map((e) => e.kind)));
      assert.doesNotMatch(JSON.stringify(seen.result), /Secret launch|Stealth domain/);
    }
  } finally {
    await hub.stop();
    db.close();
  }
});
