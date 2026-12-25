import { createHash } from 'node:crypto';
import type {
  Deployment, DeploymentData, DeploymentHost, DeploymentSection, DeploymentSource, DeploymentState, GitHubSection,
} from '../portfolio-types.ts';

/**
 * Deployments in one shape, whoever recorded them. Vercel's API and GitHub's deployment records (which Vercel's GitHub
 * app and deploy workflows write) map into the same plain states, so health and the page never ask where they came from.
 */

const DAY_MS = 86_400_000;
const ENVIRONMENT_SHOWN = 100;
/** A production environment quiet for longer than this no longer decides the project's status, unless none deployed since. */
export const RECENT_PRODUCTION_MS = 30 * DAY_MS;
export const NO_DEPLOYMENT_SOURCE = 'Link a GitHub repository to see deployments.';
export const VERCEL_FELL_BACK = 'Vercel could not be read, so deployments come from GitHub\'s records.';
export const OLDER_PRODUCTION_UNREAD = 'Older production deployments could not be read from GitHub, so the latest one may be missing.';
export const ENVIRONMENTS_CUT_OFF = 'This repository has more environments than Yardmaster reads, so production could not be confirmed.';
export const SOME_RECORDS_UNREAD = 'Some deployment records could not be read.';
const SOME_DETAIL_UNREAD = 'Some deployment details could not be read.';
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const short = (value: unknown, max = 300): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

// Boundaries are any non-letter, so "prod-eu" and "Production – web" match while "productivity" and "preprod" do not.
const PRODUCTION_WORD = /(?:^|[^a-z])(?:prod|production)(?:$|[^a-z])/i;
// These mark a non-production environment even when "prod" is in the name too. They are whole words, so a project
// called "devtools" or "testimonials" is not taken for a dev or test environment.
const MARKERS = 'preview|staging|stage|pre[-_ ]?prod(?:uction)?|non[-_ ]?prod(?:uction)?|dev|development|test|testing|qa'
  + '|sandbox|canary|uat|e2e|ci|pr|review|demo|beta|alpha|nightly|integration|int|local';
const NOT_PRODUCTION = new RegExp(`(?:^|[^a-z])(?:${MARKERS})(?:$|[^a-z])`, 'i');
/** A name part that says only which kind of environment it is, so the part beside it is the project's name. */
const KIND_ONLY = new RegExp(`^(?:prod|production|${MARKERS})$`, 'i');
/** The kinds a host puts before the project's name. */
const LEADING_KIND = /^(?:prod|production|preview|staging|stage|dev|development|test|testing|qa)$/i;

/**
 * The part of the name that says what kind of environment it is. Vercel names a monorepo's environments
 * "Production – web", Cloudflare Pages "web (Preview)", and some workflows "web / production", "Production / web" or
 * "Production - web"; the rest is the project's name, which must not decide. When both parts name a kind
 * ("Production / staging"), the last one after a slash decides, and a plain hyphen decides nothing.
 */
function environmentKind(environment: string): string {
  const pages = /\((production|preview)\)\s*$/i.exec(environment);
  if (pages?.[1]) return pages[1];
  const vercel = /^([^–]+?)\s+–\s+\S/.exec(environment);
  if (vercel?.[1]) return vercel[1];
  const parts = environment.split(' / ').map((part) => part.trim());
  const [first = '', last = ''] = [parts[0], parts.at(-1)];
  if (parts.length > 1) return LEADING_KIND.test(first) && !KIND_ONLY.test(last) ? first : last;
  const hyphen = /^(\S+)\s+-\s+(\S.*)$/.exec(environment.trim());
  return hyphen?.[1] && LEADING_KIND.test(hyphen[1]) && !KIND_ONLY.test(hyphen[2] ?? '') ? hyphen[1] : environment;
}

/**
 * "Production", "cloudflare-production", "prod-eu", "Production – web", "Production – devtools", "Production / web",
 * "Production - web" and "dev-portal / production" are production; "Preview – productivity", "prod-site (Preview)", "web / preview",
 * "staging-prod", "uat-prod", "preprod" and "non-prod" are not. A plain name whose project part holds a marker word
 * ("dev-tools-production") cannot be told from "dev-production", so it is not production. GitHub Pages has one
 * environment, "github-pages", and it is the live site.
 */
export function isProduction(environment: string | null): boolean {
  if (environment === null) return false;
  if (environment.trim().toLowerCase() === 'github-pages') return true;
  const kind = environmentKind(environment);
  return PRODUCTION_WORD.test(kind) && !NOT_PRODUCTION.test(kind);
}

