import { vi } from 'vitest';
import type { Board, Registry, RegistryEntry, TaskDetail } from '@/lib/types';
import type { Digest, FeatureList, FeaturePiece, FeatureRow, Scorecard } from '../../../src/features-types';

export const now = Date.now();
export const nativeHandoff = JSON.stringify({
  sessionId: 'session:fixture', sessionGeneration: 1, machineId: 'm-one', agent: 'native',
  cwd: '/fixture/repo', branch: 'editor-change', sha: 'a'.repeat(40),
});

export function board(overrides: Partial<Board> = {}): Board {
  return {
    projects: [{ id: 'p-one', name: 'Fixture' }], active: [], attention: [], recentDone: [], machines: [], sessions: [],
    paused: { paused: false, by: null, scope: null, since: null }, pausedProjects: [], warnings: [], spentToday: 0, dailyBudget: 10, budgetRunsOutAt: null,
    ...overrides,
  };
}

export function entry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return { id: 'run:r-one', source: 'run', state: 'managed', agent: 'mock', model: null, role: 'implement', phase: null,
    effort: null, pid: 123, machineId: 'm-one', machineName: 'Test machine', projectId: 'p-one', taskId: 't-one', runId: 'r-one', sessionId: null,
    processStartedAt: now - 1000, generation: 1, status: 'running', lastActivity: 'Saved fixture file', lastSeenAt: now,
    freshness: 'fresh', online: true, cache: { readTokens: null, writeTokens: null }, capabilities: { inspect: true, requestStop: true, nativeStop: false }, ...overrides };
}

export function registry(entries: RegistryEntry[] = [entry()]): Registry {
  return { generatedAt: now, entries, coverage: { historyLimit: 100, unknownSignals: ['native process liveness'], sessionsTruncated: false, machinesTruncated: false } };
}

export function detail(id = 't-one', task: Partial<TaskDetail['task']> = {}, rest: Partial<TaskDetail> = {}): TaskDetail {
  return { task: { id, title: 'Exact ' + id, status: 'running', scope: [], attempts: 1, max_attempts: 3, cost_usd: 0, project_id: 'p-one', ...task }, runs: [], deps: [], label: 'Working', ...rest };
}

export type Respond = (method: string, params: Record<string, unknown>) => unknown;

/** A pretend hub: RPC answers come from `respond`; the event stream is driven by the test. */
export function fakeHub(initial: Respond = defaults) {
  let respond = initial;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const streams: { push(value: string | Uint8Array): void; end(): void; fail(): void; aborted: boolean }[] = [];
  let streamStatus = 200;
  const fetch = vi.fn(async (url: string, init: { body?: string; signal?: AbortSignal } = {}) => {
    if (url.startsWith('/api/stream')) {
      if (streamStatus !== 200) return { status: streamStatus, ok: false, body: null };
      const queue: { value?: string | Uint8Array; done: boolean; error?: Error }[] = [];
      let wake: (() => void) | null = null;
      const handle = {
        aborted: false,
        push(value: string | Uint8Array) { queue.push({ value, done: false }); wake?.(); },
        end() { queue.push({ done: true }); wake?.(); },
        fail() { queue.push({ done: true, error: new Error('dropped') }); wake?.(); },
      };
      init.signal?.addEventListener('abort', () => { handle.aborted = true; handle.fail(); });
      streams.push(handle);
      return { status: 200, ok: true, body: { getReader: () => ({
        async read() {
          while (!queue.length) await new Promise<void>((resolve) => { wake = resolve; });
          const next = queue.shift()!;
          if (next.error) throw next.error;
          return next;
        },
        async cancel() {},
      }) } };
    }
    const method = url.replace('/api/rpc/', '');
    const params = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
    calls.push({ method, params });
    const result = await respond(method, params);
    if (result instanceof Error) throw new TypeError('Failed to fetch');
    // The hub refused the call with its own words, as it does for a method it does not know.
    if (result && typeof result === 'object' && 'hubError' in result) return { status: 200, ok: true, json: async () => ({ ok: false, error: (result as { hubError: string }).hubError }) };
    if (result && typeof result === 'object' && 'httpStatus' in result) return { status: (result as { httpStatus: number }).httpStatus, ok: false, json: async () => ({}) };
    return { status: 200, ok: true, json: async () => ({ ok: true, result }) };
  });
  vi.stubGlobal('fetch', fetch);
  return {
    calls, streams, fetch,
    respond(next: Respond) { respond = next; },
    setStream(status: number) { streamStatus = status; },
    controls: () => calls.filter((c) => c.method === 'task.control').map((c) => [c.params.id, c.params.action, c.params.note].filter((x) => x !== undefined)),
  };
}

