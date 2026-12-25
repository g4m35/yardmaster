import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseDeployments, ENVIRONMENTS_CUT_OFF, githubState, hostOf, isProduction, logLink, mapGitHubDeployment, mergeDeployments, NO_DEPLOYMENT_SOURCE,
  noteReasons, OLDER_PRODUCTION_UNREAD, productionCounterpart, settle, siteLink, skippedByVercel, SOME_RECORDS_UNREAD, summarizeDeployments,
  VERCEL_FELL_BACK, vercelState, type GitHubDeploymentInput,
} from '../src/portfolio/deployments.ts';
import type { Deployment, DeploymentSection, GitHubSection } from '../src/portfolio-types.ts';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

/** A deployment node as GitHub's GraphQL API sends it; every name here is invented. */
const node = (over: Partial<GitHubDeploymentInput> = {}): GitHubDeploymentInput => ({
  databaseId: 1, environment: 'Production', latestEnvironment: 'Production', createdAt: at(0), state: 'ACTIVE', commitOid: 'abcdef1234567',
  description: null, ref: { name: 'main' }, creator: { login: 'someone' }, commit: { messageHeadline: 'Fix the header' },
  latestStatus: { state: 'SUCCESS', environmentUrl: null, logUrl: 'https://github.com/acme/app/actions/runs/1' }, ...over,
});
const map = (over: Partial<GitHubDeploymentInput>, i = 0) => mapGitHubDeployment(node(over), 'acme/app', i);

test('an environment is production when "prod" or "production" is a whole word and nothing marks it otherwise', () => {
  const yes = ['Production', 'production', 'prod', 'PROD', 'Production – web', 'cloudflare-production', 'prod-eu', 'prod2', 'github-pages',
    // The project's own name never decides: only the part that names the kind of environment does.
    'Production – devtools', 'Production – test-app', 'Production – staging-tools', 'web (Production)', 'preview-tools (Production)',
    'devtools-production', 'testimonials-prod', 'Production (Vercel)', 'Production – review-app', 'demo-site (Production)',
    // " / " separates the project's name from the kind, which comes last.
    'dev-portal / production', 'int-tools / prod',
    // The kind can come first too, with a slash or a plain hyphen, when it is a word of its own.
    'Production / web', 'prod / review-app', 'Production - web', 'production - demo-site', 'beta / web-production'];
  for (const name of yes) assert.equal(isProduction(name), true, name);
  // A longer word holding "prod" is not production, and neither is a name with a non-production word in it.
  const no = ['Preview – productivity', 'Preview – products-api', 'prod-site (Preview)', 'preprod', 'pre-prod', 'non-prod', 'nonprod',
    'staging-prod', 'Preview', 'staging', 'stage', 'Preview – web', 'dev-prod', 'development', 'prod-test', 'qa-prod', 'sandbox prod',
    'canary-production', 'products', 'reproduction', 'github-pages-preview', 'web (Preview)', 'production-site (Preview)',
    'Preview – production-site', 'test – web', 'pre_prod', 'non prod', 'pre-production', 'testing-prod',
    'web / preview', 'prod-site / staging', 'Preview / prod-site', 'Production / staging', 'Preview - production-site', 'Production - staging',
    'staging / prod-site', 'dev / production-api', 'Production / canary', 'Production / uat', 'Production / preprod', 'Production - sandbox',
    // More whole-word markers of a non-production environment.
    'uat', 'prod-uat', 'e2e-production', 'ci-prod', 'pr-42-prod', 'pr123-production', 'review-prod', 'demo-production', 'beta-prod',
    'alpha-production', 'nightly-prod', 'integration-prod', 'prod-int', 'local-prod',
    // A plain name cannot tell a project called "dev-tools" from a dev environment, so it is not production.
    'dev-tools-production'];
  for (const name of no) assert.equal(isProduction(name), false, name);
  assert.equal(isProduction(null), false);
});

