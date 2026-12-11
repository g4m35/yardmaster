import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DetectedSubscription, PortfolioProject, Renewal, RenewalInterval } from '../portfolio-types.ts';
import { readWatchedFile } from './stack.ts';

const MAX_ENV_BYTES = 128 * 1024;
const MAX_CONFIG_BYTES = 256 * 1024;
const ENV_FILES = ['env.example', '.env.example', '.env.local', '.env.development.local'] as const;
const ENV_KEY = /^(?:export\s+)?([A-Z][A-Z0-9_]{2,64})\s*=/;
const RDAP_TIMEOUT_MS = 7_000;
const RDAP_CACHE_MS = 6 * 60 * 60_000;

interface VendorRule {
  id: string;
  name: string;
  category: string;
  suggestedAmount: number;
  interval: RenewalInterval;
  pricingNote: string;
  billingUrl: string;
  aliases?: readonly string[];
  stackNames?: readonly string[];
  packages?: readonly string[];
  envPrefixes?: readonly string[];
  /** Substring match inside env key names (e.g. DOCUMENSO in APP_ESIGN_DOCUMENSO_...). */
  envContains?: readonly string[];
  /** Substring match inside next.config.* / vercel.json (e.g. pusher.com). */
  configHosts?: readonly string[];
  files?: readonly string[];
  homeDirs?: readonly string[];
  /** Matches MCP server keys or global ~/.zshenv key names. */
  globalKeywords?: readonly string[];
}

