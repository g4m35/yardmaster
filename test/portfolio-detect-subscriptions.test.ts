import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apexDomain, detectSubscriptions, extractProjectDomains, lookupVendorBillingUrl, readEnvKeyNames } from '../src/portfolio/detect-subscriptions.ts';
import type { PortfolioProject, Renewal } from '../src/portfolio-types.ts';

function makeProject(overrides: Partial<PortfolioProject> & { id: string; name: string }): PortfolioProject {
  return {
    path: null,
    pathLabel: null,
    repo: null,
    vercel: null,
    yardProjectId: null,
    addedAt: Date.now(),
    stack: null,
    ...overrides,
  };
}

test('readEnvKeyNames reads only key names and never returns secret values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ym-sub-env-'));
  try {
    const envFile = join(dir, '.env.local');
    writeFileSync(envFile, [
      '# comment line',
      'STRIPE_SECRET_KEY=sk_live_SUPER_SECRET_12345',
      'export RESEND_API_KEY="re_top_secret_value"',
      'lowercase_ignored=foo',
      'BROWSERBASE_API_KEY=bb_secret_999',
    ].join('\n'));
    const keys = readEnvKeyNames(envFile);
    assert.deepEqual(keys.sort(), ['BROWSERBASE_API_KEY', 'RESEND_API_KEY', 'STRIPE_SECRET_KEY']);
    assert.equal(keys.some((k) => k.includes('SECRET_12345') || k.includes('top_secret')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apexDomain normalizes subdomains and ignores third-party / hosting domains', () => {
  assert.equal(apexDomain('app.acme.ai'), 'acme.ai');
  assert.equal(apexDomain('www.demo.app'), 'demo.app');
  assert.equal(apexDomain('preview.vercel.app'), null);
  assert.equal(apexDomain('localhost'), null);
  assert.equal(apexDomain('api.stripe.com'), null);
});

test('billing links require an unambiguous whole vendor name or alias', () => {
  for (const name of ['AI', 'Lawson', 'Neonatal care', 'Kitchen sink', 'Easy', 'GitHub + Stripe', 'Fly.io and Stripe', '⚡', 'éAWS']) {
    assert.equal(lookupVendorBillingUrl(name), '', name);
  }
  assert.equal(lookupVendorBillingUrl('  GITHUB — Actions '), 'https://github.com/settings/billing');
  assert.equal(lookupVendorBillingUrl('Claude Max'), 'https://claude.ai/settings/billing');
  assert.equal(lookupVendorBillingUrl('Fly.io'), 'https://fly.io/dashboard');
  for (const name of ['Fly.io (config file: fly.toml)', 'fly.toml — Fly.io', 'Fly.io (fly.toml)']) {
    assert.equal(lookupVendorBillingUrl(name), 'https://fly.io/dashboard', name);
  }
  assert.equal(lookupVendorBillingUrl('Domain: fly.io'), 'https://lookup.icann.org/en/lookup?name=fly.io');
  assert.equal(lookupVendorBillingUrl('Vercel (vercel.json)'), 'https://vercel.com/account/billing');
  assert.equal(lookupVendorBillingUrl('Railway (railway.toml)'), 'https://railway.com/account/billing');
  assert.equal(lookupVendorBillingUrl('fly.toml'), '');
  assert.equal(lookupVendorBillingUrl('.vercel/project.json'), '');
  assert.equal(lookupVendorBillingUrl('.circleci/config.yml'), '');
  for (const marker of ['.vercel/project.json', './.circleci/config.yml', 'package.json', 'apps/mobile/eas.json', 'apps/billing/prod.toml']) {
    assert.equal(lookupVendorBillingUrl(`Stripe (config file: ${marker})`), 'https://dashboard.stripe.com/settings/billing');
  }
  assert.equal(lookupVendorBillingUrl('Domain: vercel..dev'), '');
  assert.equal(lookupVendorBillingUrl('Vercel AI Gateway credits'), 'https://vercel.com/account/billing');
  assert.equal(lookupVendorBillingUrl('Vercel AI Gateway (Vercel AI Gateway)'), 'https://vercel.com/account/billing');
  assert.equal(lookupVendorBillingUrl('Domain: super-acme.ai'), 'https://lookup.icann.org/en/lookup?name=super-acme.ai');
  assert.equal(lookupVendorBillingUrl('Domain: vercel-labs.dev (annual)'), 'https://lookup.icann.org/en/lookup?name=vercel-labs.dev');
  assert.equal(lookupVendorBillingUrl('Domain: acme.ai (annual).'), 'https://lookup.icann.org/en/lookup?name=acme.ai');
  assert.equal(lookupVendorBillingUrl('Clerk.com'), 'https://dashboard.clerk.com/');
  assert.equal(lookupVendorBillingUrl('WWW.CLERK.COM'), 'https://dashboard.clerk.com/');
  assert.equal(lookupVendorBillingUrl('WWW.CLERK.COM Pro'), 'https://dashboard.clerk.com/');
  assert.equal(lookupVendorBillingUrl('www.clerk.com.example'), '');
  assert.equal(lookupVendorBillingUrl('Domain: www.clerk.com'), 'https://lookup.icann.org/en/lookup?name=www.clerk.com');
  assert.equal(lookupVendorBillingUrl('Domain: clerk.com'), 'https://lookup.icann.org/en/lookup?name=clerk.com');
  assert.equal(lookupVendorBillingUrl('Vercel + Figma'), '');
  assert.equal(lookupVendorBillingUrl('FIGMA and Vercel'), '');
  assert.equal(lookupVendorBillingUrl('Fly fishing equipment'), '');
  assert.equal(lookupVendorBillingUrl('Mystery service + GitHub'), '');
  assert.equal(lookupVendorBillingUrl('Vercel and another company'), '');
  for (const separator of [' / ', '/', ' + ', ', ', ' | ', '; ', ' & ', ' and ']) {
    assert.equal(lookupVendorBillingUrl('Vercel' + separator + 'QuickBooks'), '');
    assert.equal(lookupVendorBillingUrl('QuickBooks' + separator + 'Vercel'), '');
  }
  assert.equal(lookupVendorBillingUrl('OpenAI / ChatGPT'), 'https://platform.openai.com/settings/organization/billing');
  for (const name of ['Domain: acme.ai, beta.ai', 'Domain: acme.ai (beta.ai)', 'acme.ai and beta.ai',
    'fly.io, acme.ai', 'acme.ai, fly.io', 'Fly.io + beta.ai', 'Domain: fly.io (acme.ai)',
    'Fly.io (config file: fly.toml) + acme.ai', 'Vercel + AI Gateway', 'AI Gateway + Vercel',
    'vercel-labs.dev with Fly.io', 'AWS / acme.ai', 'acme.ai / AWS', 'Domain: acme.ai, Fly.io',
    'Fly.io (fly.toml) / Stripe', 'Domain: -acme.ai', 'fly.io | piano.museum', 'Fly.io + Domain: fly.io',
    'Fly.io (file: custom.toml, acme.ai)', 'Fly.io (acme.ai)']) {
    assert.equal(lookupVendorBillingUrl(name), '', name);
  }
});

test('distinct renewals do not hide matching services or similarly named domains', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ym-renewal-names-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ homepage: 'https://acme.ai' }));
    writeFileSync(join(dir, '.env.example'), 'AWS_REGION=x\nAI_GATEWAY_API_KEY=x\nVERCEL_PROJECT_ID=x\n');
    const project = makeProject({ id: 'pp-test', name: 'App', path: dir });
    const scan = async (...names: string[]) => {
      const tracked = names.map((name, i): Renewal => ({
        id: String(i), name, amount: 10, currency: 'USD', interval: 'monthly', nextDue: '2027-01-01',
        lastDue: null, projectId: null, notes: '', updatedAt: 0, dueInDays: 10,
      }));
      const result = await detectSubscriptions([project], tracked, { projectId: project.id, rdapLookup: false });
      return result.suggestions.map(s => s.id).sort();
    };
    const all = ['aws', 'domain:acme.ai', 'vercel', 'vercel-ai-gateway'];
    assert.deepEqual(await scan('AI', 'Lawson', '⚡', 'Domain: super-acme.ai', 'Domain: vercel-labs.dev'), all);
    assert.deepEqual(await scan('Vercel'), ['aws', 'domain:acme.ai', 'vercel-ai-gateway']);
    assert.deepEqual(await scan('Vercel AI Gateway credits'), ['aws', 'domain:acme.ai', 'vercel']);
    assert.deepEqual(await scan('Vercel AI Gateway.'), ['aws', 'domain:acme.ai', 'vercel']);
    assert.deepEqual(await scan('Vercel AI Gateway (Vercel AI Gateway)'), ['aws', 'domain:acme.ai', 'vercel']);
    assert.deepEqual(await scan('Domain: vercel-labs.dev (annual)'), all);
    assert.deepEqual(await scan('Domain: acme.ai (annual)'), ['aws', 'vercel', 'vercel-ai-gateway']);
    assert.deepEqual(await scan('Domain: acme.ai (annual).'), ['aws', 'vercel', 'vercel-ai-gateway']);
    assert.deepEqual(await scan('Vercel + Figma'), all);
    assert.deepEqual(await scan('Domain: acme.ai, beta.ai'), all);
    assert.deepEqual(await scan('Domain: beta.ai, acme.ai'), all);
    assert.deepEqual(await scan('Domain: ACME.AI', 'AWS usage', 'Vercel Pro', 'AI Gateway'), []);
    assert.deepEqual(await scan('acme.ai'), ['aws', 'vercel', 'vercel-ai-gateway']);
    writeFileSync(join(dir, 'fly.toml'), '');
    const withFly = [...all, 'fly'].sort();
    assert.deepEqual(await scan('fly.io, acme.ai'), withFly);
    assert.deepEqual(await scan('acme.ai, fly.io'), withFly);
    assert.deepEqual(await scan('Fly.io Pro'), all);
    assert.deepEqual(await scan('Fly.io (config file: fly.toml)'), all);
    assert.deepEqual(await scan('fly.toml', 'vercel.json', 'Domain: fly.io', 'Vercel + AI Gateway'), withFly);
    assert.deepEqual(await scan('Fly.io (fly.toml) + acme.ai'), withFly);
    assert.deepEqual(await scan('Vercel (config file: vercel.json)'), withFly.filter(id => id !== 'vercel'));
    writeFileSync(join(dir, '.env.example'), 'AWS_REGION=x\nAI_GATEWAY_API_KEY=x\nVERCEL_PROJECT_ID=x\nCLERK_SECRET_KEY=x\n');
    assert.deepEqual(await scan('Clerk.com'), withFly);
    assert.deepEqual(await scan('WWW.CLERK.COM', 'Vercel / QuickBooks'), withFly);
    assert.deepEqual(await scan('Domain: clerk.com'), [...withFly, 'clerk'].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detectSubscriptions detects monorepo deps, config hosts, MCP/shell keys, domains with RDAP expiry, and respects dismissed/tracked items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ym-sub-detect-'));
  const home = join(dir, 'home');
  const appA = join(dir, 'app-a');
  const appB = join(dir, 'app-b');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(appA, 'packages', 'web'), { recursive: true });
  mkdirSync(appB, { recursive: true });

  try {
    writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.browserbase]\ncommand = "npx"\n');
    writeFileSync(join(appA, 'package.json'), JSON.stringify({ homepage: 'https://acme.ai', dependencies: { '@neondatabase/serverless': '^1.0.0' } }));
    writeFileSync(join(appA, 'packages', 'web', 'package.json'), JSON.stringify({ dependencies: { 'posthog-js': '^1.0.0' } }));
    writeFileSync(join(appA, 'next.config.ts'), 'const csp = "wss://ws-us3.pusher.com";\n');
    writeFileSync(join(appA, '.env.example'), 'STRIPE_SECRET_KEY=placeholder\nSENTRY_DSN=https://example\nACME_ESIGN_DOCUMENSO_API_SECRET=x\nAI_GATEWAY_API_KEY=y\n');
    writeFileSync(join(appB, '.env.example'), 'SENTRY_DSN=https://example\n');

    assert.deepEqual(extractProjectDomains(appA), ['acme.ai']);

    const projects: PortfolioProject[] = [
      makeProject({
        id: 'pp-000000000001',
        name: 'App A',
        path: appA,
        repo: 'owner/app-a',
        stack: { services: [{ name: 'Vercel', role: 'Hosting', kind: 'deploy', evidence: ['vercel.json'] }], files: [], unreadable: [], truncated: false, scannedAt: Date.now() },
      }),
      makeProject({
        id: 'pp-000000000002',
        name: 'App B',
        path: appB,
        repo: 'owner/app-b',
      }),
    ];

    const existing: Renewal[] = [{
      id: 'rn-000000000001',
      name: 'Vercel Pro',
      amount: 20,
      currency: 'USD',
      nextDue: '2027-01-01',
      lastDue: null,
      interval: 'monthly',
      projectId: null,
      notes: '',
      updatedAt: Date.now(),
      dueInDays: 10,
    }];

    const { suggestions, skippedCount, dismissedCount } = await detectSubscriptions(projects, existing, {
      home,
      now: Date.UTC(2026, 11, 9),
      dismissed: new Set(['stripe']),
      rdapLookup: async (domain) => ({ expiresOn: domain === 'acme.ai' ? '2027-08-15' : null, registrar: 'Cloudflare Registrar' }),
    });

    assert.equal(skippedCount, 1); // Vercel Pro
    assert.equal(dismissedCount, 1); // Stripe dismissed
    assert.equal(suggestions.some((s) => s.id === 'vercel'), false);
    assert.equal(suggestions.some((s) => s.id === 'stripe'), false);

    // Custom domain detected with real RDAP expiry date & registrar
    const domain = suggestions.find((s) => s.id === 'domain:acme.ai');
    assert.ok(domain);
    assert.equal(domain.nextDue, '2027-08-15');
    assert.equal(domain.dateSource, 'rdap');
    assert.equal(domain.projectId, 'pp-000000000001');
    assert.match(domain.evidence, /Cloudflare Registrar/);

    // Expanded detections: Documenso, Pusher (next.config.ts), PostHog (monorepo), Browserbase (MCP config), AI Gateway
    assert.ok(suggestions.find((s) => s.id === 'documenso'));
    assert.ok(suggestions.find((s) => s.id === 'pusher'));
    assert.ok(suggestions.find((s) => s.id === 'posthog'));
    assert.ok(suggestions.find((s) => s.id === 'browserbase'));
    assert.ok(suggestions.find((s) => s.id === 'vercel-ai-gateway'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