/** Environment names compared the same way wherever they come from: GitHub treats them without regard to case. */
export const environmentKey = (environment: string) => environment.trim().toLowerCase();

/**
 * The production environment a non-production one in a monorepo pairs with: "Preview – web" gives "Production – web",
 * "web (Preview)" gives "web (Production)", and "Preview / web" and "Preview - web" keep their separator. Null when the name has no such form.
 */
export function productionCounterpart(environment: string): string | null {
  if (isProduction(environment)) return null;
  const pages = /^(.*\S)\s*\(preview\)\s*$/i.exec(environment);
  if (pages?.[1]) return `${pages[1]} (Production)`;
  const vercel = /^[^–]+?\s+–\s+(\S.*)$/.exec(environment);
  if (vercel?.[1]) return `Production – ${vercel[1].trim()}`;
  const plain = /^(\S+)(\s+[-/]\s+)(\S.*)$/.exec(environment.trim());
  return plain?.[1] && plain[3] && KIND_ONLY.test(plain[1]) && !KIND_ONLY.test(plain[3]) ? `Production${plain[2]}${plain[3]}` : null;
}

/** GitHub's deployment and deployment status states. Anything new stays unknown rather than being guessed healthy. */
export function githubState(state: string): DeploymentState {
  switch (state.toUpperCase()) {
    case 'ACTIVE': case 'SUCCESS': return 'live';
    case 'FAILURE': case 'ERROR': return 'failed';
    case 'IN_PROGRESS': case 'QUEUED': case 'PENDING': return 'building';
    case 'WAITING': return 'waiting';
    case 'INACTIVE': return 'replaced';
    case 'DESTROYED': case 'ABANDONED': return 'removed';
    default: return 'unknown';
  }
}

export function vercelState(state: string): DeploymentState {
  switch (state.toUpperCase()) {
    case 'READY': return 'live';
    case 'ERROR': return 'failed';
    case 'BUILDING': case 'QUEUED': case 'INITIALIZING': return 'building';
    case 'CANCELED': return 'canceled';
    default: return 'unknown';
  }
}

/** An https address without credentials, or null. */
function httpsUrl(value: string | null | undefined): URL | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

const under = (hostname: string, suffix: string) => hostname.endsWith(suffix) && hostname.length > suffix.length;

const LOG_HOSTS = new Set(['github.com', 'vercel.com', 'app.netlify.com', 'dash.cloudflare.com']);
const SITE_SUFFIXES = ['.vercel.app', '.workers.dev', '.pages.dev', '.netlify.app', '.github.io'];

/** A deployment's log or page, only on a host that runs deployments. Vercel's GitHub app logs to the vercel.app address. */
export function logLink(value: string | null | undefined): string | null {
  const u = httpsUrl(value);
  return u && (LOG_HOSTS.has(u.hostname) || under(u.hostname, '.vercel.app')) ? u.href : null;
}

/** The deployed site, only on a host's own address: a custom domain could be anything, so it is not linked. */
export function siteLink(value: string | null | undefined): string | null {
  const u = httpsUrl(value);
  return u && SITE_SUFFIXES.some((s) => under(u.hostname, s)) ? u.href : null;
}

const SITE_HOSTS: readonly [string, DeploymentHost][] = [
  ['.vercel.app', 'Vercel'], ['.workers.dev', 'Cloudflare'], ['.pages.dev', 'Cloudflare'], ['.netlify.app', 'Netlify'], ['.github.io', 'GitHub Pages'],
];
const HOST_WORDS: readonly [RegExp, DeploymentHost][] = [
  [/(?:^|[^a-z])vercel(?:$|[^a-z])/i, 'Vercel'], [/(?:^|[^a-z])cloudflare(?:$|[^a-z])/i, 'Cloudflare'], [/(?:^|[^a-z])netlify(?:$|[^a-z])/i, 'Netlify'],
];

/**
 * Where it is hosted, only from plain evidence and in this order: an address on a host's own domain (vercel.app,
 * workers.dev, pages.dev, netlify.app, github.io); Vercel's own creator login; an environment named for a host as a whole
 * word ("cloudflare-production"); the "github-pages" environment. Addresses count by their ending only, so
 * "cloudflare-status.netlify.app" is Netlify and a repository called "cloudflare-tools" on github.com proves nothing.
 */