const VENDORS: readonly VendorRule[] = [
  {
    id: 'vercel', name: 'Vercel', category: 'Hosting', suggestedAmount: 20, interval: 'monthly',
    pricingNote: 'Pro $20/mo (or Hobby free)', billingUrl: 'https://vercel.com/account/billing',
    stackNames: ['Vercel'], envPrefixes: ['VERCEL_'], files: ['vercel.json', '.vercel/project.json'], homeDirs: ['.vercel'],
  },
  {
    id: 'vercel-ai-gateway', name: 'Vercel AI Gateway', category: 'AI Infrastructure', suggestedAmount: 0, interval: 'monthly',
    pricingNote: 'Usage-based AI routing credits', billingUrl: 'https://vercel.com/account/billing',
    aliases: ['ai gateway'], envPrefixes: ['AI_GATEWAY_'],
  },
  {
    id: 'cloudflare', name: 'Cloudflare', category: 'Hosting & DNS', suggestedAmount: 5, interval: 'monthly',
    pricingNote: 'Workers Paid $5/mo + domains', billingUrl: 'https://dash.cloudflare.com/?to=/:account/billing',
    stackNames: ['Cloudflare'], envPrefixes: ['CLOUDFLARE_', 'CF_'], files: ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'],
    homeDirs: ['.wrangler'],
  },
  {
    id: 'hetzner', name: 'Hetzner Cloud', category: 'Infrastructure', suggestedAmount: 10, interval: 'monthly',
    pricingNote: 'VPS / dedicated CI server', billingUrl: 'https://console.hetzner.cloud/',
    aliases: ['hetzner'], envPrefixes: ['HETZNER_', 'HCLOUD_'], homeDirs: ['.config/hcloud'],
  },
  {
    id: 'fly', name: 'Fly.io', category: 'Hosting', suggestedAmount: 5, interval: 'monthly',
    pricingNote: 'Usage-based containers', billingUrl: 'https://fly.io/dashboard',
    aliases: ['fly.io', 'flyio'], envPrefixes: ['FLY_'], files: ['fly.toml'],
  },
  {
    id: 'railway', name: 'Railway', category: 'Hosting', suggestedAmount: 5, interval: 'monthly',
    pricingNote: 'Hobby $5/mo + usage', billingUrl: 'https://railway.com/account/billing',
    envPrefixes: ['RAILWAY_'], files: ['railway.json', 'railway.toml'],
  },
  {
    id: 'netlify', name: 'Netlify', category: 'Hosting', suggestedAmount: 19, interval: 'monthly',
    pricingNote: 'Pro $19/mo (or Starter free)', billingUrl: 'https://app.netlify.com/teams/billing',
    envPrefixes: ['NETLIFY_'], files: ['netlify.toml'],
  },
  {
    id: 'aws', name: 'AWS', category: 'Infrastructure', suggestedAmount: 0, interval: 'monthly',
    pricingNote: 'Usage-based cloud services', billingUrl: 'https://console.aws.amazon.com/billing/',
    aliases: ['amazon web services'], packages: ['@aws-sdk/client-s3', 'aws-sdk'], envPrefixes: ['AWS_ACCESS_KEY_ID', 'AWS_REGION', 'AWS_S3_'],
  },
  {
    id: 'neon', name: 'Neon', category: 'Database', suggestedAmount: 19, interval: 'monthly',
    pricingNote: 'Launch $19/mo (or Free tier)', billingUrl: 'https://console.neon.tech/app/billing',
    packages: ['@neondatabase/serverless'], envPrefixes: ['NEON_'],
  },
  {
    id: 'supabase', name: 'Supabase', category: 'Database & Auth', suggestedAmount: 25, interval: 'monthly',
    pricingNote: 'Pro $25/mo (or Free tier)', billingUrl: 'https://supabase.com/dashboard/org/_/billing',
    stackNames: ['Supabase'], packages: ['@supabase/supabase-js'], envPrefixes: ['SUPABASE_', 'NEXT_PUBLIC_SUPABASE_'],
  },
  {
    id: 'upstash', name: 'Upstash', category: 'Cache & Queue', suggestedAmount: 0, interval: 'monthly',
    pricingNote: 'Pay-as-you-go Redis / QStash', billingUrl: 'https://console.upstash.com/billing',
    packages: ['@upstash/redis', '@upstash/ratelimit', '@upstash/qstash'], envPrefixes: ['UPSTASH_'],
  },
  {
    id: 'firebase', name: 'Firebase', category: 'Backend', suggestedAmount: 0, interval: 'monthly',
    pricingNote: 'Blaze usage-based (or Spark free)', billingUrl: 'https://console.firebase.google.com/',
    stackNames: ['Firebase'], packages: ['firebase', 'firebase-admin'], envPrefixes: ['FIREBASE_', 'NEXT_PUBLIC_FIREBASE_'],
  },
  {
    id: 'anthropic', name: 'Anthropic / Claude', category: 'AI', suggestedAmount: 20, interval: 'monthly',
    pricingNote: 'Claude Pro $20/mo, Max $100–200/mo, or API usage', billingUrl: 'https://claude.ai/settings/billing',
    aliases: ['claude', 'anthropic'], packages: ['@anthropic-ai/sdk'], envPrefixes: ['ANTHROPIC_'], homeDirs: ['.claude'],
  },
  {
    id: 'openai', name: 'OpenAI / ChatGPT', category: 'AI', suggestedAmount: 20, interval: 'monthly',
    pricingNote: 'Plus $20/mo, Pro $200/mo, or API usage', billingUrl: 'https://platform.openai.com/settings/organization/billing',
    aliases: ['chatgpt', 'openai', 'codex'], stackNames: ['OpenAI'], packages: ['openai'], envPrefixes: ['OPENAI_'], homeDirs: ['.codex'],
  },
  {
    id: 'gemini', name: 'Google Gemini API', category: 'AI', suggestedAmount: 0, interval: 'monthly',
    pricingNote: 'Usage-based API (or AI Pro)', billingUrl: 'https://aistudio.google.com/',
    aliases: ['gemini', 'google ai'], packages: ['@google/genai', '@google/generative-ai'], envPrefixes: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  },
  {
    id: 'browserbase', name: 'Browserbase', category: 'Browser Automation', suggestedAmount: 20, interval: 'monthly',
    pricingNote: 'Developer plan $20/mo (or Startup $99/mo)', billingUrl: 'https://www.browserbase.com/settings',
    stackNames: ['Browserbase'], packages: ['@browserbasehq/sdk', '@browserbasehq/stagehand'], envPrefixes: ['BROWSERBASE_'],
    globalKeywords: ['browserbase', 'BROWSERBASE_API_KEY'],
  },
  {
    id: 'elevenlabs', name: 'ElevenLabs', category: 'AI Audio', suggestedAmount: 5, interval: 'monthly',
    pricingNote: 'Starter $5/mo or Creator $22/mo', billingUrl: 'https://elevenlabs.io/app/subscription',
    packages: ['elevenlabs', '@elevenlabs/elevenlabs-js'], envPrefixes: ['ELEVENLABS_'], globalKeywords: ['ELEVENLABS_API_KEY'],
  },
  {
    id: 'cursor', name: 'Cursor', category: 'AI Editor', suggestedAmount: 20, interval: 'monthly',
    pricingNote: 'Pro $20/mo (dismiss if not paying)', billingUrl: 'https://www.cursor.com/settings',
    homeDirs: ['.cursor'],
  },
  {
    id: 'proton-pass', name: 'Proton Pass', category: 'Security', suggestedAmount: 5, interval: 'monthly',
    pricingNote: 'Plus ~$3–5/mo (or Proton Unlimited)', billingUrl: 'https://account.proton.me/',
    aliases: ['proton'], homeDirs: ['.config/proton-pass-cli'], globalKeywords: ['PROTON_PASS'],
  },
  {
    id: 'github', name: 'GitHub', category: 'Source & CI', suggestedAmount: 4, interval: 'monthly',
    pricingNote: 'Pro $4/mo + Actions minutes', billingUrl: 'https://github.com/settings/billing',
    stackNames: ['GitHub'],
  },
  {
    id: 'circleci', name: 'CircleCI', category: 'CI/CD', suggestedAmount: 15, interval: 'monthly',
    pricingNote: 'Performance $15/mo (or Free tier)', billingUrl: 'https://app.circleci.com/settings/plan',
    stackNames: ['CircleCI'], files: ['.circleci/config.yml'],
  },
  {
    id: 'expo', name: 'Expo / EAS', category: 'Mobile Builds', suggestedAmount: 19, interval: 'monthly',
    pricingNote: 'Starter $19/mo or Production $99/mo', billingUrl: 'https://expo.dev/accounts/billing',
    aliases: ['expo', 'eas'], stackNames: ['Expo'], envPrefixes: ['EXPO_', 'EAS_'], files: ['eas.json', 'apps/mobile/eas.json'],
  },
  {
    id: 'apple-dev', name: 'Apple Developer Program', category: 'Mobile Distribution', suggestedAmount: 99, interval: 'yearly',
    pricingNote: '$99/year for App Store & TestFlight', billingUrl: 'https://developer.apple.com/account',
    aliases: ['apple developer'], envPrefixes: ['APP_STORE_CONNECT_'], files: ['apps/mobile/ios', 'ios', 'eas.json', 'apps/mobile/eas.json'],
  },
  {
    id: 'sentry', name: 'Sentry', category: 'Error Tracking', suggestedAmount: 26, interval: 'monthly',
    pricingNote: 'Team $26/mo (or Developer free)', billingUrl: 'https://sentry.io/settings/billing/',
    stackNames: ['Sentry'], envPrefixes: ['SENTRY_', 'NEXT_PUBLIC_SENTRY_'], configHosts: ['sentry.io'],
  },
  {
    id: 'stripe', name: 'Stripe', category: 'Payments', suggestedAmount: 0, interval: 'monthly',
    pricingNote: 'Per-transaction fees (no base fee)', billingUrl: 'https://dashboard.stripe.com/settings/billing',
    stackNames: ['Stripe'], envPrefixes: ['STRIPE_', 'NEXT_PUBLIC_STRIPE_'], envContains: ['_STRIPE_'],
  },
  {
    id: 'documenso', name: 'Documenso', category: 'E-Signatures', suggestedAmount: 30, interval: 'monthly',
    pricingNote: 'Individuals $30/mo (or self-hosted)', billingUrl: 'https://app.documenso.com/settings/billing',
    envPrefixes: ['DOCUMENSO_'], envContains: ['_DOCUMENSO_'],
  },
  {
    id: 'resend', name: 'Resend', category: 'Email', suggestedAmount: 20, interval: 'monthly',
    pricingNote: 'Pro $20/mo (or Free up to 3k/mo)', billingUrl: 'https://resend.com/settings/billing',
    stackNames: ['Resend'], packages: ['resend'], envPrefixes: ['RESEND_'],
  },
  {
    id: 'posthog', name: 'PostHog', category: 'Analytics', suggestedAmount: 0, interval: 'monthly',
    pricingNote: 'Free tier + usage-based', billingUrl: 'https://app.posthog.com/organization/billing',
    packages: ['posthog-js', 'posthog-node'], envPrefixes: ['POSTHOG_', 'NEXT_PUBLIC_POSTHOG_'],
  },
  {
    id: 'clerk', name: 'Clerk', category: 'Authentication', suggestedAmount: 25, interval: 'monthly',
    pricingNote: 'Pro $25/mo (or Free up to 10k MAU)', billingUrl: 'https://dashboard.clerk.com/',
    stackNames: ['Clerk'], envPrefixes: ['CLERK_', 'NEXT_PUBLIC_CLERK_'],
  },
  {
    id: 'mapbox', name: 'Mapbox', category: 'Maps', suggestedAmount: 0, interval: 'monthly',
    pricingNote: 'Free tier + usage-based loads', billingUrl: 'https://account.mapbox.com/billing/',
    packages: ['mapbox-gl', 'react-map-gl'], envPrefixes: ['MAPBOX_', 'NEXT_PUBLIC_MAPBOX_'], configHosts: ['mapbox.com'],
  },
  {
    id: 'pusher', name: 'Pusher', category: 'Realtime', suggestedAmount: 49, interval: 'monthly',
    pricingNote: 'Startup $49/mo (or Sandbox free)', billingUrl: 'https://dashboard.pusher.com/accounts/billing',
    packages: ['pusher', 'pusher-js'], envPrefixes: ['PUSHER_', 'NEXT_PUBLIC_PUSHER_'], configHosts: ['pusher.com'],
  },
  {
    id: 'twilio', name: 'Twilio', category: 'SMS & Voice', suggestedAmount: 0, interval: 'monthly',
    pricingNote: 'Pay-as-you-go SMS / voice', billingUrl: 'https://console.twilio.com/us1/billing',
    packages: ['twilio'], envPrefixes: ['TWILIO_'],
  },
  {
    id: 'arcade', name: 'Arcade', category: 'Product Demos', suggestedAmount: 32, interval: 'monthly',
    pricingNote: 'Pro $32/mo (dismiss if not active)', billingUrl: 'https://app.arcade.software/settings/billing',
    globalKeywords: ['arcade.software', 'arcade-demo'],
  },
];