test('GitHub and Vercel states map into the same plain set; anything else is unknown, never live', () => {
  const github = ['ACTIVE', 'SUCCESS', 'FAILURE', 'ERROR', 'IN_PROGRESS', 'QUEUED', 'PENDING', 'WAITING', 'INACTIVE', 'DESTROYED', 'ABANDONED', 'SOMETHING_NEW'];
  assert.deepEqual(github.map(githubState), ['live', 'live', 'failed', 'failed', 'building', 'building', 'building', 'waiting', 'replaced', 'removed', 'removed', 'unknown']);
  const vercel = ['READY', 'ERROR', 'BUILDING', 'QUEUED', 'INITIALIZING', 'CANCELED', 'DELETED'];
  assert.deepEqual(vercel.map(vercelState), ['live', 'failed', 'building', 'building', 'building', 'canceled', 'unknown']);
});

test('a deployment Vercel canceled is canceled, not replaced, while a real Vercel failure is failed', () => {
  const canceled = map({ state: 'INACTIVE', creator: { login: 'vercel' },
    latestStatus: { state: 'INACTIVE', description: 'Canceled from the Vercel Dashboard', environmentUrl: null, logUrl: null } });
  assert.deepEqual([canceled.state, canceled.providerState], ['canceled', 'INACTIVE']);
  // "Cancel" counts wherever a word starts with it, in either spelling, and only on an INACTIVE record.
  const inactive = (description: string) => map({ state: 'INACTIVE', latestStatus: { state: 'INACTIVE', description, environmentUrl: null, logUrl: null } }).state;
  assert.equal(inactive('Deployment has been canceled'), 'canceled');
  assert.equal(inactive('Cancelled by a newer push'), 'canceled');
  assert.equal(inactive('Build was CANCELED'), 'canceled');
  assert.equal(inactive('Uncanceled'), 'replaced');
  assert.equal(map({ state: 'FAILURE', latestStatus: { state: 'FAILURE', description: 'Deployment canceled', environmentUrl: null, logUrl: null } }).state, 'failed');
  assert.equal(map({ state: 'INACTIVE', latestStatus: { state: 'INACTIVE', description: 'Deployment has completed', environmentUrl: null, logUrl: null } }).state, 'replaced');
  assert.equal(map({ state: 'INACTIVE', latestStatus: null }).state, 'replaced');
  assert.equal(map({ state: 'FAILURE', creator: { login: 'vercel' }, latestStatus: { state: 'FAILURE', description: 'Deployment has failed', environmentUrl: null, logUrl: null } }).state, 'failed');
});

test('Vercel\'s "Skipped" records are told apart: INACTIVE with a description starting "Skipped"', () => {
  const status = (state: string, description: string | null) => node({ state, latestStatus: { state, description, environmentUrl: null, logUrl: null } });
  assert.equal(skippedByVercel(status('INACTIVE', 'Skipped – Not affected')), true);
  assert.equal(skippedByVercel(status('INACTIVE', '  skipped')), true);
  assert.equal(skippedByVercel(node({ state: null, latestStatus: { state: 'INACTIVE', description: 'Skipped – Not affected' } })), true);
  assert.equal(skippedByVercel(status('ACTIVE', 'Skipped – Not affected')), false);
  assert.equal(skippedByVercel(status('INACTIVE', 'Deployment was skipped')), false);
  assert.equal(skippedByVercel(status('INACTIVE', null)), false);
});

test('production is decided on the full environment name; only the name shown is shortened', () => {
  const long = map({ environment: 'a'.repeat(100) + ' (Production)' });
  assert.equal(long.environment?.length, 100);
  assert.equal(long.production, true);
  // Two long names that differ only at the end stay two environments, so a failed one is not hidden by a live one.
  const name = (end: string) => 'a'.repeat(120) + end + ' (Production)';
  const summary = summarizeDeployments('github', [map({ databaseId: 1, environment: name('-one') }), map({ databaseId: 2, environment: name('-two'), state: 'FAILURE', createdAt: at(1) })], NOW);
  assert.equal(summary.production.length, 2);
  assert.equal(summary.latestProduction?.state, 'failed');
});

test('a non-production monorepo environment names its production pair', () => {
  assert.equal(productionCounterpart('Preview – web'), 'Production – web');
  assert.equal(productionCounterpart('staging – docs site'), 'Production – docs site');
  assert.equal(productionCounterpart('web (Preview)'), 'web (Production)');
  assert.equal(productionCounterpart('Preview / web'), 'Production / web');
  assert.equal(productionCounterpart('Preview - web'), 'Production - web');
  assert.equal(productionCounterpart('web / preview'), null);
  assert.equal(productionCounterpart('Production – web'), null);
  assert.equal(productionCounterpart('staging'), null);
});

