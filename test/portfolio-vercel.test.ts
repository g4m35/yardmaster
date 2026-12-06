import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDeployment, readVercel, readVercelProjects, VERCEL_OFF, vercelClient, vercelToken, type FetchLike } from '../src/portfolio/vercel.ts';

const link = { projectId: 'prj_fixture', teamId: 'team_fixture', name: 'Fixture' };

function fake(route: (url: URL) => { status: number; body: unknown }) {
  const calls: { url: URL; auth: string | null; redirect: RequestRedirect | undefined }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push({ url: u, auth: new Headers(init.headers).get('authorization'), redirect: init.redirect });
    const answer = route(u);
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  };
  return { calls, fetchImpl };
}

test('deployments are normalized: commit first line, bounded strings, vercel.com links and vercel.app sites only', () => {
  const d = normalizeDeployment({
    uid: 'dpl_1', name: 'site', url: 'site-abc.vercel.app', state: 'READY', target: 'production', createdAt: 1700000000000,
    inspectorUrl: 'https://vercel.com/team/site/dpl_1', meta: { githubCommitMessage: 'Fix header\n\nLong body', githubCommitRef: 'main' },
  });
  assert.deepEqual(d, {
    id: 'dpl_1', source: 'vercel', host: 'Vercel', environment: 'Production', production: true, state: 'live', providerState: 'READY',
    branch: 'main', title: 'Fix header', createdAt: 1700000000000, url: 'https://vercel.com/team/site/dpl_1', siteUrl: 'https://site-abc.vercel.app',
  });
  const hostile = normalizeDeployment({ uid: 'dpl_2', url: 'evil.example.com', readyState: 'ERROR', inspectorUrl: 'https://evil.example.com/x', meta: {} });
  assert.equal(hostile.siteUrl, null);
  assert.equal(hostile.url, 'https://vercel.com/~/deployments/dpl_2');
  assert.deepEqual([hostile.state, hostile.providerState, hostile.environment, hostile.production], ['failed', 'ERROR', 'Preview', false]);
  assert.equal(normalizeDeployment({ uid: 'dpl_3', state: 'CANCELED' }).state, 'canceled');
  assert.equal(normalizeDeployment({ uid: 'dpl_4', state: 'DELETED' }).state, 'unknown');
  assert.equal(hostile.title, 'Deployment');
  assert.equal(normalizeDeployment({ uid: 'x'.repeat(500), name: 'n'.repeat(1000) }).id.length, 100);
});

test('the latest production deployment and recent deployments come from api.vercel.com with the token there only', async () => {
  const { calls, fetchImpl } = fake((u) => ({ status: 200, body: { deployments: u.searchParams.get('target') === 'production'
    ? [{ uid: 'dpl_p', state: 'ERROR', target: 'production', createdAt: 5 }]
    : Array.from({ length: 12 }, (_, i) => ({ uid: 'dpl_' + i, state: 'READY', createdAt: i })) } }));
  const section = await readVercel(vercelClient('fixture-vercel-token', fetchImpl), link, 1);
  assert.equal(section.state, 'ready');
  if (section.state !== 'ready') return;
  assert.equal(section.source, 'vercel');
  assert.equal(section.latestProduction?.state, 'failed');
  assert.deepEqual(section.production.map((d) => d.id), ['dpl_p']);
  assert.equal(section.latest?.id, 'dpl_0');
  assert.equal(section.deployments.length, 10);
  // Vercel has no environment list to read, and nothing failed beside it.
  assert.deepEqual([section.productionEnvironments, section.note], [null, null]);
  assert.ok(calls.length === 2 && calls.every((c) => c.url.origin === 'https://api.vercel.com' && c.auth === 'Bearer fixture-vercel-token' && c.redirect === 'error'));
  assert.ok(calls.every((c) => c.url.searchParams.get('projectId') === 'prj_fixture' && c.url.searchParams.get('teamId') === 'team_fixture'));
  // A path that tries to leave the API host is refused before any request carries the token.
  await assert.rejects(vercelClient('fixture-vercel-token', fetchImpl)('https://evil.example.com/v7/deployments', {}), /another host/);
  await assert.rejects(vercelClient('fixture-vercel-token', fetchImpl)('//evil.example.com/v7', {}), /another host/);
  assert.equal(calls.length, 2);
});

test('no token is "off"; Vercel failures are plain error states that never repeat the token', async () => {
  assert.equal((await readVercel(null, link)).state, 'off');
  assert.equal((await readVercelProjects(null)).state, 'off');
  for (const [status, message] of [[401, /did not accept the token/], [403, /not allowed/], [404, /could not find/], [500, /error 500/]] as const) {
    const { fetchImpl } = fake(() => ({ status, body: { error: { message: 'fixture-vercel-token rejected' } } }));
    const section = await readVercel(vercelClient('fixture-vercel-token', fetchImpl), link);
    assert.equal(section.state, 'error');
    const text = section.state === 'error' ? section.message : '';
    assert.match(text, message);
    assert.doesNotMatch(text, /fixture-vercel-token/);
    // A refused token says where a new one goes, the same way the off state does.
    if (status === 401) assert.match(text, /\. Setting name: YARDMASTER_VERCEL_TOKEN \(or portfolio\.vercelToken\)$/);
  }
  assert.match(VERCEL_OFF, /\. Setting name: YARDMASTER_VERCEL_TOKEN \(or portfolio\.vercelToken\)$/);
  // Vercel is optional: the sentence never says deployments need it.
  assert.match(VERCEL_OFF, /^Vercel is optional: deployments come from GitHub without it\./);
  const { fetchImpl } = fake(() => ({ status: 200, body: { deployments: 'nope' } }));
  const odd = await readVercel(vercelClient('t', fetchImpl), link);
  assert.match(odd.state === 'error' ? odd.message : '', /did not expect/);
});

test('the token comes from the environment first, then config; the CLI login file is never read', () => {
  assert.equal(vercelToken(undefined, {}), null);
  assert.equal(vercelToken('from-config', {}), 'from-config');
  assert.equal(vercelToken('from-config', { YARDMASTER_VERCEL_TOKEN: ' from-env ' }), 'from-env');
});

test('projects to link are listed across personal and team scopes', async () => {
  const { calls, fetchImpl } = fake((u) => {
    if (u.pathname === '/v2/teams') return { status: 200, body: { teams: [{ id: 'team_a' }] } };
    const team = u.searchParams.get('teamId');
    if (!team && !u.searchParams.get('from')) return { status: 200, body: { projects: [{ id: 'prj_1', name: 'one', link: { org: 'acme', repo: 'one' } }], pagination: { next: 7 } } };
    if (!team) return { status: 200, body: { projects: [{ id: 'prj_2', name: 'two' }], pagination: { next: null } } };
    return { status: 200, body: { projects: [{ id: 'prj_3', name: 'three' }] } };
  });
  const section = await readVercelProjects(vercelClient('t', fetchImpl), 1);
  assert.equal(section.state, 'ready');
  assert.deepEqual(section.state === 'ready' && section.projects, [
    { id: 'prj_1', name: 'one', teamId: null, repo: 'acme/one' },
    { id: 'prj_2', name: 'two', teamId: null, repo: null },
    { id: 'prj_3', name: 'three', teamId: 'team_a', repo: null },
  ]);
  assert.equal(calls.find((c) => c.url.searchParams.get('from'))?.url.searchParams.get('from'), '7');
});