/** Extracts ONLY variable names (never values!) from a local env or shell file. */
export function readEnvKeyNames(filePath: string): string[] {
  const res = readWatchedFile(filePath, MAX_ENV_BYTES);
  if (res.state !== 'ok') return [];
  const keys = new Set<string>();
  for (const rawLine of res.text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = ENV_KEY.exec(line);
    if (match?.[1]) keys.add(match[1]);
  }
  return [...keys];
}

/** Reads package.json dependency keys from root + monorepo apps/* and packages/* (1 level deep). */
function readPackageDeps(projectRoot: string): Set<string> {
  const deps = new Set<string>();
  const targets = [join(projectRoot, 'package.json')];
  for (const sub of ['apps', 'packages']) {
    const dir = join(projectRoot, sub);
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) targets.push(join(dir, entry.name, 'package.json'));
      }
    } catch { /* ignore unreadable subdirs */ }
  }
  for (const file of targets) {
    const res = readWatchedFile(file, 512 * 1024);
    if (res.state !== 'ok') continue;
    try {
      const pkg = JSON.parse(res.text) as Record<string, unknown>;
      for (const field of ['dependencies', 'devDependencies']) {
        const block = pkg[field];
        if (block && typeof block === 'object') {
          for (const key of Object.keys(block as Record<string, unknown>)) deps.add(key);
        }
      }
    } catch { /* ignore malformed package.json */ }
  }
  return deps;
}