export function hostOf(creator: string | null, environment: string | null, urls: readonly (string | null | undefined)[]): DeploymentHost | null {
  for (const url of urls) {
    const hostname = httpsUrl(url)?.hostname ?? '';
    const site = SITE_HOSTS.find(([suffix]) => under(hostname, suffix));
    if (site) return site[1];
  }
  if (creator === 'vercel') return 'Vercel';
  const env = environment ?? '';
  const named = HOST_WORDS.find(([word]) => word.test(env));
  if (named) return named[1];
  return env.trim().toLowerCase() === 'github-pages' ? 'GitHub Pages' : null;
}

/** One deployment as GitHub's GraphQL API records it (Repository.deployments). */
export interface GitHubDeploymentInput {
  databaseId?: number | null;
  environment?: string | null;
  latestEnvironment?: string | null;
  createdAt: string;
  state?: string | null;
  commitOid?: string | null;
  description?: string | null;
  ref?: { name: string } | null;
  creator?: { login: string } | null;
  commit?: { messageHeadline: string } | null;
  latestStatus?: { state?: string | null; description?: string | null; environmentUrl?: string | null; logUrl?: string | null } | null;
}

const inactive = (node: GitHubDeploymentInput) => (node.state ?? node.latestStatus?.state ?? '').trim().toUpperCase() === 'INACTIVE';

/** Vercel's GitHub app marks a deployment canceled in Vercel as INACTIVE, saying so only in the status description. */
const canceledInactive = (node: GitHubDeploymentInput) => inactive(node) && /\bcancel/i.test(node.latestStatus?.description ?? '');

/**
 * Vercel's GitHub app records a monorepo project that a push did not affect as INACTIVE, "Skipped – Not affected". Nothing
 * was deployed, so such a record is not a deployment: the environment counts by its last real one.
 */
export const skippedByVercel = (node: GitHubDeploymentInput) => inactive(node) && /^skipped/i.test((node.latestStatus?.description ?? '').trim());

/** The environment's full name, for comparing and deciding production; the record keeps a shortened one for display. */
export const fullEnvironment = (node: GitHubDeploymentInput): string | null => (node.environment ?? node.latestEnvironment)?.trim() || null;

/**
 * The name shown, at most 100 characters. A longer one ends in a short code made from the full name, so two names that
 * differ only at the end stay two environments when deployments are grouped.
 */
function shownEnvironment(full: string): string {
  return full.length <= ENVIRONMENT_SHOWN ? full : `${full.slice(0, ENVIRONMENT_SHOWN - 9)}…${createHash('sha256').update(environmentKey(full)).digest('hex').slice(0, 8)}`;
}

export function mapGitHubDeployment(node: GitHubDeploymentInput, repo: string, index: number): Deployment {
  const full = fullEnvironment(node);
  const environment = full ? shownEnvironment(full) : null;
  const providerState = short(node.state ?? node.latestStatus?.state, 30) || 'UNKNOWN';
  const log = node.latestStatus?.logUrl;
  const site = node.latestStatus?.environmentUrl;
  const created = Date.parse(node.createdAt);
  const commit = node.commitOid && /^[0-9a-f]{7,40}$/i.test(node.commitOid) ? `Commit ${node.commitOid.slice(0, 7)}` : '';
  return {
    id: node.databaseId != null ? `gh-${node.databaseId}` : `gh-${index}`,
    source: 'github',
    host: hostOf(node.creator?.login ?? null, environment, [site, log]),
    environment,
    production: isProduction(full),
    state: canceledInactive(node) ? 'canceled' : githubState(providerState),
    providerState,
    branch: short(node.ref?.name, 120) || null,
    title: short(node.commit?.messageHeadline) || short(node.description) || commit || 'Deployment',
    createdAt: Number.isFinite(created) ? created : null,
    url: logLink(log) ?? (REPO.test(repo) ? `https://github.com/${repo}/deployments` : null),
    siteUrl: siteLink(site),
  };
}

/** A deployment still deploying or waiting this long never reported back; it says nothing about the live site. */
export const UNFINISHED_MS = DAY_MS;

/**
 * A record left deploying or waiting for more than a day becomes "unfinished": GitHub keeps such records forever when a
 * deploy never sent its final status. Unlike "unknown" (a state Yardmaster does not recognize, which puts the project
 * at risk), it raises nothing and ranks below live, so it never hides another production environment's real state.
 */
export function settle(d: Deployment, now: number): Deployment {
  const open = d.state === 'building' || d.state === 'waiting';
  return open && d.createdAt !== null && now - d.createdAt > UNFINISHED_MS ? { ...d, state: 'unfinished' } : d;
}

