export const T3_OVERVIEW_MAX_AGE_MS = 30 * 60_000;

export type T3ActionState = 'working' | 'blocked' | 'done' | 'follow-up' | 'unknown';

export interface T3Project {
  id: string;
  title: string;
}

export interface T3Thread {
  id: string;
  projectId: string;
  title: string;
  link: string | null;
  runState: string;
  settled: boolean;
  pinned: boolean;
  updatedAt: string;
  openPullRequestCount: number;
}

export interface T3NextAction {
  threadId: string;
  priority?: number | 'urgent' | 'high' | 'medium' | 'normal' | 'low' | 'P0' | 'P1' | 'P2' | 'P3' | null;
  goal?: string | null;
  state: T3ActionState;
  owner?: string | null;
  nextAction?: string | null;
  blocker?: string | null;
  recommendation?: string | null;
  evidence?: string | string[] | null;
  verifiedAt?: string | null;
}

export interface T3OverviewSnapshot {
  version: 1;
  generatedAt: string;
  projects: T3Project[];
  threads: T3Thread[];
  nextActions: T3NextAction[];
}

export type T3Overview =
  | { state: 'unavailable'; reason: 'missing' | 'invalid' | 'oversize' | 'private-file' }
  | (T3OverviewSnapshot & {
      state: 'ready' | 'stale';
      source: 'import' | 'live';
      reason?: 'expired' | 'unreachable';
    });

export function t3ActionState(thread: T3Thread, annotation?: T3NextAction): T3ActionState {
  if (!annotation) return 'unknown';
  if (annotation.state === 'done' && annotation.blocker) return thread.settled ? 'follow-up' : 'blocked';
  if (thread.settled && (annotation.state === 'blocked' || annotation.state === 'working')) return 'follow-up';
  return annotation.state;
}