/** Reads non-secret config files (next.config.*, vercel.json) for third-party service hosts. */
function readConfigText(projectRoot: string): string {
  const parts: string[] = [];
  for (const file of ['next.config.ts', 'next.config.mjs', 'next.config.js', 'vercel.json', 'app.json', 'apps/mobile/app.json']) {
    const res = readWatchedFile(join(projectRoot, file), MAX_CONFIG_BYTES);
    if (res.state === 'ok') parts.push(res.text);
  }
  return parts.join('\n');
}

/** Scans global shell env key names (NEVER values!) and MCP config server names on this machine. */
function readGlobalSignals(home: string): Set<string> {
  const signals = new Set<string>();
  for (const shellFile of ['.zshenv', '.zshrc', '.bash_profile']) {
    for (const key of readEnvKeyNames(join(home, shellFile))) signals.add(key);
  }
  // MCP config files: only extract server names / endpoint hosts, never secrets.
  for (const rel of ['.codex/config.toml', '.claude.json', '.gemini/settings.json']) {
    const res = readWatchedFile(join(home, rel), MAX_CONFIG_BYTES);
    if (res.state !== 'ok') continue;
    const lower = res.text.toLowerCase();
    for (const kw of ['browserbase', 'arcade.software', 'supabase', 'linear', 'sentry', 'cloudflare', 'stripe', 'neon', 'posthog']) {
      if (lower.includes(kw)) signals.add(kw);
    }
  }
  return signals;
}

// ---------------- custom domain detection + RDAP expiry ----------------

