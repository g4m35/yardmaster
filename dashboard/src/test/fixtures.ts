import { vi } from 'vitest';
import type { Board, Registry, RegistryEntry, TaskDetail } from '@/lib/types';
import type { Digest, FeatureList, FeaturePiece, FeatureRow, Scorecard } from '../../../src/features-types';
import type { ChatSection, Connections, Deployment, GitHubData, OverviewRow, PortfolioChat, PortfolioProject, ProjectDetail, Ready, Renewal } from '../../../src/portfolio-types';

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

// ---------- projects ----------

/** A project id in the hub's own shape. */
export const pid = (n: number) => 'pp-' + String(n).padStart(12, '0');

export function project(id: string, overrides: Partial<PortfolioProject> = {}): PortfolioProject {
  return { id, name: 'Project ' + id.slice(-2), path: null, pathLabel: null, repo: null, vercel: null, yardProjectId: null, addedAt: now - 86_400_000, stack: null, ...overrides };
}

export function deployment(overrides: Partial<Deployment> = {}): Deployment {
  return { id: 'dpl_1', source: 'vercel', host: 'Vercel', environment: 'Production', production: true, state: 'live', providerState: 'READY',
    branch: 'main', title: 'Ship the pricing page', createdAt: now - 2 * 3600_000,
    url: 'https://vercel.com/fixture/site/dpl_1', siteUrl: 'https://site-fixture.vercel.app', ...overrides };
}

/** A row with GitHub, Vercel and chats answering and nothing wrong; override what a test is about. */
export function overviewRow(id: string, overrides: Partial<OverviewRow> = {}): OverviewRow {
  return {
    project: project(id, { repo: 'fixture/' + id.slice(-2) }),
    build: { state: 'ready', fetchedAt: now, tone: 'good', label: 'Recent builds passed', branch: 'main' },
    github: { state: 'ready', fetchedAt: now, openIssues: 3, openPullRequests: 4, waitingForReview: 1 },
    deployment: { state: 'ready', fetchedAt: now, source: 'vercel', latestProduction: deployment(), latest: deployment() },
    chats: { working: 2, needsYou: 1 },
    nextRenewal: null,
    health: 'on_track',
    why: 'Nothing needs you right now.',
    ...overrides,
  };
}

export const overview = (rows: OverviewRow[], sharedRenewals: { overdue: Renewal[]; soon: Renewal[] } = { overdue: [], soon: [] }) => ({ rows, sharedRenewals, generatedAt: now });

export function renewal(id: string, overrides: Partial<Renewal> = {}): Renewal {
  return { id, name: 'Renewal ' + id, amount: 20, currency: 'USD', nextDue: '2030-12-12', lastDue: null, interval: 'monthly', projectId: null,
    notes: '', updatedAt: now, dueInDays: 3, ...overrides };
}

export function chat(id: string, overrides: Partial<PortfolioChat> = {}): PortfolioChat {
  return { id, app: 'codex', title: 'Chat ' + id, state: 'working', updatedAt: now - 5 * 60_000, projectId: null, matchedBy: null, openUrl: null, ...overrides };
}

export const chatSection = (chats: PortfolioChat[]): ChatSection => ({ state: 'ready', fetchedAt: now, chats, includesUnmatched: false,
  sources: { codex: { state: 'ready', count: chats.length }, t3: { state: 'missing' } } });

