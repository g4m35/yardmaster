import type { BadgeTone } from '@/components/arc/badge/badge';
import type {
  CapacitySnapshot, ChatApp, ChatSection, ChatState, CheckState, Connections, Deployment, DeploymentData, DeploymentState, DetectRenewalsResult, DiscoverResult, DomainUptime, GitHubPullRequest, OverviewRow,
  PortfolioChat, PortfolioOverview, PortfolioProject, ProjectDetail, ProjectHealth, Renewal, RenewalInput, RenewalInterval, RenewalsResult,
  VercelLink, VercelProjectsSection,
} from '../../../src/portfolio-types';
import { agoWords, plural } from './format';
import { linkOf, type HubStore } from './store';

/**
 * The Projects view's reads. Projects are not scoped to the project chosen for work, so only one generation rule
 * applies: the latest read of each kind answers, and a project read answers only while that project is open.
 * A failed read keeps the last good answer and says why.
 */
export interface DetailState {
  id: string;
  data: ProjectDetail | null;
  error: string | null;
  pending: boolean;
  /**
   * The owner removed this project from the panel; nothing is read for it again. "hidden" when the hub only hid it (a
   * project Yardmaster manages, whose renewals keep it), "deleted" when it is gone.
   */
  removed: false | 'deleted' | 'hidden';
}

export interface PortfolioState {
  overview: PortfolioOverview | null;
  overviewError: string | null;
  /** The hub answered that it has no portfolio methods: it is older than this page. */
  oldHub: boolean;
  pending: boolean;
  connections: Connections | null;
  connectionsError: string | null;
  renewals: RenewalsResult | null;
  renewalsError: string | null;
  /** Read for the home screen only. */
  chats: ChatSection | null;
  detail: DetailState | null;
}

/** A renewal as the form sends it: an amount left empty is missing, and the hub says what it needs. */
export type RenewalDraft = Omit<RenewalInput, 'amount'> & { amount?: number };

/** Background rereads; the hub reuses GitHub and Vercel answers for as long, so an open page costs little of either. */
export const REREAD_MS = 5 * 60_000;
const DEBOUNCE_MS = 400;
const CHATS_AGAIN_MS = 5_000;
const UNKNOWN_METHOD = /^Unknown method portfolio\./;
const UNREADABLE = 'The hub sent an answer this page cannot read. Update Yardmaster on the hub, then read again.';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isOverview = (v: unknown): v is PortfolioOverview => isObject(v) && Array.isArray(v.rows);
const isDetail = (v: unknown): v is ProjectDetail => isObject(v) && isObject(v.project) && isObject(v.github) && isObject(v.deployments) && isObject(v.chats) && Array.isArray(v.renewals);
const isConnections = (v: unknown): v is Connections => isObject(v) && ['github', 'vercel', 'chats'].every((k) => isObject(v[k]));
const isRenewals = (v: unknown): v is RenewalsResult => isObject(v) && Array.isArray(v.renewals) && Array.isArray(v.monthlyTotals);
const isChats = (v: unknown): v is ChatSection => isObject(v) && typeof v.state === 'string' && (v.state !== 'ready' || Array.isArray(v.chats));
const messageOf = (e: unknown) => e instanceof Error ? e.message : String(e);

type Kind = 'overview' | 'connections' | 'renewals' | 'chats' | 'detail';

const initial = (): PortfolioState => ({
  overview: null, overviewError: null, oldHub: false, pending: false, connections: null, connectionsError: null,
  renewals: null, renewalsError: null, chats: null, detail: null,
});

export class PortfolioStore {
  private state: PortfolioState = initial();
  private readonly listeners = new Set<() => void>();
  private readonly generation: Record<Kind, number> = { overview: 0, connections: 0, renewals: 0, chats: 0, detail: 0 };
  private users = { page: 0, home: 0 };
  private unsubscribe: (() => void) | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private chatsAgain: ReturnType<typeof setTimeout> | null = null;
  private detailAgain: ReturnType<typeof setTimeout> | null = null;
  private seenChange = 0;
  private waitingForBoard = false;
  private readAt = 0;
  private openId: string | null = null;
  private offline = false;

