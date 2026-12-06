import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { Coordinator } from '../src/coordinator.ts';
import { Portfolio } from '../src/portfolio/service.ts';
import { safeProjectPath } from '../src/portfolio/roots.ts';
import { detectStack, findManifests, scanStack } from '../src/portfolio/stack.ts';
import type { PortfolioConfig } from '../src/portfolio/config.ts';
import { sandbox, sh, tempDir } from './helpers.ts';

function fixture(cfg: Partial<PortfolioConfig> = {}) {
  const box = sandbox();
  const coord = new Coordinator(openDb(join(box.home, 'portfolio.db')));
  const home = join(box.root, 'owner-home');
  const dev = join(home, 'dev');
  mkdirSync(dev, { recursive: true });
  const portfolio = new Portfolio(coord, {
    home, github: async () => null, env: {},
    config: () => ({ roots: [], chats: { enabled: false, includeUnmatched: false }, ...cfg }),
  });
  return { box, coord, portfolio, home, dev };
}

function gitRepo(dir: string, remote?: string) {
  mkdirSync(dir, { recursive: true });
  sh(dir, 'git', ['init', '-q', '-b', 'main']);
  if (remote) sh(dir, 'git', ['remote', 'add', 'origin', remote]);
}

test('only folders inside allowed roots are accepted; symlink escapes and files are refused without echoing paths', () => {
  const root = tempDir('ym-roots-');
  const allowed = join(root, 'allowed');
  const outside = join(root, 'outside');
  mkdirSync(join(allowed, 'app'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(allowed, 'notes.txt'), 'x');
  symlinkSync(outside, join(allowed, 'escape'));
  assert.equal(safeProjectPath(join(allowed, 'app'), [allowed]), join(allowed, 'app'));
  assert.equal(safeProjectPath(join(allowed, 'app', '..', 'app'), [allowed]), join(allowed, 'app'));
  for (const bad of [join(allowed, 'escape'), outside, '/', root, join(allowed, 'missing')]) {
    assert.throws(() => safeProjectPath(bad, [allowed]), (err: Error) => !err.message.includes(root), bad);
  }
  assert.throws(() => safeProjectPath(join(allowed, 'notes.txt'), [allowed]), /folder, not a file/);
  // A root that is itself a link is compared by where it really is.
  symlinkSync(allowed, join(root, 'alias'));
  assert.equal(safeProjectPath(join(allowed, 'app'), [join(root, 'alias')]), join(allowed, 'app'));
});

test('managed projects are listed automatically with their GitHub repo; removing one hides it until re-added', async () => {
  const f = fixture();
  try {
    sh(f.box.repo, 'git', ['remote', 'add', 'origin', 'git@github.com:Acme/Managed.git']);
    const managed = await f.coord.registerProject(f.box.repo);
    const [listed] = await f.portfolio.projects();
    assert.equal(listed?.yardProjectId, managed.id);
    assert.equal(listed?.repo, 'Acme/Managed');
    assert.equal(listed?.path, f.box.repo);
    assert.equal((await f.portfolio.projects()).length, 1, 'a second sync adds nothing');
    assert.deepEqual(f.portfolio.removeProject(listed!.id), { removed: true, hidden: true });
    assert.equal((await f.portfolio.projects()).length, 0, 'a hidden managed project stays hidden after sync');
    // Its own folder is an allowed root, so adding it again brings the same entry back.
    const back = await f.portfolio.addProject({ path: f.box.repo });
    assert.equal(back.id, listed!.id);
    const events = f.coord.eventsSince(0).filter((e) => e.kind === 'portfolio.changed');
    assert.ok(events.length >= 2 && events.every((e) => !e.message.includes(f.box.root)));
  } finally {
    f.coord.db.close();
  }
});

test('watch-only projects can be added by folder or repository, edited and removed', async () => {
  const f = fixture();
  try {
    const folder = join(f.dev, 'site-copilot');
    gitRepo(folder, 'https://github.com/acme/site-copilot.git');
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ dependencies: { next: '1', react: '1', pg: '1' } }));
    mkdirSync(join(folder, '.vercel'));
    writeFileSync(join(folder, '.vercel', 'project.json'), JSON.stringify({ projectId: 'prj_abc', orgId: 'team_xyz', projectName: 'site' }));
    const added = await f.portfolio.addProject({ path: '~/dev/site-copilot'.replace('~', f.home) });
    assert.deepEqual([added.name, added.repo, added.vercel], ['Site Copilot', 'acme/site-copilot', { projectId: 'prj_abc', teamId: 'team_xyz', name: 'site' }]);
    assert.deepEqual(added.stack?.services.map((s) => s.name), ['Next.js', 'PostgreSQL', 'GitHub', 'Vercel']);
    await assert.rejects(f.portfolio.addProject({ path: folder }), /already listed/);

    const remote = await f.portfolio.addProject({ repo: 'https://github.com/acme/api' });
    assert.deepEqual([remote.name, remote.path, remote.repo, remote.stack], ['api', null, 'acme/api', null]);
    await assert.rejects(f.portfolio.addProject({ repo: 'ACME/API' }), /already listed/);
    await assert.rejects(f.portfolio.addProject({ repo: 'not a repo' }), /owner\/name/);
    await assert.rejects(f.portfolio.rescan(remote.id), /no local folder/);

    const edited = f.portfolio.updateProject(remote.id, { name: 'Public API', vercel: { projectId: 'prj_api', teamId: null, name: 'api' } });
    assert.deepEqual([edited.name, edited.vercel?.projectId], ['Public API', 'prj_api']);
    assert.throws(() => f.portfolio.updateProject(remote.id, { repo: 'acme/site-copilot' }), /already linked/);
    assert.equal(f.portfolio.updateProject(remote.id, { repo: null }).repo, null);

    const renewal = f.portfolio.saveRenewal({ name: 'API host', amount: 5, currency: 'USD', nextDue: '2030-01-01', interval: 'monthly', projectId: remote.id, notes: '' });
    assert.deepEqual(f.portfolio.removeProject(remote.id), { removed: true, hidden: false });
    assert.equal(f.portfolio.renewals().renewals.find((r) => r.id === renewal.id)?.projectId, null, 'renewals of a removed project become shared');
    assert.throws(() => f.portfolio.updateProject(remote.id, { name: 'gone' }), /no longer in your list/);
    assert.deepEqual((await f.portfolio.projects()).map((p) => p.id), [added.id]);
  } finally {
    f.coord.db.close();
  }
});

