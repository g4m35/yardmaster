/**
 * The Projects view contract shared by the hub and the dashboard. Dependency-free on purpose: the page imports it.
 * Every provider section says plainly whether it has data, is turned off, or failed; nothing is guessed.
 */

export interface SectionOff {
  state: 'off';
  /** One plain sentence on how to turn it on. */
  reason: string;
}
export interface SectionError {
  state: 'error';
  message: string;
}
export type Ready<T extends object> = { state: 'ready'; fetchedAt: number } & T;
export type Section<T extends object> = Ready<T> | SectionOff | SectionError;

// ---------------- projects ----------------

export interface VercelLink {
  projectId: string;
  teamId: string | null;
  name: string;
}

export type StackKind = 'app' | 'api' | 'data' | 'service' | 'deploy' | 'source';

export interface StackService {
  name: string;
  role: string;
  kind: StackKind;
  /** Which files (relative to the project folder) or facts proved this service. */
  evidence: string[];
}

export interface StackScan {
  services: StackService[];
  /** Manifest files that were read, relative to the project folder. */
  files: string[];
  /** Files or folders that could not be read, relative to the project folder. */
  unreadable: string[];
  /** The folder limit was reached, so deeper parts of the project were not looked at. */
  truncated: boolean;
  scannedAt: number;
}

export interface PortfolioProject {
  id: string;
  name: string;
  /** The real folder, for the hub's own use. The page shows `pathLabel` instead. */
  path: string | null;
  /** The folder as the page shows it: "~/dev/site" inside the home folder, otherwise only the folder's name. */
  pathLabel: string | null;
  /** "owner/name" on GitHub. */
  repo: string | null;
  vercel: VercelLink | null;
  /** Set when the project is one Yardmaster manages; such projects are listed automatically. */
  yardProjectId: string | null;
  addedAt: number;
  /**
   * Null until a local folder is scanned (projects added by GitHub repository only have none). A project Yardmaster
   * manages is scanned in the background shortly after it is first listed.
   */
  stack: StackScan | null;
  /** Why the first scan of the folder did not work, as a sentence for the page. Kept only while the hub runs. */
  stackProblem?: string;
}

export interface DiscoveredFolder {
  path: string;
  /** The folder as the page shows it, like PortfolioProject.pathLabel. */
  label: string;
  name: string;
  modifiedAt: number;
}

export interface DiscoveredRepo {
  repo: string;
  name: string;
  private: boolean;
  pushedAt: string | null;
}

export interface DiscoverResult {
  folders: DiscoveredFolder[];
  repos: Section<{ repos: DiscoveredRepo[] }>;
  /** Allowed folders Yardmaster may not read, such as "~/Documents" before macOS allows it. Absent from older hubs. */
  unreadableRoots?: string[];
}

// ---------------- GitHub ----------------

export type BuildTone = 'good' | 'bad' | 'neutral';

export interface WorkflowRunSummary {
  id: number;
  title: string;
  state: string;
  branch: string | null;
  url: string;
  createdAt: string;
}

export interface BuildHealth {
  branch: string;
  /** False when some active workflow has no recent run on the branch, so a pass cannot be claimed. */
  coverageComplete: boolean;
  runs: WorkflowRunSummary[];
  tone: BuildTone;
  label: string;
}

export interface GitHubIssue {
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  labels: string[];
}

export type ReviewDecision = 'approved' | 'changes_requested' | 'review_required' | 'none';
/** The combined state of a pull request's latest commit checks. */
export type CheckState = 'passing' | 'failing' | 'pending' | 'none';

export interface GitHubPullRequest {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  draft: boolean;
  reviewDecision: ReviewDecision;
  checks: CheckState;
  /** Not a draft and still waiting on a review. */
  waitingForReview: boolean;
}

export interface RecentWorkflowRun extends WorkflowRunSummary {
  event: string | null;
}

export interface GitHubData {
  repo: string;
  defaultBranch: string | null;
  build: Section<BuildHealth>;
  /** GitHub's deployment records for the repository: what Vercel's GitHub app and deploy workflows report. */
  deployments: DeploymentSection;
  openIssueCount: number;
  /** The 50 most recently updated open issues. */
  issues: GitHubIssue[];
  openPullRequestCount: number;
  /** Up to 100 open pull requests, most recently updated first. */
  pullRequests: GitHubPullRequest[];
  pullRequestsTruncated: boolean;
  recentRuns: Section<{ runs: RecentWorkflowRun[] }>;
}

export type GitHubSection = Section<GitHubData>;

// ---------------- deployments ----------------