  constructor(private readonly hub: HubStore) {}

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getState = () => this.state;

  private set(patch: Partial<PortfolioState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /**
   * The Projects view (`page`) and the home screen (`home`) keep the data fresh while they are shown: a read when they
   * open, another after the hub says a project or renewal changed, and one every five minutes while the page is visible.
   */
  retain(kind: 'page' | 'home'): () => void {
    const first = this.users.page + this.users.home === 0;
    this.users[kind]++;
    if (first) this.attach();
    if (this.hub.getState().board) void this.readFor(kind);
    else this.waitingForBoard = true;
    return () => {
      this.users[kind]--;
      if (this.users.page + this.users.home === 0) this.detach();
    };
  }

  private attach() {
    this.seenChange = this.latestChange();
    this.offline = linkOf(this.hub.getState()) === 'offline';
    this.unsubscribe = this.hub.subscribe(this.onHub);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.startInterval();
  }

  private detach() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.stopInterval();
    if (this.debounce !== null) { clearTimeout(this.debounce); this.debounce = null; }
    if (this.chatsAgain !== null) { clearTimeout(this.chatsAgain); this.chatsAgain = null; }
    this.stopDetailAgain();
  }

  private stopDetailAgain() { if (this.detailAgain !== null) { clearTimeout(this.detailAgain); this.detailAgain = null; } }

  private startInterval() {
    if (this.interval !== null || document.hidden) return;
    this.interval = setInterval(() => { void this.readAll(); }, REREAD_MS);
  }
  private stopInterval() { if (this.interval !== null) { clearInterval(this.interval); this.interval = null; } }

  private latestChange(): number {
    return this.hub.getState().feed.reduce((max, e) => e.kind === 'portfolio.changed' && e.id > max ? e.id : max, 0);
  }

  private onHub = () => {
    // The first read waits for the board, so a hub that cannot be reached is shown once, by the board.
    if (this.waitingForBoard && this.hub.getState().board) {
      this.waitingForBoard = false;
      void this.readAll();
    }
    const latest = this.latestChange();
    if (latest > this.seenChange) { this.seenChange = latest; this.schedule(); }
    // Errors from while the hub did not answer are stale once it answers again; a read then says whether one remains.
    const offline = linkOf(this.hub.getState()) === 'offline';
    if (this.offline && !offline) this.schedule();
    this.offline = offline;
  };

  private onVisibility = () => {
    if (document.hidden) { this.stopInterval(); return; }
    this.startInterval();
    if (Date.now() - this.readAt >= REREAD_MS) this.schedule();
  };

  /** Changes come in bursts; one read follows a burst. */
  private schedule() {
    if (this.debounce !== null || document.hidden) return;
    this.debounce = setTimeout(() => { this.debounce = null; void this.readAll(); }, DEBOUNCE_MS);
  }

  private async readFor(kind: 'page' | 'home', refresh = false) {
    this.readAt = Date.now();
    // The overview names the shared renewals the home lists, so only the Projects page reads the renewals themselves.
    const reads: Promise<void>[] = [this.readOverview(refresh)];
    if (kind === 'page') reads.push(this.readRenewals(), this.readConnections());
    else reads.push(this.readChats());
    await Promise.all(reads);
  }

  /** Everything the surfaces now shown use, and the open project. */
  readAll = async (refresh = false): Promise<void> => {
    this.readAt = Date.now();
    const reads: Promise<void>[] = [];
    if (this.users.page + this.users.home > 0) reads.push(this.readOverview(refresh));
    if (this.users.page > 0) reads.push(this.readConnections());
    if (this.users.page > 0 || this.state.renewals !== null) reads.push(this.readRenewals());
    if (this.users.home > 0) reads.push(this.readChats());
    if (this.openId) reads.push(this.readDetail(this.openId, refresh));
    await Promise.all(reads);
  };

