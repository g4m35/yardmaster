import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import type { GitHub } from '../src/ci/github.ts';
import { isThisComputer, isValidSshTarget, parseMacMemoryPressure, readCapacitySnapshot, resolveRemoteCiHost, type ThisComputer } from '../src/portfolio/capacity.ts';
import { allowsDashboardRpc } from '../src/dashboard-auth.ts';
import { RenewalInputSchema } from '../src/portfolio/renewals.ts';
import { Portfolio } from '../src/portfolio/service.ts';
import { isPublicIp, isSafePublicHost } from '../src/portfolio/uptime.ts';

test('parseMacMemoryPressure computes used percentage from free percentage', () => {
  assert.equal(parseMacMemoryPressure('The system has 17179869184 (4194304 pages with a page size of 4096).\nSystem-wide memory free percentage: 37%\n'), 63);
  assert.equal(parseMacMemoryPressure('System-wide memory free percentage: 4%\n'), 96);
  assert.equal(parseMacMemoryPressure('unexpected output'), null);
});

test('resolveRemoteCiHost reads YARDMASTER_REMOTE_CI_HOST, DEV_CI_HOST, or ~/.local/bin/dev-ci without hardcoded defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ym-ci-host-'));
  const prevYm = process.env.YARDMASTER_REMOTE_CI_HOST;
  const prev = process.env.DEV_CI_HOST;
  delete process.env.YARDMASTER_REMOTE_CI_HOST;
  delete process.env.DEV_CI_HOST;
  try {
    assert.equal(resolveRemoteCiHost(dir), null);
    mkdirSync(join(dir, '.local', 'bin'), { recursive: true });
    writeFileSync(join(dir, '.local', 'bin', 'dev-ci'), "HOST = os.environ.get('DEV_CI_HOST', 'ci@example.internal')\n");
    assert.equal(resolveRemoteCiHost(dir), 'ci@example.internal');
    process.env.DEV_CI_HOST = 'runner@override.internal';
    assert.equal(resolveRemoteCiHost(dir), 'runner@override.internal');
    process.env.YARDMASTER_REMOTE_CI_HOST = 'ops@primary.internal';
    assert.equal(resolveRemoteCiHost(dir), 'ops@primary.internal');
    process.env.YARDMASTER_REMOTE_CI_HOST = '-oProxyCommand=id';
    assert.equal(resolveRemoteCiHost(dir), 'runner@override.internal');
  } finally {
    if (prevYm === undefined) delete process.env.YARDMASTER_REMOTE_CI_HOST;
    else process.env.YARDMASTER_REMOTE_CI_HOST = prevYm;
    if (prev === undefined) delete process.env.DEV_CI_HOST;
    else process.env.DEV_CI_HOST = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a remote CI host that is the hub\'s own computer is recognised by name and address', async () => {
  const here = (settings: Record<string, string>, over: Partial<ThisComputer> = {}): ThisComputer => ({
    hostname: 'builder-1', addresses: ['127.0.0.1', '100.64.0.7'], sshSettings: async () => Object.entries({ port: '22', ...settings }).map(([k, v]) => `${k} ${v}\n`).join(''),
    resolve: async (name) => ({ 'vps.example': ['100.64.0.7'], 'other.example': ['100.64.0.9'], localhost: ['127.0.0.1'], 'builder-1.example': ['100.64.0.9'] })[name] ?? Promise.reject(new Error('ENOTFOUND')), ...over });
  for (const hostname of ['builder-1', 'BUILDER-1', 'vps.example', 'localhost']) assert.equal(await isThisComputer('ops@alias', here({ hostname })), true, hostname);
  for (const hostname of ['other.example', 'builder-1.example', 'builder-2', 'unknown.example']) assert.equal(await isThisComputer('ops@alias', here({ hostname })), false, hostname);
  // Something else can answer on another port here, or stand behind another computer.
  assert.equal(await isThisComputer('alias', here({ hostname: 'localhost', port: '2222' })), false);
  assert.equal(await isThisComputer('alias', here({ hostname: 'localhost', proxyjump: 'gate.example' })), false);
  const noSsh = here({}, { sshSettings: async () => { throw new Error('no ssh'); } });
  assert.deepEqual([await isThisComputer('ops@builder-1', noSsh), await isThisComputer('ops@builder-2', noSsh)], [true, false]);
});

test('the capacity list shows the hub\'s own computer once when it is also the remote CI host', async () => {
  const before = process.env.YARDMASTER_REMOTE_CI_HOST;
  process.env.YARDMASTER_REMOTE_CI_HOST = '127.0.0.1';
  try {
    const { machines } = await readCapacitySnapshot({ refresh: true });
    assert.deepEqual(machines.map((m) => [m.id, m.online]), [['local', true]]);
  } finally { if (before === undefined) delete process.env.YARDMASTER_REMOTE_CI_HOST; else process.env.YARDMASTER_REMOTE_CI_HOST = before; }
});