export function github(overrides: Partial<GitHubData> = {}): Ready<GitHubData> {
  return {
    state: 'ready', fetchedAt: now, repo: 'fixture/site', defaultBranch: 'main',
    build: { state: 'ready', fetchedAt: now, branch: 'main', coverageComplete: true, tone: 'good', label: 'Recent builds passed',
      runs: [{ id: 1, title: 'CI', state: 'success', branch: 'main', url: 'https://github.com/fixture/site/actions/runs/1', createdAt: new Date(now - 3600_000).toISOString() }] },
    deployments: { state: 'ready', fetchedAt: now, source: 'github', latestProduction: null, production: [], latest: null, deployments: [], productionEnvironments: [], note: null },
    openIssueCount: 1,
    issues: [{ number: 7, title: 'Footer link is broken', url: 'https://github.com/fixture/site/issues/7', updatedAt: new Date(now - 2 * 86_400_000).toISOString(), labels: ['bug'] }],
    openPullRequestCount: 2,
    pullRequests: [
      { number: 12, title: 'Add a pricing page', url: 'https://github.com/fixture/site/pull/12', createdAt: new Date(now - 4 * 86_400_000).toISOString(), updatedAt: new Date(now).toISOString(),
        draft: false, reviewDecision: 'review_required', checks: 'passing', waitingForReview: true },
      { number: 13, title: 'Try a new font', url: 'javascript:alert(1)', createdAt: new Date(now - 86_400_000).toISOString(), updatedAt: new Date(now).toISOString(),
        draft: true, reviewDecision: 'none', checks: 'failing', waitingForReview: false },
    ],
    pullRequestsTruncated: false,
    recentRuns: { state: 'ready', fetchedAt: now, runs: [
      { id: 1, title: 'CI', state: 'success', branch: 'main', url: 'https://github.com/fixture/site/actions/runs/1', createdAt: new Date(now - 3600_000).toISOString(), event: 'push' },
      { id: 2, title: 'Deploy preview', state: 'failure', branch: 'fonts', url: 'http://example.test/runs/2', createdAt: new Date(now - 7200_000).toISOString(), event: 'push' },
    ] },
    ...overrides,
  };
}

export function projectDetail(id: string, overrides: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    project: project(id, { name: 'Site', repo: 'fixture/site', path: '/Users/owner/dev/site', pathLabel: '~/dev/site', vercel: { projectId: 'prj_site', teamId: null, name: 'site' },
      stack: { services: [{ name: 'Next.js', role: 'Frontend', kind: 'app', evidence: ['package.json'] }, { name: 'Stripe', role: 'Payments', kind: 'service', evidence: ['package.json'] }],
        files: ['package.json'], unreadable: [], truncated: false, scannedAt: now } }),
    github: github(),
    deployments: { state: 'ready', fetchedAt: now, source: 'vercel', latestProduction: deployment(), production: [deployment()], latest: deployment(),
      deployments: [deployment(), deployment({ id: 'dpl_2', state: 'failed', providerState: 'ERROR', environment: 'Preview', production: false, branch: 'fonts', title: 'Try a new font' })],
      productionEnvironments: null, note: null },
    chats: chatSection([chat('c1', { projectId: id, matchedBy: 'repo', goal: 'Ship pricing', nextAction: 'Wait for review', openUrl: 'codex://threads/c1' }),
      chat('c2', { app: 't3', state: 'needs_you', projectId: id, matchedBy: 'folder', openUrl: 'file:///etc/passwd' })]),
    renewals: [renewal('rn-000000000001', { name: 'Vercel Pro', projectId: id })],
    health: 'at_risk',
    why: 'A pull request has waited 4 days for a review.',
    ...overrides,
  };
}

export function connections(overrides: Partial<Connections> = {}): Connections {
  return {
    github: { connected: true, detail: 'Connected with your GitHub login.' },
    vercel: { connected: true, detail: 'Connected with a Vercel token.' },
    chats: { connected: true, detail: 'Chat titles and activity from Codex and T3 Code are read for your listed projects. Message text is never read.' },
    unmatchedChats: { connected: false, detail: 'Only chats that match a listed project are shown.' },
    ...overrides,
  };
}

/** Answers for the Projects view's reads; anything else falls back to `rest`. */
export const portfolioAnswers = (answers: { overview?: unknown; project?: unknown; connections?: unknown; renewals?: unknown; chats?: unknown; discover?: unknown; vercelProjects?: unknown }, rest: Respond = defaults): Respond =>
  (method, params) => method === 'portfolio.overview' ? answers.overview ?? overview([])
    : method === 'portfolio.project' ? answers.project ?? projectDetail(params.id as string)
      : method === 'portfolio.connections' ? answers.connections ?? connections()
        : method === 'portfolio.renewals' ? answers.renewals ?? { renewals: [], monthlyTotals: [] }
          : method === 'portfolio.chats' ? answers.chats ?? { state: 'off', reason: 'Chat reading is off.' }
            : method === 'portfolio.discover' ? answers.discover ?? { folders: [], repos: { state: 'off', reason: 'GitHub is not connected.' } }
              : method === 'portfolio.vercelProjects' ? answers.vercelProjects ?? { state: 'ready', fetchedAt: now, projects: [] }
                : rest(method, params);