  /** One read of one kind; only the latest of its kind may answer. */
  private async read<T>(kind: Kind, method: string, params: object, valid: (v: unknown) => v is T): Promise<{ ok: true; value: T } | { ok: false; message: string; old: boolean } | null> {
    const attempt = ++this.generation[kind];
    try {
      const value = await this.hub.rpc<unknown>(method, params);
      if (attempt !== this.generation[kind]) return null;
      return valid(value) ? { ok: true, value } : { ok: false, message: UNREADABLE, old: false };
    } catch (e) {
      if (attempt !== this.generation[kind]) return null;
      const message = messageOf(e);
      return { ok: false, message, old: UNKNOWN_METHOD.test(message) };
    }
  }

  readOverview = async (refresh = false): Promise<void> => {
    this.set({ pending: true });
    const r = await this.read('overview', 'portfolio.overview', refresh ? { refresh: true } : {}, isOverview);
    if (!r) return;
    if (r.ok) this.set({ overview: r.value, overviewError: null, oldHub: false, pending: false });
    else if (r.old) this.set({ oldHub: true, overviewError: null, pending: false });
    else this.set({ overviewError: r.message, pending: false });
  };

  private async readConnections() {
    const r = await this.read('connections', 'portfolio.connections', {}, isConnections);
    if (!r) return;
    if (r.ok) this.set({ connections: r.value, connectionsError: null });
    else if (!r.old) this.set({ connectionsError: r.message });
  }

  readRenewals = async (): Promise<void> => {
    const r = await this.read('renewals', 'portfolio.renewals', {}, isRenewals);
    if (!r) return;
    if (r.ok) this.set({ renewals: r.value, renewalsError: null });
    else if (!r.old) this.set({ renewalsError: r.message });
  };

  private async readChats() {
    const r = await this.read('chats', 'portfolio.chats', {}, isChats);
    if (!r) return;
    // The home screen stays quiet about chats: an old hub or a failed read shows nothing there.
    this.set({ chats: r.ok ? r.value : null });
    if (r.ok && r.value.state === 'loading' && this.users.home > 0 && this.chatsAgain === null) {
      this.chatsAgain = setTimeout(() => { this.chatsAgain = null; if (this.users.home > 0) void this.readChats(); }, CHATS_AGAIN_MS);
    }
  }

  // ---------- the project in view ----------

  /**
   * The panel shows one project. Closing it drops any read still out but keeps what was shown, so the panel does not
   * empty while it slides away; opening the same project again shows that while it reads again.
   */
  openProject(id: string | null) {
    this.openId = id;
    this.stopDetailAgain();
    if (!id) {
      ++this.generation.detail;
      const shown = this.state.detail;
      if (shown?.pending) this.set({ detail: { ...shown, pending: false } });
      return;
    }
    const shown = this.state.detail;
    if (shown?.id !== id || shown.removed) this.set({ detail: { id, data: null, error: null, pending: true, removed: false } });
    void this.readDetail(id);
  }

  readDetail = async (id: string, refresh = false): Promise<void> => {
    const open = this.state.detail;
    if (this.openId !== id || open?.id !== id || open.removed) return;
    this.set({ detail: { ...open, pending: true } });
    const r = await this.read('detail', 'portfolio.project', refresh ? { id, refresh: true } : { id }, isDetail);
    const now = this.state.detail;
    if (!r || this.openId !== id || now?.id !== id || now.removed) return;
    this.set({ detail: r.ok ? { ...now, data: r.value, error: null, pending: false } : { ...now, error: r.message, pending: false } });
    // Chats read while nobody asked are not shown as current; the hub reads them now, so ask again shortly.
    if (r.ok && r.value.chats.state === 'loading' && this.detailAgain === null) {
      this.detailAgain = setTimeout(() => { this.detailAgain = null; if (this.openId === id) void this.readDetail(id); }, CHATS_AGAIN_MS);
    }
  };

