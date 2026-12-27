import type { UsageCoverage } from '../../../src/features-types';
import type { MachineUse } from '../../../src/machine-uses';

// The hub's answers, as the dashboard reads them. Fields added in 0.9.9 are optional so an older hub still renders.

export type TaskStatus = 'queued' | 'running' | 'verifying' | 'ready' | 'merging' | 'done' | 'needs_human' | 'failed' | 'canceled';
export type AttentionKind = 'approval' | 'question' | 'stuck' | 'scope' | 'failure' | 'other' | 'place';
export type WarningKind = 'integration_hold' | 'slow_progress' | 'queue_stall' | 'budget';

export interface Project { id: string; name: string; base?: string }

export interface ActiveTask {
  id: string;
  projectId?: string;
  title: string;
  status: TaskStatus;
  native?: boolean;
  label?: string;
  agent?: string | null;
  model?: string | null;
  assignee?: string | null;
  cost?: number | null;
  budget?: number | null;
  attempt?: number;
  maxAttempts?: number;
  phase?: string | null;
  createdAt?: number | null;
  startedAt?: number | null;
  readyAt?: number | null;
  needsApproval?: boolean;
  lastActivity?: string | null;
  asking?: string | null;
  waiting?: string | null;
  scope?: string[];
  /** The feature this task is a piece of. Sent by hubs with the Features view. */
  featureId?: string | null;
}

export interface AttentionItem {
  id: string;
  projectId?: string;
  title: string;
  status: TaskStatus;
  native?: boolean;
  headSha?: string | null;
  why: string;
  /** Why finished work cannot be added yet, even when it is approved. */
  waiting?: string | null;
  kind?: AttentionKind;
  question?: string | null;
  featureId?: string | null;
  /** The rest is missing from hubs before 0.15. */
  since?: number | null;
  summary?: string | null;
  /** Open tasks that start only after this one. */
  blocks?: number;
  /** What was checked besides the agent's own word. Only for finished work. */
  proof?: { checks: boolean; review: boolean } | null;
}

export interface DoneTask { id: string; projectId?: string; landedAt?: number | null; /** The pull request it went out with. */ sentUrl?: string | null; title: string; summary?: string | null; cost?: number | null; finishedAt?: number | null; featureId?: string | null }
export interface CanceledTask { id: string; title: string; cost?: number | null; finishedAt?: number | null; featureId?: string | null }

export interface Machine {
  id?: string;
  name: string;
  online: boolean;
  isHub?: boolean;
  agents: string[];
  running: number;
  maxParallel: number;
  diskFreeGb?: number | null;
  worktreesGb?: number | null;
  /** The rest is missing from older hubs. */
  lastSeenAt?: number;
  platform?: string | null;
  version?: string | null;
  outdated?: boolean;
  /** Why it is not starting new work. */
  holding?: string | null;
  /** What a joined computer may do. Null for the hub and for a computer that uses the owner's own token. */
  may?: MachineUse[] | null;
  /** Tasks that its agents add may run on the other computers without asking the owner. */
  elsewhere?: boolean;
  /** It has a copy of the project in view. */
  hasProject?: boolean;
}

/** What the hub made for another computer. Without a link, `linkProblem` says what is missing. */
export interface MachineInvite {
  link: string | null;
  linkProblem: string | null;
  projects: { id: string; name: string }[];
  invitation: { expiresAt: number; may?: MachineUse[] };
}

export interface Warning { taskId: string | null; message: string; since?: number; kind?: WarningKind; detail?: string | null }

export interface PausedProject { id: string; name: string; by: string; since: number }

export interface Board {
  projects: Project[];
  active: ActiveTask[];
  queuedTotal?: number;
  queueAfter?: QueueCursor | null;
  attention: AttentionItem[];
  recentDone: DoneTask[];
  /** Sent by hubs from 0.9.10 on. */
  recentCanceled?: CanceledTask[];
  spentToday: number;
  usageToday?: UsageCoverage['cost'];
  dailyBudget: number | null;
  dailyBudgetProject?: { id: string; name: string } | null;
  machines: Machine[];
  paused: { paused: boolean; by?: string | null; scope?: 'all' | 'project' | null; since?: number | null };
  pausedProjects?: PausedProject[];
  warnings: Warning[];
  budgetRunsOutAt?: number | null;
  sessions: { id: string; agent?: string | null; cwd?: string | null }[];
}

