import type { TaskStatus } from './types.ts';

/** A claim without a report for this long may be given to someone else, once its processes are known to have stopped. */
export const LEASE_MS = 90_000;

/** Shared authorization fence; caller-supplied statuses never broaden it. */
export const WORKER_ACTIVE_STATUSES: TaskStatus[] = ['running', 'verifying', 'ready'];
export const WORKER_FINALIZE_STATUSES: TaskStatus[] = [...WORKER_ACTIVE_STATUSES, 'canceled', 'needs_human'];