export const defaults: Respond = (method) => method === 'board.status' ? board() : method === 'registry.list' ? registry([]) : method === 'events.since' ? [] : method === 'task.get' ? detail() : method === 'task.logs' ? '' : method === 'task.diff' ? null : {};

/** Lets pending promises and React updates settle. */
export const settle = async (rounds = 30) => { for (let i = 0; i < rounds; i++) await Promise.resolve(); };

// ---------- features ----------

export function piece(taskId: string, overrides: Partial<FeaturePiece> = {}): FeaturePiece {
  return { taskId, title: 'Piece ' + taskId, stage: 'building', wait: null, waitingSince: null, why: null, step: null, attempts: 1,
    reworked: false, cost: 0, createdAt: now - 3 * 3600_000, finishedAt: null, hasScreenshot: false, ...overrides };
}

export function feature(id: string, overrides: Partial<FeatureRow> = {}): FeatureRow {
  const pieces = overrides.pieces ?? [piece('t-' + id)];
  const counted = pieces.filter((p) => p.stage !== 'dropped');
  return { id, projectId: 'p-one', projectName: 'Fixture', name: 'Feature ' + id, outcome: null, named: true, stage: 'building', flags: [],
    why: null, piecesDone: counted.filter((p) => p.stage === 'finished').length, piecesTotal: counted.length, pieces,
    startedAt: now - 3 * 3600_000, updatedAt: now, finishedAt: null, landedAt: null, waitingSince: null, cost: 0, screenshotTaskId: null, ...overrides };
}

export const featureList = (features: FeatureRow[]): FeatureList => ({ generatedAt: now, features, finishedDays: 7 });

export function scorecard(overrides: Partial<Scorecard> = {}): Scorecard {
  const week = 7 * 24 * 3600_000;
  return {
    generatedAt: now,
    weeks: [1, 3, 2, 4].map((finished, i) => ({ start: now - (4 - i) * week, end: now - (3 - i) * week, finished })),
    startToFinish: { median: 2 * 24 * 3600_000, low: 5 * 3600_000, high: 4 * 24 * 3600_000, sample: 10 },
    waitingOnYou: { count: 1, oldestSince: now - 6 * 3600_000 },
    firstTry: { rate: 0.6, sample: 5 },
    costPerFinished: 1.25,
    thrownAway: { usd: 0.8, share: 0.16 },
    spent: 5,
    estimated: false,
    ...overrides,
  };
}

export function digest(overrides: Partial<Digest> = {}): Digest {
  return { since: now - 3600_000, generatedAt: now, finished: [], needsYou: [], stuck: [], started: [], ...overrides };
}

/** Answers for the Features view's reads; anything else falls back to `rest`. */
export const featureAnswers = (answers: { list?: unknown; scorecard?: unknown; digest?: unknown; screenshot?: unknown }, rest: Respond = defaults): Respond =>
  (method, params) => method === 'features.list' ? answers.list ?? featureList([])
    : method === 'features.scorecard' ? answers.scorecard ?? scorecard()
      : method === 'features.digest' ? answers.digest ?? digest()
        : method === 'features.screenshot' ? answers.screenshot ?? { state: 'unavailable', reason: 'none' }
          : rest(method, params);