/** Where the records came from: Vercel's API (a linked Vercel project and a token) or GitHub's deployment records. */
export type DeploymentSource = 'vercel' | 'github';
/** Where the site is hosted, named only when the record says so plainly; otherwise null. */
export type DeploymentHost = 'Vercel' | 'Cloudflare' | 'Netlify' | 'GitHub Pages';
/**
 * A deployment's state in plain terms, the same for every source. "replaced" means a newer deployment took its place;
 * "unknown" is a state Yardmaster does not recognize and is never counted as healthy; "unfinished" is a deployment left
 * deploying or waiting for more than a day, which never reported back and so says nothing about the live site.
 */
export type DeploymentState = 'live' | 'failed' | 'building' | 'waiting' | 'replaced' | 'removed' | 'canceled' | 'unknown' | 'unfinished';

export interface Deployment {
  id: string;
  source: DeploymentSource;
  host: DeploymentHost | null;
  /** The environment as recorded: "Production", "Preview", "cloudflare-production", "Production – web". */
  environment: string | null;
  /**
   * The environment's name has "prod" or "production" as a whole word and no non-production word (preview, staging,
   * dev, test and the like), or it is GitHub Pages' "github-pages". Decided on the full name; `environment` may be
   * shortened for display.
   */
  production: boolean;
  state: DeploymentState;
  /** The source's own word for the state (READY, FAILURE, ...), shown when the state is unknown. */
  providerState: string;
  branch: string | null;
  /** First line of the commit message when known, otherwise a short description. */
  title: string;
  createdAt: number | null;
  /** The deployment's log or page: GitHub, Vercel, Netlify or Cloudflare only. */
  url: string | null;
  /** The deployed site, only on a host's own address (vercel.app, workers.dev, pages.dev, netlify.app, github.io). */
  siteUrl: string | null;
}

export interface DeploymentData {
  source: DeploymentSource;
  /** The production status that decides health: the worst of `production`, or null when nothing went to production. */
  latestProduction: Deployment | null;
  /**
   * The latest deployment of each production environment that deployed in the last 30 days (or the newest one when none
   * did), worst first: failed, then unknown, then waiting or deploying, then live, then canceled, removed, replaced and
   * unfinished, which say nothing bad about the site. Vercel's "Skipped" records are not deployments and never count.
   */
  production: Deployment[];
  /** The newest deployment of any environment, shown when nothing went to production. Never raises health. */
  latest: Deployment | null;
  /** The 10 most recent deployments of any kind, newest first. */
  deployments: Deployment[];
  /**
   * The production environments the repository lists on GitHub, whether or not a deployment of each was found. Null when
   * the set is unknown: the list was not read (Vercel, or GitHub did not answer it), or it was cut off because the
   * repository has more environments than Yardmaster reads. Empty means the repository has no production environment.
   */
  productionEnvironments: string[] | null;
  /**
   * Plain sentences about what could not be read, shown beside the deployments (such as Vercel failing), or null. A
   * setting's name may end it, which the page keeps behind Details; the project's reason carries only the fixed sentences.
   */
  note: string | null;
}

export type DeploymentSection = Section<DeploymentData>;

// ---------------- Vercel ----------------

export interface VercelProjectChoice {
  id: string;
  name: string;
  teamId: string | null;
  repo: string | null;
}

export type VercelProjectsSection = Section<{ projects: VercelProjectChoice[] }>;

// ---------------- chats ----------------

export type ChatApp = 'codex' | 't3';
/** "working" means the chat was active recently; it is not proof that a task is running right now. */
export type ChatState = 'working' | 'needs_you' | 'idle' | 'error';
export type ChatActionState = 'working' | 'blocked' | 'done' | 'follow-up' | 'unknown';

export interface PortfolioChat {
  id: string;
  app: ChatApp;
  title: string;
  state: ChatState;
  updatedAt: number | null;
  projectId: string | null;
  matchedBy: 'repo' | 'folder' | null;
  openUrl: string | null;
  /** From the T3 overview snapshot, when one is present and fresh. */
  goal?: string | null;
  nextAction?: string | null;
  blocker?: string | null;
  actionState?: ChatActionState;
}

export type ChatSourceStatus =
  | { state: 'ready'; count: number }
  | { state: 'missing' }
  | { state: 'error'; message: string };

export type ChatSection =
  | Ready<{ chats: PortfolioChat[]; sources: Record<ChatApp, ChatSourceStatus>; includesUnmatched: boolean }>
  /** Chat reading is on but the first read has not finished; ask again in a few seconds. */
  | { state: 'loading' }
  | SectionOff
  | SectionError;

// ---------------- renewals ----------------

export const RENEWAL_CURRENCIES = ['USD', 'CAD', 'EUR', 'GBP', 'AUD', 'JPY', 'INR'] as const;
export type RenewalCurrency = (typeof RENEWAL_CURRENCIES)[number];
export type RenewalInterval = 'monthly' | 'yearly' | 'one-time';