test('a row from Vercel\'s GitHub app is hosted on Vercel, with its site and log on vercel.app', () => {
  const d = map({ environment: 'Production', ref: null, creator: { login: 'vercel' },
    latestStatus: { state: 'SUCCESS', environmentUrl: 'https://shop-abc.vercel.app', logUrl: 'https://shop-abc.vercel.app/_logs' } });
  assert.deepEqual(d, {
    id: 'gh-1', source: 'github', host: 'Vercel', environment: 'Production', production: true, state: 'live', providerState: 'ACTIVE',
    branch: null, title: 'Fix the header', createdAt: NOW, url: 'https://shop-abc.vercel.app/_logs', siteUrl: 'https://shop-abc.vercel.app/',
  });
});

test('a row from a deploy workflow names Cloudflare from its environment and links to the Actions run', () => {
  const d = map({ environment: 'cloudflare-production', state: 'FAILURE',
    latestStatus: { state: 'FAILURE', environmentUrl: null, logUrl: 'https://github.com/acme/app/actions/runs/42' } });
  assert.equal(d.host, 'Cloudflare');
  assert.equal(d.production, true);
  assert.equal(d.state, 'failed');
  assert.equal(d.branch, 'main');
  assert.equal(d.url, 'https://github.com/acme/app/actions/runs/42');
  assert.equal(d.siteUrl, null);
});

test('null ref, status, commit and creator still give a bounded row, linked to the repository\'s deployments page', () => {
  const d = mapGitHubDeployment({ createdAt: 'not a date', environment: 'x'.repeat(500), commitOid: 'abcdef1234567', latestStatus: null, ref: null, commit: null, creator: null },
    'acme/app', 3);
  assert.equal(d.id, 'gh-3');
  assert.equal(d.environment?.length, 100);
  assert.equal(d.state, 'unknown');
  assert.equal(d.providerState, 'UNKNOWN');
  assert.equal(d.title, 'Commit abcdef1');
  assert.equal(d.createdAt, null);
  assert.equal(d.url, 'https://github.com/acme/app/deployments');
  assert.equal(mapGitHubDeployment({ createdAt: at(0) }, 'not a repo', 0).url, null);
  assert.equal(mapGitHubDeployment({ createdAt: at(0), state: null, latestStatus: { state: 'QUEUED' } }, 'acme/app', 0).state, 'building');
});

test('hosts are named only from plain evidence, in order, and never from a path', () => {
  assert.equal(hostOf('vercel', 'cloudflare-production', []), 'Vercel');
  assert.equal(hostOf(null, 'staging', ['https://site.pages.dev']), 'Cloudflare');
  assert.equal(hostOf(null, 'staging', ['https://api.example.workers.dev']), 'Cloudflare');
  assert.equal(hostOf(null, 'netlify-production', []), 'Netlify');
  assert.equal(hostOf(null, 'production', ['https://site.netlify.app']), 'Netlify');
  assert.equal(hostOf(null, 'github-pages', []), 'GitHub Pages');
  assert.equal(hostOf(null, 'production', ['https://owner.github.io/site']), 'GitHub Pages');
  assert.equal(hostOf(null, 'production', ['https://github.com/acme/cloudflare-tools/actions/runs/1', 'https://example.com']), null);
  assert.equal(hostOf(null, 'production', ['https://vercel.app.example.com']), null);
});

test('a host\'s own address decides before a creator or an environment name, and a host name inside another address proves nothing', () => {
  assert.equal(hostOf(null, 'production', ['https://cloudflare-status.netlify.app']), 'Netlify');
  assert.equal(hostOf(null, 'cloudflare-production', ['https://site.netlify.app']), 'Netlify');
  assert.equal(hostOf('vercel', 'production', ['https://docs.pages.dev']), 'Cloudflare');
  assert.equal(hostOf(null, 'production', ['https://cloudflare.example.com', 'https://netlify-mirror.example.com']), null);
  // The site's address is looked at before the log's: a deploy workflow logs to github.com and serves on workers.dev.
  assert.equal(mapGitHubDeployment(node({ environment: 'production', latestStatus: { state: 'SUCCESS',
    environmentUrl: 'https://api.acme.workers.dev', logUrl: 'https://github.com/acme/app/actions/runs/1' } }), 'acme/app', 0).host, 'Cloudflare');
  // Host words count whole: "vercelish" and "cloudflared" are not Vercel or Cloudflare.
  assert.equal(hostOf(null, 'vercelish-production', []), null);
  assert.equal(hostOf(null, 'cloudflared-prod', []), null);
  assert.equal(hostOf(null, 'Production (Vercel)', []), 'Vercel');
});