  // ---------- owner changes ----------

  /** Runs one change on the hub, then reads again so every surface shows its effect. Errors reach the caller. */
  private async change<T>(method: string, params: object): Promise<T> {
    const result = await this.hub.rpc<T>(method, params);
    void this.readAll();
    return result;
  }

  addProject(source: { path: string } | { repo: string }) { return this.change<PortfolioProject>('portfolio.addProject', source); }
  updateProject(id: string, patch: { name?: string; repo?: string | null; vercel?: VercelLink | null }) {
    return this.change<PortfolioProject>('portfolio.updateProject', { id, ...patch });
  }
  rescan(id: string) { return this.change<PortfolioProject>('portfolio.rescan', { id }); }
  async saveRenewal(input: RenewalDraft) {
    const saved = await this.change<Renewal>('portfolio.saveRenewal', input);
    await this.readRenewals();
    return saved;
  }
  async removeRenewal(id: string) {
    const removed = await this.change<{ removed: true }>('portfolio.removeRenewal', { id });
    await this.readRenewals();
    return removed;
  }

  async removeProject(id: string): Promise<void> {
    const result = await this.hub.rpc<{ removed: true; hidden?: boolean }>('portfolio.removeProject', { id });
    const open = this.state.detail;
    if (open?.id === id) { ++this.generation.detail; this.set({ detail: { ...open, removed: result?.hidden ? 'hidden' : 'deleted', pending: false } }); }
    void this.readAll();
  }

  discover() { return this.hub.rpc<DiscoverResult>('portfolio.discover', {}); }
  detectRenewals(projectId?: string) {
    return this.hub.rpc<DetectRenewalsResult>('portfolio.detectRenewals', projectId ? { projectId } : {});
  }
  dismissDetected(vendorId: string) {
    return this.hub.rpc<{ dismissed: true }>('portfolio.dismissDetected', { vendorId });
  }
  resetDismissed() {
    return this.hub.rpc<{ cleared: number }>('portfolio.resetDismissed', {});
  }
  rerunWorkflow(projectId: string, runId: number) {
    return this.change<{ rerun: true }>('portfolio.rerunWorkflow', { projectId, runId });
  }
  mergePullRequest(projectId: string, number: number, method: 'squash' | 'merge' | 'rebase' = 'squash') {
    return this.change<{ merged: true; message: string }>('portfolio.mergePullRequest', { projectId, number, method });
  }
  uptime(projectId?: string, refresh = false) {
    return this.hub.rpc<{ projectId: string; projectName: string; check: DomainUptime }[]>(
      'portfolio.uptime',
      { ...(projectId ? { projectId } : {}), ...(refresh ? { refresh: true } : {}) },
    );
  }
  capacity(refresh = false) {
    return this.hub.rpc<CapacitySnapshot>('portfolio.capacity', refresh ? { refresh: true } : {});
  }
  vercelProjects() { return this.hub.rpc<VercelProjectsSection>('portfolio.vercelProjects', {}); }
}

const stores = new WeakMap<HubStore, PortfolioStore>();

export function portfolioOf(hub: HubStore): PortfolioStore {
  let store = stores.get(hub);
  if (!store) { store = new PortfolioStore(hub); stores.set(hub, store); }
  return store;
}

// ---------- plain words ----------

export const HEALTH: Record<ProjectHealth, { label: string; tone: BadgeTone; rank: number }> = {
  needs_you: { label: 'Needs you', tone: 'danger', rank: 0 },
  at_risk: { label: 'At risk', tone: 'warning', rank: 1 },
  on_track: { label: 'On track', tone: 'success', rank: 2 },
  unknown: { label: 'Not connected', tone: 'neutral', rank: 3 },
};