export interface Renewal {
  id: string;
  name: string;
  amount: number;
  currency: RenewalCurrency;
  /** YYYY-MM-DD. For monthly and yearly renewals whose saved date has passed, the next date still to come. */
  nextDue: string;
  /** The most recent due date that has passed, when nextDue was rolled forward. */
  lastDue: string | null;
  interval: RenewalInterval;
  /** Null for a renewal shared by every project. */
  projectId: string | null;
  notes: string;
  /** Optional https:// or http:// link to this subscription's billing or dashboard page. */
  url?: string;
  /** A suggested link may open the dashboard, but must not prefill the editable URL. */
  urlInferred?: boolean;
  updatedAt: number;
  /** Whole days from today to nextDue (negative for a one-time renewal that has passed). */
  dueInDays: number;
}

export interface RenewalInput {
  id?: string;
  name: string;
  amount: number;
  currency: string;
  nextDue: string;
  interval: RenewalInterval;
  projectId: string | null;
  notes?: string;
  url?: string;
}

export interface MonthlyTotal {
  currency: RenewalCurrency;
  /** Monthly renewals plus a twelfth of yearly ones; one-time renewals are left out. */
  perMonth: number;
}

export interface RenewalsResult {
  renewals: Renewal[];
  monthlyTotals: MonthlyTotal[];
}

export interface DetectedSubscription {
  id: string;
  name: string;
  category: string;
  suggestedAmount: number;
  currency: RenewalCurrency;
  interval: RenewalInterval;
  nextDue: string;
  /** 'rdap' when the expiration date came from live public domain registry data; 'estimated' otherwise. */
  dateSource?: 'rdap' | 'estimated';
  /** Specific project when only one project uses this service; null means Shared. */
  projectId: string | null;
  projectNames: string[];
  evidence: string;
  pricingNote: string;
  billingUrl: string;
}

export interface DetectRenewalsResult {
  suggestions: DetectedSubscription[];
  skippedCount: number;
  dismissedCount: number;
}

// ---------------- overview ----------------

export type ProjectHealth = 'needs_you' | 'at_risk' | 'on_track' | 'unknown';

export interface OverviewRow {
  project: PortfolioProject;
  build: Section<{ tone: BuildTone; label: string; branch: string; url?: string | null; runTitle?: string | null; runId?: number | null }>;
  github: Section<{ openIssues: number; openPullRequests: number; waitingForReview: number }>;
  deployment: Section<Pick<DeploymentData, 'source' | 'latestProduction' | 'latest'>>;
  /** Null when chat reading is off or has not finished its first read. */
  chats: { working: number; needsYou: number; errors?: number } | null;
  /** The next renewal due within 14 days. */
  nextRenewal: Renewal | null;
  health: ProjectHealth;
  why: string;
  /**
   * The health without Yardmaster's own features waiting on the owner, which the Features view lists itself. Set only
   * when such features decided `health`, so the home neither repeats them as a project line nor counts them twice.
   */
  withoutFeatures?: { health: ProjectHealth; why: string };
}

export interface DomainUptime {
  host: string;
  url: string;
  ok: boolean;
  status: number | null;
  latencyMs: number | null;
  sslExpiresOn: string | null;
  sslDaysLeft: number | null;
  error: string | null;
  checkedAt: number;
}

export interface MachineCapacity {
  id: string;
  name: string;
  online: boolean;
  cpuPct: number | null;
  memPct: number | null;
  load1: number | null;
  cores: number | null;
  atLimit: boolean;
  activeJobs: number | null;
  note: string | null;
}

export interface CapacitySnapshot {
  machines: MachineCapacity[];
  checkedAt: number;
}

export interface PortfolioOverview {
  rows: OverviewRow[];
  /**
   * Renewals shared by every project that are overdue (they need the owner, like an overdue renewal of a project) or
   * due within 3 days (worth a look), each soonest first. The hub decides; the page does not read due dates itself.
   */
  sharedRenewals: { overdue: Renewal[]; soon: Renewal[] };
  generatedAt: number;
}

export interface ProjectDetail {
  project: PortfolioProject;
  github: GitHubSection;
  /**
   * From Vercel when a linked project's read succeeds, otherwise from GitHub's deployment records (with a note when a
   * Vercel read failed). Replaces `vercel` from 0.10.0.
   */
  deployments: DeploymentSection;
  chats: ChatSection;
  renewals: Renewal[];
  uptime?: DomainUptime[];
  health: ProjectHealth;
  why: string;
}

// ---------------- connections ----------------

export interface Connection {
  connected: boolean;
  /** One plain sentence: what is connected, or what to do to connect. Never a token. */
  detail: string;
  /** The exact command to run in Terminal to connect, shown with a copy button. Absent from older hubs. */
  command?: string;
  /** The setting or environment variable behind the sentence, kept out of the sentence itself. Absent from older hubs. */
  setting?: string;
}

export interface Connections {
  github: Connection;
  vercel: Connection;
  chats: Connection;
  unmatchedChats: Connection;
}
