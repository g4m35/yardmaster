import { createGitHub, mapLimit, type GitHub } from '../ci/github.ts';
import { findToken } from '../ci/token.ts';
import { loadConfig } from '../config.ts';
import type { Coordinator } from '../coordinator.ts';
import { waitingFeatureCounts } from '../features.ts';
import type {
  CapacitySnapshot, ChatSection, Connections, DeploymentSection, DetectRenewalsResult, DiscoverResult, DomainUptime, GitHubSection, OverviewRow, PortfolioOverview, PortfolioProject,
  ProjectDetail, Renewal, RenewalsResult, SectionError, VercelLink, VercelProjectsSection,
} from '../portfolio-types.ts';
import { TtlCache } from './cache.ts';
import { readCapacitySnapshot } from './capacity.ts';
import { ChatService, type ChatServiceOptions } from './chats.ts';
import type { PortfolioConfig } from './config.ts';
import { chooseDeployments, noteReasons } from './deployments.ts';
import { detectSubscriptions, extractProjectDomains } from './detect-subscriptions.ts';
import { DeploymentMemory, GITHUB_OFF, githubLimitReset, githubRateLimited, readGitHub, readGitHubStack, readRecentRepos } from './github.ts';
import { projectHealth, type HealthSignals } from './health.ts';
import { ProjectRegistry, type ProjectPatch } from './registry.ts';
import { localDate, RenewalStore, type RenewalInputParsed } from './renewals.ts';
import { allowedRoots, folderLabel } from './roots.ts';
import { checkDomainUptime } from './uptime.ts';
import { readVercel, readVercelProjects, vercelClient, vercelToken, type FetchLike, type VercelGet } from './vercel.ts';

/**
 * How long a GitHub or Vercel answer is reused for background rereads. Each linked repository costs about 3 REST calls
 * and 1 GraphQL query per read (deployments come in that query; see docs/PROJECTS.md for when a read costs more),
 * shared with Yardmaster's own CI features, so a page left open must not spend much. "Read again" (refresh) always asks
 * afresh, forgetting what the deployment memory kept for the last hour.
 */
export const CACHE_MS = 5 * 60_000;
/** A used-up GitHub limit pauses reads until GitHub's reset time, but never less than this or longer than an hour. */
const LIMIT_PAUSE_MIN_MS = CACHE_MS;
const LIMIT_PAUSE_MAX_MS = 60 * 60_000;
const PROVIDER_CONCURRENCY = 3;
const DAY_MS = 86_400_000;
const NO_REPO = 'Link a GitHub repository to see issues, pull requests and builds.';

/** A refusal's setting name belongs behind Details in the panel, never in the project's one-line reason. */
const withoutSetting = (message: string) => message.replace(/\s*Setting name: [\s\S]*$/, '');

/** The coordinator itself: health reads the Features view's waiting work for the projects Yardmaster manages. */
export type PortfolioHost = Coordinator;

export interface PortfolioOptions {
  config?: () => PortfolioConfig;
  /** The GitHub client, or null when no login is found. */
  github?: () => Promise<GitHub | null>;
  vercelFetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  chats?: ChatServiceOptions;
  now?: () => number;
  home?: string;
}

async function defaultGitHub(): Promise<GitHub | null> {
  const token = await findToken();
  return token ? createGitHub(token, { timeoutMs: 15_000, retries: 1 }) : null;
}

const keepReady = (section: { state: string }) => section.state === 'ready';
const githubKey = (repo: string) => `gh:${repo.toLowerCase()}`;

/** The Projects view: a registry of watched projects plus read-only signals from GitHub, Vercel, chats and renewals. */
export class Portfolio {
  readonly registry: ProjectRegistry;
  readonly renewalStore: RenewalStore;
  readonly chats: ChatService;
  private readonly host: PortfolioHost;
  private readonly opts: PortfolioOptions;
  private readonly now: () => number;
  private readonly githubCache: TtlCache<GitHubSection>;
  private readonly githubStackCache: TtlCache<{ stack: PortfolioProject['stack'] } | null>;
  private readonly vercelCache: TtlCache<DeploymentSection>;
  private readonly deploymentMemory = new DeploymentMemory();
  /** Set when GitHub said its request limit is used up: every repository is answered with that until the pause ends. */
  private githubPause: { until: number; section: SectionError } | null = null;