/** Needs you, then at risk, then on track, then not connected; the hub's order within each. */
export function orderRows(rows: readonly OverviewRow[]): OverviewRow[] {
  return rows.map((row, i) => ({ row, i })).sort((a, b) => HEALTH[a.row.health].rank - HEALTH[b.row.health].rank || a.i - b.i).map((x) => x.row);
}

/** The Projects view's one heading: "1 project needs you. 3 on track. 1 renewal is overdue". */
export function projectSentence(rows: readonly OverviewRow[], overdueRenewals = 0): string {
  const overdue = overdueRenewals === 1 ? '1 renewal is overdue' : `${overdueRenewals} renewals are overdue`;
  if (!rows.length) return overdueRenewals ? `No projects yet. ${overdue}` : 'No projects yet';
  const count = (h: ProjectHealth) => rows.filter((r) => r.health === h).length;
  const parts: string[] = [];
  const add = (n: number, one: string, many: string, rest: string) => {
    if (!n) return;
    parts.push(parts.length ? `${n} ${rest}` : plural(n, one, many));
  };
  add(count('needs_you'), 'project needs you', 'projects need you', 'need you');
  add(count('at_risk'), 'project at risk', 'projects at risk', 'at risk');
  add(count('on_track'), 'project on track', 'projects on track', 'on track');
  add(count('unknown'), 'project not connected', 'projects not connected', 'not connected');
  if (overdueRenewals) parts.push(overdue);
  else if (!count('needs_you') && !count('at_risk')) parts.push('Nothing needs you');
  return parts.join('. ');
}

/**
 * A project's health as the home uses it. Yardmaster's own features waiting on the owner are listed by the Features
 * view itself, so a managed project counts and shows here only for what else it needs: the hub sends that apart. That
 * holds only while the features shown cover the project (`scope` is every project, null, or this one); otherwise its
 * features are not on the page and it counts in full.
 */
export function homeHealth(row: OverviewRow, scope: string | null): { health: ProjectHealth; why: string } {
  const covered = scope === null || scope === row.project.yardProjectId;
  return (covered ? row.withoutFeatures : undefined) ?? { health: row.health, why: row.why };
}

/** Shared renewals as the hub sorted them: overdue ones need the owner, ones due within 3 days are worth a look. */
export function sharedRenewals(overview: PortfolioOverview | null): { overdue: Renewal[]; soon: Renewal[] } {
  return overview?.sharedRenewals ?? { overdue: [], soon: [] };
}

/** The projects and shared renewals the home lists under Needs you, counted once each beside the features. */
export function homeNeedCounts(overview: PortfolioOverview | null, scope: string | null): { projects: number; renewals: number } {
  if (!overview) return { projects: 0, renewals: 0 };
  return { projects: overview.rows.filter((r) => homeHealth(r, scope).health === 'needs_you').length, renewals: sharedRenewals(overview).overdue.length };
}

