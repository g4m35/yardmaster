import type { Db } from './db.ts';
import type { UsageCoverage } from './features-types.ts';

export interface Report {
  days: number;
  window: { since: number; until: number };
  tasks: { done: number; merged: number; reports: number; branchOnly: number; unknown: number; failed: number; needsYou: number; canceled: number; open: number };
  coverage: UsageCoverage;
  savings: { usd: null; reason: string };
  spend: { total: number; implement: number; review: number; plan: number; estimated: boolean; partial: boolean };
  /** Total spend of merged tasks (all their attempts and reviews) divided by how many merged. */
  perMergedTask: number | null;
  perMergedTaskEstimated: boolean;
  /** Recorded spend on failed or canceled tasks and failed attempts of completed tasks. */
  wasted: number;
  retries: { runs: number; resumed: number; avgFresh: number | null; avgResumed: number | null };
  byAgent: { agent: string; model: string | null; runs: number; cost: number; success: number; incomplete: number; estimated: number }[];
  /** Median seconds per phase of an attempt. */
  phases: Record<string, number>;
  /** Median seconds from a task being added to its first attempt, and from passing checks to being merged. */
  waits: { toStart: number | null; toMerge: number | null };
  tokens: { in: number; out: number };
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

interface RunRow {
  task_id: string;
  agent: string;
  model: string | null;
  role: string;
  status: string;
  cost_usd: number;
  usage_provenance: string;
  ended_at: number | null;
  late_usage: number | null;
  tokens_in: number;
  tokens_out: number;
  attempt: number;
  phases: string;
  resumed: number;
}

interface TaskRow {
  id: string;
  status: string;
  title: string;
  attempts: number;
  allow_no_changes: number;
  assignee: string | null;
  completion: string | null;
  report_only: number | null;
  outside_window: number;
  created_at: number;
  started_at: number | null;
  ready_at: number | null;
  finished_at: number | null;
}

function completion(t: TaskRow) {
  // The integrator records single and batch merges with the same prefix. Branch-only
  // integrations also reach ready and done, so neither timestamp proves a merge.
  if (t.allow_no_changes && t.report_only === 1) return 'reports';
  if (t.allow_no_changes && t.assignee?.startsWith('session:') &&
      t.completion?.startsWith(`${t.assignee.slice('session:'.length)} finished "${t.title}": `)) return 'reports';
  if (t.completion?.startsWith(`Merged "${t.title}" into `)) return 'merged';
  if (t.completion?.startsWith(`"${t.title}" is done on branch `)) return 'branchOnly';
  return 'unknown';
}

function source(r: RunRow) {
  switch (r.usage_provenance) {
    case 'actual': return 'reported';
    case 'estimated': case 'mixed': case 'local': return r.usage_provenance;
    default: return 'unknown';
  }
}

function unfinished(r: RunRow): boolean {
  return ['running', 'lost', 'cleanup_failed'].includes(r.status);
}

function usageCoverage(runs: RunRow[], incompleteTasks: number): UsageCoverage {
  const bucket = () => ({ runs: 0, usd: 0 });
  const cost = { reported: bucket(), estimated: bucket(), mixed: bucket(), local: bucket(), unknown: bucket() };
  const tokens = { withInput: 0, withOutput: 0, withBoth: 0 };
  for (const r of runs) {
    const b = cost[source(r)];
    b.runs++;
    b.usd += r.cost_usd;
    if (r.tokens_in > 0) tokens.withInput++;
    if (r.tokens_out > 0) tokens.withOutput++;
    if (r.tokens_in > 0 && r.tokens_out > 0) tokens.withBoth++;
  }
  return { runs: runs.length, cost, tokens, unfinished: runs.filter(unfinished).length, incompleteTasks };
}

interface ReportOptions { projectId?: string | null; days: number; now?: number; until?: number }

export function buildReport(db: Db, opts: ReportOptions): Report {
  return reportWithCosts(db, opts).report;
}

/** Inclusive window. Usage follows run starts, outcomes follow task finishes. */
export function reportWithCosts(db: Db, opts: ReportOptions) {
  const until = opts.until ?? opts.now ?? Date.now();
  const since = until - opts.days * 86_400_000;
  const scope = opts.projectId ? ' AND t.project_id = ?' : '';
  const scopeArgs = opts.projectId ? [opts.projectId] : [];
  // Legacy spend.record plans left the run provenance at its default but recorded it in the ledger.
  const runs = db.prepare(`SELECT r.task_id, r.agent, r.model, r.role, r.status, r.cost_usd, r.tokens_in, r.tokens_out,
      r.attempt, r.phases, r.resumed, r.ended_at,
      CASE WHEN r.role = 'plan' AND r.generation = 0 AND r.usage_provenance = 'unknown'
        THEN COALESCE(u.provenance, 'unknown') ELSE r.usage_provenance END AS usage_provenance,
      u.recorded_at > ? AS late_usage
    FROM runs r LEFT JOIN tasks t ON t.id = r.task_id
    LEFT JOIN usage_ledger u ON u.rowid = (
      SELECT rowid FROM usage_ledger WHERE run_id = r.id ORDER BY sequence DESC LIMIT 1)
    WHERE r.started_at BETWEEN ? AND ? AND (
      (r.role IN ('implement', 'review') AND t.id IS NOT NULL${scope})
      OR (r.role = 'plan'${opts.projectId ? ' AND r.task_id = ?' : ''}))`)
    .all(until, since, until, ...scopeArgs, ...scopeArgs.map(id => `plan:${id}`)) as unknown as RunRow[];
  for (const r of runs) {
    // A later final snapshot cannot stand in for usage at a historical cutoff.
    if ((r.ended_at !== null && r.ended_at > until) || r.late_usage) {
      r.usage_provenance = 'unknown';
      r.cost_usd = r.tokens_in = r.tokens_out = 0;
      if (r.ended_at !== null && r.ended_at > until) {
        r.status = 'running';
        r.phases = '{}';
      }
    }
  }
  // Done is terminal (it cannot be retried). Its event may precede finished_at under clock skew.
  // Use evidence from the task's lifetime as of the cutoff, even if retention removed newer context.
  const tasks = db.prepare(`SELECT t.id, t.title, t.attempts, t.status, t.created_at, t.started_at, t.ready_at, t.finished_at,
      t.allow_no_changes, t.assignee, e.message AS completion,
      CASE WHEN json_valid(e.data) THEN json_extract(e.data, '$.reportOnly') END AS report_only,
      EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.id AND r.role IN ('implement', 'review') AND r.started_at < ?) AS outside_window
    FROM tasks t LEFT JOIN events e ON e.id = (
      SELECT id FROM events WHERE task_id = t.id AND kind = 'task.done'
        AND ts BETWEEN COALESCE(t.started_at, t.created_at) AND ? ORDER BY ts DESC, id DESC LIMIT 1)
    WHERE t.created_at <= ? AND (CASE WHEN t.status IN ('done', 'failed', 'canceled')
      THEN t.finished_at ELSE t.updated_at END) BETWEEN ? AND ?${scope}`)
    .all(since, until, until, since, until, ...scopeArgs) as unknown as TaskRow[];
  const status = new Map(tasks.map(t => [t.id, t.status]));
  const count = (s: string) => tasks.filter(t => t.status === s).length;
  const sum = (rs: RunRow[]) => rs.reduce((n, r) => n + r.cost_usd, 0);
  const done = new Set(tasks.filter(t => t.status === 'done').map(t => t.id));
  const outcomes = { merged: 0, reports: 0, branchOnly: 0, unknown: 0 };
  const merged = new Set<string>();
  const impl = runs.filter(r => r.role === 'implement');
  const attempts = new Map<string, Set<number>>();
  for (const r of impl) {
    const seen = attempts.get(r.task_id) ?? new Set<number>();
    if (r.attempt > 0) seen.add(r.attempt);
    attempts.set(r.task_id, seen);
  }
  const incomplete = new Set<string>();
  for (const t of tasks) {
    if (t.status !== 'done') continue;
    const kind = completion(t);
    outcomes[kind]++;
    if (kind === 'merged') merged.add(t.id);
    const seen = attempts.get(t.id);
    if (t.outside_window || !seen || seen.size < Math.max(1, t.attempts) || [...seen].some(n => n > seen.size)) incomplete.add(t.id);
  }
  const coverage = usageCoverage(runs, incomplete.size);
  // Plans are project-wide. Only attempts and reviews can be attributed to a particular completion.
  function costFor(ids: ReadonlySet<string>) {
    if (!ids.size) return null;
    for (const id of ids) if (!done.has(id) || incomplete.has(id)) return null;
    const matched = runs.filter(r => r.role !== 'plan' && ids.has(r.task_id));
    if (matched.some(r => source(r) === 'unknown' || unfinished(r))) return null;
    return { usd: sum(matched), estimated: matched.some(r => ['estimated', 'mixed'].includes(source(r))) };
  }
  const mergedCost = costFor(merged);
  const plan = sum(runs.filter(r => r.role === 'plan'));
  const wasted = sum(runs.filter((r) => ['failed', 'canceled'].includes(status.get(r.task_id) ?? '') || (done.has(r.task_id) && r.role === 'implement' && r.status === 'failed')));

  const retries = impl.filter((r) => r.attempt > 1);
  const resumed = retries.filter((r) => r.resumed);
  const fresh = retries.filter((r) => !r.resumed);
  const avg = (rs: RunRow[]) =>
    rs.length && rs.every(r => source(r) !== 'unknown' && !unfinished(r)) ? sum(rs) / rs.length : null;

  const agents = new Map<string, Report['byAgent'][number]>();
  for (const r of runs) {
    const k = `${r.agent}\0${r.model ?? ''}\0${r.role}`;
    const a = agents.get(k) ?? { agent: r.role === 'implement' ? r.agent : `${r.agent} (${r.role})`, model: r.model, runs: 0, cost: 0, success: 0, incomplete: 0, estimated: 0 };
    a.runs++;
    if (source(r) === 'unknown' || unfinished(r)) a.incomplete++;
    if (['estimated', 'mixed'].includes(source(r))) a.estimated++;
    a.cost += r.cost_usd;
    if (r.status === 'succeeded') a.success++;
    agents.set(k, a);
  }

  const phaseValues: Record<string, number[]> = {};
  for (const r of impl) {
    let p: Record<string, number> = {};
    try {
      p = JSON.parse(r.phases || '{}') as Record<string, number>;
    } catch {
      // older rows
    }
    for (const [k, v] of Object.entries(p)) (phaseValues[k] ??= []).push(v / 1000);
  }
  const phases = Object.fromEntries(Object.entries(phaseValues).map(([k, v]) => [k, median(v)!]));

  const report: Report = {
    days: opts.days,
    window: { since, until },
    coverage,
    savings: { usd: null, reason: 'No matched baseline for work of comparable quality.' },
    tasks: { done: done.size, ...outcomes, failed: count('failed'), needsYou: count('needs_human'), canceled: count('canceled'), open: tasks.filter((t) => ['queued', 'running', 'verifying', 'ready', 'merging'].includes(t.status)).length },
    spend: { total: sum(runs), implement: sum(impl), review: sum(runs.filter((r) => r.role === 'review')), plan,
      estimated: coverage.cost.estimated.runs + coverage.cost.mixed.runs > 0,
      partial: coverage.cost.unknown.runs > 0 || coverage.unfinished > 0 },
    perMergedTask: mergedCost ? mergedCost.usd / merged.size : null,
    perMergedTaskEstimated: mergedCost?.estimated ?? false,
    wasted,
    retries: { runs: retries.length, resumed: resumed.length, avgFresh: avg(fresh), avgResumed: avg(resumed) },
    byAgent: [...agents.values()].sort((a, b) => b.cost - a.cost),
    phases,
    waits: {
      toStart: median(tasks.filter(t => t.started_at !== null && t.started_at >= since && t.started_at <= until).map((t) => (t.started_at! - t.created_at) / 1000)),
      toMerge: median(tasks.filter((t) => merged.has(t.id) && t.ready_at !== null && t.ready_at <= t.finished_at!).map((t) => (t.finished_at! - t.ready_at!) / 1000)),
    },
    tokens: { in: runs.reduce((n, r) => n + r.tokens_in, 0), out: runs.reduce((n, r) => n + r.tokens_out, 0) },
  };
  return { report, costFor };
}