  constructor(host: PortfolioHost, opts: PortfolioOptions = {}) {
    this.host = host;
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.registry = new ProjectRegistry(host.db, () => host.listProjects(), { home: opts.home, onScanned: () => this.changed('project') });
    this.renewalStore = new RenewalStore(host.db);
    this.chats = new ChatService({ now: this.now, ...opts.chats });
    this.githubCache = new TtlCache(CACHE_MS, this.now);
    this.githubStackCache = new TtlCache(10 * 60_000, this.now);
    this.vercelCache = new TtlCache(CACHE_MS, this.now);
  }

  stop(): void {
    this.registry.stop();
    this.chats.stop();
  }

  private config(): PortfolioConfig {
    return this.opts.config ? this.opts.config() : loadConfig().portfolio;
  }

  private roots(cfg: PortfolioConfig): string[] {
    return allowedRoots(cfg.roots, this.host.listProjects().map((p) => p.root), this.opts.home);
  }

  private github(): Promise<GitHub | null> {
    return (this.opts.github ?? defaultGitHub)();
  }

  private vercelGet(cfg: PortfolioConfig): VercelGet | null {
    const token = vercelToken(cfg.vercelToken, this.opts.env);
    return token ? vercelClient(token, this.opts.vercelFetch) : null;
  }

  /**
   * Tells open pages to read again. The event is global, so it names nothing: no project, renewal, name or path, only
   * which list changed. Paired workers never read portfolio events either (see eventsSince).
   */
  private changed(kind: 'project' | 'renewal'): void {
    this.host.event(null, null, 'info', 'portfolio.changed', 'Projects changed.', { kind });
  }

  // ---------------- projects ----------------

  async projects(): Promise<PortfolioProject[]> {
    await this.registry.sync();
    return this.registry.list();
  }

  async addProject(input: { path?: string; repo?: string; name?: string }): Promise<PortfolioProject> {
    const project = input.path !== undefined
      ? await this.registry.addFolder(input.path, this.roots(this.config()), input.name)
      : this.registry.addRepo(input.repo ?? '', input.name);
    this.changed('project');
    return project;
  }

  updateProject(id: string, patch: ProjectPatch): PortfolioProject {
    const before = this.registry.require(id);
    const project = this.registry.update(id, patch);
    for (const repo of [before.repo, project.repo]) {
      if (!repo) continue;
      this.githubCache.delete(githubKey(repo));
      this.githubStackCache.delete(githubKey(repo));
      this.deploymentMemory.forget(repo);
    }
    this.vercelCache.forget(`vc:${id}:`);
    this.changed('project');
    return project;
  }

  removeProject(id: string): { removed: true; hidden: boolean } {
    const result = this.registry.remove(id);
    // A deleted project's renewals become shared rather than vanish; a hidden one keeps its renewals for when it comes back.
    if (!result.hidden) this.renewalStore.detachProject(id);
    this.changed('project');
    return result;
  }

  async rescan(id: string): Promise<PortfolioProject> {
    const project = await this.registry.rescan(id);
    this.changed('project');
    return project;
  }

  async discover(): Promise<DiscoverResult> {
    const cfg = this.config();
    // Managed project roots are not searched: their child folders are parts of a project, not projects.
    const { folders, unreadable } = this.registry.discoverFolders(allowedRoots(cfg.roots, [], this.opts.home));
    const unreadableRoots = unreadable.map((root) => folderLabel(root, this.opts.home));
    return { folders, repos: await readRecentRepos(await this.github(), this.now()), ...(unreadableRoots.length ? { unreadableRoots } : {}) };
  }

  vercelProjects(): Promise<VercelProjectsSection> {
    return readVercelProjects(this.vercelGet(this.config()), this.now());
  }

