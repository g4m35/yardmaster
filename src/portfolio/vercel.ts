import * as z from 'zod/v4';
import type { Deployment, DeploymentSection, VercelLink, VercelProjectChoice, VercelProjectsSection } from '../portfolio-types.ts';
import { settle, vercelState } from './deployments.ts';

export const VERCEL_ORIGIN = 'https://api.vercel.com';
/**
 * The page shows the text before "Setting name:" and keeps the setting behind Details (see roots.ts REFUSED). The token
 * goes in the environment, or in the Yardmaster config under the key in brackets.
 */
const TOKEN_SETTING = 'Setting name: YARDMASTER_VERCEL_TOKEN (or portfolio.vercelToken)';
export const VERCEL_OFF = 'Vercel is optional: deployments come from GitHub without it. To link Vercel projects for more detail, make a token at ' +
  `vercel.com/account/tokens, give it to Yardmaster, then restart Yardmaster. ${TOKEN_SETTING}`;
const TIMEOUT_MS = 20_000;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** The token from the environment first, then the Yardmaster config. Never the Vercel CLI's own login file. */
export function vercelToken(configured: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.YARDMASTER_VERCEL_TOKEN?.trim() || configured?.trim();
  return value || null;
}

export class VercelError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Vercel answered ${status}`);
    this.status = status;
  }
}

export function vercelMessage(err: unknown): string {
  if (err instanceof z.ZodError) return 'Vercel sent an answer Yardmaster did not expect. Update Yardmaster, then try again.';
  if (err instanceof VercelError) {
    if (err.status === 401) return `Vercel did not accept the token. Make a new one at vercel.com/account/tokens and give it to Yardmaster. ${TOKEN_SETTING}`;
    if (err.status === 403) return 'The Vercel token is not allowed to see this project or team.';
    if (err.status === 404) return 'Vercel could not find this project. Link the project again.';
    if (err.status === 429) return 'Vercel is limiting requests right now. Try again in a few minutes.';
    return `Vercel had a problem (error ${err.status}). Try again in a minute.`;
  }
  return 'Vercel could not be reached. Check your internet connection, then try again.';
}

/** The token is attached only to requests for api.vercel.com, and redirects are refused so it cannot travel on. */
export function vercelClient(token: string, fetchImpl: FetchLike = (url, init) => fetch(url, init)) {
  return async (path: string, query: Record<string, string | number | null | undefined>): Promise<unknown> => {
    const url = new URL(path, VERCEL_ORIGIN);
    if (url.origin !== VERCEL_ORIGIN) throw new Error('Refusing to send the Vercel token to another host.');
    for (const [k, v] of Object.entries(query)) if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, String(v));
    const res = await fetchImpl(url.toString(), {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new VercelError(res.status);
    }
    return res.json();
  };
}
export type VercelGet = ReturnType<typeof vercelClient>;

const DeploymentSchema = z.object({
  uid: z.string().optional(),
  id: z.string().optional(),
  name: z.string().nullish(),
  url: z.string().nullish(),
  state: z.string().nullish(),
  readyState: z.string().nullish(),
  target: z.string().nullish(),
  inspectorUrl: z.string().nullish(),
  createdAt: z.number().nullish(),
  created: z.number().nullish(),
  meta: z.record(z.string(), z.unknown()).nullish(),
});
const DeploymentsSchema = z.object({ deployments: z.array(DeploymentSchema) });
const TeamsSchema = z.object({ teams: z.array(z.object({ id: z.string() })) });
const ProjectsSchema = z.object({
  projects: z.array(z.object({
    id: z.string(), name: z.string(),
    link: z.object({ org: z.string().nullish(), repo: z.string().nullish() }).nullish(),
  })),
  pagination: z.object({ next: z.number().nullish() }).nullish(),
});

const short = (value: unknown, max = 300): string => (typeof value === 'string' ? value.slice(0, max) : '');

function safeHttps(value: string | null | undefined, hostname: string): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname === hostname ? u.href : null;
  } catch {
    return null;
  }
}

/** Ported from Project Hub: only vercel.com links and vercel.app sites survive, and every string is bounded. */
export function normalizeDeployment(d: z.infer<typeof DeploymentSchema>): Deployment {
  const id = short(d.uid ?? d.id, 100);
  const host = short(d.url).replace(/^https:\/\//, '');
  const commit = d.meta?.githubCommitMessage;
  const ref = d.meta?.githubCommitRef;
  const created = d.createdAt ?? d.created ?? null;
  const target = short(d.target, 30) || null;
  const providerState = short(d.state ?? d.readyState, 30) || 'UNKNOWN';
  return {
    id,
    source: 'vercel',
    host: 'Vercel',
    // Vercel calls a deployment without a target a preview.
    environment: target === 'production' ? 'Production' : target ?? 'Preview',
    production: target === 'production',
    state: vercelState(providerState),
    providerState,
    branch: short(ref, 120) || null,
    title: (typeof commit === 'string' ? commit.split('\n')[0]?.slice(0, 300) : '') || short(d.name) || 'Deployment',
    createdAt: created !== null && Number.isFinite(created) ? created : null,
    url: safeHttps(d.inspectorUrl, 'vercel.com') ?? (id ? `https://vercel.com/~/deployments/${encodeURIComponent(id)}` : null),
    siteUrl: /^[a-z0-9.-]+\.vercel\.app$/i.test(host) ? `https://${host}` : null,
  };
}

export async function readVercel(get: VercelGet | null, link: VercelLink, now = Date.now()): Promise<DeploymentSection> {
  if (!get) return { state: 'off', reason: VERCEL_OFF };
  try {
    const scope = { projectId: link.projectId, teamId: link.teamId };
    const [recent, production] = await Promise.all([
      get('/v7/deployments', { ...scope, limit: 10 }).then((r) => DeploymentsSchema.parse(r)),
      get('/v7/deployments', { ...scope, target: 'production', limit: 1 }).then((r) => DeploymentsSchema.parse(r)),
    ]);
    const first = production.deployments[0];
    const latestProduction = first ? settle(normalizeDeployment(first), now) : null;
    const deployments = recent.deployments.slice(0, 10).map((d) => settle(normalizeDeployment(d), now));
    return {
      state: 'ready', fetchedAt: now, source: 'vercel',
      latestProduction, production: latestProduction ? [latestProduction] : [], latest: deployments[0] ?? null, deployments,
      productionEnvironments: null, note: null,
    };
  } catch (err) {
    return { state: 'error', message: vercelMessage(err) };
  }
}

/** Projects the token can see, personal and in each team, for choosing one to link. At most 200 per scope. */
export async function readVercelProjects(get: VercelGet | null, now = Date.now()): Promise<VercelProjectsSection> {
  if (!get) return { state: 'off', reason: VERCEL_OFF };
  try {
    const teams = TeamsSchema.parse(await get('/v2/teams', { limit: 100 })).teams.map((t) => t.id);
    const found = new Map<string, VercelProjectChoice>();
    for (const teamId of [null, ...teams]) {
      let from: number | null = null;
      for (let page = 0; page < 2; page++) {
        const answer = ProjectsSchema.parse(await get('/v9/projects', { limit: 100, teamId, from }));
        for (const p of answer.projects) {
          found.set(p.id, { id: p.id, name: p.name, teamId, repo: p.link?.org && p.link.repo ? `${p.link.org}/${p.link.repo}` : null });
        }
        from = answer.pagination?.next ?? null;
        if (from === null) break;
      }
    }
    return { state: 'ready', fetchedAt: now, projects: [...found.values()] };
  } catch (err) {
    return { state: 'error', message: vercelMessage(err) };
  }
}