test('links survive only as https on a host that runs deployments; sites only on a host\'s own address', () => {
  assert.equal(logLink('https://github.com/acme/app/actions/runs/1'), 'https://github.com/acme/app/actions/runs/1');
  assert.equal(logLink('https://dash.cloudflare.com/x'), 'https://dash.cloudflare.com/x');
  for (const bad of ['http://github.com/a', 'javascript:alert(1)', 'https://user:pw@github.com/a', 'https://evil.example.com/a', 'https://github.com.evil.example/a', null]) {
    assert.equal(logLink(bad), null, String(bad));
  }
  assert.equal(siteLink('https://site.pages.dev/'), 'https://site.pages.dev/');
  for (const bad of ['https://example.com', 'https://pages.dev', 'http://site.pages.dev', 'https://site.pages.dev.evil.example']) assert.equal(siteLink(bad), null, bad);
});

const dep = (over: Partial<Deployment>): Deployment => ({
  id: 'd', source: 'github', host: null, environment: 'Production', production: true, state: 'live', providerState: 'ACTIVE', branch: null,
  title: 'Deploy', createdAt: NOW, url: null, siteUrl: null, ...over,
});

test('in a monorepo the worst latest production deployment of the last 30 days decides, and an older one of the same environment does not', () => {
  const list = [
    dep({ id: 'web-new', environment: 'Production – web', state: 'live', createdAt: NOW - DAY }),
    dep({ id: 'web-old', environment: 'Production – web', state: 'failed', createdAt: NOW - 2 * DAY }),
    dep({ id: 'docs', environment: 'Production – docs', state: 'building', createdAt: NOW - 3 * 3600_000 }),
    dep({ id: 'api', environment: 'Production – api', state: 'failed', createdAt: NOW - 5 * DAY }),
    dep({ id: 'gone', environment: 'Production – old', state: 'failed', createdAt: NOW - 40 * DAY }),
    dep({ id: 'preview', environment: 'Preview – web', production: false, state: 'failed', createdAt: NOW }),
  ];
  const data = summarizeDeployments('github', list, NOW);
  assert.deepEqual(data.production.map((d) => d.id), ['api', 'docs', 'web-new']);
  assert.equal(data.latestProduction?.id, 'api');
  assert.equal(data.latest?.id, 'preview');
  assert.equal(data.deployments.length, 6);
  // Failed beats deploying beats live.
  const noFailure = summarizeDeployments('github', list.filter((d) => d.id !== 'api'), NOW);
  assert.equal(noFailure.latestProduction?.id, 'docs');
});

test('with no production environment deployed in the last 30 days the newest one counts; with none, the latest deployment is kept apart', () => {
  const old = summarizeDeployments('github', [dep({ id: 'p', environment: 'cloudflare-production', state: 'failed', createdAt: NOW - 90 * DAY })], NOW);
  assert.equal(old.latestProduction?.id, 'p');
  const two = summarizeDeployments('github', [
    dep({ id: 'a', environment: 'Production – a', state: 'failed', createdAt: NOW - 90 * DAY }),
    dep({ id: 'b', environment: 'Production – b', state: 'live', createdAt: NOW - 60 * DAY }),
  ], NOW);
  assert.deepEqual(two.production.map((d) => d.id), ['b']);
  assert.deepEqual([old.productionEnvironments, old.note], [null, null]);
  const none = summarizeDeployments('github', [dep({ id: 's', environment: 'staging', production: false, state: 'failed' })], NOW);
  assert.equal(none.latestProduction, null);
  assert.deepEqual(none.production, []);
  assert.equal(none.latest?.id, 's');
  const empty = summarizeDeployments('github', [], NOW);
  assert.deepEqual([empty.latestProduction, empty.latest, empty.deployments], [null, null, []]);
});

