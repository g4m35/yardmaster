import type {
  Deployment, DeploymentData, DeploymentHost, DeploymentSection, DeploymentSource, DeploymentState, GitHubSection,
} from '../portfolio-types.ts';

/**
 * Deployments in one shape, whoever recorded them. Vercel's API and GitHub's deployment records (which Vercel's GitHub
 * app and deploy workflows write) map into the same plain states, so health and the page never ask where they came from.
 */

const DAY_MS = 86_400_000;
/** A production environment quiet for longer than this no longer decides the project's status, unless none deployed since. */
export const RECENT_PRODUCTION_MS = 30 * DAY_MS;
export const NO_DEPLOYMENT_SOURCE = 'Link a GitHub repository to see deployments.';
export const VERCEL_FELL_BACK = 'Vercel could not be read, so deployments come from GitHub\'s records.';
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const short = (value: unknown, max = 300): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

// Boundaries are any non-letter, so "prod-eu" and "Production – web" match while "productivity" and "preprod" do not.
const PRODUCTION_WORD = /(?:^|[^a-z])(?:prod|production)(?:$|[^a-z])/i;
// These mark a non-production environment even when "prod" is in the name too. They are whole words, so a project
// called "devtools" or "testimonials" is not taken for a dev or test environment.
const NOT_PRODUCTION = /(?:^|[^a-z])(?:preview|staging|stage|pre[-_ ]?prod(?:uction)?|non[-_ ]?prod(?:uction)?|dev|development|test|testing|qa|sandbox|canary)(?:$|[^a-z])/i;

/**
 * The part of the name that says what kind of environment it is. Vercel names a monorepo's environments
 * "Production – web" and Cloudflare Pages "web (Preview)"; the rest is the project's name, which must not decide.
 */
function environmentKind(environment: string): string {
  const pages = /\((production|preview)\)\s*$/i.exec(environment);
  if (pages?.[1]) return pages[1];
  const vercel = /^([^–]+?)\s+–\s+\S/.exec(environment);
  return vercel?.[1] ?? environment;
}

/**
 * "Production", "cloudflare-production", "prod-eu", "Production – web" and "Production – devtools" are production;
 * "Preview – productivity", "prod-site (Preview)", "staging-prod", "preprod" and "non-prod" are not. GitHub Pages has
 * one environment, "github-pages", and it is the live site.
 */
export function isProduction(environment: string | null): boolean {
  if (environment === null) return false;
  if (environment.trim().toLowerCase() === 'github-pages') return true;
  const kind = environmentKind(environment);
  return PRODUCTION_WORD.test(kind) && !NOT_PRODUCTION.test(kind);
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

/** Vercel's GitHub app marks a deployment canceled in Vercel as INACTIVE, saying so only in the status description. */
const canceledInactive = (providerState: string, description: string | null | undefined) =>
  providerState.toUpperCase() === 'INACTIVE' && /^cancel/i.test((description ?? '').trim());

export function mapGitHubDeployment(node: GitHubDeploymentInput, repo: string, index: number): Deployment {
  const environment = short(node.environment ?? node.latestEnvironment, 100) || null;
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
    production: isProduction(environment),
    state: canceledInactive(providerState, node.latestStatus?.description) ? 'canceled' : githubState(providerState),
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

const SEVERITY: Record<DeploymentState, number> = { failed: 7, unknown: 6, waiting: 5, building: 4, canceled: 3, removed: 2, replaced: 1, live: 0, unfinished: -1 };
const newestFirst = (a: Deployment, b: Deployment) => (b.createdAt ?? 0) - (a.createdAt ?? 0);
const worstFirst = (a: Deployment, b: Deployment) => SEVERITY[b.state] - SEVERITY[a.state] || newestFirst(a, b);

export interface SummaryExtras {
  /** Production environments the repository lists, or null when that list was not read. */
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
    const key = (d.environment ?? '').toLowerCase();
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

const joinNotes = (...notes: (string | null)[]) => notes.filter(Boolean).join(' ') || null;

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