const IGNORED_DOMAIN_SUFFIXES = new Set([
  'localhost', 'local', 'test', 'example', 'invalid', 'internal', 'lan',
  'example.com', 'example.org', 'example.net', 'vercel.app', 'vercel.com', 'vercel.sh', 'vercel.live', 'vercel-scripts.com', 'vercel-storage.com', 'vercel-insights.com',
  'github.com', 'github.io', 'githubusercontent.com', 'pages.dev', 'workers.dev', 'netlify.app', 'fly.dev', 'railway.app', 'onrender.com', 'base.org', 'json-schema.org',
  'stripe.com', 'sentry.io', 'mapbox.com', 'pusher.com', 'googleapis.com', 'google.com', 'youtube.com', 'youtube-nocookie.com', 'vimeo.com',
  'matterport.com', 'cloudflare.com', 'anthropic.com', 'claude.ai', 'openai.com', 'chatgpt.com', 'apple.com', 'expo.dev', 'w3.org', 'schema.org',
  'npmjs.org', 'npmjs.com', 'nodejs.org', 'nextjs.org', 'react.dev', 'tailwindcss.com', 'drizzle.team', 'prisma.io', 'supabase.co', 'neon.tech',
  'resend.com', 'posthog.com', 'clerk.com', 'twilio.com', 'documenso.com', 'browserbase.com', 'hcaptcha.com', 'recaptcha.net', 'gstatic.com',
  'unsplash.com', 'gravatar.com', 'twimg.com', 'amazonaws.com', 'r2.dev', 'cloudfront.net',
]);

const DOMAIN_RE = /https?:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)/gi;
const CNAME_RE = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)+)$/i;
const VALID_TLD = /^[a-z]{2,12}$/;

/** Reduces subdomains like app.acme.ai or www.demo.app to the registrable apex domain. */
export function apexDomain(rawHost: string): string | null {
  const host = rawHost.toLowerCase().replace(/\.$/, '');
  const parts = host.split('.');
  if (parts.length < 2) return null;
  const tld = parts[parts.length - 1]!;
  if (!VALID_TLD.test(tld)) return null;
  // Common 2-part public suffixes
  const twoPart = new Set(['co.uk', 'com.au', 'co.nz', 'co.jp', 'com.br', 'com.mx', 'co.in']);
  const lastTwo = parts.slice(-2).join('.');
  const apex = parts.length >= 3 && twoPart.has(lastTwo) ? parts.slice(-3).join('.') : lastTwo;
  if (IGNORED_DOMAIN_SUFFIXES.has(apex) || IGNORED_DOMAIN_SUFFIXES.has(host) || IGNORED_DOMAIN_SUFFIXES.has(tld)) return null;
  return apex;
}

/** Extracts candidate custom domains owned by a project (from CNAME, package.json homepage, app.json, env.example URLs). */
export function extractProjectDomains(projectRoot: string): string[] {
  const found = new Set<string>();
  const addHost = (host: string) => {
    const apex = apexDomain(host);
    if (apex) found.add(apex);
  };

  for (const cnamePath of ['CNAME', 'public/CNAME', 'site/CNAME']) {
    const res = readWatchedFile(join(projectRoot, cnamePath), 4096);
    if (res.state === 'ok') {
      const line = res.text.trim().split(/\r?\n/)[0]?.trim() ?? '';
      if (CNAME_RE.test(line)) addHost(line);
    }
  }

  const pkg = readWatchedFile(join(projectRoot, 'package.json'), 256 * 1024);
  if (pkg.state === 'ok') {
    try {
      const parsed = JSON.parse(pkg.text) as { homepage?: unknown };
      if (typeof parsed.homepage === 'string') {
        for (const m of parsed.homepage.matchAll(DOMAIN_RE)) if (m[1]) addHost(m[1]);
      }
    } catch { /* ignore */ }
  }

  // Only inspect explicit site-URL env keys in env.example / .env.example (never .env.local secrets!).
  for (const envFile of ['env.example', '.env.example']) {
    const res = readWatchedFile(join(projectRoot, envFile), MAX_ENV_BYTES);
    if (res.state !== 'ok') continue;
    for (const line of res.text.split(/\r?\n/)) {
      if (!/(?:APP_URL|SITE_URL|PUBLIC_URL|CANONICAL|ORIGIN|DOMAIN|BETTER_AUTH_URL|EMAIL_FROM)/i.test(line)) continue;
      for (const m of line.matchAll(DOMAIN_RE)) if (m[1]) addHost(m[1]);
      const emailDomain = /@([a-z0-9.-]+\.[a-z]{2,12})/i.exec(line);
      if (emailDomain?.[1]) addHost(emailDomain[1]);
    }
  }

  for (const appJson of ['app.json', 'apps/mobile/app.json']) {
    const res = readWatchedFile(join(projectRoot, appJson), 128 * 1024);
    if (res.state === 'ok') {
      for (const m of res.text.matchAll(DOMAIN_RE)) if (m[1]) addHost(m[1]);
      for (const m of res.text.matchAll(/applinks:([a-z0-9.-]+\.[a-z]{2,12})/gi)) if (m[1]) addHost(m[1]);
    }
  }

  for (const cfgFile of ['next.config.ts', 'next.config.mjs', 'next.config.js', 'vercel.json', 'wrangler.toml', 'wrangler.json', 'wrangler.jsonc']) {
    const res = readWatchedFile(join(projectRoot, cfgFile), MAX_CONFIG_BYTES);
    if (res.state !== 'ok') continue;
    for (const m of res.text.matchAll(DOMAIN_RE)) if (m[1]) addHost(m[1]);
    for (const m of res.text.matchAll(/(?:host|pattern|zone_name)["']?\s*[:=]\s*["']([a-z0-9.-]+\.[a-z]{2,12})["']/gi)) {
      if (m[1]) addHost(m[1]);
    }
  }

  return [...found];
}