test('live ranks above replaced, removed, canceled and never finished, which say nothing bad about the site', () => {
  for (const state of ['replaced', 'removed', 'canceled'] as const) {
    const data = summarizeDeployments('github', [
      dep({ id: 'docs', environment: 'Production – docs', state, createdAt: NOW - 3600_000 }),
      dep({ id: 'web', environment: 'Production – web', state: 'live', createdAt: NOW - 2 * 3600_000 }),
    ], NOW);
    assert.deepEqual(data.production.map((d) => d.id), ['web', 'docs'], state);
    assert.equal(data.latestProduction?.id, 'web', state);
  }
  // Failed, unknown, waiting and deploying still come before live.
  for (const state of ['failed', 'unknown', 'waiting', 'building'] as const) {
    const data = summarizeDeployments('github', [dep({ id: 'docs', environment: 'Production – docs', state }), dep({ id: 'web', environment: 'Production – web' })], NOW);
    assert.equal(data.latestProduction?.id, 'docs', state);
  }
});

test('the reason gets one fixed sentence per note, never Vercel\'s words or a setting name', () => {
  const vercel = `${VERCEL_FELL_BACK} Vercel did not accept the token. Make a new one at vercel.com/account/tokens and give it to Yardmaster. `
    + 'Setting name: YARDMASTER_VERCEL_TOKEN (or portfolio.vercelToken)';
  assert.deepEqual(noteReasons(vercel), [VERCEL_FELL_BACK]);
  assert.deepEqual(noteReasons(`${SOME_RECORDS_UNREAD} ${ENVIRONMENTS_CUT_OFF} ${vercel}`), [VERCEL_FELL_BACK, ENVIRONMENTS_CUT_OFF, SOME_RECORDS_UNREAD]);
  assert.deepEqual(noteReasons(OLDER_PRODUCTION_UNREAD), [OLDER_PRODUCTION_UNREAD]);
  assert.deepEqual(noteReasons(`${OLDER_PRODUCTION_UNREAD} ${ENVIRONMENTS_CUT_OFF}`), [ENVIRONMENTS_CUT_OFF], 'one sentence about missing production records is enough');
  assert.deepEqual(noteReasons('Something new went wrong. Setting name: X'), ['Some deployment details could not be read.']);
  assert.deepEqual(noteReasons(null), []);
  for (const sentence of [VERCEL_FELL_BACK, OLDER_PRODUCTION_UNREAD, ENVIRONMENTS_CUT_OFF, SOME_RECORDS_UNREAD]) assert.doesNotMatch(sentence, /Setting|[A-Z]{2,}_/);
});

test('an unknown production state ranks above deploying, so it is never hidden behind a live one', () => {
  const data = summarizeDeployments('github', [
    dep({ id: 'a', environment: 'Production – a', state: 'live' }),
    dep({ id: 'b', environment: 'Production – b', state: 'unknown', providerState: 'SOMETHING_NEW' }),
    dep({ id: 'c', environment: 'Production – c', state: 'waiting' }),
  ], NOW);
  assert.deepEqual(data.production.map((d) => d.id), ['b', 'c', 'a']);
});

test('a deployment left deploying or waiting for over a day never finished: it ranks below live and is not unknown', () => {
  assert.equal(settle(dep({ state: 'building', createdAt: NOW - 25 * 3600_000 }), NOW).state, 'unfinished');
  assert.equal(settle(dep({ state: 'waiting', createdAt: NOW - 3 * DAY }), NOW).state, 'unfinished');
  assert.equal(settle(dep({ state: 'building', createdAt: NOW - 23 * 3600_000 }), NOW).state, 'building');
  assert.equal(settle(dep({ state: 'failed', createdAt: NOW - 30 * DAY }), NOW).state, 'failed');
  assert.equal(settle(dep({ state: 'building', createdAt: null }), NOW).state, 'building');
  const data = summarizeDeployments('github', [
    dep({ id: 'stuck', environment: 'Production – docs', state: 'building', providerState: 'PENDING', createdAt: NOW - 20 * DAY }),
    dep({ id: 'web', environment: 'Production – web', state: 'live', createdAt: NOW - 2 * DAY }),
  ], NOW);
  assert.deepEqual(data.production.map((d) => [d.id, d.state]), [['web', 'live'], ['stuck', 'unfinished']]);
  assert.equal(data.latestProduction?.id, 'web');
  assert.equal(data.deployments.find((d) => d.id === 'stuck')?.providerState, 'PENDING');
  // A failed environment still decides over a stuck one.
  const failed = summarizeDeployments('github', [dep({ id: 'stuck', environment: 'Production – a', state: 'building', createdAt: NOW - 5 * DAY }),
    dep({ id: 'bad', environment: 'Production – b', state: 'failed', createdAt: NOW - 6 * DAY })], NOW);
  assert.equal(failed.latestProduction?.id, 'bad');
});

