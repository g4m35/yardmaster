/** Public service names and their project markers. Shared with offline CSV import. */
interface Service {
  name: string;
  aliases?: readonly string[];
  files?: readonly string[];
}

const services = {
  vercel: { name: 'Vercel', files: ['vercel.json', '.vercel/project.json'] },
  'vercel-ai-gateway': { name: 'Vercel AI Gateway', aliases: ['ai gateway'] },
  cloudflare: { name: 'Cloudflare', files: ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'] },
  hetzner: { name: 'Hetzner Cloud', aliases: ['hetzner'] },
  fly: { name: 'Fly.io', aliases: ['fly.io', 'flyio'], files: ['fly.toml'] },
  railway: { name: 'Railway', files: ['railway.json', 'railway.toml'] },
  netlify: { name: 'Netlify', files: ['netlify.toml'] },
  aws: { name: 'AWS', aliases: ['amazon web services'] },
  neon: { name: 'Neon' },
  supabase: { name: 'Supabase' },
  upstash: { name: 'Upstash' },
  firebase: { name: 'Firebase' },
  anthropic: { name: 'Anthropic / Claude', aliases: ['claude', 'anthropic'] },
  openai: { name: 'OpenAI / ChatGPT', aliases: ['chatgpt', 'openai', 'codex'] },
  gemini: { name: 'Google Gemini API', aliases: ['gemini', 'google ai'] },
  browserbase: { name: 'Browserbase' },
  elevenlabs: { name: 'ElevenLabs' },
  cursor: { name: 'Cursor' },
  'proton-pass': { name: 'Proton Pass', aliases: ['proton'] },
  github: { name: 'GitHub' },
  circleci: { name: 'CircleCI', files: ['.circleci/config.yml'] },
  expo: { name: 'Expo / EAS', aliases: ['expo', 'eas'], files: ['eas.json', 'apps/mobile/eas.json'] },
  'apple-dev': { name: 'Apple Developer Program', aliases: ['apple developer'], files: ['apps/mobile/ios', 'ios', 'eas.json', 'apps/mobile/eas.json'] },
  sentry: { name: 'Sentry' },
  stripe: { name: 'Stripe' },
  documenso: { name: 'Documenso' },
  resend: { name: 'Resend' },
  posthog: { name: 'PostHog' },
  clerk: { name: 'Clerk' },
  mapbox: { name: 'Mapbox' },
  pusher: { name: 'Pusher' },
  twilio: { name: 'Twilio' },
  arcade: { name: 'Arcade' },
} satisfies Record<string, Service>;

export type ServiceId = keyof typeof services;
export const serviceInfo = (id: ServiceId): Service => services[id];

type RenewalIdentity =
  | { kind: 'service'; id: ServiceId }
  | { kind: 'domain'; id: string; host: string; explicit: boolean };

// Preserve a dotted token as a whole. In particular vercel-labs.dev is never
// treated as a phrase containing Vercel. Hyphens between ordinary words are spaces.
function words(value: string): string[] {
  const parts = value.toLowerCase().match(/[\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)*/gu) ?? [];
  return parts.flatMap(part => part.includes('.') ? [part] : part.split(/[-_]+/)).filter(Boolean);
}

const ids = Object.keys(services) as ServiceId[];
const phrases = ids.flatMap(id => {
  const service = serviceInfo(id);
  return [service.name, id, ...(service.aliases ?? [])].map(name => ({ id, tokens: words(name) }));
}).sort((a, b) => b.tokens.length - a.tokens.length);

// A marker can be a path. Classify it before breaking a label into services,
// otherwise ".vercel/project.json" alone would look like the Vercel subscription.
export const projectConfigs = ['next.config.ts', 'next.config.mjs', 'next.config.js', 'vercel.json', 'app.json', 'apps/mobile/app.json'];
const configFiles = new Set(['package.json', ...projectConfigs, ...ids.flatMap(id => serviceInfo(id).files ?? [])]
  .filter(path => path.includes('.')));

function withoutConfigFiles(raw: string): string {
  // An explicit file annotation may use a custom path. Never consume a list
  // of names or an unlabelled parenthetical that could be another domain.
  const unannotated = raw.replace(/\(\s*(?:config(?:uration)?\s+)?file\s*:\s*[\p{L}\p{M}\p{N}._/\\-]+\.[a-z0-9]+\s*\)/gu, '|');
  return unannotated.replace(/[\p{L}\p{M}\p{N}._/\\-]+/gu, part => {
    const path = part.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\.$/, '');
    return configFiles.has(path) ? '|' : part;
  });
}

function isHost(value: string): boolean {
  const labels = value.split('.');
  return value.length <= 253 && labels.length > 1 && /^[a-z]{2,63}$/.test(labels.at(-1)!)
    && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/** Resolve exactly one identity for billing links, project detection and CSV deduplication. */
export function renewalIdentity(name: string): RenewalIdentity | undefined {
  const raw = name.trim().toLowerCase();
  const explicit = /^domain\s*:/.test(raw);
  const host = raw.replace(/^domain\s*:\s*/, '')
    .replace(/\s*\((?:monthly|quarterly|annual|annually|yearly|one[- ]time)\)$/, '').replace(/\.$/, '');
  // Domain labels describe one complete name. A service called Fly.io is
  // distinct from the registration "Domain: fly.io".
  if (isHost(host) && (explicit || (!configFiles.has(host) && !phrases.some(p => p.tokens.length === 1 && p.tokens[0] === host)))) {
    return { kind: 'domain', id: 'domain:' + host, host, explicit };
  }
  if (/\bdomain\s*:/.test(raw)) return undefined;

  let found: ServiceId | undefined;
  // A compound name cannot span a list separator. Consume each matched phrase
  // once, longest first, so a gateway subscription never also counts as hosting.
  for (const segment of withoutConfigFiles(raw).split(/[,+&/;|]/)) {
    const tokens = words(segment);
    for (let i = 0; i < tokens.length;) {
      const token = tokens[i]!;
      const match = phrases.find(p => p.tokens.every((word, offset) => tokens[i + offset] === word));
      if (!match) {
        // A separate host is another possible bill, even before a vendor name.
        if (isHost(token)) return undefined;
        i++;
        continue;
      }
      if (found && found !== match.id) return undefined;
      found = match.id;
      i += match.tokens.length;
    }
  }
  return found ? { kind: 'service', id: found } : undefined;
}