// Live ranks above replaced, removed, canceled and unfinished: those say nothing bad about the site, so they never hide
// another production environment that is live.
const SEVERITY: Record<DeploymentState, number> = { failed: 7, unknown: 6, waiting: 5, building: 4, live: 3, canceled: 2, removed: 1, replaced: 0, unfinished: -1 };
const newestFirst = (a: Deployment, b: Deployment) => (b.createdAt ?? 0) - (a.createdAt ?? 0);
const worstFirst = (a: Deployment, b: Deployment) => SEVERITY[b.state] - SEVERITY[a.state] || newestFirst(a, b);

export interface SummaryExtras {
  /** Production environments the repository lists, or null when that list was not read or was cut off. */
  productionEnvironments?: string[] | null;
  note?: string | null;
}

/**
 * The production status from a list of deployments. Each production environment counts by its latest deployment; in a
 * monorepo with several ("Production – web", "Production – docs"), the worst of those that deployed in the last 30 days
 * decides, so a failed app is not hidden by a live one and an environment nobody deploys to any more does not linger.
 * When none deployed in the last 30 days, the newest production environment's latest deployment counts.
 */
export function summarizeDeployments(source: DeploymentSource, list: readonly Deployment[], now: number, extras: SummaryExtras = {}): DeploymentData {
  const sorted = list.map((d) => settle(d, now)).sort(newestFirst);
  const latestByEnvironment = new Map<string, Deployment>();
  for (const d of sorted) {
    const key = environmentKey(d.environment ?? '');
    if (d.production && !latestByEnvironment.has(key)) latestByEnvironment.set(key, d);
  }
  const candidates = [...latestByEnvironment.values()];
  const recent = candidates.filter((d) => d.createdAt !== null && now - d.createdAt <= RECENT_PRODUCTION_MS);
  const production = (recent.length ? recent : candidates.slice(0, 1)).sort(worstFirst);
  return {
    source, latestProduction: production[0] ?? null, production, latest: sorted[0] ?? null, deployments: sorted.slice(0, 10),
    productionEnvironments: extras.productionEnvironments ?? null, note: extras.note ?? null,
  };
}

/** Deployments from two reads of the same repository as one list, newest first, each record once. */
export function mergeDeployments(first: readonly Deployment[], second: readonly Deployment[]): Deployment[] {
  const byId = new Map<string, Deployment>();
  for (const d of [...first, ...second]) if (!byId.has(d.id)) byId.set(d.id, d);
  return [...byId.values()].sort(newestFirst);
}

export const joinNotes = (...notes: (string | null)[]) => notes.filter(Boolean).join(' ') || null;

const NOTES = [VERCEL_FELL_BACK, OLDER_PRODUCTION_UNREAD, ENVIRONMENTS_CUT_OFF, SOME_RECORDS_UNREAD];

/**
 * The fixed sentence of each note in a deployments section, for the project's one-line reason. The panel keeps the full
 * note, where Vercel's own words and a setting's name stay behind Details; the reason never carries either.
 */
export function noteReasons(note: string | null): string[] {
  if (!note) return [];
  const known = NOTES.filter((sentence) => note.includes(sentence));
  // "Production could not be confirmed" already says that older production records may be missing.
  const shown = known.includes(ENVIRONMENTS_CUT_OFF) ? known.filter((sentence) => sentence !== OLDER_PRODUCTION_UNREAD) : known;
  return shown.length ? shown : [SOME_DETAIL_UNREAD];
}

/**
 * Which deployment records a project shows. A linked Vercel project read with a token wins, for its richer detail;
 * otherwise GitHub's records, which need no token beyond the GitHub login. A failed Vercel read falls back to GitHub
 * when GitHub answered, with a note saying so, and is shown as the section's error only when there is nothing to fall
 * back to. `github` is null when the project has no repository; `vercel` is null when no Vercel read was made.
 */
export function chooseDeployments(github: GitHubSection | null, vercel: DeploymentSection | null): DeploymentSection {
  if (vercel?.state === 'ready') return vercel;
  const fromGitHub: DeploymentSection | null = !github ? null : github.state === 'ready' ? github.deployments : github;
  if (fromGitHub?.state === 'ready') {
    if (vercel?.state !== 'error') return fromGitHub;
    // Vercel's sentence goes last: it can end with the setting to fix, which the page keeps behind Details.
    return { ...fromGitHub, note: joinNotes(fromGitHub.note, `${VERCEL_FELL_BACK} ${vercel.message}`) };
  }
  if (vercel?.state === 'error') return vercel;
  return fromGitHub ?? { state: 'off', reason: NO_DEPLOYMENT_SOURCE };
}
