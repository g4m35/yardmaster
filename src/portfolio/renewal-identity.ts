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
  icloud: { name: 'iCloud+', statementInterval: 'monthly', aliases: ['icloud', 'apple icloud', 'apple icloud+'] },
} satisfies Record<string, Service>;

export type ServiceId = keyof typeof services;
export const serviceInfo = (id: ServiceId): Service => services[id];

type RenewalIdentity =
  | { kind: 'service'; id: ServiceId }
  | { kind: 'domain'; id: string; host: string; explicit: boolean };

// Preserve a dotted token as a whole. In particular vercel-labs.dev is never
// treated as a phrase containing Vercel. Hyphens between ordinary words are spaces.
function words(value: string): string[] {
  const parts = value.toLowerCase().match(/[\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)*|[+&,/;|]/gu) ?? [];
  return parts.flatMap(part => part.includes('.') ? [part] : part.split(/[-_]+/)).filter(Boolean);
}

const separator = /^(?:[+&,/;|]|and)$/;
const planWords = new Set(['storage', 'plan', 'family', 'sharing', 'monthly', 'subscription']);

// Whitespace cannot distinguish the suffix in "iCloud+: 50 GB" from
// the separator in "iCloud+ QuickBooks". Consume explicit plan details
// only. Let the caller classify anything else as a separate bill item.
function afterICloudPlan(tokens: string[], start: number): number {
  let i = start;
  while (i < tokens.length && !separator.test(tokens[i]!)) {
    const word = tokens[i]!;
    if (planWords.has(word)) {
      i++;
      continue;
    }
    // "with" must introduce a size, and "of" must complete its storage
    // description. Neither word alone identifies an iCloud plan.
    const size = word === 'with' ? i + 1 : i;
    const amount = tokens[size] ?? '';
    if (/^\d+(?:gb|tb)$/.test(amount)) i = size + 1;
    else if (/^\d+$/.test(amount) && /^(?:gb|tb)$/.test(tokens[size + 1] ?? '')) i = size + 2;
    else break;
    if (tokens[i] === 'of') {
      const branded = tokens[i + 1] === 'icloud' || tokens[i + 1] === 'cloud';
      const noun = i + (branded ? 2 : 1);
      if (tokens[noun] !== 'storage') break;
      i = noun + 1;
    }
  }
  return i;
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

function merchantHost(host: string): string | undefined {
  const plain = host.replace(/^www\./, '');
  if (plain.includes('.') && byFirstWord.get(plain)?.some(p => p.tokens.length === 1)) return plain;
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
  if (isHost(host) && (explicit || (!configFiles.has(host) && !merchantHost(host)))) {
    return { kind: 'domain', id: 'domain:' + host, host, explicit };
  }
  if (/\bdomain\s*:/.test(raw)) return { kind: 'combined', ids: [] };
  // Internal IDs are valid on their own. A word like "fly" inside an
  // ordinary expense description is not evidence of a Fly.io subscription.
  if (Object.hasOwn(services, raw)) return { kind: 'service', id: raw as ServiceId };

  const found = new Set<ServiceId>();
  const tokens = words(withoutConfigFiles(raw)).map(token => merchantHost(token) ?? token);
  // Consume an exact catalogue phrase first, including any separator in the
  // name (OpenAI / ChatGPT). Every other separator starts a new bill item.
  let item: 'empty' | 'unknown' | 'known' = 'empty';
  let unknownItem = false;
  for (let i = 0; i < tokens.length;) {
    const token = tokens[i]!;
    const match = byFirstWord.get(token)?.find(p => p.tokens.every((word, offset) => tokens[i + offset] === word));
    if (match) {
      found.add(match.id);
      i += match.tokens.length;
      if (match.id === 'icloud') {
        if (item === 'unknown') unknownItem = true;
        i = afterICloudPlan(tokens, i);
        item = 'empty';
      } else {
        item = 'known';
      }
      continue;
    }
    if (separator.test(token)) {
      if (item === 'unknown') unknownItem = true;
      item = 'empty';
    } else {
      if (isHost(token)) return { kind: 'combined', ids: [] };
      if (item === 'empty') item = 'unknown';
    }
    i++;
  }
  if (found.size && (unknownItem || item === 'unknown')) return { kind: 'combined', ids: [] };
  if (found.size > 1) return { kind: 'combined', ids: [...found] };
  const [id] = found;
  return id ? { kind: 'service', id } : undefined;
}

/** Only one unambiguous identity may open a link or suppress a suggestion. */
export function renewalIdentity(name: string): RenewalIdentity | undefined {
  const result = classifySubscription(name);
  return result?.kind === 'combined' ? undefined : result;
}
