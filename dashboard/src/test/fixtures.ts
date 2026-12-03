import { vi } from 'vitest';
import type { Board, Registry, RegistryEntry, TaskDetail } from '@/lib/types';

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
