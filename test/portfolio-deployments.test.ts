import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseDeployments, githubState, hostOf, isProduction, logLink, mapGitHubDeployment, NO_DEPLOYMENT_SOURCE, siteLink,
  summarizeDeployments, vercelState, type GitHubDeploymentInput,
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

test('an environment is production when its name says so, in any case', () => {
  for (const name of ['Production', 'cloudflare-production', 'PROD', 'prod-eu', 'Production – web']) assert.equal(isProduction(name), true, name);
  for (const name of ['Preview', 'staging', 'github-pages', 'Preview – web']) assert.equal(isProduction(name), false, name);
  assert.equal(isProduction(null), false);
});

test('GitHub and Vercel states map into the same plain set; anything else is unknown, never live', () => {
  const github = ['ACTIVE', 'SUCCESS', 'FAILURE', 'ERROR', 'IN_PROGRESS', 'QUEUED', 'PENDING', 'WAITING', 'INACTIVE', 'DESTROYED', 'ABANDONED', 'SOMETHING_NEW'];
  assert.deepEqual(github.map(githubState), ['live', 'live', 'failed', 'failed', 'building', 'building', 'building', 'waiting', 'replaced', 'removed', 'removed', 'unknown']);
  const vercel = ['READY', 'ERROR', 'BUILDING', 'QUEUED', 'INITIALIZING', 'CANCELED', 'DELETED'];
  assert.deepEqual(vercel.map(vercelState), ['live', 'failed', 'building', 'building', 'building', 'canceled', 'unknown']);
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
    dep({ id: 'docs', environment: 'Production – docs', state: 'building', createdAt: NOW - 3 * DAY }),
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

test('a single production environment counts however old it is; with none, the latest deployment is kept apart', () => {
  const old = summarizeDeployments('github', [dep({ id: 'p', environment: 'cloudflare-production', state: 'failed', createdAt: NOW - 90 * DAY })], NOW);
  assert.equal(old.latestProduction?.id, 'p');
  const none = summarizeDeployments('github', [dep({ id: 's', environment: 'staging', production: false, state: 'failed' })], NOW);
  assert.equal(none.latestProduction, null);
  assert.deepEqual(none.production, []);
  assert.equal(none.latest?.id, 's');
  const empty = summarizeDeployments('github', [], NOW);
  assert.deepEqual([empty.latestProduction, empty.latest, empty.deployments], [null, null, []]);
});

test('an unknown production state ranks above deploying, so it is never hidden behind a live one', () => {
  const data = summarizeDeployments('github', [
    dep({ id: 'a', environment: 'Production – a', state: 'live' }),
    dep({ id: 'b', environment: 'Production – b', state: 'unknown', providerState: 'SOMETHING_NEW' }),
    dep({ id: 'c', environment: 'Production – c', state: 'waiting' }),
  ], NOW);
  assert.deepEqual(data.production.map((d) => d.id), ['b', 'c', 'a']);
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