interface RdapInfo {
  expiresOn: string | null;
  registrar: string | null;
  fetchedAt: number;
}

const rdapCache = new Map<string, RdapInfo>();

export type RdapLookup = (domain: string) => Promise<{ expiresOn: string | null; registrar: string | null }>;

/** Queries public RDAP (rdap.org) for a domain's real expiration date and registrar. Never throws. */
export async function defaultRdapLookup(domain: string): Promise<{ expiresOn: string | null; registrar: string | null }> {
  const cached = rdapCache.get(domain);
  if (cached && Date.now() - cached.fetchedAt < RDAP_CACHE_MS) {
    return { expiresOn: cached.expiresOn, registrar: cached.registrar };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RDAP_TIMEOUT_MS);
  try {
    const res = await fetch(`https://rdap.org/domain/${encodeURIComponent(domain)}`, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { accept: 'application/rdap+json, application/json', 'user-agent': 'yardmaster/0.12' },
    });
    if (!res.ok) {
      rdapCache.set(domain, { expiresOn: null, registrar: null, fetchedAt: Date.now() });
      return { expiresOn: null, registrar: null };
    }
    const body = await res.json() as {
      events?: { eventAction?: string; eventDate?: string }[];
      entities?: { roles?: string[]; vcardArray?: unknown[] }[];
    };
    const expEvent = (body.events ?? []).find((e) => e.eventAction === 'expiration' && typeof e.eventDate === 'string');
    const expiresOn = expEvent?.eventDate ? /^\d{4}-\d{2}-\d{2}/.exec(expEvent.eventDate)?.[0] ?? null : null;
    let registrar: string | null = null;
    const regEntity = (body.entities ?? []).find((e) => Array.isArray(e.roles) && e.roles.includes('registrar'));
    const vcard = regEntity?.vcardArray?.[1];
    if (Array.isArray(vcard)) {
      const fn = vcard.find((item) => Array.isArray(item) && item[0] === 'fn');
      if (Array.isArray(fn) && typeof fn[3] === 'string') registrar = fn[3].trim() || null;
    }
    rdapCache.set(domain, { expiresOn, registrar, fetchedAt: Date.now() });
    return { expiresOn, registrar };
  } catch {
    return { expiresOn: null, registrar: null };
  } finally {
    clearTimeout(timer);
  }
}

function estimatedDomainCost(domain: string): number {
  const tld = domain.split('.').pop() ?? '';
  if (tld === 'ai') return 70;
  if (tld === 'io') return 45;
  if (tld === 'app' || tld === 'dev') return 18;
  return 12;
}

// ---------------- core detector ----------------

// Pad phrases so a short vendor like AWS never matches inside a word such as Lawson.
const phrase = (value: string) =>
  ' ' + value.toLowerCase().replace(/\.(?![\p{L}\p{N}])/gu, ' ').replace(/[^\p{L}\p{M}\p{N}.]+/gu, ' ').trim() + ' ';
const vendorNames = VENDORS.flatMap(vendor =>
  [...new Set([vendor.name, vendor.id, ...(vendor.aliases ?? [])].map(phrase))].map(label => ({ vendor, label })),
).sort((a, b) => b.label.length - a.label.length);