test('SSRF and SSH injection guards reject private hosts, metadata IPs, and flag-like SSH targets', async () => {
  assert.equal(isPublicIp('127.0.0.1'), false);
  assert.equal(isPublicIp('169.254.169.254'), false);
  assert.equal(isPublicIp('10.0.0.5'), false);
  assert.equal(isPublicIp('192.168.1.10'), false);
  assert.equal(isPublicIp('::1'), false);
  assert.equal(isPublicIp('::ffff:127.0.0.1'), false);
  assert.equal(isPublicIp('93.184.216.34'), true);

  assert.equal(await isSafePublicHost('127.0.0.1'), false);
  assert.equal(await isSafePublicHost('localhost'), false);
  assert.equal(await isSafePublicHost('db.internal'), false);
  assert.equal(await isSafePublicHost('rebind.example.com', async () => [{ address: '169.254.169.254' }]), false);
  assert.equal(await isSafePublicHost('example.com', async () => [{ address: '93.184.216.34' }]), true);

  assert.equal(isValidSshTarget('-oProxyCommand=sh'), false);
  assert.equal(isValidSshTarget('dev@host;id'), false);
  assert.equal(isValidSshTarget('dev@203.0.113.5'), true);
});

test('renewals validate safe URLs, persist dashboard links, and paired devices can use unified portfolio RPCs', () => {
  assert.equal(RenewalInputSchema.safeParse({
    name: 'Vercel', amount: 20, currency: 'USD', nextDue: '2027-01-01', interval: 'monthly', projectId: null, url: 'javascript:alert(1)',
  }).success, false);
  const ok = RenewalInputSchema.safeParse({
    name: 'Vercel', amount: 20, currency: 'USD', nextDue: '2027-01-01', interval: 'monthly', projectId: null, url: 'https://vercel.com/account/billing',
  });
  assert.equal(ok.success, true);

  const dir = mkdtempSync(join(tmpdir(), 'ym-ren-url-'));
  const db = openDb(join(dir, 'ym.db'));
  try {
    const portfolio = new Portfolio(new Coordinator(db));
    const saved = portfolio.saveRenewal(ok.data!);
    assert.equal(saved.url, 'https://vercel.com/account/billing');
    const autoUrl = portfolio.saveRenewal(RenewalInputSchema.parse({
      name: 'Stripe', amount: 0, currency: 'USD', nextDue: '2027-01-01', interval: 'monthly', projectId: null,
    }));
    assert.equal(autoUrl.url, 'https://dashboard.stripe.com/settings/billing');
    portfolio.stop();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }

  for (const method of ['portfolio.detectRenewals', 'portfolio.uptime', 'portfolio.capacity', 'portfolio.rerunWorkflow', 'portfolio.mergePullRequest']) {
    assert.equal(allowsDashboardRpc(method, {}), true, `${method} should be allowed for paired dashboard devices`);
  }
});

test('rerunWorkflow and mergePullRequest invoke the authenticated GitHub API and invalidate cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ym-ops-'));
  const db = openDb(join(dir, 'ym.db'));
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fakeGh: GitHub = {
    base: 'https://api.github.com',
    authenticated: true,
    async get<T>() { return {} as T; },
    async paginate<T>() { return [] as T[]; },
    async post<T>(path: string, body: unknown) {
      calls.push({ method: 'POST', path, body });
      return {} as T;
    },
    async put<T>(path: string, body: unknown) {
      calls.push({ method: 'PUT', path, body });
      return { merged: true, message: 'Pull Request successfully merged' } as T;
    },
  };
  try {
    const coord = new Coordinator(db);
    const portfolio = new Portfolio(coord, { github: async () => fakeGh });
    const proj = await portfolio.addProject({ repo: 'owner/demo', name: 'Demo' });

    const rerun = await portfolio.rerunWorkflow(proj.id, 12345);
    assert.deepEqual(rerun, { rerun: true });

    const merged = await portfolio.mergePullRequest(proj.id, 42, 'squash');
    assert.equal(merged.merged, true);
    assert.deepEqual(calls, [
      { method: 'POST', path: '/repos/owner/demo/actions/runs/12345/rerun-failed-jobs', body: {} },
      { method: 'PUT', path: '/repos/owner/demo/pulls/42/merge', body: { merge_method: 'squash' } },
    ]);
    portfolio.stop();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ProjectRegistry deduplicates projects sharing the same repo or folder path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ym-dedupe-'));
  const db = openDb(join(dir, 'ym.db'));
  try {
    const coord = new Coordinator(db);
    const portfolio = new Portfolio(coord);
    const now = Date.now();
    // Simulate a friendly existing row plus a duplicate auto-synced row pointing to the same folder
    db.prepare(`INSERT INTO portfolio_projects (id, name, path, repo, vercel, yard_project_id, hidden, stack, added_at, updated_at)
      VALUES ('pp-111111111111', 'DemoApp', '/tmp/fake-demo', 'acme-org/demo-app', NULL, NULL, 0, NULL, ?, ?)`).run(now - 1000, now - 1000);
    db.prepare(`INSERT INTO portfolio_projects (id, name, path, repo, vercel, yard_project_id, hidden, stack, added_at, updated_at)
      VALUES ('pp-222222222222', 'demo-app', '/tmp/fake-demo', 'acme-org/demo-app', NULL, 'p-yard-1', 0, NULL, ?, ?)`).run(now, now);

    const list = await portfolio.projects();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.name, 'DemoApp');
    assert.equal(list[0]?.yardProjectId, 'p-yard-1');
    portfolio.stop();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