  // ---------------- provider reads (cached) ----------------

  private async githubFor(repo: string, refresh: boolean): Promise<GitHubSection> {
    const client = await this.github();
    if (!client) return { state: 'off', reason: GITHUB_OFF };
    // Asking again while the limit is used up only fails again and delays the reset, so even "Read again" waits.
    if (this.githubPause && this.now() < this.githubPause.until) return this.githubPause.section;
    const read = () => readGitHub(client, repo, this.now(), { memory: this.deploymentMemory, fresh: refresh });
    const section = await this.githubCache.get(githubKey(repo), read, { refresh, keep: keepReady });
    if (section.state === 'error' && githubRateLimited(section)) {
      const now = this.now();
      const reset = githubLimitReset(section);
      const wait = reset === null ? LIMIT_PAUSE_MIN_MS : Math.min(LIMIT_PAUSE_MAX_MS, Math.max(LIMIT_PAUSE_MIN_MS, reset - now));
      this.githubPause = { until: now + wait, section };
    }
    return section;
  }

  /** Read only for a linked Vercel project when a token is set; otherwise GitHub's records are the project's deployments. */
  private vercelFor(projectId: string, link: VercelLink, get: VercelGet, refresh: boolean): Promise<DeploymentSection> {
    return this.vercelCache.get(`vc:${projectId}:${link.projectId}:${link.teamId ?? ''}`, () => readVercel(get, link, this.now()), { refresh, keep: keepReady });
  }

  // ---------------- chats and renewals ----------------

  chatsFor(projectId?: string): ChatSection {
    if (projectId !== undefined) this.registry.require(projectId);
    return this.chats.view(this.config().chats, this.registry.matchTargets(), projectId);
  }

  renewals(projectId?: string): RenewalsResult {
    if (projectId !== undefined) this.registry.require(projectId);
    return this.renewalStore.list(localDate(this.now()), projectId);
  }

  async detectRenewals(projectId?: string): Promise<DetectRenewalsResult> {
    await this.registry.sync();
    if (projectId !== undefined) this.registry.require(projectId);
    const projects = this.registry.list();
    const existing = this.renewalStore.list(localDate(this.now())).renewals;
    const dismissed = this.renewalStore.dismissedIds();
    return detectSubscriptions(projects, existing, { home: this.opts.home, now: this.now(), projectId, dismissed });
  }

  dismissDetectedRenewal(vendorId: string): { dismissed: true } {
    this.renewalStore.dismissDetected(vendorId, this.now());
    return { dismissed: true };
  }

  resetDismissedRenewals(): { cleared: number } {
    return { cleared: this.renewalStore.resetDismissed() };
  }

  /** Reruns failed jobs (or full run) on a GitHub Actions workflow run for a linked project. */
  async rerunWorkflow(projectId: string, runId: number): Promise<{ rerun: true }> {
    const project = this.registry.require(projectId);
    if (!project.repo) throw new Error('This project has no linked GitHub repository.');
    const client = await this.github();
    if (!client) throw new Error('GitHub is not connected.');
    try {
      await client.post(`/repos/${project.repo}/actions/runs/${runId}/rerun-failed-jobs`, {});
    } catch {
      await client.post(`/repos/${project.repo}/actions/runs/${runId}/rerun`, {});
    }
    this.githubCache.delete(githubKey(project.repo));
    this.changed('project');
    return { rerun: true };
  }

  /** Merges an open GitHub pull request on a linked project (default: squash). */
  async mergePullRequest(projectId: string, number: number, method: 'squash' | 'merge' | 'rebase' = 'squash'): Promise<{ merged: true; message: string }> {
    const project = this.registry.require(projectId);
    if (!project.repo) throw new Error('This project has no linked GitHub repository.');
    const client = await this.github();
    if (!client || !client.put) throw new Error('GitHub is not connected.');
    const res = await client.put<{ merged?: boolean; message?: string }>(`/repos/${project.repo}/pulls/${number}/merge`, { merge_method: method });
    this.githubCache.delete(githubKey(project.repo));
    this.changed('project');
    return { merged: true, message: res?.message || `Merged PR #${number}.` };
  }