test('records from two reads merge newest first, each once', () => {
  const merged = mergeDeployments([dep({ id: 'a', createdAt: NOW }), dep({ id: 'b', createdAt: NOW - 5 * DAY })],
    [dep({ id: 'b', createdAt: NOW - 5 * DAY }), dep({ id: 'c', createdAt: NOW - 2 * DAY })]);
  assert.deepEqual(merged.map((d) => d.id), ['a', 'c', 'b']);
});

const ready = (source: 'vercel' | 'github'): DeploymentSection => ({ state: 'ready', fetchedAt: 1, ...summarizeDeployments(source, [dep({ source })], NOW) });
const githubWith = (deployments: DeploymentSection): GitHubSection => ({
  state: 'ready', fetchedAt: 1, repo: 'acme/app', defaultBranch: 'main', build: { state: 'off', reason: 'x' }, deployments,
  openIssueCount: 0, issues: [], openPullRequestCount: 0, pullRequests: [], pullRequestsTruncated: false, recentRuns: { state: 'off', reason: 'x' },
});

test('a working Vercel read wins; a failed one falls back to GitHub; with neither, the page says how to get deployments', () => {
  const vercelDown: DeploymentSection = { state: 'error', message: 'Vercel could not be reached.' };
  const vercelWins = chooseDeployments(githubWith(ready('github')), ready('vercel'));
  assert.equal(vercelWins.state === 'ready' && vercelWins.source, 'vercel');
  const fellBack = chooseDeployments(githubWith(ready('github')), vercelDown);
  assert.equal(fellBack.state === 'ready' && fellBack.source, 'github');
  // The fallback is never silent: the section says Vercel failed and why, last so a setting behind it stays at the end.
  assert.equal(fellBack.state === 'ready' && fellBack.note, `${VERCEL_FELL_BACK} Vercel could not be reached.`);
  const both = chooseDeployments(githubWith({ ...ready('github'), note: 'Older ones are missing.' } as DeploymentSection), vercelDown);
  assert.equal(both.state === 'ready' && both.note, `Older ones are missing. ${VERCEL_FELL_BACK} Vercel could not be reached.`);
  // No Vercel read, or one that worked: no note.
  const plain = chooseDeployments(githubWith(ready('github')), null);
  assert.equal(plain.state === 'ready' && plain.note, null);
  // GitHub could not read deployments either: the Vercel problem is the one shown.
  assert.deepEqual(chooseDeployments(githubWith({ state: 'error', message: 'refused' }), vercelDown), vercelDown);
  assert.deepEqual(chooseDeployments(null, vercelDown), vercelDown);
  // No Vercel read: GitHub's answer, its own refusal, or GitHub's own reason for being off.
  assert.deepEqual(chooseDeployments(githubWith({ state: 'error', message: 'refused' }), null), { state: 'error', message: 'refused' });
  assert.deepEqual(chooseDeployments({ state: 'off', reason: 'GitHub is not connected.' }, null), { state: 'off', reason: 'GitHub is not connected.' });
  assert.deepEqual(chooseDeployments({ state: 'error', message: 'GitHub could not be reached.' }, null), { state: 'error', message: 'GitHub could not be reached.' });
  assert.deepEqual(chooseDeployments(null, null), { state: 'off', reason: NO_DEPLOYMENT_SOURCE });
  assert.doesNotMatch(NO_DEPLOYMENT_SOURCE, /Vercel|token/);
});
