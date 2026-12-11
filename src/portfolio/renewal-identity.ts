/** Public service names and their project markers. Shared with offline CSV import. */
interface Service {
  name: string;
  statementInterval?: 'monthly' | 'yearly';
  statementName?: string;
  aliases?: readonly string[];
  files?: readonly string[];
}

const services = {
  vercel: { name: 'Vercel', statementInterval: 'monthly', aliases: ['vercel.com'], files: ['vercel.json', '.vercel/project.json'] },
  'vercel-ai-gateway': { name: 'Vercel AI Gateway', statementInterval: 'monthly', aliases: ['ai gateway'] },
  cloudflare: { name: 'Cloudflare', statementInterval: 'monthly', aliases: ['cloudflare.com'], files: ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'] },
  hetzner: { name: 'Hetzner Cloud', statementInterval: 'monthly', aliases: ['hetzner'] },
  fly: { name: 'Fly.io', statementInterval: 'monthly', aliases: ['fly.io', 'flyio'], files: ['fly.toml'] },
  railway: { name: 'Railway', statementInterval: 'monthly', aliases: ['railway.com'], files: ['railway.json', 'railway.toml'] },
  netlify: { name: 'Netlify', statementInterval: 'monthly', aliases: ['netlify.com'], files: ['netlify.toml'] },
  aws: { name: 'AWS', statementInterval: 'monthly', aliases: ['amazon web services', 'amazonwebservices'] },
  neon: { name: 'Neon', statementInterval: 'monthly', aliases: ['neon.tech'] },
  supabase: { name: 'Supabase', statementInterval: 'monthly', aliases: ['supabase.com'] },
  upstash: { name: 'Upstash', statementInterval: 'monthly' },
  firebase: { name: 'Firebase' },
  anthropic: { name: 'Anthropic / Claude', statementInterval: 'monthly', aliases: ['claude', 'anthropic', 'claude.ai'] },
  openai: { name: 'OpenAI / ChatGPT', statementInterval: 'monthly', aliases: ['chatgpt', 'openai', 'codex', 'openai.com', 'chatgpt.com'] },
  gemini: { name: 'Google Gemini API', aliases: ['gemini', 'google ai'] },
  browserbase: { name: 'Browserbase', statementInterval: 'monthly', aliases: ['browserbase.com'] },
  elevenlabs: { name: 'ElevenLabs', statementInterval: 'monthly', aliases: ['elevenlabs.io'] },
  cursor: { name: 'Cursor', statementInterval: 'monthly', aliases: ['cursor.com'] },
  'proton-pass': { name: 'Proton Pass', statementInterval: 'monthly', statementName: 'Proton', aliases: ['proton', 'protonmail', 'protonag', 'protonpass', 'protonvpn'] },
  github: { name: 'GitHub', statementInterval: 'monthly', aliases: ['github.com'] },
  circleci: { name: 'CircleCI', statementInterval: 'monthly', aliases: ['circleci.com'], files: ['.circleci/config.yml'] },
  expo: { name: 'Expo / EAS', statementInterval: 'monthly', aliases: ['expo', 'eas', 'eas.dev', 'expo.dev'], files: ['eas.json', 'apps/mobile/eas.json'] },
  'apple-dev': { name: 'Apple Developer Program', statementInterval: 'yearly', aliases: ['apple developer', 'appledeveloper'], files: ['apps/mobile/ios', 'ios', 'eas.json', 'apps/mobile/eas.json'] },
  sentry: { name: 'Sentry', statementInterval: 'monthly', aliases: ['sentry.io'] },
  stripe: { name: 'Stripe' },
  documenso: { name: 'Documenso', statementInterval: 'monthly', aliases: ['documenso.com'] },
  resend: { name: 'Resend', statementInterval: 'monthly', aliases: ['resend.com'] },
  posthog: { name: 'PostHog', statementInterval: 'monthly', aliases: ['posthog.com'] },
  clerk: { name: 'Clerk', statementInterval: 'monthly', aliases: ['clerk.com', 'clerk.dev'] },
  mapbox: { name: 'Mapbox', statementInterval: 'monthly', aliases: ['mapbox.com'] },
  pusher: { name: 'Pusher', statementInterval: 'monthly', aliases: ['pusher.com'] },
  twilio: { name: 'Twilio' },
  arcade: { name: 'Arcade', statementInterval: 'monthly', aliases: ['arcade.software'] },
  // Statement-only merchants have no project marker or inferred billing link.
  linear: { name: 'Linear', statementInterval: 'monthly', aliases: ['linear.app'] },
  figma: { name: 'Figma', statementInterval: 'monthly', aliases: ['figma.com'] },
  notion: { name: 'Notion', statementInterval: 'monthly', aliases: ['notion.so'] },
  namecheap: { name: 'Namecheap', statementInterval: 'yearly', aliases: ['namecheap.com'] },
  porkbun: { name: 'Porkbun', statementInterval: 'yearly', aliases: ['porkbun.com'] },
  godaddy: { name: 'GoDaddy', statementInterval: 'yearly', aliases: ['godaddy.com'] },
  'google-workspace': { name: 'Google Workspace / Cloud', statementInterval: 'monthly', aliases: ['google workspace', 'google one', 'google cloud', 'googleworkspace', 'googleone', 'googlecloud'] },
  midjourney: { name: 'Midjourney', statementInterval: 'monthly', aliases: ['midjourney.com'] },
  perplexity: { name: 'Perplexity', statementInterval: 'monthly', aliases: ['perplexity.ai'] },
  spotify: { name: 'Spotify', statementInterval: 'monthly', aliases: ['spotify.com'] },
  netflix: { name: 'Netflix', statementInterval: 'monthly', aliases: ['netflix.com'] },
  icloud: { name: 'iCloud+', statementInterval: 'monthly' },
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
  const labels = new Set([service.name, ...(service.aliases ?? [])]);
  return [...labels].map(label => ({ id, tokens: words(label) }));
}).sort((a, b) => b.tokens.length - a.tokens.length);
const byFirstWord = new Map<string, typeof phrases>();
for (const phrase of phrases) {
  const first = phrase.tokens[0]!;
  byFirstWord.set(first, [...(byFirstWord.get(first) ?? []), phrase]);
}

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