  /** Live HTTPS uptime & SSL certificate expiry for one project's (or all projects') detected custom domains. */
  async uptime(projectId?: string, refresh = false): Promise<{ projectId: string; projectName: string; check: DomainUptime }[]> {
    await this.registry.sync();
    const list = projectId ? [this.registry.require(projectId)] : this.registry.list();
    const targets: { projectId: string; projectName: string; host: string }[] = [];
    const seen = new Set<string>();
    for (const p of list) {
      if (!p.path) continue;
      for (const host of extractProjectDomains(p.path)) {
        if (seen.has(host)) continue;
        seen.add(host);
        targets.push({ projectId: p.id, projectName: p.name, host });
      }
    }
    const results = await mapLimit(targets.slice(0, 12), 4, async (t) => ({
      projectId: t.projectId,
      projectName: t.projectName,
      check: await checkDomainUptime(t.host, { refresh, now: this.now() }),
    }));
    return results;
  }

  /** Live CPU/memory capacity for this machine and (when configured) a remote CI host. */
  capacity(refresh = false): Promise<CapacitySnapshot> {
    return readCapacitySnapshot({ home: this.opts.home, refresh, now: this.now() });
  }

  saveRenewal(input: RenewalInputParsed): Renewal {
    const renewal = this.renewalStore.save(input, (id) => this.registry.get(id) !== null, localDate(this.now()), this.now());
    this.changed('renewal');
    return renewal;
  }

  removeRenewal(id: string): { removed: true } {
    if (!this.renewalStore.remove(id)) throw new Error('That renewal no longer exists.');
    this.changed('renewal');
    return { removed: true };
  }

  // ---------------- overview ----------------

  async overview(refresh = false): Promise<PortfolioOverview> {
    await this.registry.sync();
    const cfg = this.config();
    const projects = this.registry.list();
    const github = new Map<string, GitHubSection>();
    const vercel = new Map<string, DeploymentSection>();
    const get = this.vercelGet(cfg);
    const calls: (() => Promise<void>)[] = [];
    for (const p of projects) {
      const { repo, vercel: link } = p;
      if (repo) calls.push(async () => void github.set(p.id, await this.githubFor(repo, refresh)));
      if (link && get) calls.push(async () => void vercel.set(p.id, await this.vercelFor(p.id, link, get, refresh)));
    }
    await mapLimit(calls, PROVIDER_CONCURRENCY, (call) => call());
    const chats = this.chats.view(cfg.chats, this.registry.matchTargets());
    const renewals = this.renewalStore.list(localDate(this.now())).renewals;
    const waiting = waitingFeatureCounts(this.host, this.now());
    const rows = projects.map((p) => this.row(p, github.get(p.id) ?? null, vercel.get(p.id) ?? null, chats, renewals, waiting));
    // One rule for every renewal: overdue needs the owner. A shared one raises no project's health, so the overview names
    // it; so does one whose project is not listed (a hidden managed project keeps its renewals), or it would count nowhere.
    const listed = new Set(projects.map((p) => p.id));
    const shared = renewals.filter((r) => r.projectId === null || !listed.has(r.projectId)).sort((a, b) => a.dueInDays - b.dueInDays);
    const sharedRenewals = { overdue: shared.filter((r) => r.dueInDays < 0), soon: shared.filter((r) => r.dueInDays >= 0 && r.dueInDays <= 3) };
    return { rows, sharedRenewals, generatedAt: this.now() };
  }

