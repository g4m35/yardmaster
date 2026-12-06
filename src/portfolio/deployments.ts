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
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const short = (value: unknown, max = 300): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** "Production", "cloudflare-production", "prod-eu" and "Production – web" are production; "Preview" and "staging" are not. */
export const isProduction = (environment: string | null): boolean => environment !== null && /prod/i.test(environment);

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

/**
 * Where it is hosted, only from plain evidence and in this order: Vercel's own creator login or a vercel.app address;
 * an environment name or address naming Cloudflare (or workers.dev, pages.dev); Netlify; GitHub Pages. Addresses count
 * by host name only, so a repository called "cloudflare-tools" on github.com proves nothing.
 */
export function hostOf(creator: string | null, environment: string | null, urls: readonly (string | null | undefined)[]): DeploymentHost | null {
  const hosts = urls.map((u) => httpsUrl(u)?.hostname ?? '').filter(Boolean);
  const env = (environment ?? '').toLowerCase();
  if (creator === 'vercel' || hosts.some((h) => under(h, '.vercel.app'))) return 'Vercel';
  if (env.includes('cloudflare') || hosts.some((h) => h.includes('cloudflare') || under(h, '.workers.dev') || under(h, '.pages.dev'))) return 'Cloudflare';
  if (env.includes('netlify') || hosts.some((h) => h.includes('netlify'))) return 'Netlify';
  if (env === 'github-pages' || hosts.some((h) => under(h, '.github.io'))) return 'GitHub Pages';
  return null;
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
  latestStatus?: { state?: string | null; environmentUrl?: string | null; logUrl?: string | null } | null;
}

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
    host: hostOf(node.creator?.login ?? null, environment, [log, site]),
    environment,
    production: isProduction(environment),
    state: githubState(providerState),
    providerState,
    branch: short(node.ref?.name, 120) || null,
    title: short(node.commit?.messageHeadline) || short(node.description) || commit || 'Deployment',
    createdAt: Number.isFinite(created) ? created : null,
    url: logLink(log) ?? (REPO.test(repo) ? `https://github.com/${repo}/deployments` : null),
    siteUrl: siteLink(site),
  };
}

const SEVERITY: Record<DeploymentState, number> = { failed: 7, unknown: 6, waiting: 5, building: 4, canceled: 3, removed: 2, replaced: 1, live: 0 };
const newestFirst = (a: Deployment, b: Deployment) => (b.createdAt ?? 0) - (a.createdAt ?? 0);
const worstFirst = (a: Deployment, b: Deployment) => SEVERITY[b.state] - SEVERITY[a.state] || newestFirst(a, b);

/**
 * The production status from a list of deployments. Each production environment counts by its latest deployment; in a
 * monorepo with several ("Production – web", "Production – docs"), the worst of those that deployed in the last 30 days
 * decides, so a failed app is not hidden by a live one and an environment nobody deploys to any more does not linger.
 */
export function summarizeDeployments(source: DeploymentSource, list: readonly Deployment[], now: number): DeploymentData {
  const sorted = [...list].sort(newestFirst);
  const latestByEnvironment = new Map<string, Deployment>();
  for (const d of sorted) {
    const key = (d.environment ?? '').toLowerCase();
    if (d.production && !latestByEnvironment.has(key)) latestByEnvironment.set(key, d);
  }
  const candidates = [...latestByEnvironment.values()];
  const recent = candidates.filter((d) => d.createdAt !== null && now - d.createdAt <= RECENT_PRODUCTION_MS);
  const production = (recent.length ? recent : candidates.slice(0, 1)).sort(worstFirst);
  return { source, latestProduction: production[0] ?? null, production, latest: sorted[0] ?? null, deployments: sorted.slice(0, 10) };
}

/**
 * Which deployment records a project shows. A linked Vercel project read with a token wins, for its richer detail;
 * otherwise GitHub's records, which need no token beyond the GitHub login. A failed Vercel read falls back to GitHub
 * when GitHub answered, and is shown only when there is nothing to fall back to.
 * `github` is null when the project has no repository; `vercel` is null when no Vercel read was made.
 */
export function chooseDeployments(github: GitHubSection | null, vercel: DeploymentSection | null): DeploymentSection {
  if (vercel?.state === 'ready') return vercel;
  const fromGitHub: DeploymentSection | null = !github ? null : github.state === 'ready' ? github.deployments : github;
  if (fromGitHub?.state === 'ready') return fromGitHub;
  if (vercel?.state === 'error') return vercel;
  return fromGitHub ?? { state: 'off', reason: NO_DEPLOYMENT_SOURCE };
}
