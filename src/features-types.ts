/**
 * The Features view contract, shared by the hub and the dashboard. No imports: the page bundles this file as is.
 *
 * A feature is what a person will be able to do once the work is finished. Tasks are its pieces. Stage and flags are
 * always computed from stored task state by the functions below; nothing an agent writes can set them.
 */

export const FEATURE_STAGES = ['planned', 'building', 'checking', 'ready', 'finished'] as const;
export type FeatureStage = (typeof FEATURE_STAGES)[number];

export const STAGE_LABEL: Record<FeatureStage, string> = {
  planned: 'Planned',
  building: 'Being built',
  checking: 'Being checked',
  ready: 'Ready for your OK',
  finished: 'Finished',
};

/** A flag sits on top of the stage, so a stage name can never hide a failure. Listed most urgent first. */
export const FEATURE_FLAGS = ['needs_you', 'stuck', 'slow', 'paused'] as const;
export type FeatureFlag = (typeof FEATURE_FLAGS)[number];

export const FLAG_LABEL: Record<FeatureFlag, string> = {
  needs_you: 'Needs you',
  stuck: 'Stuck',
  slow: 'Slow',
  paused: 'Paused',
};

/** Why a piece waits on the owner. Mirrors the board's attention kinds. */
export type PieceWait = 'approval' | 'question' | 'stuck' | 'scope' | 'failure' | 'other' | 'place';

/** The stored facts a piece's stage is computed from. Field names follow the board row, not the database. */
export interface PieceFacts {
  status: 'queued' | 'running' | 'verifying' | 'ready' | 'merging' | 'done' | 'needs_human' | 'failed' | 'canceled';
  /** Phase of the latest run, or null before the first run. */
  phase: string | null;
  attempts: number;
  /** True when the task waits for the owner's approval before it is added to the project. */
  needsApproval: boolean;
  /** True when a finished attempt was sent back: a retry note, a rebase, a conflict round or review feedback. */
  reworked: boolean;
}

const CHECK_PHASES = new Set(['verify', 'review_wait', 'review']);

/**
 * One piece's stage. `dropped` means it no longer counts toward the feature (canceled, or it lost a race).
 * A stopped or failed piece keeps the stage it had reached; the flag says it is stopped.
 */
export function pieceStage(facts: PieceFacts): FeatureStage | 'dropped' {
  const phase = (facts.phase ?? '').split(':')[0] ?? '';
  switch (facts.status) {
    case 'canceled': return 'dropped';
    case 'done': return 'finished';
    case 'queued': return facts.attempts === 0 && !facts.reworked ? 'planned' : 'building';
    case 'verifying': return 'checking';
    case 'running': return CHECK_PHASES.has(phase) ? 'checking' : 'building';
    case 'ready': return facts.needsApproval ? 'ready' : 'checking';
    case 'merging': return 'checking';
    case 'needs_human':
    case 'failed': return CHECK_PHASES.has(phase) ? 'checking' : 'building';
  }
}

/**
 * A feature's stage from its pieces. Dropped pieces are ignored. With every counted piece finished the feature is
 * finished; with every unfinished piece waiting for approval it is ready; otherwise the stage is the earliest one
 * any started piece is in, and a feature with some pieces finished is never shown as only planned.
 */
export function featureStage(stages: readonly (FeatureStage | 'dropped')[]): FeatureStage | 'dropped' {
  const counted = stages.filter((s): s is FeatureStage => s !== 'dropped');
  if (!counted.length) return 'dropped';
  if (counted.every(s => s === 'finished')) return 'finished';
  const open = counted.filter(s => s !== 'finished');
  if (open.every(s => s === 'ready')) return 'ready';
  if (open.includes('building')) return 'building';
  if (open.includes('checking')) return 'checking';
  return counted.includes('finished') || open.includes('ready') ? 'building' : 'planned';
}

export interface FeaturePiece {
  taskId: string;
  /** The task's short title. */
  title: string;
  stage: FeatureStage | 'dropped';
  /** Set when this piece is stopped and waits on the owner. */
  wait: PieceWait | null;
  /** When the piece started waiting on the owner (approval or a stop), or null. */
  waitingSince: number | null;
  /** The stop's reason or the agent's question in the task's own words, or null. */
  why: string | null;
  /** What the piece is doing now in plain words ("Coding", "Running checks"), or null when idle or finished. */
  step: string | null;
  attempts: number;
  reworked: boolean;
  cost: number;
  createdAt: number;
  finishedAt: number | null;
  /** True when a screenshot from this piece's device or browser check can be read with features.screenshot. */
  hasScreenshot: boolean;
}