  async project(id: string, refresh = false): Promise<ProjectDetail> {
    await this.registry.sync();
    const project = this.registry.require(id);
    const cfg = this.config();
    const get = this.vercelGet(cfg);
    const link = project.vercel;
    const [read, vercel] = await Promise.all([
      project.repo ? this.githubFor(project.repo, refresh) : Promise.resolve(null),
      link && get ? this.vercelFor(project.id, link, get, refresh) : Promise.resolve(null),
    ]);
    const ghStackResult = !project.path && project.repo && !project.stack && read?.state === 'ready' && (!this.githubPause || this.now() >= this.githubPause.until)
      ? await this.githubStackCache.get(githubKey(project.repo), async () => readGitHubStack(await this.github(), project.repo!, this.now()), { refresh, keep: (v) => v !== null })
      : null;
    const ghStack = ghStackResult?.stack ?? null;
    const resolvedProject = ghStack ? { ...project, stack: ghStack } : project;
    const github: GitHubSection = read ?? { state: 'off', reason: NO_REPO };
    const deployments = chooseDeployments(read, vercel);
    const chats = this.chats.view(cfg.chats, this.registry.matchTargets(), id);
    const renewals = this.renewalStore.list(localDate(this.now()), id).renewals;
    const own = renewals.filter((r) => r.projectId === id);
    const waiting = resolvedProject.yardProjectId ? waitingFeatureCounts(this.host, this.now()) : new Map<string, number>();
    return { project: resolvedProject, github, deployments, chats, renewals, ...projectHealth(this.signals(resolvedProject, github, deployments, chats, own, waiting)) };
  }

  private row(p: PortfolioProject, gh: GitHubSection | null, vc: DeploymentSection | null, chats: ChatSection, renewals: readonly Renewal[],
    waiting: ReadonlyMap<string, number>): OverviewRow {
    const own = renewals.filter((r) => r.projectId === p.id);
    const github: GitHubSection = gh ?? { state: 'off', reason: NO_REPO };
    const deployments = chooseDeployments(gh, vc);
    const build: OverviewRow['build'] = github.state !== 'ready' ? github
      : github.build.state === 'ready' ? (() => {
        const failedRun = github.build.runs.find((r) => ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(r.state));
        const leadRun = failedRun ?? github.build.runs[0] ?? null;
        return {
          state: 'ready' as const,
          fetchedAt: github.build.fetchedAt,
          tone: github.build.tone,
          label: github.build.label,
          branch: github.build.branch,
          url: leadRun?.url ?? null,
          runTitle: leadRun?.title ?? null,
          runId: leadRun?.id ?? null,
        };
      })()
      : github.build;
    const counts: OverviewRow['github'] = github.state !== 'ready' ? github : {
      state: 'ready', fetchedAt: github.fetchedAt, openIssues: github.openIssueCount, openPullRequests: github.openPullRequestCount,
      waitingForReview: github.pullRequests.filter((pr) => pr.waitingForReview).length,
    };
    const deployment: OverviewRow['deployment'] = deployments.state !== 'ready' ? deployments
      : { state: 'ready', fetchedAt: deployments.fetchedAt, source: deployments.source, latestProduction: deployments.latestProduction, latest: deployments.latest };
    const mine = chats.state === 'ready' ? chats.chats.filter((c) => c.projectId === p.id) : null;
    const nextRenewal = own.find((r) => r.dueInDays >= 0 && r.dueInDays <= 14) ?? null;
    const signals = this.signals(p, github, deployments, chats, own, waiting);
    return {
      project: p, build, github: counts, deployment,
      chats: mine && {
        working: mine.filter((c) => c.state === 'working').length,
        needsYou: mine.filter((c) => c.state === 'needs_you').length,
        errors: mine.filter((c) => c.state === 'error').length,
      },
      nextRenewal,
      ...projectHealth(signals),
      ...(signals.featuresWaiting > 0 ? { withoutFeatures: projectHealth({ ...signals, featuresWaiting: 0 }) } : {}),
    };
  }