test('folders outside the allowed roots cannot be added; configured extra roots can', async () => {
  const elsewhere = join(tempDir('ym-elsewhere-'), 'proj');
  gitRepo(elsewhere);
  const blocked = fixture();
  try {
    await assert.rejects(blocked.portfolio.addProject({ path: elsewhere }), /Choose a folder inside one of your project folders/);
  } finally {
    blocked.coord.db.close();
  }
  const extra = fixture({ roots: [join(elsewhere, '..')] });
  try {
    assert.equal((await extra.portfolio.addProject({ path: elsewhere })).path, elsewhere);
  } finally {
    extra.coord.db.close();
  }
});

test('discovery lists project-like child folders of allowed roots that are not listed yet', async () => {
  const f = fixture();
  try {
    gitRepo(join(f.dev, 'older'));
    mkdirSync(join(f.dev, 'newer'));
    writeFileSync(join(f.dev, 'newer', 'pyproject.toml'), '');
    mkdirSync(join(f.dev, 'plain-folder'));
    mkdirSync(join(f.dev, '.hidden'));
    writeFileSync(join(f.dev, '.hidden', 'package.json'), '{}');
    const found = await f.portfolio.discover();
    assert.deepEqual(found.folders.map((d) => d.name).sort(), ['newer', 'older']);
    assert.equal(found.repos.state, 'off');
    await f.portfolio.addProject({ path: join(f.dev, 'older') });
    assert.deepEqual((await f.portfolio.discover()).folders.map((d) => d.name), ['newer']);
  } finally {
    f.coord.db.close();
  }
});

test('stack detection reports evidence, hides the framework a bigger one is built on, and skips dependencies and links', () => {
  const stack = detectStack([
    { source: 'apps/web/package.json', dependencies: { next: '1', react: '1', pg: '1' } },
    { source: 'apps/mobile/package.json', dependencies: { expo: '1', 'react-native': '1' } },
  ]);
  assert.deepEqual(stack.map((n) => n.name), ['Next.js', 'Expo', 'PostgreSQL']);
  assert.deepEqual(stack[0]!.evidence, ['apps/web/package.json']);

  const root = tempDir('ym-stack-');
  for (const dir of ['apps/web', 'examples/demo', 'node_modules/x', 'a/b/c/d', '.github/workflows', 'api']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { stripe: '1' } }));
  writeFileSync(join(root, 'apps/web/package.json'), JSON.stringify({ dependencies: { react: '1', '@sentry/react': '1' } }));
  writeFileSync(join(root, 'examples/demo/package.json'), JSON.stringify({ dependencies: { express: '1' } }));
  writeFileSync(join(root, 'node_modules/x/package.json'), JSON.stringify({ dependencies: { hono: '1' } }));
  writeFileSync(join(root, 'a/b/c/d/package.json'), JSON.stringify({ dependencies: { fastify: '1' } }));
  writeFileSync(join(root, 'api/requirements.txt'), 'flask\n');
  writeFileSync(join(root, 'wrangler.toml'), '');
  mkdirSync(join(root, 'broken'));
  writeFileSync(join(root, 'broken/package.json'), '{not json');
  symlinkSync(join(root, 'apps'), join(root, 'linked'));
  const scan = scanStack(root, 'acme/app', 1);
  assert.deepEqual(scan.services.map((s) => [s.name, s.evidence]), [
    ['React', ['apps/web/package.json']], ['Sentry', ['apps/web/package.json']], ['Stripe', ['package.json']],
    ['Python', ['api/requirements.txt']], ['Cloudflare', ['wrangler.toml']], ['GitHub', ['Git remote: acme/app']], ['GitHub Actions', ['.github/workflows']],
  ]);
  assert.deepEqual(scan.unreadable, ['broken/package.json']);
  assert.equal(scan.truncated, false);
  assert.ok(!findManifests(root).files.some((f) => f.includes('linked') || f.includes('node_modules') || f.includes('examples')));
});