export interface FeatureRow {
  /** A stored feature's id, or `task:<taskId>` for a task that belongs to no feature. */
  id: string;
  projectId: string;
  projectName: string;
  /** What a person will be able to do. For an ungrouped task, its short title. */
  name: string;
  /** One sentence on what the owner will see when it is finished, or null. */
  outcome: string | null;
  /** False when `name` is a task title standing in for a feature name. */
  named: boolean;
  stage: FeatureStage;
  flags: FeatureFlag[];
  /** One plain sentence explaining the first flag, or null. */
  why: string | null;
  /** Counted pieces only: dropped pieces and extra race copies are left out. */
  piecesDone: number;
  piecesTotal: number;
  pieces: FeaturePiece[];
  /** Finished pieces counted in `piecesDone` but left out of `pieces`, which keeps only the most recent ones. */
  piecesOmitted?: number;
  startedAt: number;
  updatedAt: number;
  /** When the last counted piece finished, once all are finished. */
  finishedAt: number | null;
  /** When the finished work was added to the owner's own branch with `ym land`, or null. */
  landedAt: number | null;
  /** The oldest moment any piece started waiting on the owner, or null. */
  waitingSince: number | null;
  cost: number;
  /** The piece whose screenshot represents the feature, or null. */
  screenshotTaskId: string | null;
}

export interface FeatureList {
  generatedAt: number;
  features: FeatureRow[];
  /** Finished features older than this many days are left out. */
  finishedDays: number;
}

/** Rolling seven-day windows ending now; index 0 is the oldest. */
export interface ScorecardWeek { start: number; end: number; finished: number }

interface CostBucket { runs: number; usd: number }

export interface UsageCoverage {
  runs: number;
  /** Mixed runs have one stored total. Their reported and estimated parts cannot be recovered. */
  cost: { reported: CostBucket; estimated: CostBucket; mixed: CostBucket; local: CostBucket; unknown: CostBucket };
  /** Zero is also the storage default for missing counts. Only positive counts prove coverage. */
  tokens: { withInput: number; withOutput: number; withBoth: number };
  unfinished: number;
  /** Completions missing an implementation run or with work outside this window. */
  incompleteTasks: number;
}

export interface Scorecard {
  generatedAt: number;
  weeks: ScorecardWeek[];
  /** Start-to-finish time of features finished in the last 28 days, in milliseconds. */
  startToFinish: { median: number | null; low: number | null; high: number | null; sample: number };
  waitingOnYou: { count: number; oldestSince: number | null };
  /** Share of features finished in the last 28 days whose every piece passed on its first attempt, 0 to 1. */
  firstTry: { rate: number | null; sample: number };
  /** Attempts and reviews of the counted pieces of features finished in 28 days. Null for incomplete histories. */
  costPerFinished: number | null;
  /** Older hubs divided all spend by the finished count and omitted this flag. */
  costPerFinishedEstimated?: boolean;
  /** Spend in the last 28 days on work that was canceled, failed or redone. */
  thrownAway: { usd: number; share: number | null };
  /** Recorded subtotal for all runs, including planning and unfinished work. Older hubs omit coverage. */
  spent: number;
  coverage?: UsageCoverage;
  /** True when any cost in the window is an estimate rather than a metered amount. */
  estimated: boolean;
}

export interface DigestItem { featureId: string; name: string; projectName: string; at: number; why?: string | null }

/** What changed after `since`, as facts read from stored task times. Sentences are composed on the page. */
export interface Digest {
  since: number;
  generatedAt: number;
  finished: DigestItem[];
  /** Started waiting on the owner after `since` and still waiting. */
  needsYou: DigestItem[];
  /** Stopped or failed after `since` and still stopped. */
  stuck: DigestItem[];
  /** First piece created after `since`. */
  started: DigestItem[];
}

export type FeatureScreenshot =
  | { state: 'ready'; dataUri: string; capturedAt: number | null; label: string | null }
  | { state: 'unavailable'; reason: 'none' | 'remote' | 'missing' | 'too-large' };

export const FEATURE_NAME_MAX = 120;
export const FEATURE_OUTCOME_MAX = 240;

/** Two names are the same feature when they match after trimming, collapsing spaces and lowercasing. */
export function featureNameKey(name: string): string {
  return name.replace(/\s+/g, ' ').trim().toLowerCase();
}