export const DEPLOYMENT_STATE: Record<DeploymentState, { label: string; tone: BadgeTone }> = {
  live: { label: 'Live', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  building: { label: 'Deploying', tone: 'info' },
  waiting: { label: 'Waiting for approval', tone: 'info' },
  replaced: { label: 'Replaced by a newer one', tone: 'neutral' },
  removed: { label: 'Removed', tone: 'neutral' },
  canceled: { label: 'Canceled', tone: 'neutral' },
  unknown: { label: 'Unrecognized state', tone: 'neutral' },
  unfinished: { label: 'Never finished', tone: 'neutral' },
};

/**
 * A deployment's state in plain words, the same whichever source recorded it. A state the page does not know is never
 * shown as healthy, and only a production deployment is called live: a working preview is "Ready". A state the page does
 * not know shows the provider's own word exactly as received, as the project's reason does.
 */
export function deploymentWords(d: Pick<Deployment, 'state' | 'providerState' | 'production'>): { text: string; tone: BadgeTone } {
  const known = Object.hasOwn(DEPLOYMENT_STATE, d.state) ? DEPLOYMENT_STATE[d.state] : null;
  if (!known || d.state === 'unknown') return { text: `Unrecognized state (${d.providerState})`, tone: 'neutral' };
  if (d.state === 'live' && !d.production) return { text: 'Ready', tone: known.tone };
  return { text: known.label, tone: known.tone };
}

/** Where it went: "Cloudflare (cloudflare-production)", "Vercel (Production)", or just the environment's name. */
export function deploymentWhere(d: Pick<Deployment, 'host' | 'environment'>): string | null {
  if (d.host && d.environment) return `${d.host} (${d.environment})`;
  return d.host ?? d.environment;
}

/** "Failed 3 hours ago on Cloudflare (cloudflare-production)", or "Ready 1 hour ago on Vercel (Preview)". */
export function deploymentSentence(d: Deployment, now: number): string {
  const where = deploymentWhere(d);
  return [deploymentWords(d).text, d.createdAt ? agoWords(d.createdAt, now) : null, where ? `on ${where}` : null].filter(Boolean).join(' ');
}

export const DEPLOYMENT_SOURCE: Record<Deployment['source'], string> = { github: 'From GitHub\'s deployment records.', vercel: 'From Vercel.' };

/**
 * Why the deployment shown is not a production one. "No production environment" only when GitHub's whole list of the
 * repository's environments has none; when that list was not read or was cut off (null), production may exist, and the
 * section's note says why it could not be confirmed.
 */
export function noProductionWords(data: Pick<DeploymentData, 'source' | 'productionEnvironments'>): string {
  if (data.productionEnvironments?.length === 0) return 'No production environment is recorded, so this is the latest deployment.';
  return data.source === 'github'
    ? 'No production deployment was found in GitHub\'s recent records. This is the latest deployment.'
    : 'No production deployment was found on Vercel, so this is the latest deployment.';
}

/** A workflow run's result (GitHub's conclusion or status) in plain words. */
export function runWords(state: string): { text: string; tone: BadgeTone } {
  switch (state) {
    case 'success': return { text: 'Passed', tone: 'success' };
    case 'failure': case 'startup_failure': return { text: 'Failed', tone: 'danger' };
    case 'timed_out': return { text: 'Timed out', tone: 'danger' };
    case 'cancelled': return { text: 'Canceled', tone: 'neutral' };
    case 'skipped': return { text: 'Skipped', tone: 'neutral' };
    case 'action_required': return { text: 'Needs action', tone: 'warning' };
    case 'in_progress': return { text: 'Running', tone: 'info' };
    case 'queued': case 'waiting': case 'pending': case 'requested': return { text: 'Waiting to run', tone: 'info' };
    default: return { text: 'Finished', tone: 'neutral' };
  }
}

export function reviewWords(pr: Pick<GitHubPullRequest, 'reviewDecision' | 'waitingForReview'>): string | null {
  if (pr.reviewDecision === 'approved') return 'Approved';
  if (pr.reviewDecision === 'changes_requested') return 'Changes requested';
  return pr.reviewDecision === 'review_required' || pr.waitingForReview ? 'Waiting for review' : null;
}

export const CHECKS: Record<CheckState, { text: string; tone: BadgeTone } | null> = {
  passing: { text: 'Checks passing', tone: 'success' },
  failing: { text: 'Checks failing', tone: 'danger' },
  pending: { text: 'Checks running', tone: 'info' },
  none: null,
};

export const CHAT_STATE: Record<ChatState, { label: string; tone: BadgeTone }> = {
  needs_you: { label: 'Needs you', tone: 'warning' },
  working: { label: 'Working', tone: 'info' },
  idle: { label: 'Idle', tone: 'neutral' },
  error: { label: 'Error', tone: 'danger' },
};
export const CHAT_APP: Record<ChatApp, string> = { codex: 'Codex', t3: 'T3 Code' };

/** Chats for the home screen: working or waiting, the ones waiting first, then the newest, at most 12. */
/** Chats where an agent is at work. One that waits for an answer is the owner's turn, not work in progress. */
export const busyChats = (section: ChatSection | null): PortfolioChat[] =>
  section?.state === 'ready' ? activeChats(section.chats).filter((chat) => chat.state === 'working') : [];

export function activeChats(chats: readonly PortfolioChat[]): PortfolioChat[] {
  return chats.filter((c) => c.state === 'working' || c.state === 'needs_you')
    .map((c, i) => ({ c, i }))
    .sort((a, b) => (a.c.state === 'needs_you' ? 0 : 1) - (b.c.state === 'needs_you' ? 0 : 1) || (b.c.updatedAt ?? 0) - (a.c.updatedAt ?? 0) || a.i - b.i)
    .slice(0, 12).map((x) => x.c);
}

// ---------- links ----------

/**
 * Addresses from the hub become links only with a scheme the page expects: https for GitHub and Vercel, and the
 * Codex and T3 Code thread schemes for "Open". Anything else is shown as text.
 */
export function safeLink(url: string | null | undefined, schemes: readonly string[] = ['https://']): string | null {
  if (typeof url !== 'string' || !schemes.some((s) => url.startsWith(s))) return null;
  try { new URL(url); return url; } catch { return null; }
}
export const CHAT_LINK_SCHEMES = ['https://', 'codex://threads/', 't3-thread://v2/'] as const;

// ---------- renewals ----------

const pad = (n: number) => String(n).padStart(2, '0');
/** YYYY-MM-DD for a day picked on this computer. */
export const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export function dayOf(iso: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

/** "Dec 12", with the year when it is not this year. */
export function dateWords(iso: string, now: number): string {
  const d = dayOf(iso);
  if (!d) return iso;
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString([], sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "today", "tomorrow", "in 3 days", "overdue by 2 days". */
export function dueWords(days: number): string {
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days > 1) return `in ${days} days`;
  return `overdue by ${plural(-days, 'day', 'days')}`;
}

export const INTERVAL: Record<RenewalInterval, string> = { monthly: 'Monthly', yearly: 'Yearly', 'one-time': 'One time' };

/** "$20", "$4.50", "€9". Whole amounts drop their cents. */
export function money(amount: number, currency: string): string {
  const whole = Number.isInteger(amount);
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 }).format(amount);
  } catch { return `${amount} ${currency}`; }
}