export interface QueueCursor { createdAt: number; id: string }
export interface QueuePage { items: ActiveTask[]; next: QueueCursor | null }

export interface RegistryEntry {
  id: string;
  source: string;
  state: string;
  status?: string | null;
  agent?: string | null;
  model?: string | null;
  role?: string | null;
  phase?: string | null;
  effort?: string | null;
  effortSource?: string | null;
  pid?: number | null;
  machineId?: string | null;
  machineName?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  sessionId?: string | null;
  processStartedAt?: number | null;
  generation?: number | null;
  lastActivity?: string | null;
  lastSeenAt?: number | null;
  freshness?: string | null;
  online?: boolean | null;
  exitUnconfirmed?: boolean;
  launchFingerprint?: string | null;
  utilityChildren?: { command?: string; token?: string; state: string; pid: number | null }[] | null;
  utilityChildrenTruncated?: boolean;
  usage?: { provenance: string; costUsd: number; tokensIn: number; tokensOut: number } | null;
  cache?: { readTokens: number | null; writeTokens: number | null } | null;
  capabilities?: { inspect?: boolean; requestStop?: boolean; nativeStop?: boolean };
}

export interface Registry {
  generatedAt?: number;
  entries: RegistryEntry[];
  coverage?: { historyLimit?: number; unknownSignals?: string[]; sessionsTruncated?: boolean; machinesTruncated?: boolean };
}

export interface YardEvent { id: number; ts: number; level: string; message: string; project_id?: string | null; task_id?: string | null; kind?: string }

export interface Run {
  role: string;
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
  phase?: string | null;
  verdict?: string | null;
  touched?: string[];
  lessons?: unknown[];
  usage_provenance?: string | null;
  cost_estimated?: boolean | number;
}

export interface TaskRecord {
  id: string;
  title: string;
  status: TaskStatus;
  native_handoff?: string | null;
  /** Added on a joined computer, and waiting for the owner to let it run on another one. */
  place_pending?: boolean;
  /** The joined computer whose agent added it. */
  origin_machine?: string | null;
  prompt?: string | null;
  scope: string[];
  scope_inferred?: boolean | number;
  attempts: number;
  max_attempts: number;
  cost_usd: number;
  budget_usd?: number | null;
  attention?: string | null;
  last_error?: string | null;
  summary?: string | null;
  started_at?: number | null;
  finished_at?: number | null;
  ready_at?: number | null;
  branch?: string | null;
  base_sha?: string | null;
  head_sha?: string | null;
  worktree?: string | null;
  project_id?: string;
  agent?: string | null;
  policies?: string[] | null;
  race_group?: string | null;
}

export interface DeviceEvidence {
  requirement: 'simulator' | 'physical' | string;
  commit?: string | null;
  status: { code: string; simulator: string; physical: string; overall: string };
  device?: { kind: string; model: string; runtime: string; createdByYardmaster?: boolean } | null;
  lease?: { cleanup?: string } | null;
  artifact?: { path: string; sha256: string; source?: string; builtFromCommit?: string | null } | null;
  deviceApp?: { bundleId: string; name?: string | null; version?: string | null; build?: string | null; installedByRun?: boolean } | null;
  checks: { name: string; status: string }[];
  omitted?: { path: string; reason: string }[];
  summary: string;
}

export interface TaskDetail {
  task: TaskRecord;
  runs: Run[];
  deps: { id: string; title: string; status: TaskStatus }[];
  label: string;
  waiting?: string | null;
  events?: { id: number; ts: number; message: string }[];
  devices?: { evidence: DeviceEvidence; receiptPath: string | null; recordedAt?: number }[];
}

export interface DiffFile { path: string; added: number | null; removed: number | null }
export interface TaskDiff { source: string | null; files: DiffFile[]; patch: string; truncated: boolean; note: string | null }

export interface CleanItem {
  kind?: string;
  target?: string;
  reason: string;
  project?: string;
  bytes?: number;
  worktree?: string;
}

export interface CleanPlan {
  planId?: string;
  remove: CleanItem[];
  keep: CleanItem[];
}