function renewalMatch(name: string): Pick<VendorRule, 'id' | 'billingUrl'> | undefined {
  const raw = name.trim().toLowerCase();
  // Check the entire label before treating a domain-shaped name as a vendor.
  const hosts = raw.split(/[^a-z0-9.-]+/).map(part => part.replace(/\.$/, ''))
    .filter(part => CNAME_RE.test(part) && VALID_TLD.test(part.slice(part.lastIndexOf('.') + 1)));
  if (new Set(hosts).size > 1) return undefined;
  const domain = /^(domain:\s*)?([a-z0-9.-]+\.[a-z]{2,12})\.?(?=$|[\s(,])/.exec(raw);
  // A bare service such as Fly.io still needs the usual ambiguity check.
  if (domain?.[2] && (domain[1] || !VENDORS.some(v => v.name.toLowerCase() === domain[2]))) {
    const suffix = raw.slice(domain[0].length).trim();
    // A billing period can qualify one domain. Do not choose one domain out of a list.
    if (suffix && !/^\((monthly|quarterly|annual|annually|yearly|one[- ]time)\)$/.test(suffix)) return undefined;
    const host = domain[2];
    return { id: 'domain:' + host, billingUrl: domain[1] ? 'https://lookup.icann.org/en/lookup?name=' + host : '' };
  }
  if (raw.startsWith('domain:')) return undefined;

  // Consume the longest phrase first (Vercel AI Gateway before Vercel).
  // Never guess which service a combined bill belongs to.
  let remaining = phrase(raw);
  let match: VendorRule | undefined;
  for (const { vendor, label } of vendorNames) {
    if (!remaining.includes(label)) continue;
    if (match && match !== vendor) return undefined;
    match = vendor;
    // Repeated labels can share a boundary. Keep that space for the next match.
    while (remaining.includes(label)) remaining = remaining.replace(label, ' | ');
  }
  return match;
}

/** Resolves a service's dashboard/billing URL from its name when no explicit URL was saved. */
export function lookupVendorBillingUrl(name: string): string {
  return renewalMatch(name)?.billingUrl ?? '';
}

/** First day of next month in YYYY-MM-DD (a clean, editable default when exact billing date isn't public). */
export function defaultNextDue(now = Date.now()): string {
  const d = new Date(now);
  const year = d.getMonth() === 11 ? d.getFullYear() + 1 : d.getFullYear();
  const month = d.getMonth() === 11 ? 1 : d.getMonth() + 2;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
}

export interface DetectOptions {
  home?: string;
  now?: number;
  projectId?: string;
  dismissed?: ReadonlySet<string>;
  rdapLookup?: RdapLookup | false;
}

/**
 * Scans registered projects' stacks, monorepo package.json files, env key names (NEVER secret values!),
 * non-secret config hosts, local Mac tools/MCP configs, and custom domains (with live public RDAP expiry dates).
 */
export async function detectSubscriptions(
  projects: readonly PortfolioProject[],
  existingRenewals: readonly Renewal[],
  opts: DetectOptions = {},
): Promise<{ suggestions: DetectedSubscription[]; skippedCount: number; dismissedCount: number }> {
  const home = opts.home ?? homedir();
  const now = opts.now ?? Date.now();
  const nextDue = defaultNextDue(now);
  const dismissed = opts.dismissed ?? new Set<string>();
  const scopedProjects = opts.projectId ? projects.filter((p) => p.id === opts.projectId) : projects;

  const globalSignals = opts.projectId ? new Set<string>() : readGlobalSignals(home);

  const projectSignals = scopedProjects.map((p) => {
    const stackSet = new Set((p.stack?.services ?? []).map((s) => s.name));
    const hasDir = !!(p.path && existsSync(p.path));
    const deps = hasDir ? readPackageDeps(p.path!) : new Set<string>();
    const envKeys: string[] = [];
    if (hasDir) {
      for (const file of ENV_FILES) envKeys.push(...readEnvKeyNames(join(p.path!, file)));
    }
    const configText = hasDir ? readConfigText(p.path!).toLowerCase() : '';
    const domains = hasDir ? extractProjectDomains(p.path!) : [];
    return { project: p, stackSet, deps, envKeys, configText, domains };
  });

  const tracked = new Set(existingRenewals.map(r => renewalMatch(r.name)?.id));
  const suggestions: DetectedSubscription[] = [];
  let skippedCount = 0;
  let dismissedCount = 0;

  // 1. SaaS & infra vendors
  for (const rule of VENDORS) {
    const matchedProjects: PortfolioProject[] = [];
    const reasons = new Set<string>();

    for (const sig of projectSignals) {
      let hit = false;
      if (rule.stackNames?.some((name) => sig.stackSet.has(name))) { hit = true; reasons.add('stack'); }
      if (rule.packages?.some((pkg) => sig.deps.has(pkg))) { hit = true; reasons.add('package.json'); }
      if (rule.envPrefixes?.some((prefix) => sig.envKeys.some((key) => key.startsWith(prefix)))) { hit = true; reasons.add('env keys'); }
      if (rule.envContains?.some((part) => sig.envKeys.some((key) => key.includes(part)))) { hit = true; reasons.add('env keys'); }
      if (rule.configHosts?.some((host) => sig.configText.includes(host))) { hit = true; reasons.add('app config'); }
      if (sig.project.path && rule.files?.some((rel) => existsSync(join(sig.project.path!, rel)))) { hit = true; reasons.add('project config'); }
      if (rule.id === 'github' && sig.project.repo) { hit = true; reasons.add('GitHub repo'); }
      if (hit) matchedProjects.push(sig.project);
    }

    let localHit = false;
    if (!opts.projectId) {
      if (rule.homeDirs?.some((rel) => existsSync(join(home, rel)))) { localHit = true; reasons.add('installed on this Mac'); }
      if (rule.globalKeywords?.some((kw) => globalSignals.has(kw))) { localHit = true; reasons.add('MCP / shell config'); }
    }

    if (!matchedProjects.length && !localHit) continue;
    if (tracked.has(rule.id)) { skippedCount++; continue; }
    if (dismissed.has(rule.id)) { dismissedCount++; continue; }

    const projectId = matchedProjects.length === 1 && !localHit ? matchedProjects[0]!.id : null;
    const projectNames = matchedProjects.map((p) => p.name);
    const where = projectNames.length
      ? `Used in ${projectNames.slice(0, 4).join(', ')}${projectNames.length > 4 ? ` +${projectNames.length - 4} more` : ''}`
      : 'Detected on this Mac';

    suggestions.push({
      id: rule.id,
      name: rule.name,
      category: rule.category,
      suggestedAmount: rule.suggestedAmount,
      currency: 'USD',
      interval: rule.interval,
      nextDue,
      dateSource: 'estimated',
      projectId,
      projectNames,
      evidence: `${where} (${[...reasons].join(', ')})`,
      pricingNote: rule.pricingNote,
      billingUrl: rule.billingUrl,
    });
  }

  // 2. Custom domains + live public RDAP expiration lookup
  const domainMap = new Map<string, PortfolioProject[]>();
  for (const sig of projectSignals) {
    for (const domain of sig.domains) {
      const list = domainMap.get(domain);
      if (list) { if (!list.some((p) => p.id === sig.project.id)) list.push(sig.project); }
      else domainMap.set(domain, [sig.project]);
    }
  }

  const candidateDomains: [string, PortfolioProject[]][] = [];
  for (const [domain, owners] of domainMap) {
    const id = `domain:${domain}`;
    if (tracked.has(id)) { skippedCount++; continue; }
    if (dismissed.has(id)) { dismissedCount++; continue; }
    candidateDomains.push([domain, owners]);
  }

  const lookup = opts.rdapLookup === false ? null : (opts.rdapLookup ?? defaultRdapLookup);
  const domainResults = await Promise.all(
    candidateDomains.slice(0, 12).map(async ([domain, owners]) => {
      const rdap = lookup ? await lookup(domain) : { expiresOn: null, registrar: null };
      const projectId = owners.length === 1 ? owners[0]!.id : null;
      const projectNames = owners.map((p) => p.name);
      return {
        id: `domain:${domain}`,
        name: `Domain: ${domain}`,
        category: 'Domain',
        suggestedAmount: estimatedDomainCost(domain),
        currency: 'USD' as const,
        interval: 'yearly' as const,
        nextDue: rdap.expiresOn ?? nextDue,
        dateSource: rdap.expiresOn ? 'rdap' as const : 'estimated' as const,
        projectId,
        projectNames,
        evidence: `Found in ${projectNames.join(', ')}${rdap.registrar ? ` · Registrar: ${rdap.registrar}` : ''}`,
        pricingNote: rdap.expiresOn
          ? `Real expiration date from public RDAP · confirm registrar renewal fee`
          : `Estimated yearly renewal · check your domain registrar`,
        billingUrl: `https://lookup.icann.org/en/lookup?name=${encodeURIComponent(domain)}`,
      };
    }),
  );
  suggestions.push(...domainResults);

  // Sort: domains with real RDAP expiry first, then paid base-plan services by project count, then usage-based.
  suggestions.sort((a, b) =>
    (b.dateSource === 'rdap' ? 1 : 0) - (a.dateSource === 'rdap' ? 1 : 0)
    || (b.suggestedAmount > 0 ? 1 : 0) - (a.suggestedAmount > 0 ? 1 : 0)
    || b.projectNames.length - a.projectNames.length
    || a.name.localeCompare(b.name),
  );

  return { suggestions, skippedCount, dismissedCount };
}