  private signals(project: PortfolioProject, github: GitHubSection, deployments: DeploymentSection, chats: ChatSection, own: readonly Renewal[],
    waiting: ReadonlyMap<string, number>): HealthSignals {
    const now = this.now();
    const mine = chats.state === 'ready' ? chats.chats.filter((c) => c.projectId === project.id) : [];
    const soon = own.find((r) => r.dueInDays >= 0 && r.dueInDays <= 3);
    const overdue = own.filter((r) => r.dueInDays < 0).sort((a, b) => a.dueInDays - b.dueInDays)[0];
    const waits = github.state === 'ready'
      ? github.pullRequests.filter((pr) => pr.waitingForReview).map((pr) => Math.floor((now - Date.parse(pr.createdAt)) / DAY_MS)).filter(Number.isFinite)
      : [];
    const problems = [github, deployments].filter((s): s is SectionError => s.state === 'error').map((s) => withoutSetting(s.message));
    if (github.state === 'ready' && github.build.state === 'error') problems.push(github.build.message);
    // Deployments that answered in part (Vercel failed, or some records could not be read) say so in one fixed sentence
    // each; Vercel's own words and the setting to fix stay in the panel's note.
    if (deployments.state === 'ready') problems.push(...noteReasons(deployments.note));
    // An "unfinished" deployment (left deploying or waiting for over a day) raises nothing: it never reported back, so it
    // says nothing about the live site. An "unknown" one is a state Yardmaster does not recognize, never taken as healthy.
    const production = deployments.state === 'ready' ? deployments.latestProduction : null;
    return {
      featuresWaiting: project.yardProjectId ? waiting.get(project.yardProjectId) ?? 0 : 0,
      buildFailing: github.state === 'ready' && github.build.state === 'ready' && github.build.tone === 'bad',
      productionFailed: production?.state === 'failed' ? { environment: production.source === 'github' ? production.environment : null } : null,
      productionUnknown: production?.state === 'unknown' ? { environment: production.environment, providerState: production.providerState } : null,
      chatsNeedYou: mine.filter((c) => c.state === 'needs_you').length,
      renewalSoon: soon ? { name: soon.name, days: soon.dueInDays } : null,
      renewalOverdue: overdue ? { name: overdue.name, daysAgo: -overdue.dueInDays } : null,
      longestReviewWaitDays: waits.length ? Math.max(...waits) : null,
      connected: { github: github.state === 'ready', deployments: deployments.state === 'ready', chats: mine.length > 0, renewals: own.length > 0 },
      // A deployment read from GitHub that failed with GitHub itself says the same sentence; it is said once.
      problems: [...new Set(problems)],
    };
  }

  // ---------------- connections ----------------

  async connections(): Promise<Connections> {
    const cfg = this.config();
    const github = (await this.github()) !== null;
    const vercel = vercelToken(cfg.vercelToken, this.opts.env) !== null;
    return {
      github: github ? { connected: true, detail: 'Connected with your GitHub login.' }
        : { connected: false, detail: 'GitHub is not connected. Sign in to GitHub from Terminal with this command, then restart Yardmaster.', command: 'gh auth login', setting: 'GH_TOKEN' },
      vercel: vercel ? { connected: true, detail: 'Connected with a Vercel token. Projects linked to Vercel read their deployments from Vercel.' }
        : { connected: false, detail: 'Adds build detail for projects hosted on Vercel. Deployments already come from GitHub. To add it, make a token '
          + 'at vercel.com/account/tokens, give it to Yardmaster, then restart Yardmaster.', setting: 'YARDMASTER_VERCEL_TOKEN' },
      chats: cfg.chats.enabled
        ? { connected: true, detail: 'Chat titles and activity from Codex and T3 Code are read for your listed projects. Message text is never read, ' +
          'but Codex titles a chat you did not name with the start of its first prompt.' }
        : { connected: false, detail: 'Chat reading is off. Turn it on in the Yardmaster settings to see chat titles and activity.', setting: 'portfolio.chats.enabled: true' },
      unmatchedChats: cfg.chats.enabled && cfg.chats.includeUnmatched
        ? { connected: true, detail: 'Chats that match no listed project are shown too.' }
        : { connected: false, detail: 'Only chats that match a listed project are shown. You can show the rest in the Yardmaster settings.', setting: 'portfolio.chats.includeUnmatched: true' },
    };
  }
}