// ---------- the hub's refusals ----------

/**
 * A refusal that a setting can lift ends with "Setting name: <key>", or "<key> (or <other key>)" when either works; the
 * page keeps the key behind Details.
 */
export function splitSetting(text: string): { text: string; setting: string | null } {
  const m = /^([\s\S]*?)\s*Setting name: (\S+(?: \(or \S+\))?)$/.exec(text);
  return m ? { text: m[1] ?? text, setting: m[2] ?? null } : { text, setting: null };
}

export interface Refusal { text: string; fields: Record<string, string> }

/**
 * The hub refuses bad input as "Invalid input for <method>: ✖ <message> → at <field>". The messages are written for
 * people, so they are shown as they are, beside the field they name.
 */
export function refusal(message: string): Refusal {
  const m = /^Invalid input for [\w.]+: ([\s\S]*)$/.exec(message);
  if (!m) return { text: message, fields: {} };
  const fields: Record<string, string> = {};
  const texts: string[] = [];
  let last: string | null = null;
  for (const raw of (m[1] ?? '').split('\n')) {
    const line = raw.trim();
    if (line.startsWith('✖')) { last = line.replace(/^✖\s*/, ''); texts.push(last); continue; }
    const at = /^→ at (\w+)/.exec(line);
    if (at?.[1] && last !== null && !(at[1] in fields)) fields[at[1]] = last;
  }
  return { text: texts.join(' ') || message, fields };
}