type SubscriptionLabel = RenewalIdentity | { kind: 'combined'; ids: ServiceId[] };

/** Classify the full label before a CSV importer can collapse it to one merchant. */
export function classifySubscription(name: string): SubscriptionLabel | undefined {
  const raw = name.trim().toLowerCase().replace(/\.$/, '').trimEnd();
  const explicit = /^domain\s*:/.test(raw);
  const host = raw.replace(/^domain\s*:\s*/, '')
    .replace(/\s*\((?:monthly|quarterly|annual|annually|yearly|one[- ]time)\)$/, '').replace(/\.$/, '');
  // Domain labels describe one complete name. A service called Fly.io is
  // distinct from the registration "Domain: fly.io".
  if (isHost(host) && (explicit || (!configFiles.has(host) && !byFirstWord.get(host)?.some(p => p.tokens.length === 1)))) {
    return { kind: 'domain', id: 'domain:' + host, host, explicit };
  }
  if (/\bdomain\s*:/.test(raw)) return { kind: 'combined', ids: [] };
  // Internal IDs are valid on their own. A word like "fly" inside an
  // ordinary expense description is not evidence of a Fly.io subscription.
  if (Object.hasOwn(services, raw)) return { kind: 'service', id: raw as ServiceId };

  const found = new Set<ServiceId>();
  const parts = withoutConfigFiles(raw).split(/[+&]|\band\b/);
  let unknownPart = false;
  // A compound name cannot span a list separator. Consume each matched phrase
  // once, longest first, so a gateway subscription never also counts as hosting.
  for (const part of parts) {
    const tokens = part.split(/[,/;|]/).flatMap(segment => [...words(segment), '']);
    let recognized = false;
    for (let i = 0; i < tokens.length;) {
      const token = tokens[i]!;
      const match = byFirstWord.get(token)?.find(p => p.tokens.every((word, offset) => tokens[i + offset] === word));
      if (!match) {
        // A separate host is another possible bill, even before a vendor name.
        if (isHost(token)) return { kind: 'combined', ids: [] };
        i++;
        continue;
      }
      found.add(match.id);
      recognized = true;
      i += match.tokens.length;
    }
    if (!recognized && tokens.some(Boolean)) unknownPart = true;
  }
  if (found.size && unknownPart) return { kind: 'combined', ids: [] };
  if (found.size > 1) return { kind: 'combined', ids: [...found] };
  const [id] = found;
  return id ? { kind: 'service', id } : undefined;
}

/** Only one unambiguous identity may open a link or suppress a suggestion. */
export function renewalIdentity(name: string): RenewalIdentity | undefined {
  const result = classifySubscription(name);
  return result?.kind === 'combined' ? undefined : result;
}
