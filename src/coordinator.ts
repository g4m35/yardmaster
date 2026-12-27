import { isOnline, savedInfo } from './machines.ts';
import { RunPatchSchema, TouchedSchema, LessonsSchema, PhasesSchema, VerdictSchema } from './run-schema.ts';
import type * as z from 'zod/v4';
import { parseHandoff, type NativeHandoff } from './handoff.ts';
import { serviceHold } from './service-holds.ts';
import { tx, type Db } from './db.ts';
import { agentSettings, loadConfig, routingFor, type Config, type Tier } from './config.ts';
import { findCycle } from './graph.ts';
import { chooseAgent, inferTier, isSmallCheckedTask, type AgentStats, type RouteChoice } from './router.ts';
import { applyPolicies } from './policies.ts';
import { coupling, type ImportGraph } from './imports.ts';
import { addLesson, widenScope } from './lessons.ts';
import { fromLiteralPattern, inferScope, literalPattern, normalizePattern, scopesOverlap, validPatterns } from './scope.ts';
import { clip, keepCause, sha1, shortId, taskFingerprint } from './text.ts';
import { featureNameKey } from './features-types.ts';
import { WAITS_ON_OWNER_SQL } from './attention.ts';
import { askPlace, fits, isJoined, nameOf, placeName, placeTask } from './placement.ts';
import {
  ACTIVE_STATUSES,
  TASK_STATUSES,
  TERMINAL_STATUSES,
  type Machine,
  type MachineInfo,
  type NewTask,
  type Project,
  type Run,
  type Task,
  type TaskStatus,
  type YardEvent,
} from './types.ts';
import { defaultBranch, mainRepoRoot, projectIdFor, requireFullHistory } from './git.ts';
import { basename } from 'node:path';
import { writeFileSync } from 'node:fs';
import { paths } from './paths.ts';
import { controllerLastSeen } from './controller-activity.ts';
import { LEASE_MS } from './worker-policy.ts';
import { getAdapter } from './adapters/index.ts';
import { nextUsageHold, readUsageStopReason, USAGE_HOLD, usageWaitMessage, type UsageHold } from './usage-limits.ts';
import type { TerminateResult } from './proc.ts';
import type { UsageSnapshot } from './usage.ts';
import { utilitiesStopped, utilities, recordUtility, runUtilityKey, forgetStoppedUtilities, taskHasPendingUtilities, PENDING_UTILITY_SQL, hasUnregisteredUtilities, attestUtilitiesStopped } from './utility-records.ts';
import { attachRun, BudgetDenied, createAllowanceReader, describeBudgetHold, enforcementFor, listHeld, observedSpendUsd, readAllowance, recordUsageDelta, release, requireHeld, reserve, type AllowanceQuery, type Reservation } from './budgets.ts';

type Row = Record<string, unknown>;

export { LEASE_MS };
/** Events of this kind belong to the owner-only Projects view; a paired worker never reads them. */
const OWNER_ONLY_EVENT_PREFIXES = ['portfolio.', 'owner.'];

function toTask(r: Row): Task {
  return {
    ...(r as unknown as Task),
    scope: JSON.parse(String(r.scope ?? '[]')) as string[],
    verify: r.verify ? (JSON.parse(String(r.verify)) as string[]) : null,
    scope_inferred: Boolean(r.scope_inferred),
    allow_no_changes: Boolean(r.allow_no_changes),
    pending_rebase: Boolean(r.pending_rebase),
    approved: Boolean(r.approved),
    feedback_started: Boolean(r.feedback_started),
    place_pending: Boolean(r.place_pending),
    needs_approval: Boolean(r.needs_approval),
    policies: JSON.parse(String(r.policies ?? '[]')) as string[],
    joined_by: JSON.parse(String(r.joined_by ?? '[]')) as string[],
  };
}

const TASK_COLUMNS = new Set([
  'status', 'priority', 'tier', 'agent', 'model', 'scope', 'verify', 'attempts', 'max_attempts', 'budget_usd', 'cost_usd',
  'tokens_in', 'tokens_out', 'assignee', 'machine_id', 'branch', 'worktree', 'base_sha', 'head_sha', 'lease_until',
  'not_before', 'wait_for', 'pending_rebase', 'control', 'summary', 'last_error', 'retry_note', 'error_fp',
  'same_error_count', 'conflict_rounds', 'attention', 'approved', 'approved_sha', 'feedback_sha', 'feedback_started', 'started_at', 'finished_at', 'ready_at', 'prompt', 'title',
  'review', 'review_rounds', 'race_group', 'guidance', 'needs_approval', 'policies', 'scope_inferred',
  'agent_session', 'session_agent', 'session_cost', 'session_at', 'session_fingerprint',
]);

export class StaleAttemptError extends Error {
  constructor(id: string, status: string) {
    super(`${id} is no longer owned by this attempt (it is now ${status}).`);
    this.name = 'StaleAttemptError';
  }
}

export interface ClaimOwner {
  generation?: number;
  attempt?: number;
  assignee: string;
  statuses?: string[];
}

export type TaskPatch = Partial<Omit<Task, 'id' | 'project_id' | 'created_at' | 'created_by' | 'fingerprint' | 'summary_machine' | 'joined_by'>>;

export interface ClaimRequest {
  machineId: string;
  agents: string[];
  repos: Record<string, string>;
  runningByAgent: Record<string, number>;
  activeTaskIds?: string[];
  reviewFeedback?: boolean;
}

export interface Claim {
  task: Task;
  project: Project;
  route: RouteChoice;
  reservation: Reservation;
}

export interface AddResult {
  created: Task[];
  duplicates: { title: string; existing: string; existingTitle: string }[];
}

/** Every status a task can still leave. */
const OPEN_STATUSES: TaskStatus[] = TASK_STATUSES.filter((s: TaskStatus) => !TERMINAL_STATUSES.includes(s));

/** The hub cannot steer an agent in the owner's own editor; the change is made there. */
const NATIVE_GUIDANCE_REFUSED = 'This task holds a native artifact. Make the change in your native client, then take this task again by id and resubmit.';

/** Where the hub keeps what a run's worker reported as the question in its agent's latest message. */
const askingKey = (runId: string) => `asking:${runId}`;

/** The finished version that the owner wants changed, and the line it is about when they named one. */
type ReviewedVersion = { commit: string } & ({ path: string; line: number } | { path?: undefined; line?: undefined });
const placeOf = (review: ReviewedVersion) => review.path === undefined ? 'the finished change' : `${review.path}:${review.line}`;

export class Coordinator {
  readonly db: Db;
  private readonly processHoldQuery: ReturnType<Db['prepare']>;
  private taskByIdQuery?: ReturnType<Db['prepare']>;
  private latestImplementationRunQuery?: ReturnType<Db['prepare']>;
  private readonly configCache = new Map<string, { at: number; cfg: Config }>();
  /** Import graphs per project, refreshed by the hub in the background (see Hub.refreshGraphs). */
  readonly graphs = new Map<string, ImportGraph>();
  private budgetWarnedDay = '';

  constructor(db: Db) {
    this.db = db;
    this.processHoldQuery = db.prepare(`SELECT CASE WHEN r.status = 'cleanup_failed' THEN 'process' ELSE 'utility' END AS kind
      FROM runs r LEFT JOIN meta m ON m.key = 'utility:run:' || r.id WHERE r.task_id = ? AND
      (r.status = 'cleanup_failed' OR (m.key IS NOT NULL AND ${PENDING_UTILITY_SQL}))
      ORDER BY r.status = 'cleanup_failed' DESC LIMIT 1`);
  }

  /**
   * Called after any change that could let work move (a task changed state, work was added, a reservation was
   * released). The hub uses it to schedule and merge immediately instead of waiting for its next timer tick.
   */
  onChange: (() => void) | null = null;

  private changed(): void {
    this.onChange?.();
  }

  // ---------- per-pass read cache ----------
  //
  // A scheduling pass or a board read asks the same questions once per queued task (what's active, what's locked,
  // what's been spent). Within one pass the answers can't change except through our own writes, so they are
  // computed once; any write clears the cache.

  private passMemo: Map<string, unknown> | null = null;

  pass<T>(fn: () => T): T {
    if (this.passMemo) return fn();
    this.passMemo = new Map();
    try {
      return fn();
    } finally {
      this.passMemo = null;
    }
  }

  private memo<T>(key: string, fn: () => T): T {
    const m = this.passMemo;
    if (!m) return fn();
    if (m.has(key)) return m.get(key) as T;
    const v = fn();
    m.set(key, v);
    return v;
  }

  private invalidate(): void {
    this.passMemo?.clear();
  }

  // ---------- config ----------

  configFor(projectId: string): Config {
    const hit = this.configCache.get(projectId);
    if (hit && Date.now() - hit.at < 2000) return hit.cfg;
    const p = this.getProject(projectId);
    const cfg = loadConfig(p?.root);
    this.configCache.set(projectId, { at: Date.now(), cfg });
    return cfg;
  }

  // ---------- projects ----------

  async registerProject(cwd: string): Promise<Project> {
    const root = await mainRepoRoot(cwd);
    if (!root) throw new Error(`${cwd} is not inside a git repository. Run "git init" and make a first commit, then try again.`);
    const id = await projectIdFor(root);
    const existing = this.getProject(id);
    // A second clone of the same repo on the hub machine reuses the first registration, which owns integration.
    if (existing) return existing;
    await requireFullHistory(root);
    const cfg = loadConfig(root);
    const base = cfg.baseBranch ?? (await defaultBranch(root));
    const project: Project = { id, name: basename(root), root, base_branch: base, created_at: Date.now() };
    this.db.prepare('INSERT INTO projects (id, name, root, base_branch, created_at) VALUES (?, ?, ?, ?, ?)').run(id, project.name, root, base, project.created_at);
    this.event(id, null, 'info', 'project.registered', `Project "${project.name}" is now managed by Yardmaster`);
    this.writeManagedRoots();
    return project;
  }

  writeManagedRoots(): void {
    writeFileSync(paths.managedRoots(), this.listProjects().map((p) => p.root).join('\n') + '\n');
  }

  getProject(id: string): Project | null {
    return (this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Project | undefined) ?? null;
  }

  listProjects(): Project[] {
    return this.db.prepare('SELECT * FROM projects ORDER BY created_at').all() as unknown as Project[];
  }

  async projectForPath(cwd: string): Promise<Project | null> {
    const root = await mainRepoRoot(cwd);
    if (!root) return null;
    try {
      return this.getProject(await projectIdFor(root));
    } catch {
      return null;
    }
  }

  // ---------- tasks ----------

  /** `origin`: the joined computer whose agent adds them, which decides where they may run (src/placement.ts). */
  addTasks(projectId: string, inputs: NewTask[], createdBy: string, opts: { force?: boolean; origin?: string } = {}): AddResult {
    const project = this.getProject(projectId);
    if (!project) throw new Error(`Unknown project ${projectId}`);
    const cfg = this.configFor(projectId);
    return tx(this.db, () => {
      const open = this.openTasks(projectId);
      const keyToId = new Map<string, string>();
      const created: Task[] = [];
      const duplicates: AddResult['duplicates'] = [];
      const batchSeen = open.map((t) => ({ fingerprint: t.fingerprint, id: t.id, title: t.title, prompt: t.prompt }));
      const batchKeys = new Set(inputs.flatMap(input => input.key ? [input.key] : []));
      const batchIdentity = shortId('batch');
      const now = Date.now();

      const plans = inputs.map((input) => {
        const prompt = input.prompt?.trim() || input.title;
        // The feature is how the owner groups work, not what the work is: renaming or regrouping must never make a
        // repeated request look new, so it stays out of the identity like the key, title and prompt.
        const { key: _key, title: _title, prompt: _prompt, feature: _feature, outcome: _outcome, on, ...options } = input;
        const place = placeTask(this, projectId, on, opts.origin ?? null);
        const request = taskFingerprint(input.title, prompt, { ...options,
          files: [...new Set((input.files ?? []).map(normalizePattern))].sort(),
          // A batch-local key can name different prerequisite work in the next request.
          after: [...new Set((input.after ?? []).map(ref => batchKeys.has(ref) ? `${batchIdentity}:${ref}` : ref))].sort() });
        const fingerprint = place.runOn || place.pending ? `${request} on ${place.runOn ?? 'any'}${place.pending ? ', asked' : ''}` : request;
        // An agent on a joined computer that names no place asks for the work, not for its own computer to do it.
        const same = (s: string) => s === fingerprint || (opts.origin !== undefined && on === undefined && s.split(' on ')[0] === request);
        const dup = opts.force ? undefined : batchSeen.find((s) => same(s.fingerprint) && s.title.trim() === input.title.trim() && s.prompt === prompt);
        if (dup) {
          duplicates.push({ title: input.title, existing: dup.id, existingTitle: dup.title });
          if (input.key) keyToId.set(input.key, dup.id);
          return null;
        }
        const id = shortId('t');
        if (input.key) keyToId.set(input.key, id);
        batchSeen.push({ fingerprint, id, title: input.title, prompt });
        return { input, prompt, id, fingerprint, place };
      });

      const raceVariants: { id: string; of: string }[] = [];
      for (const plan of plans) {
        if (!plan) continue;
        const { input, prompt, id, fingerprint, place } = plan;
        const featureId = input.feature ? this.featureFor(projectId, input.feature, input.outcome, createdBy, now) : null;
        const explicit = input.files?.map(normalizePattern) ?? [];
        const scope = explicit.length ? explicit : inferScope(`${input.title}\n${prompt}`);
        const inferred = inferTier(`${input.title} ${prompt}`, cfg.defaultTier ?? 'standard');
        // Cheap first for small tasks with checks; anything flagged hard, or set by hand, keeps its tier.
        const checks = cfg.verify.length > 0 || cfg.services.verify.length > 0 || (input.verify?.length ?? 0) > 0;
        const guessed: Tier = input.tier ?? (cfg.cheapFirst && inferred === 'standard' && isSmallCheckedTask(scope, prompt, checks) ? 'cheap' : inferred);
        const { effects, matched } = applyPolicies(cfg, { title: input.title, prompt, scope, tier: guessed, createdBy });
        const tier: Tier = input.tier ?? effects.tier ?? guessed;
        const bestOf = input.bestOf ?? effects.bestOf ?? 1;
        const insert = (taskId: string, title: string, agent: string | null, raceGroup: string | null) =>
          this.db
            .prepare(
              `INSERT INTO tasks (id, project_id, title, prompt, fingerprint, status, priority, tier, agent, scope, scope_inferred, verify,
                allow_no_changes, max_attempts, budget_usd, created_by, created_at, updated_at, review, race_group, guidance, needs_approval, policies, created_tier, feature_id,
                run_on, place_pending, origin_machine)
               VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              taskId, projectId, title, prompt, fingerprint, input.priority ?? effects.priority ?? 0, tier, agent,
              JSON.stringify(scope), explicit.length ? 0 : 1, (input.verify ?? effects.verify) ? JSON.stringify(input.verify ?? effects.verify) : null,
              input.allowNoChanges ? 1 : 0, effects.maxAttempts ?? cfg.retry.maxAttempts, input.budgetUsd ?? effects.budgetUsd ?? cfg.budget.perTaskUsd,
              createdBy, now, now, input.review ?? effects.review ?? null, raceGroup, effects.guidance ?? null, effects.requireApproval ? 1 : 0, JSON.stringify(matched), tier,
              featureId, place.runOn, place.pending ? 1 : 0, opts.origin ?? null,
            );
        if (bestOf < 2) {
          insert(id, input.title.trim(), input.agent ?? effects.agent ?? null, null);
          continue;
        }
        // Best-of-N: the same work raced by different agents; the first verified (and reviewed) result wins.
        const agents = this.raceAgents(cfg, tier, bestOf, input.agent ?? effects.agent ?? null, place.runOn);
        insert(id, input.title.trim(), agents[0] ?? null, id);
        for (let i = 1; i < bestOf; i++) {
          const vid = shortId('t');
          insert(vid, `${input.title.trim()} (try ${i + 1})`, agents[i] ?? null, id);
          raceVariants.push({ id: vid, of: id });
        }
      }

      for (const plan of plans) {
        if (!plan) continue;
        const members = [plan.id, ...raceVariants.filter((v) => v.of === plan.id).map((v) => v.id)];
        for (const ref of plan.input.after ?? []) {
          const dep = keyToId.get(ref) ?? ref;
          if (!this.getTask(dep)) throw new Error(`"${plan.input.title}" depends on ${ref}, which does not exist.`);
          if (dep === plan.id) throw new Error(`"${plan.input.title}" cannot depend on itself.`);
          for (const m of members) this.db.prepare('INSERT OR IGNORE INTO deps (task_id, depends_on) VALUES (?, ?)').run(m, dep);
        }
      }

      const cycle = this.dependencyCycle(projectId);
      if (cycle) throw new Error(`These tasks would wait on each other forever: ${cycle.join(' -> ')}. Remove one of the "after" links.`);

      for (const plan of plans) {
        if (!plan) continue;
        const t = plan.place.pending ? this.waitForPlace(plan.id) : this.getTask(plan.id)!;
        created.push(t);
        const scopeNote = t.scope.length ? ` (files: ${t.scope.join(', ')})` : '';
        const ruleNote = t.policies.length ? ` [rules: ${t.policies.join(', ')}]` : '';
        const race = raceVariants.filter((v) => v.of === t.id).length;
        this.event(projectId, t.id, 'info', 'task.created', `New task "${t.title}"${scopeNote}${ruleNote}${race ? ` raced by ${race + 1} agents` : ''}`, { tier: t.tier, by: createdBy });
      }
      for (const v of raceVariants) { const t = this.getTask(v.id)!; created.push(t.place_pending ? this.waitForPlace(t.id) : t); }
      for (const d of duplicates) this.event(projectId, d.existing, 'warn', 'task.duplicate', `Skipped "${d.title}": it duplicates ${d.existing} "${d.existingTitle}"`);
      if (created.length) this.changed();
      return { created, duplicates };
    });
  }

  /** Stops a task until the owner agrees to where it runs. */
  private waitForPlace(id: string): Task {
    const t = this.getTask(id)!, attention = askPlace(this, t);
    if (!t.race_group || t.race_group === id) this.event(t.project_id, id, 'warn', 'task.needs_human', `"${t.title}" needs you: ${attention}`);
    return this.updateTask(id, { status: 'needs_human', attention, assignee: null, machine_id: null, lease_until: null });
  }

  /**
   * The project's feature with this name (compared by featureNameKey), created when there is none. An outcome is
   * recorded when the feature is new or has none yet; an existing one is never replaced by a later add.
   */
  featureFor(projectId: string, rawName: string, outcome: string | null | undefined, createdBy: string, now = Date.now()): string {
    const name = rawName.replace(/\s+/g, ' ').trim();
    const text = outcome?.trim() || null;
    const existing = this.db.prepare('SELECT id, outcome FROM features WHERE project_id = ? AND name_key = ?').get(projectId, featureNameKey(name)) as { id: string; outcome: string | null } | undefined;
    if (existing) {
      if (text && !existing.outcome) this.db.prepare('UPDATE features SET outcome = ?, updated_at = ? WHERE id = ?').run(text, now, existing.id);
      return existing.id;
    }
    const id = shortId('f');
    this.db.prepare('INSERT INTO features (id, project_id, name, name_key, outcome, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, projectId, name, featureNameKey(name), text, createdBy, now, now);
    return id;
  }

  /** Distinct agents for a race, from the tier's preference list, preferring ones some online machine has. */
  private raceAgents(cfg: Config, tier: Tier, n: number, forced: string | null, runOn: string | null): (string | null)[] {
    const online = new Set(this.listMachines().filter((m) => fits(this, runOn, m.id) && (Date.now() - m.last_seen < 120_000 || isOnline(m))).flatMap((m) => m.info.agents));
    const prefs = routingFor(cfg, tier).filter((a) => online.has(a));
    const pool = forced ? [forced, ...prefs.filter((a) => a !== forced)] : prefs;
    return Array.from({ length: n }, (_, i) => pool[i] ?? null);
  }

  /** A dependency on a raced task is satisfied as soon as any member of the race is done. */
  depState(dep: Task): 'done' | 'dead' | 'pending' {
    const group = dep.race_group ? this.memo(`race:${dep.race_group}`, () => this.raceMembers(dep.race_group!)) : [dep];
    if (group.some((t) => t.status === 'done')) return 'done';
    if (group.every((t) => t.status === 'failed' || t.status === 'canceled')) return 'dead';
    return 'pending';
  }

  /** Length of the longest chain of open tasks waiting on this one: work on the critical path starts first. */
  criticalPath(projectId: string): Map<string, number> {
    const open = this.openTasks(projectId);
    const ids = new Set(open.map((t) => t.id));
    const dependents = new Map<string, string[]>();
    // Only edges between open tasks matter, so only those are read: the cost follows the open work, not the history.
    const marks = OPEN_STATUSES.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT d.task_id, d.depends_on FROM deps d JOIN tasks t ON t.id = d.task_id WHERE t.project_id = ? AND t.status IN (${marks})`)
      .all(projectId, ...OPEN_STATUSES) as { task_id: string; depends_on: string }[];
    for (const r of rows) if (ids.has(r.task_id) && ids.has(r.depends_on)) dependents.set(r.depends_on, [...(dependents.get(r.depends_on) ?? []), r.task_id]);
    const memo = new Map<string, number>();
    const depth = (id: string, seen: Set<string>): number => {
      if (memo.has(id)) return memo.get(id)!;
      if (seen.has(id)) return 0;
      seen.add(id);
      const d = Math.max(0, ...(dependents.get(id) ?? []).map((c) => 1 + depth(c, seen)));
      memo.set(id, d);
      return d;
    };
    for (const t of open) depth(t.id, new Set());
    return memo;
  }

  dependencyCycle(projectId: string): string[] | null {
    const rows = this.db.prepare('SELECT d.task_id, d.depends_on FROM deps d JOIN tasks t ON t.id = d.task_id WHERE t.project_id = ?').all(projectId) as { task_id: string; depends_on: string }[];
    const edges = new Map<string, string[]>();
    for (const r of rows) edges.set(r.task_id, [...(edges.get(r.task_id) ?? []), r.depends_on]);
    return findCycle(edges);
  }

  getTask(id: string): Task | null {
    const query = this.taskByIdQuery ??= this.db.prepare('SELECT * FROM tasks WHERE id = ?');
    const r = query.get(id) as Row | undefined;
    return r ? toTask(r) : null;
  }

  /** Tasks not finished yet (including ones waiting on a person). */
  openTasks(projectId?: string | null): Task[] {
    return this.listTasks(projectId, OPEN_STATUSES);
  }

  /** Members of a best-of-N race, wherever they are in their life. */
  raceMembers(group: string): Task[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE race_group = ? ORDER BY created_at').all(group) as Row[]).map(toTask);
  }

  /** One accepted result ends the race; cancellation retains the rivals' process and work fences. */
  cancelRaceRivals(winner: Task): void {
    if (!winner.race_group) return;
    for (const rival of this.raceMembers(winner.race_group).filter(t => t.id !== winner.id && !TERMINAL_STATUSES.includes(t.status))) {
      this.control(rival.id, 'cancel', 'the race');
      this.event(winner.project_id, rival.id, 'info', 'race.lost', `"${winner.title}" finished first; stopped "${rival.title}".`);
    }
  }

  /** How many tasks are in each status, and what they cost in total, without loading them. */
  taskTotals(projectId?: string | null): { counts: Record<string, number>; spent: number } {
    const rows = (projectId
      ? this.db.prepare('SELECT status, COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS s FROM tasks WHERE project_id = ? GROUP BY status').all(projectId)
      : this.db.prepare('SELECT status, COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS s FROM tasks GROUP BY status').all()) as { status: string; n: number; s: number }[];
    return { counts: Object.fromEntries(rows.map((r) => [r.status, r.n])), spent: rows.reduce((t, r) => t + r.s, 0) };
  }

  /** The most recently finished tasks in a status, newest first. */
  recentlyFinished(projectId: string | null | undefined, status: 'done' | 'failed' | 'canceled', limit: number): Task[] {
    const rows = projectId
      ? this.db.prepare('SELECT * FROM tasks WHERE project_id = ? AND status = ? ORDER BY finished_at DESC LIMIT ?').all(projectId, status, limit)
      : this.db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY finished_at DESC LIMIT ?').all(status, limit);
    return (rows as Row[]).map(toTask);
  }

  listTasks(projectId?: string | null, statuses?: TaskStatus[]): Task[] {
    const where: string[] = [];
    const params: string[] = [];
    if (projectId) {
      where.push('project_id = ?');
      params.push(projectId);
    }
    if (statuses?.length) {
      where.push(`status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
    const sql = `SELECT * FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at`;
    return (this.db.prepare(sql).all(...params) as Row[]).map(toTask);
  }

  queuedTasks(projectId: string | null, limit: number, after?: { createdAt: number; id: string } | null): Task[] {
    const where = ["status = 'queued'"];
    const params: (string | number)[] = [];
    if (projectId) { where.push('project_id = ?'); params.push(projectId); }
    if (after) { where.push('(created_at, id) > (?, ?)'); params.push(after.createdAt, after.id); }
    return (this.db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY created_at, id LIMIT ?`)
      .all(...params, limit) as Row[]).map(toTask);
  }

  depsOf(taskId: string): Task[] {
    if (!this.passMemo) return (this.db.prepare('SELECT t.* FROM deps d JOIN tasks t ON t.id = d.depends_on WHERE d.task_id = ?').all(taskId) as Row[]).map(toTask);
    const all = this.memo('deps', () => {
      const map = new Map<string, Task[]>();
      for (const r of this.db.prepare('SELECT d.task_id AS for_task, t.* FROM deps d JOIN tasks t ON t.id = d.depends_on').all() as Row[]) {
        const k = String(r.for_task);
        map.set(k, [...(map.get(k) ?? []), toTask(r)]);
      }
      return map;
    });
    return all.get(taskId) ?? [];
  }

  dependentsOf(taskId: string): Task[] {
    const rows = this.db.prepare('SELECT t.* FROM deps d JOIN tasks t ON t.id = d.task_id WHERE d.depends_on = ?').all(taskId) as Row[];
    return rows.map(toTask);
  }

  /** Reject legacy callers rather than borrowing the current claim's identity. */
  assertTaskOwner(id: string, owner: ClaimOwner | undefined): Task {
    if (!owner || !Number.isSafeInteger(owner.generation) || (owner.generation ?? 0) < 1) {
      throw new Error('A valid claim generation is required. Upgrade the worker/client and claim the task again.');
    }
    const t = this.getTask(id);
    if (!t) throw new Error(`Unknown task ${id}`);
    if (t.generation !== owner.generation || t.assignee !== owner.assignee ||
        !(owner.statuses ?? ['running', 'verifying']).includes(t.status) ||
        (['running', 'verifying'].includes(t.status) && (t.lease_until === null || t.lease_until <= Date.now()))) {
      throw new StaleAttemptError(id, t.status);
    }
    return t;
  }

  /** A claim generation is allocated under the claim transaction, independently of charged retries. */
  private advanceGeneration(id: string): void {
    this.db.prepare('UPDATE tasks SET generation = generation + 1 WHERE id = ?').run(id);
    this.invalidate();
  }

  updateTaskIfOwner(id: string, owner: ClaimOwner, patch: TaskPatch): Task {
    return tx(this.db, () => {
      const task = this.assertTaskOwner(id, owner);
      if ((patch.status === 'ready' || patch.status === 'done') && task.control) throw new Error(`Task control pending: ${task.control}`);
      // By this computer's clock: the hub counts from it how long the work may take to arrive.
      if (patch.status === 'ready' || 'ready_at' in patch) patch = { ...patch, ready_at: patch.status === 'ready' ? Date.now() : task.ready_at };
      if (patch.status === 'ready' && patch.head_sha) {
        const approved = task.approved && (!task.approved_sha || task.approved_sha === patch.head_sha);
        const required = task.needs_approval || this.configFor(task.project_id).integration.requireApproval;
        patch = { ...patch, approved, approved_sha: approved ? patch.head_sha : null, feedback_sha: null, feedback_started: false };
        if (required) patch.attention = approved ? null : 'Waiting for your approval to merge';
      }
      if (patch.status === 'ready' && this.getMeta(`busy_retries:${id}`)) this.setMeta(`busy_retries:${id}`, null);
      patch = this.limitUsageRefund(task, patch);
      const updated = this.updateTask(id, patch);
      if (patch.status && !['running', 'verifying'].includes(patch.status)) {
        // An explicit owner handback with no attached run is conclusive no-launch proof. Lease recovery uses
        // updateTask directly and must not take this path.
        this.abandonUnlaunchedClaim(id, task.generation, task.machine_id);
      }
      return updated;
    });
  }

  private limitUsageRefund(task: Task, patch: TaskPatch): TaskPatch {
    if (patch.status !== 'queued' || patch.attempts !== task.attempts - 1) return patch;
    const run = this.latestRun(task.id);
    if (!run || run.generation !== task.generation || run.status !== 'failed') return patch;
    if (run.stop_reason === 'overloaded') return this.limitBusyRetries(task, run, patch);
    if (!readUsageStopReason(run.stop_reason)?.[1]) return patch;
    // Keep this count independently of ordinary failures, which have their own retry rules.
    const key = `usage_refunds:${task.id}`;
    const refunds = Number(this.getMeta(key) ?? 0);
    if (refunds < 3) {
      this.setMeta(key, String(refunds + 1));
      return patch;
    }
    const label = getAdapter(run.agent, this.configFor(task.project_id))?.label ?? run.agent;
    const reason = `${label} still has a usage limit after three automatic retries. Check the agent on this machine, then retry the task.`;
    this.event(task.project_id, task.id, 'warn', 'task.needs_human', reason);
    return { status: 'needs_human', lease_until: null, attention: reason, last_error: reason };
  }

  /** A busy provider is no fault of the task: tried again for over an hour, each time later, before the owner is asked. */
  private limitBusyRetries(task: Task, run: Run, patch: TaskPatch): TaskPatch {
    const key = `busy_retries:${task.id}`;
    const tries = Number(this.getMeta(key) ?? 0);
    if (tries < 8) {
      this.setMeta(key, String(tries + 1));
      return { ...patch, not_before: Date.now() + Math.min(15, 2 ** tries) * 60_000 };
    }
    const label = getAdapter(run.agent, this.configFor(task.project_id))?.label ?? run.agent;
    const reason = `${label} was still too busy after more than an hour of trying. Its work is saved. Try again later.`;
    this.setMeta(key, null);
    this.event(task.project_id, task.id, 'warn', 'task.needs_human', reason);
    return { status: 'needs_human', lease_until: null, attention: reason, last_error: reason };
  }

  updateTask(id: string, patch: TaskPatch, options: { requestEdit?: boolean } = {}): Task {
    this.invalidate();
    this.changed();
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (!TASK_COLUMNS.has(k)) throw new Error(`Cannot update task column ${k}`);
      sets.push(`${k} = ?`);
      if (v === undefined || v === null) vals.push(null);
      else if (typeof v === 'boolean') vals.push(v ? 1 : 0);
      else if (Array.isArray(v)) vals.push(JSON.stringify(v));
      else vals.push(v as string | number);
    }
    // Request options can change after creation. An old identity must never suppress work no
    // longer represented by this task; lifecycle/telemetry updates keep the original identity.
    const requestFields = options.requestEdit
      ? ['title', 'prompt', 'scope', 'verify', 'priority', 'tier', 'agent', 'model', 'budget_usd', 'review', 'max_attempts', 'guidance', 'needs_approval']
      : ['title', 'prompt', 'scope', 'verify', 'guidance'];
    if ('summary' in patch) {
      sets.push('summary_machine = ?');
      vals.push(this.reporter(this.getTask(id)));
    }
    if (Object.keys(patch).some(k => requestFields.includes(k))) {
      sets.push('fingerprint = ?');
      vals.push('');
    }
    sets.push('updated_at = ?');
    vals.push(Date.now());
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    // Every status and attention change passes here, so this is the one place that notes when a task started waiting
    // on the owner. A task that keeps waiting (asked a question, then failed) keeps the moment it first stopped.
    if ('status' in patch || 'attention' in patch) {
      this.db.prepare(`UPDATE tasks SET attention_since = CASE WHEN ${WAITS_ON_OWNER_SQL} THEN COALESCE(attention_since, ?) ELSE NULL END WHERE id = ?`).run(Date.now(), id);
    }
    const t = this.getTask(id);
    if (!t) throw new Error(`Unknown task ${id}`);
    // Every claim passes here with who holds it. A computer that gives the task back clears that again, so it is kept.
    return patch.assignee ? this.keepHolder(t) : t;
  }

  private keepHolder(t: Task): Task {
    const holder = this.reporter(t);
    if (holder === null || t.joined_by.includes(holder)) return t;
    const joined_by = [...t.joined_by, holder];
    this.db.prepare('UPDATE tasks SET joined_by = ? WHERE id = ?').run(JSON.stringify(joined_by), t.id);
    return { ...t, joined_by };
  }

  /** The joined computer whose agent reports on this task now, or null when that is the hub's own. */
  reporter(t: Task | null): string | null {
    const native = parseHandoff(t?.native_handoff);
    // Work that was handed in is checked on the hub, and still described by whoever wrote it.
    if (native) return native.origin ?? null;
    const machine = t?.assignee?.startsWith('session:') ? this.machineOf(t.assignee) : t?.machine_id ?? null;
    return machine !== null && isJoined(this, machine) ? machine : null;
  }

  addUsage(id: string, costUsd: number, tokensIn: number, tokensOut: number): void {
    this.db.prepare('UPDATE tasks SET cost_usd = ROUND(cost_usd + ?, 6), tokens_in = tokens_in + ?, tokens_out = tokens_out + ?, updated_at = ? WHERE id = ?').run(costUsd, tokensIn, tokensOut, Date.now(), id);
    this.invalidate();
  }

  /** Accounting is bound to the immutable run, not its now-current task claim. Late spend still happened.
   * Sequence numbers make retries idempotent and reject reordered snapshots without granting lifecycle access. */
  recordRunUsage(runId: string, taskId: string, owner: ClaimOwner | undefined, sequence: number,
    usage: Pick<UsageSnapshot, 'costUsd' | 'tokensIn' | 'tokensOut' | 'provenance' | 'cacheReadTokens' | 'cacheWriteTokens'>): void {
    tx(this.db, () => {
      const run = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Row | undefined;
      if (!run || run.task_id !== taskId || !owner || owner.generation !== run.generation || owner.assignee !== `machine:${run.machine_id}` || (owner.generation ?? 0) < 1) throw new Error('Usage does not belong to this recorded run identity.');
      if (sequence <= Number(run.usage_seq)) return;
      if (run.agent === 'local' && usage.costUsd !== 0) throw new Error('Local inference must report zero API spend.');
      const measured = usage.provenance !== 'unknown';
      const costEstimated = usage.provenance === 'actual' || usage.provenance === 'local' ? 0 : 1;
      const cost = measured ? Math.round(usage.costUsd * 1_000_000) / 1_000_000 : Number(run.cost_usd);
      const cacheRead = measured ? usage.cacheReadTokens : run.cache_read_tokens;
      const cacheWrite = measured ? usage.cacheWriteTokens : run.cache_write_tokens;
      if (cost === Number(run.cost_usd) &&
          (!measured || (usage.tokensIn === Number(run.tokens_in) && usage.tokensOut === Number(run.tokens_out))) &&
          usage.provenance === run.usage_provenance && cacheRead === run.cache_read_tokens && cacheWrite === run.cache_write_tokens) {
        // Advance the fence even for a no-op: an older, different snapshot must not overwrite this acknowledgment.
        this.db.prepare('UPDATE runs SET usage_seq = ?, cost_estimated = ? WHERE id = ?').run(sequence, costEstimated, runId);
        return;
      }
      const planning = run.role === 'plan';
      const projectId = planning ? String(run.task_id).slice(5) : this.getTask(taskId)?.project_id ?? null;
      const delta = recordUsageDelta(this.db, { runId, sequence, taskId: planning ? null : taskId, projectId, ...usage }, {
        sequence: Number(run.usage_seq), costUsd: Number(run.cost_usd), tokensIn: Number(run.tokens_in), tokensOut: Number(run.tokens_out),
      });
      if (!delta.applied) return;
      if (!planning && (delta.costDeltaUsd || delta.tokensInDelta || delta.tokensOutDelta)) this.addUsage(taskId, delta.costDeltaUsd, delta.tokensInDelta, delta.tokensOutDelta);
      this.db.prepare(`UPDATE runs SET cost_usd = ?, tokens_in = ?, tokens_out = ?, cost_estimated = ?,
        usage_provenance = ?, cache_read_tokens = ?, cache_write_tokens = ?, usage_seq = ?,
        accounted_cost = ?, accounted_in = ?, accounted_out = ? WHERE id = ?`)
        .run(delta.totalCostUsd, delta.totalTokensIn, delta.totalTokensOut, costEstimated, usage.provenance,
          usage.provenance === 'unknown' ? run.cache_read_tokens as number | null : usage.cacheReadTokens,
          usage.provenance === 'unknown' ? run.cache_write_tokens as number | null : usage.cacheWriteTokens,
          sequence, delta.totalCostUsd, delta.totalTokensIn, delta.totalTokensOut, runId);
      this.invalidate();
      this.changed();
    });
  }

  /**
   * The one place owner guidance reaches a task's next attempt, for a redirect and for a retry with a note. It writes,
   * so callers run it inside the same transaction as the state change the guidance belongs to.
   */
  private applyGuidance(t: Task, by: string, text: string, learn = true): void {
    if (t.native_handoff) throw new Error(NATIVE_GUIDANCE_REFUSED);
    // Reusable lessons have their own 600 character limit. The next attempt needs the full guidance.
    if (learn && this.configFor(t.project_id).learning.lessons) addLesson(this, t.project_id, text, 'you', widenScope(t.scope), t.id);
    this.updateTask(t.id, { retry_note: `${by} says: ${text}` });
  }

  /**
   * Queues a stopped task again. With a note, the restart and the note are one transaction: both happen, or the call
   * fails and nothing changes. Without one, the last attempt's notes are kept for the next attempt, as before.
   */
  private retry(id: string, by: string, note?: string, review?: ReviewedVersion, learn = true, askPlace = false): Task {
    return tx(this.db, () => {
      const t = this.getTask(id);
      if (!t) throw new Error(`No task ${id}`);
      if (note !== undefined && t.native_handoff) throw new Error(NATIVE_GUIDANCE_REFUSED);
      if (t.place_pending) {
        if (t.status === 'needs_human') throw new Error('Approve this task to let it run there, or cancel it.');
        return this.waitForPlace(id);
      }
      if (serviceHold(this.db, `task:${id}`)) throw new Error('Inspect and resolve the pending provider request with ym providers pending/resolve before retrying.');
      if (review) {
        if (t.status !== 'ready' || !t.attention || t.approved || t.head_sha !== review.commit) {
          throw new Error('The reviewed version is no longer awaiting approval. Open the latest change.');
        }
      } else if (!['needs_human', 'failed', 'canceled', 'queued'].includes(t.status)) {
        throw new Error(`${id} is ${t.status}; only stopped tasks can be retried.`);
      }
      const native = parseHandoff(t.native_handoff);
      if (native) this.db.prepare('UPDATE tasks SET native_handoff = ? WHERE id = ?').run(JSON.stringify({ ...native, sha: null }), id);
      if (note !== undefined) this.applyGuidance(t, by, review ? `On ${placeOf(review)} at ${review.commit}: ${note}` : note, learn && !review);
      const fresh = this.updateTask(id, {
        status: 'queued', attention: null, not_before: null, same_error_count: 0, error_fp: null, control: null,
        assignee: null, machine_id: null, lease_until: null,
        max_attempts: Math.max(t.max_attempts, t.attempts + 1), wait_for: null, conflict_rounds: 0,
        ...(review ? { ready_at: null, approved: false, approved_sha: null, feedback_sha: review.commit, feedback_started: false, needs_approval: true } : {}),
        ...(native ? { attention: 'Take this task again by id in your native client, then resubmit the intended commit.' } : {}),
      });
      if (review) this.event(t.project_id, id, 'info', 'task.review_changes', `${by} requested changes on ${placeOf(review)}`, review);
      else this.event(t.project_id, id, 'info', 'task.retry', `${by} asked to retry "${t.title}"${note !== undefined ? ` with a note: ${clip(note, 160)}` : ''}`);
      if (!askPlace) return fresh;
      this.db.prepare('UPDATE tasks SET place_pending = 1 WHERE id = ?').run(id);
      return this.waitForPlace(id);
    });
  }

  requestChanges(id: string, by: string, note: string, review: ReviewedVersion): Task {
    return this.retry(id, by, note, review);
  }

  /** User and agent controls. All are safe to repeat. `askPlace`: a retry waits until the owner agrees again to where it runs. */
  control(id: string, action: 'retry' | 'cancel' | 'stop' | 'approve' | 'prioritize' | 'redirect' | 'confirm-stopped', by: string, note?: string, options: { remote?: boolean; expectedCommit?: string; learn?: boolean; place?: boolean; askPlace?: boolean; clearUsageHold?: boolean } = {}): Task {
    const t = this.getTask(id);
    if (!t) throw new Error(`No task ${id}`);
    switch (action) {
      case 'confirm-stopped': {
        if (!note || note.trim().length < 12) throw new Error('Describe how you confirmed every process from this run has stopped (at least 12 characters).');
        return tx(this.db, () => {
          const current = this.getTask(id)!;
          if (['running', 'verifying', 'merging'].includes(current.status)) throw new Error('Stop the active task before confirming recovered process exit.');
          const holds = this.runsFor(id).filter(r => {
            if (r.status !== 'cleanup_failed') return false;
            if (options.remote) {
              if (this.getMeta(`recovery:${r.id}`) !== 'remote_lease_expired') return false;
              const machine = this.getMachine(r.machine_id);
              const credential = this.db.prepare('SELECT COUNT(*) AS total, SUM(revoked_at IS NULL AND expires_at > ?) AS live FROM fleet_credentials WHERE machine_id = ?').get(Date.now(), r.machine_id) as { total: number; live: number | null };
              const externalOnHub = machine?.is_hub && this.getMeta(`http_run:${r.id}`) === '1';
              const controllerSeen = controllerLastSeen(this.db, r.task_id, r.machine_id, r.generation);
              if (credential.total > 0 && !credential.live) return true;
              if (controllerSeen !== null) return Date.now() - controllerSeen > LEASE_MS;
              return externalOnHub || !machine || Date.now() - machine.last_seen > LEASE_MS;
            }
            return r.pid === null && (r.phase?.endsWith(':spawning') || this.getMeta(`recovery:${r.id}`) === 'local_exit_unacknowledged' ||
              hasUnregisteredUtilities(this.db, runUtilityKey(r.id)));
          });
          if (!holds.length) throw new Error('No PID-less process-recovery hold exists for this task.');
          const unreadableUtilities: string[] = [];
          for (const run of holds) {
            if (attestUtilitiesStopped(this.db, runUtilityKey(run.id))) unreadableUtilities.push(run.id);
            this.setMeta(`recovery:${run.id}`, null);
            this.updateRun(run.id, { status: 'stopped', phase: null, pid: null, proc_started: null, ended_at: Date.now(), stop_reason: keepCause(`Owner ${by} attested stopped: ${clip(note, 1000)}`, run.stop_reason) });
            const budget = listHeld(this.db).find(r => r.runId === run.id);
            if (budget) release(this.db, budget.id, { kind: 'exited', runId: run.id });
          }
          this.event(current.project_id, id, 'warn', 'process.owner_confirmed_stopped', `${by} attested that run processes have stopped: ${clip(note, 1000)}`,
            { runs: holds.map(r => ({ id: r.id, generation: r.generation, machineId: r.machine_id, phase: r.phase })),
              ...(unreadableUtilities.length ? { unreadableUtilities } : {}) });
          return this.updateTask(id, { attention: 'You confirmed the earlier process stopped. Yardmaster did not delete its copy of your code. Try the task again when you are ready.' });
        });
      }
      case 'redirect': {
        if (t.native_handoff) throw new Error(NATIVE_GUIDANCE_REFUSED);
        const text = note?.trim();
        if (!text) throw new Error('Say what the agent should do differently.');
        if (TERMINAL_STATUSES.includes(t.status)) throw new Error(`${id} is ${t.status}; retry it instead.`);
        // A stopped task acts on guidance only by starting again, which is exactly a retry with a note.
        if (t.status === 'needs_human') return this.retry(id, by, text, undefined, options.learn);
        return tx(this.db, () => {
          const running = ['running', 'verifying'].includes(t.status);
          this.applyGuidance(t, by, text, options.learn);
          const next = this.updateTask(id, { control: running ? 'redirect' : t.control });
          this.event(t.project_id, id, 'info', 'task.redirect', `${by} redirected "${t.title}": ${clip(text, 160)}${running ? ' (the agent restarts with this guidance, keeping its work so far)' : ''}`);
          return next;
        });
      }
      case 'retry': return tx(this.db, () => {
        const text = note?.trim();
        if (text === '') throw new Error('Write the note, or leave it out to try the task again without one.');
        const next = this.retry(id, by, text, undefined, options.learn, options.askPlace);
        if (options.clearUsageHold && next.status === 'queued') {
          this.setMeta(`usage_refunds:${id}`, null);
          this.setMeta(`busy_retries:${id}`, null);
          this.clearUsageHold(next, by);
        }
        return next;
      });
      case 'cancel': {
        if (TERMINAL_STATUSES.includes(t.status)) return t;
        const next = this.updateTask(id, { status: 'canceled', control: ACTIVE_STATUSES.includes(t.status) ? 'stop' : null, finished_at: Date.now(), attention: null });
        this.abandonUnlaunchedClaim(t.id);
        this.releaseLocks(t.project_id, id);
        this.event(t.project_id, id, 'warn', 'task.canceled', `${by} canceled "${t.title}". Its branch and worktree are kept until cleanup confirms nothing is lost.`);
        return next;
      }
      case 'stop': {
        if (!['running', 'verifying'].includes(t.status)) throw new Error(`${id} is not running.`);
        const next = this.updateTask(id, { control: 'stop' });
        this.event(t.project_id, id, 'warn', 'task.stop', `${by} asked to stop "${t.title}"`);
        return next;
      }
      case 'approve': return tx(this.db, () => {
        const current = this.getTask(id)!;
        // Asked about the place only: once it is settled, asking again changes nothing.
        if (options.place) return current.place_pending ? this.agreeToPlace(current, by) : current;
        if (current.place_pending && !options.expectedCommit) return this.agreeToPlace(current, by);
        if (options.expectedCommit && (current.status !== 'ready' || current.head_sha !== options.expectedCommit)) {
          throw new Error('The change moved since you opened it. Review the latest version before approving.');
        }
        // Its first approval was about where it runs. A repeated one must not approve a change that nobody has seen.
        if (current.origin_machine && current.status !== 'ready' && !current.approved) {
          throw new Error(`"${clip(current.title, 60)}" has not finished, so there is no change to approve yet.`);
        }
        if (current.feedback_sha && current.status !== 'ready') throw new Error('Wait for the revised change before approving.');
        const next = this.updateTask(id, { approved: true, approved_sha: current.status === 'ready' ? current.head_sha : current.approved_sha,
          attention: current.status === 'ready' ? null : current.attention });
        this.event(current.project_id, id, 'info', 'task.approved', `${by} approved merging "${current.title}"`);
        return next;
      });
      case 'prioritize': return tx(this.db, () => {
        const current = this.getTask(id)!;
        const next = this.updateTask(id, { priority: current.priority + 5 });
        if (options.clearUsageHold && next.status === 'queued') this.clearUsageHold(next, by);
        return next;
      });
    }
  }

  /** Where it runs is all the owner agrees to here. The finished change is still checked, and approved where that is asked. */
  private agreeToPlace(t: Task, by: string): Task {
    if (TERMINAL_STATUSES.includes(t.status)) throw new Error(`${t.id} is ${t.status}. Try it again first.`);
    const members = t.race_group ? this.raceMembers(t.race_group).filter((m) => m.place_pending && m.status === 'needs_human') : [t];
    for (const m of members) {
      this.db.prepare('UPDATE tasks SET place_pending = 0 WHERE id = ?').run(m.id);
      this.updateTask(m.id, { status: 'queued', attention: null });
    }
    this.event(t.project_id, t.id, 'info', 'task.place_approved', `${by} let "${t.title}" run on ${placeName(this, t.run_on)}`);
    return this.getTask(t.id)!;
  }

  // ---------- fleet pause ----------

  getMeta(key: string): string | null {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  setMeta(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /** Pausing stops new work from starting. Running agents finish unless the caller also stops them. */
  setPaused(projectId: string | null, paused: boolean, by: string): void {
    this.setMeta(`paused:${projectId ?? '*'}`, paused ? JSON.stringify({ by, at: Date.now() }) : null);
    this.changed();
    const name = projectId ? `"${this.getProject(projectId)?.name ?? projectId}"` : 'all projects';
    this.event(projectId, null, paused ? 'warn' : 'info', paused ? 'fleet.paused' : 'fleet.resumed', paused ? `${by} paused new work on ${name}` : `${by} resumed work on ${name}`);
  }

  pausedState(projectId?: string | null): { paused: boolean; by: string | null; scope: 'all' | 'project' | null } {
    return this.memo(`paused:${projectId ?? ''}`, () => this.pausedStateUncached(projectId));
  }

  private pausedStateUncached(projectId?: string | null): { paused: boolean; by: string | null; scope: 'all' | 'project' | null } {
    const all = this.getMeta('paused:*');
    if (all) return { paused: true, by: (JSON.parse(all) as { by: string }).by, scope: 'all' };
    const one = projectId ? this.getMeta(`paused:${projectId}`) : null;
    if (one) return { paused: true, by: (JSON.parse(one) as { by: string }).by, scope: 'project' };
    return { paused: false, by: null, scope: null };
  }

  async anyMerging(projectId: string): Promise<boolean> {
    return this.listTasks(projectId, ['merging']).length > 0;
  }

  // ---------- scheduling ----------

  activeScopes(projectId: string, excludeId?: string): { task: Task; scope: string[] }[] {
    const all = this.memo(`active:${projectId}`, () => {
      const active = this.listTasks(projectId, ACTIVE_STATUSES);
      if (!active.length) return [];
      // Files each active task has actually touched, from its latest run: one query instead of one per task.
      const touched = new Map<string, string[]>();
      const rows = this.db
        .prepare(`SELECT id, task_id, touched FROM runs WHERE role = 'implement' AND task_id IN (${active.map(() => '?').join(',')}) ORDER BY started_at, rowid`)
        .all(...active.map((t) => t.id)) as { id: string; task_id: string; touched: string }[];
      for (const r of rows) touched.set(r.task_id, this.decodeRunJson(r, 'touched', TouchedSchema, []));
      return active.map((task) => ({ task, scope: [...new Set([...this.effectiveScope(task), ...(touched.get(task.id) ?? []).map(literalPattern)])] }));
    });
    if (!excludeId) return all;
    // Members of the same race intentionally work on the same files in separate worktrees.
    const group = all.find((a) => a.task.id === excludeId)?.task.race_group ?? this.getTask(excludeId)?.race_group ?? null;
    return all.filter((a) => a.task.id !== excludeId && (!group || a.task.race_group !== group));
  }

  private warnLegacyScope(task: Task): void {
    const key = `scope:legacy:${task.id}`;
    if (this.getMeta(key)) return;
    this.setMeta(key, '1');
    this.event(task.project_id, task.id, 'warn', 'task.scope_legacy', 'Stored scope exceeds safe matching limits. This task requires scope editing; active work conservatively covers the repository.');
  }

  effectiveScope(task: Task): string[] {
    if (!validPatterns(task.scope, 200)) { this.warnLegacyScope(task); return ['**']; }
    if (task.scope.length) return task.scope;
    return this.configFor(task.project_id).unknownScope === 'exclusive' ? ['**'] : [];
  }

  activeLocks(projectId: string): { pattern: string; holder: string; reason: string | null; lease_until: number }[] {
    return this.memo(`locks:${projectId}`, () => this.activeLocksUncached(projectId));
  }

  private activeLocksUncached(projectId: string): { pattern: string; holder: string; reason: string | null; lease_until: number }[] {
    return this.db.prepare('SELECT pattern, holder, reason, lease_until FROM locks WHERE project_id = ? AND lease_until > ?').all(projectId, Date.now()) as {
      pattern: string; holder: string; reason: string | null; lease_until: number;
    }[];
  }

  /** Records spend outside any task (planning), so the daily budget sees it. */
  recordSpend(s: { projectId: string | null; agent: string; model: string | null; costUsd: number; tokensIn: number; tokensOut: number; role: string; machineId: string }): void {
    tx(this.db, () => {
      const now = Date.now();
      const id = shortId('r');
      this.db
        .prepare(`INSERT INTO runs (id, task_id, attempt, machine_id, agent, model, status, cost_usd, tokens_in, tokens_out, cost_estimated, started_at, ended_at, role)
                  VALUES (?, ?, 0, ?, ?, ?, 'succeeded', ?, ?, ?, 0, ?, ?, ?)`)
        .run(id, `${s.role}:${s.projectId ?? 'none'}`, s.machineId, s.agent, s.model, s.costUsd, s.tokensIn, s.tokensOut, now, now, s.role);
      recordUsageDelta(this.db, { runId: id, sequence: 1, taskId: null, ...s, provenance: 'actual' });
      this.db.prepare('UPDATE runs SET usage_seq = 1, accounted_cost = cost_usd, accounted_in = tokens_in, accounted_out = tokens_out WHERE id = ?').run(id);
      this.invalidate();
    });
  }

  spentToday(): number {
    return this.passMemo
      ? this.displayAllowance({ taskId: null, taskCapUsd: null, dailyCapUsd: null }).observedTodayUsd
      : this.spentTodayUncached();
  }

  private spentTodayUncached(): number {
    return observedSpendUsd(this.db);
  }

  /** Verified track record per agent on this project (overall and per tier), used by the learned router. */
  agentStats(projectId: string): Record<string, AgentStats> {
    return this.memo(`stats:${projectId}`, () => this.agentStatsUncached(projectId));
  }

  private agentStatsUncached(projectId: string): Record<string, AgentStats> {
    const rows = this.db
      .prepare(
        `SELECT r.agent, r.model, COALESCE(r.tier, t.tier) AS tier, COUNT(*) AS runs,
                SUM(CASE WHEN r.status = 'succeeded' THEN 1 ELSE 0 END) AS verified,
                SUM(r.cost_usd) AS cost, SUM(CASE WHEN r.status = 'succeeded' THEN (r.ended_at - r.started_at) ELSE 0 END) AS ms
         FROM runs r JOIN tasks t ON t.id = r.task_id
         WHERE t.project_id = ? AND r.role = 'implement' AND r.status IN ('succeeded', 'failed', 'stopped')
         GROUP BY r.agent, r.model, COALESCE(r.tier, t.tier)`,
      )
      .all(projectId) as { agent: string; model: string | null; tier: string; runs: number; verified: number; cost: number; ms: number }[];
    const out: Record<string, AgentStats> = {};
    for (const r of rows) {
      const a = (out[r.agent] ??= { runs: 0, verified: 0, cost: 0, ms: 0, byTier: {}, byModel: {} });
      a.runs += r.runs;
      a.verified += r.verified;
      a.cost += r.cost ?? 0;
      a.ms += r.ms ?? 0;
      const tier = (a.byTier[r.tier] ??= { runs: 0, verified: 0, cost: 0 });
      tier.runs += r.runs; tier.verified += r.verified; tier.cost += r.cost ?? 0;
      (a.byModel![JSON.stringify(r.model)] ??= {})[r.tier] = { runs: r.runs, verified: r.verified, cost: r.cost ?? 0 };
    }
    return out;
  }

  private displayAllowance(query: AllowanceQuery) {
    if (!this.passMemo) return readAllowance(this.db, query);
    return this.memo('budget-display', () => createAllowanceReader(this.db))(query);
  }

  private processHold(taskId: string): 'process' | 'utility' | null {
    // Reuse the prepared query, never its result: holds remain fresh through external
    // connections, direct journal writes and transaction/savepoint rollbacks.
    const row = this.processHoldQuery.get(taskId) as { kind: 'process' | 'utility' } | undefined;
    return row?.kind ?? null;
  }

  private usageHolds(machineId: string): Record<string, UsageHold> {
    return this.memo(`usage-holds:${machineId}`, () => JSON.parse(this.getMeta(`agent_usage:${machineId}`) ?? '{}') as Record<string, UsageHold>);
  }

  limitedAgents(machineId: string, now = Date.now()): { agent: string; until: number }[] {
    return Object.entries(this.usageHolds(machineId)).filter(([, hold]) => hold.until > now).map(([agent, { until }]) => ({ agent, until }));
  }

  private machinesForUsage(task: Task, now: number): Machine[] {
    return this.listMachines().filter(m => isOnline(m, now) && fits(this, task.run_on, m.id) &&
      m.info.repos[task.project_id] && (!task.feedback_sha || m.info.reviewFeedback));
  }

  private waitingForUsage(task: Task, now: number): { agent: string; hold: UsageHold } | null {
    const config = this.configFor(task.project_id);
    const agents = (task.agent ? [task.agent] : routingFor(config, task.tier)).filter(a => agentSettings(config, a).enabled);
    let first: { agent: string; hold: UsageHold } | null = null;
    for (const machine of this.machinesForUsage(task, now)) {
      for (const agent of agents) {
        if (!machine.info.agents.includes(agent)) continue;
        const hold = this.usageHolds(machine.id)[agent];
        if (!hold || hold.until <= now) return null;
        if (!first || hold.until < first.hold.until) first = { agent, hold };
      }
    }
    return first;
  }

  private usageWait(task: Task, now: number): string | null {
    const first = this.waitingForUsage(task, now);
    return first ? usageWaitMessage(getAdapter(first.agent, this.configFor(task.project_id))?.label ?? first.agent, first.hold) : null;
  }

  private clearUsageHold(task: Task, by: string): void {
    if (task.native_handoff || task.place_pending) return;
    const now = Date.now();
    const waiting = this.waitingForUsage(task, now);
    if (!waiting) return;
    const { agent } = waiting;
    for (const machine of this.machinesForUsage(task, now)) {
      if (!machine.info.agents.includes(agent)) continue;
      const holds = { ...this.usageHolds(machine.id) };
      if (!holds[agent] || holds[agent].until <= now) continue;
      delete holds[agent];
      this.setMeta(`agent_usage:${machine.id}`, Object.keys(holds).length ? JSON.stringify(holds) : null);
    }
    this.invalidate();
    this.event(task.project_id, task.id, 'info', 'task.usage_retry', `${by} asked Yardmaster to try ${agent} again for "${task.title}".`);
  }

  /** Why a queued task is not running yet, in plain language. Null means it can start now. */
  blocker(task: Task, now = Date.now(), reservationHolder?: string, checkBudget = true, checkUsage = true): string | null {
    if (!validPatterns(task.scope, 200)) {
      this.warnLegacyScope(task);
      return 'Stored scope exceeds safe matching limits. Edit this task to at most 200 patterns of 1024 characters and 64 wildcards each.';
    }
    if (task.place_pending) return `Waiting for the owner to let it run on ${placeName(this, task.run_on)}.`;
    const service = serviceHold(this.db, `task:${task.id}`);
    if (service) return `Provider request ${service.requestId} needs inspection. Use ym providers pending/resolve before retrying.`;
    const hold = this.processHold(task.id);
    if (hold === 'process') return 'An earlier process may still be running, so this task is on hold until it is confirmed stopped.';
    if (hold === 'utility') return 'An earlier git or file copy command may still be running, so this task is on hold until it is confirmed stopped.';
    if (task.native_handoff && !parseHandoff(task.native_handoff)?.sha && !reservationHolder) return 'Waiting for the native client to take this task again by id and resubmit.';
    const pause = this.pausedState(task.project_id);
    if (pause.paused) return `Paused by ${pause.by ?? 'you'}. Resume to start new work.`;
    if (task.not_before && task.not_before > now) return `Retrying in ${Math.ceil((task.not_before - now) / 1000)}s`;
    const deps = this.depsOf(task.id).filter((d) => this.depState(d) !== 'done');
    if (deps.length) {
      const d = deps[0]!;
      const more = deps.length > 1 ? ` and ${deps.length - 1} more` : '';
      return this.depState(d) === 'dead'
        ? `Blocked: it needs ${d.id} "${clip(d.title, 40)}", which ${d.status === 'failed' ? 'failed' : 'was canceled'}`
        : `Waiting for ${d.id} "${clip(d.title, 40)}"${more} to finish`;
    }
    if (task.wait_for) {
      const w = this.getTask(task.wait_for);
      if (w && !TERMINAL_STATUSES.includes(w.status)) return `Paused until ${w.id} "${clip(w.title, 40)}" merges (both edit the same files)`;
    }
    const mine = this.effectiveScope(task);
    if (mine.length) {
      const graph = this.configFor(task.project_id).coupling === 'serialize' ? this.graphs.get(task.project_id) : undefined;
      for (const { task: other, scope } of this.activeScopes(task.project_id, task.id)) {
        const hits = scopesOverlap(mine, scope);
        if (hits.length) return `Waiting: ${other.id} "${clip(other.title, 40)}" is changing overlapping files (${clip(fromLiteralPattern(hits[0]!), 50)})`;
        const tied = graph ? coupling(graph, mine, scope)[0] : undefined;
        if (tied) return `Waiting: ${other.id} "${clip(other.title, 40)}" is changing ${tied.theirs}, which ${tied.mine} ${tied.direction === 'imports' ? 'imports' : 'is imported by'}`;
      }
      for (const lock of this.activeLocks(task.project_id)) {
        if (lock.holder === task.id || lock.holder === reservationHolder) continue;
        const hits = scopesOverlap(mine, [lock.pattern]);
        if (hits.length) {
          const session = this.db.prepare('SELECT name FROM sessions WHERE id = ? AND project_id = ?').get(lock.holder, task.project_id) as { name: string } | undefined;
          const label = session ? `${session.name} (${lock.holder})` : lock.holder;
          return `Waiting: ${label} has reserved ${fromLiteralPattern(lock.pattern)}${lock.reason ? ` (${clip(lock.reason, 40)})` : ''}`;
        }
      }
    }
    if (checkBudget && task.agent !== 'local') {
      const config = this.configFor(task.project_id);
      const allowance = this.displayAllowance({ taskId: task.id, taskCapUsd: task.budget_usd, dailyCapUsd: config.budget.dailyUsd });
      if (allowance.availableUsd !== null && allowance.availableUsd < .01) {
        const canRunLocally = !task.agent && config.agents.local?.enabled && routingFor(config, task.tier).includes('local') &&
          this.listMachines().some(m => isOnline(m, now) && m.info.repos[task.project_id] && m.info.agents.includes('local'));
        if (!canRunLocally) return describeBudgetHold(allowance);
      }
    }
    return checkUsage && !reservationHolder && !task.native_handoff ? this.usageWait(task, now) : null;
  }

  /** Atomically hands the best runnable task to a machine. Safe to call concurrently from many processes. */
  claimNext(req: ClaimRequest): Claim | null {
    return this.pass(() => this.claimNextInPass(req));
  }

  private claimNextInPass(req: ClaimRequest): Claim | null {
    return tx(this.db, () => {
      const now = Date.now();
      const limited = new Set(this.limitedAgents(req.machineId, now).map(h => h.agent));
      const installed = req.agents.filter(a => !limited.has(a));
      const queued = (this.db.prepare("SELECT * FROM tasks WHERE status = 'queued' AND assignee IS NULL ORDER BY priority DESC, created_at ASC").all() as Row[]).map(toTask);
      const paths = new Map<string, Map<string, number>>();
      const cp = (t: Task) => {
        if (!paths.has(t.project_id)) paths.set(t.project_id, this.criticalPath(t.project_id));
        return paths.get(t.project_id)!.get(t.id) ?? 0;
      };
      // Priority first, then the task that unblocks the most downstream work, then age.
      queued.sort((a, b) => b.priority - a.priority || cp(b) - cp(a) || a.created_at - b.created_at);
      for (const task of queued) {
        if (!req.repos[task.project_id]) continue;
        if (task.feedback_sha && !req.reviewFeedback) continue;
        const service = serviceHold(this.db, `task:${task.id}`);
        if (service) { this.updateTask(task.id, { status: 'needs_human', attention: `Provider request ${service.requestId} may still be running remotely. Inspect it with ym providers pending/resolve before retrying.` }); continue; }
        const native = parseHandoff(task.native_handoff);
        if (native && !native.sha) continue;
        if (native && native.machineId !== req.machineId) continue;
        // Submitted work is only checked, which the hub does wherever it was written.
        if (!native && !fits(this, task.run_on, req.machineId)) continue;
        if (req.activeTaskIds?.includes(task.id) || this.blocker(task, now, undefined, false, false)) continue;
        // Retries go back to the machine that has the task's worktree (and its partial work), while it is online.
        const prev = this.latestRun(task.id);
        if (prev && prev.machine_id !== req.machineId) {
          const home = this.getMachine(prev.machine_id);
          const cfg = this.configFor(task.project_id);
          const wanted = task.agent ? [task.agent] : routingFor(cfg, task.tier);
          const homeCanRun = home && isOnline(home, now) && home.info.repos?.[task.project_id] && home.info.running < home.info.maxParallel &&
            home.info.agents.some(a => wanted.includes(a) && agentSettings(cfg, a).enabled && (this.usageHolds(home.id)[a]?.until ?? 0) <= now);
          // Only wait for the home machine while it could actually take the retry; otherwise start fresh here.
          if (homeCanRun && (!task.feedback_sha || home?.info.reviewFeedback === true)) continue;
        }
        const cfg = this.configFor(task.project_id);
        const routeOptions = {
          config: cfg, tier: task.tier, forced: task.agent, installed,
          runningByAgent: req.runningByAgent, stats: this.agentStats(task.project_id),
        };
        let route = native ? { agent: 'native', model: null, reason: 'Verify the submitted native artifact without coding inference' } : chooseAgent(routeOptions);
        if (!route) continue;
        const project = this.getProject(task.project_id)!;
        const admit = (agent: string) => reserve(this.db, { phase: 'implement', projectId: task.project_id, taskId: task.id,
          taskCapUsd: task.budget_usd, dailyCapUsd: cfg.budget.dailyUsd, enforcement: enforcementFor(agent) });
        let admission = admit(route.agent);
        if (!admission.ok && !native && installed.includes('local')) {
          const fallback = chooseAgent({ ...routeOptions, installed: ['local'] });
          if (fallback) {
            route = { ...fallback, reason: 'Using local inference because the API budget has no allowance' };
            admission = admit(route.agent);
          }
        }
        if (!admission.ok) continue;
        this.db.prepare('UPDATE budget_reservations SET claim_generation = ?, claim_machine = ? WHERE id = ?')
          .run(task.generation + 1, req.machineId, admission.reservation.id);
        this.advanceGeneration(task.id);
        const claimed = this.updateTask(task.id, {
          status: 'running', machine_id: req.machineId, assignee: `machine:${req.machineId}`, attempts: task.attempts + 1,
          started_at: task.started_at ?? now, lease_until: now + LEASE_MS, model: route.model, control: null, attention: null,
          branch: task.branch ?? `yardmaster/${task.id}`,
        });
        const machine = this.getMachine(req.machineId);
        this.event(task.project_id, task.id, 'info', 'task.started',
          `${route.agent}${route.model ? ` (${route.model})` : ''} started "${task.title}" on ${machine?.name ?? req.machineId}${claimed.attempts > 1 ? ` (attempt ${claimed.attempts})` : ''}`,
          { agent: route.agent, reason: route.reason });
        return { task: claimed, project, route, reservation: admission.reservation };
      }
      const daily = queued[0] ? this.configFor(queued[0].project_id).budget.dailyUsd : null;
      const day = new Date().toDateString();
      if (daily !== null && queued.length && this.spentToday() >= daily && this.budgetWarnedDay !== day) {
        this.budgetWarnedDay = day;
        this.event(null, null, 'warn', 'budget.daily', `Today's budget ($${daily}) is used up. New work that needs API spend will wait until tomorrow or until you raise budget.dailyUsd.`);
      }
      return null;
    });
  }

  renewLease(taskId: string, machineId: string, generation?: number): boolean {
    // Missing/legacy generations never extend the current owner's lease.
    if (!Number.isSafeInteger(generation) || (generation ?? 0) < 1) return false;
    const now = Date.now();
    const r = this.db.prepare(`UPDATE tasks SET lease_until = ? WHERE id = ? AND machine_id = ?
      AND assignee = ? AND generation = ? AND lease_until > ? AND status IN ('running', 'verifying')`)
      .run(now + LEASE_MS, taskId, machineId, `machine:${machineId}`, generation!, now);
    return Number(r.changes) > 0;
  }

  renewSessionLease(taskId: string, sessionId: string, generation: number): boolean {
    if (!Number.isSafeInteger(generation) || generation < 1) return false;
    const now = Date.now();
    const r = this.db.prepare(`UPDATE tasks SET lease_until = ? WHERE id = ? AND assignee = ?
      AND generation = ? AND lease_until > ? AND status = 'running'`)
      .run(now + 60 * 60_000, taskId, sessionId, generation, now);
    return Number(r.changes) > 0;
  }

  // ---------- runs ----------

  startRun(task: Task, machineId: string, agent: string, model: string | null, logPath: string, role: 'implement' | 'review' = 'implement', implementationExited?: string): Run {
    return tx(this.db, () => {
      const current = this.assertTaskOwner(task.id, { generation: task.generation, assignee: `machine:${machineId}` });
      if (current.control) throw new Error(`Task control pending: ${current.control}`);
      if (implementationExited) {
        const previous = this.getRun(implementationExited);
        if (role !== 'review' || previous?.role !== 'implement' || previous.task_id !== current.id || previous.generation !== current.generation) throw new Error('Review exit proof must name this claim’s implementation run.');
        this.confirmRunExit(previous.id, current.id, { generation: current.generation, assignee: `machine:${machineId}` });
      }
      let reservation: Reservation;
      if (role === 'implement') {
        const held = this.db.prepare(`SELECT id, run_id FROM budget_reservations WHERE task_id = ? AND phase = 'implement'
          AND state = 'held' AND claim_generation = ? AND claim_machine = ?`).get(task.id, current.generation, machineId) as { id: string; run_id: string | null } | undefined;
        if (held?.run_id) throw new Error('This claim already has an implementation run.');
        if (held) {
          reservation = listHeld(this.db).find(r => r.id === held.id)!;
          if ((reservation.enforcement === 'local') !== (agent === 'local')) throw new Error('Run agent does not match the claim’s local inference reservation.');
        }
        else reservation = this.admitTaskPhase(current, agent, role);
      } else {
        // Exit proof must already have released the implementation hold. Status alone is insufficient.
        if (listHeld(this.db).some(r => r.taskId === task.id && r.phase === 'implement')) throw new Error('Review waits for confirmed implementation exit.');
        reservation = this.admitTaskPhase(current, agent, role);
      }
      const id = shortId('r');
      this.db.prepare('INSERT INTO runs (id, task_id, generation, attempt, machine_id, agent, model, log_path, status, started_at, role, tier, phase) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, task.id, current.generation, current.attempts, machineId, agent, model, logPath, 'running', Date.now(), role, current.tier, role === 'review' ? 'review_wait' : 'prepare');
      attachRun(this.db, reservation.id, id);
      this.invalidate();
      return this.getRun(id)!;
    });
  }

  private admitTaskPhase(task: Task, agent: string, phase: 'implement' | 'review'): Reservation {
    const cfg = this.configFor(task.project_id);
    const admission = reserve(this.db, { phase, projectId: task.project_id, taskId: task.id,
      taskCapUsd: task.budget_usd, dailyCapUsd: cfg.budget.dailyUsd,
      phaseCapUsd: phase === 'review' ? cfg.review.budgetUsd : null, enforcement: enforcementFor(agent) });
    if (!admission.ok) throw new BudgetDenied(phase, admission);
    if (phase === 'implement') this.db.prepare('UPDATE budget_reservations SET claim_generation = ?, claim_machine = ? WHERE id = ?').run(task.generation, task.machine_id, admission.reservation.id);
    return admission.reservation;
  }

  /** Only for a claim that failed before a run could attach. Never called by lease expiry/reclaim. */
  abandonUnlaunchedClaim(taskId: string, generation: number | null = null, machineId: string | null = null): void {
    tx(this.db, () => {
      const rows = this.db.prepare(`SELECT id FROM budget_reservations WHERE task_id = ? AND (? IS NULL OR claim_generation = ?)
        AND (? IS NULL OR claim_machine = ?) AND run_id IS NULL AND state = 'held'`).all(taskId, generation, generation, machineId, machineId) as { id: string }[];
      for (const row of rows) release(this.db, row.id, { kind: 'no_launch' });
      this.invalidate();
    });
  }

  /** Requires the current claim for launch, but historical identity for exit/accounting. */
  launchBudget(runId: string, owner: ClaimOwner | undefined): Reservation {
    return this.withRunOwner(runId, owner, () => {
      const run = this.getRun(runId)!;
      const task = this.getTask(run.task_id)!;
      if (run.status !== 'running' || task.control) throw new Error('Run is no longer launchable.');
      const hold = this.usageHolds(run.machine_id)[run.agent];
      if (hold && hold.until > Date.now()) {
        const label = getAdapter(run.agent, this.configFor(task.project_id))?.label ?? run.agent;
        throw new Error(USAGE_HOLD + usageWaitMessage(label, hold));
      }
      return requireHeld(this.db, runId);
    });
  }

  confirmRunExit(runId: string, taskId: string, owner: ClaimOwner, process?: { pid: number; startedAt: number }, noLaunchPhase?: string): void {
    tx(this.db, () => {
      const run = this.getRun(runId);
      if (!run || run.task_id !== taskId || !owner.generation || run.generation !== owner.generation || owner.assignee !== `machine:${run.machine_id}`) throw new Error('Exit acknowledgment does not belong to this run.');
      const held = listHeld(this.db).find(r => r.runId === runId);
      if (!utilitiesStopped(this.db, runUtilityKey(runId))) throw new Error('Owned utilities have not all confirmed exit.');
      if (!held && !['running', 'lost', 'cleanup_failed'].includes(run.status)) {
        forgetStoppedUtilities(this.db, runUtilityKey(runId));
        return; // An acknowledged exit is replay-safe.
      }
      const matchedNoLaunch = noLaunchPhase !== undefined && run.pid === null && run.phase === noLaunchPhase && !noLaunchPhase.endsWith(':spawning');
      // The model phase can already have acknowledged exit before a later utility is orphaned.
      // Its released reservation is durable evidence of that earlier acknowledgment; every utility
      // must still confirm exit above, and a recorded/spawning main child can never take this path.
      const phaseAlreadyExited = !held && run.status === 'cleanup_failed' && run.pid === null && !run.phase?.endsWith(':spawning') &&
        this.getMeta(`recovery:${runId}`) === 'remote_lease_expired' &&
        !!this.db.prepare("SELECT 1 FROM budget_reservations WHERE run_id = ? AND state = 'released'").get(runId);
      if (noLaunchPhase !== undefined && !matchedNoLaunch && !phaseAlreadyExited) throw new Error('No-launch phase does not match this recorded run.');
      const matchedProcess = process !== undefined && run.pid === process.pid && run.proc_started !== null && run.proc_started === process.startedAt;
      if (process && !matchedProcess) throw new Error('Exit process identity does not match this recorded run.');
      if (run.status === 'cleanup_failed' && !matchedProcess && !matchedNoLaunch && !phaseAlreadyExited) throw new Error('Process cleanup failed; identity-proven recovery must confirm exit before releasing its budget.');
      const remoteRecovery = run.status === 'cleanup_failed' && this.getMeta(`recovery:${run.id}`) === 'remote_lease_expired';
      if (['running', 'lost', 'cleanup_failed'].includes(run.status)) this.updateRun(run.id, { status: 'stopped', ended_at: Date.now(), phase: null, pid: null, proc_started: null });
      if (held) release(this.db, held.id, { kind: 'exited', runId });
      forgetStoppedUtilities(this.db, runUtilityKey(runId));
      this.setMeta(`recovery:${runId}`, null);
      if (remoteRecovery) {
        const task = this.getTask(taskId);
        const otherLive = this.runsFor(taskId).some(r => r.id !== runId && r.generation === run.generation && ['running', 'lost', 'cleanup_failed'].includes(r.status));
        if (task?.generation === run.generation && task.assignee === owner.assignee && task.status === 'needs_human' && (task.attention?.startsWith('Remote recovery') || task.attention?.startsWith('Waiting for the machine that ran this task to reconnect')) && !task.control && !otherLive) {
          this.updateTask(task.id, { status: 'queued', assignee: null, machine_id: null, lease_until: null, attention: null, attempts: Math.max(0, task.attempts - 1) });
          this.event(task.project_id, task.id, 'info', 'task.remote_recovered', 'Worker confirmed its recorded process-group exit; this generation can safely retry.');
        }
      }
      this.invalidate();
      this.changed();
    });
  }

  /** Trusted local recovery only. Pass the actual identity-checked supervisor result, never a task/lease status.
   * Also handles generation-0 runs upgraded from released schema 5, which no modern worker can own. */
  confirmRecoveredRunExit(runId: string, proof: TerminateResult): void {
    if (!['exited', 'terminated'].includes(proof.status)) throw new Error('Recovery did not confirm process-group exit.');
    tx(this.db, () => {
      const run = this.getRun(runId);
      if (!run) throw new Error(`Unknown run ${runId}`);
      if (!utilitiesStopped(this.db, runUtilityKey(runId))) throw new Error('Owned utilities still require recovery.');
      const unfinished = ['running', 'lost', 'cleanup_failed'].includes(run.status);
      this.updateRun(runId, { status: unfinished ? 'stopped' : run.status, pid: null, proc_started: null, phase: null,
        ended_at: run.ended_at ?? Date.now(), stop_reason: unfinished ? keepCause('process recovery confirmed group exit', run.stop_reason) : run.stop_reason });
      const held = listHeld(this.db).find(r => r.runId === runId);
      if (held) release(this.db, held.id, { kind: 'exited', runId });
      this.setMeta(`recovery:${runId}`, null);
      forgetStoppedUtilities(this.db, runUtilityKey(runId));
      this.invalidate();
      this.changed();
    });
  }

  confirmPlanStopped(runId: string, by: string, note: string): void {
    tx(this.db, () => {
      const run = this.getRun(runId);
      if (!run || String(run.role) !== 'plan' || run.status !== 'cleanup_failed') throw new Error('No planning process recovery hold exists.');
      const invocation = this.getPlanInvocation(runId);
      if (invocation && invocation.leaseUntil > Date.now()) throw new Error('Planning invocation still has an active lease.');
      if (note.trim().length < 12) throw new Error('Describe how you verified all planning processes stopped (at least 12 characters).');
      const held = listHeld(this.db).find(r => r.runId === runId);
      this.updateRun(runId, { status: 'stopped', phase: null, pid: null, proc_started: null, ended_at: Date.now(), stop_reason: `Owner ${by} attested stopped: ${clip(note, 1000)}` });
      this.setMeta(`plan_invocation:${runId}`, null);
      if (held) release(this.db, held.id, { kind: 'exited', runId });
      this.event(held?.projectId ?? null, null, 'warn', 'process.owner_confirmed_stopped', `${by} attested the planning process stopped: ${clip(note, 1000)}`,
        { runId, generation: run.generation, machineId: run.machine_id, phase: run.phase, pid: run.pid, startedAt: run.proc_started });
      this.invalidate();
      this.changed();
    });
  }

  confirmIntegrationStopped(projectId: string, by: string, note: string): void {
    tx(this.db, () => {
      if (!this.getProject(projectId)) throw new Error('Unknown integration project.');
      if (note.trim().length < 12) throw new Error('Describe how every integration process was confirmed stopped (at least 12 characters).');
      const key = `integration_process:${projectId}`;
      const raw = this.getMeta(key);
      const held = raw ? JSON.parse(raw) as { phase?: string; pid?: number | null } : null;
      if (!held || held.pid !== null || !held.phase?.endsWith(':spawning')) throw new Error('No PID-less integration spawning-window hold exists. Recorded processes require identity-proven recovery.');
      this.setMeta(key, null);
      this.event(projectId, null, 'warn', 'process.owner_confirmed_stopped', `${by} attested integration processes stopped: ${clip(note, 1000)}`, { phase: held.phase });
      this.invalidate(); this.changed();
    });
  }

  startPlan(projectId: string, machineId: string, agent: string, model: string | null, owner?: { pid: number; startedAt: number }): { runId: string; budget: Reservation; leaseMs: number; heartbeatMs: number } {
    return tx(this.db, () => {
      if (!this.getProject(projectId)) throw new Error(`Unknown project ${projectId}`);
      const cfg = this.configFor(projectId);
      const admission = reserve(this.db, { phase: 'plan', projectId, taskId: null, taskCapUsd: null,
        dailyCapUsd: cfg.budget.dailyUsd, phaseCapUsd: cfg.budget.perTaskUsd, enforcement: enforcementFor(agent) });
      if (!admission.ok) throw new Error(`Budget admission denied: ${admission.reason}`);
      const runId = shortId('r');
      this.db.prepare(`INSERT INTO runs (id, task_id, generation, attempt, machine_id, agent, model, status, started_at, role, phase)
        VALUES (?, ?, 1, 0, ?, ?, ?, 'running', ?, 'plan', 'plan')`).run(runId, `plan:${projectId}`, machineId, agent, model, Date.now());
      attachRun(this.db, admission.reservation.id, runId);
      const leaseMs = 30_000;
      this.setMeta(`plan_invocation:${runId}`, JSON.stringify({ owner: owner ?? null, leaseUntil: Date.now() + leaseMs, leaseMs, accountingPending: true }));
      this.invalidate();
      return { runId, budget: requireHeld(this.db, runId), leaseMs, heartbeatMs: 5_000 };
    });
  }

  /** A CLI invocation lease is independent of the machine heartbeat (MCP owners may stay alive forever). */
  getPlanInvocation(runId: string): { owner: { pid: number; startedAt: number } | null; leaseUntil: number; leaseMs: number; accountingPending?: boolean } | null {
    const raw = this.getMeta(`plan_invocation:${runId}`);
    return raw ? JSON.parse(raw) : null;
  }

  recordPlanUsage(runId: string, sequence: number, usage: Pick<UsageSnapshot, 'costUsd' | 'tokensIn' | 'tokensOut' | 'provenance' | 'cacheReadTokens' | 'cacheWriteTokens'>, final = false): void {
    tx(this.db, () => {
      const run = this.getRun(runId);
      if (!run || String(run.role) !== 'plan') throw new Error('No planning run.');
      this.recordRunUsage(run.id, run.task_id, { generation: run.generation, assignee: `machine:${run.machine_id}` }, sequence, usage);
      if (final) {
        if ((this.db.prepare('SELECT usage_seq FROM runs WHERE id = ?').get(runId) as { usage_seq: number }).usage_seq !== sequence) throw new Error('Final planning usage is older than the latest snapshot.');
        const invocation = this.getPlanInvocation(runId);
        if (invocation) this.setMeta(`plan_invocation:${runId}`, JSON.stringify({ ...invocation, accountingPending: false }));
      }
    });
  }

  heartbeatPlan(runId: string, owner: { pid: number; startedAt: number }): { leaseUntil: number } {
    return tx(this.db, () => {
      const run = this.getRun(runId);
      const invocation = this.getPlanInvocation(runId);
      if (!run || String(run.role) !== 'plan' || run.status !== 'running' || !invocation || invocation.leaseUntil <= Date.now()) throw new Error('Planning invocation lease is no longer active.');
      if (invocation.owner?.pid !== owner.pid || invocation.owner.startedAt !== owner.startedAt) throw new Error('Planning invocation owner identity does not match.');
      invocation.leaseUntil = Date.now() + invocation.leaseMs;
      this.setMeta(`plan_invocation:${runId}`, JSON.stringify(invocation));
      return { leaseUntil: invocation.leaseUntil };
    });
  }

  finishPlan(runId: string, result: { reaped: boolean; succeeded: boolean; reason?: string; process?: { pid: number; startedAt: number }; noLaunchPhase?: string; spawnFailure?: { status: 'spawn_failed'; pid: null } }): void {
    tx(this.db, () => {
      const run = this.getRun(runId);
      if (!run || String(run.role) !== 'plan') throw new Error('No planning run.');
      if (!listHeld(this.db).some(r => r.runId === runId) && !['running', 'lost', 'cleanup_failed'].includes(run.status)) return;
      if (result.reaped) {
        const matchedProcess = result.process && run.pid === result.process.pid && run.proc_started === result.process.startedAt;
        const matchedNoLaunch = result.noLaunchPhase !== undefined && run.pid === null && run.phase === result.noLaunchPhase && !result.noLaunchPhase.endsWith(':spawning');
        if (result.process && !matchedProcess) throw new Error('Planning process identity does not match this recorded run.');
        if (result.noLaunchPhase !== undefined && !matchedNoLaunch) throw new Error('Planning no-launch phase does not match this recorded run.');
        const failedSpawn = result.spawnFailure?.status === 'spawn_failed' && result.spawnFailure.pid === null && run.pid === null && run.phase === 'plan:spawning';
        if (!matchedProcess && !matchedNoLaunch && !failedSpawn) throw new Error('Planning exit requires matching recorded process identity, no-launch phase, or spawn-failure proof.');
        if (!matchedNoLaunch && !failedSpawn && this.getPlanInvocation(runId)?.accountingPending) throw new Error('Final planning usage must be replayed before its budget can be released. Run ym recover on the planning machine.');
      }
      this.updateRun(run.id, { status: result.reaped ? result.succeeded ? 'succeeded' : 'failed' : 'cleanup_failed', ended_at: Date.now(), stop_reason: result.reason ?? null,
        ...(result.reaped ? { pid: null, proc_started: null, phase: null } : {}) });
      if (!result.reaped) {
        const invocation = this.getPlanInvocation(runId);
        if (invocation) this.setMeta(`plan_invocation:${runId}`, JSON.stringify({ ...invocation, leaseUntil: Date.now() }));
      }
      if (result.reaped) {
        const held = listHeld(this.db).find(r => r.runId === runId);
        if (held) release(this.db, held.id, { kind: 'exited', runId });
        this.setMeta(`plan_invocation:${runId}`, null);
      }
      this.invalidate(); this.changed();
    });
  }

  assertRunOwner(runId: string, owner: ClaimOwner | undefined, taskId?: string): Run {
    if (!owner || !Number.isSafeInteger(owner.generation) || (owner.generation ?? 0) < 1) {
      throw new Error('A valid claim generation is required. Upgrade the worker/client and claim the task again.');
    }
    const run = this.getRun(runId);
    if (!run) throw new Error(`Unknown run ${runId}`);
    if (taskId && run.task_id !== taskId) throw new Error('Run does not belong to this task.');
    this.assertTaskOwner(run.task_id, owner);
    if (run.generation !== owner!.generation || `machine:${run.machine_id}` !== owner!.assignee) {
      throw new StaleAttemptError(run.task_id, 'superseded run');
    }
    return run;
  }

  withRunOwner<T>(runId: string, owner: ClaimOwner | undefined, fn: () => T, taskId?: string): T {
    return tx(this.db, () => {
      this.assertRunOwner(runId, owner, taskId);
      return fn();
    });
  }

  /** Validate an upload both before and after awaited receipt/import. The hub owns publication. */
  assertBundleOwner(taskId: string, machineId: string, generation: number, head: string, branch: string): Task {
    const task = this.assertTaskOwner(taskId, { generation, assignee: `machine:${machineId}`, statuses: ['ready', 'verifying'] });
    if (task.branch !== branch || !/^[0-9a-f]{40,64}$/.test(head) || task.head_sha !== head) {
      throw new Error('Bundle does not match the current claim’s accepted branch and commit.');
    }
    return task;
  }

  private warnCorruptRun(r: Row): void {
    const key = `run:corrupt:${String(r.id)}`;
    if (this.getMeta(key)) return;
    this.setMeta(key, '1');
    const task = this.getTask(String(r.task_id));
    this.event(task?.project_id ?? null, task?.id ?? null, 'warn', 'run.corrupt', 'Invalid historical run telemetry was treated as empty.', { runId: r.id });
  }

  private decodeRunJson<T>(r: Row, column: string, schema: z.ZodType<T>, empty: T): T {
    try {
      const value: unknown = JSON.parse(String(r[column] ?? JSON.stringify(empty)));
      const parsed = schema.safeParse(value);
      if (parsed.success) return parsed.data;
    } catch { /* Historical worker data must not prevent unrelated work from scheduling. */ }
    this.warnCorruptRun(r);
    return empty;
  }

  private toRun(r: Row): Run {
    let verdict = r.verdict ?? null;
    if (!VerdictSchema.safeParse(verdict).success) { this.warnCorruptRun(r); verdict = null; }
    return { ...(r as unknown as Run),
      touched: this.decodeRunJson(r, 'touched', TouchedSchema, []),
      lessons: this.decodeRunJson(r, 'lessons', LessonsSchema, []),
      phases: this.decodeRunJson(r, 'phases', PhasesSchema, {}),
      verdict: verdict as string | null, cost_estimated: Boolean(r.cost_estimated), resumed: Boolean(r.resumed),
    };
  }

  getRun(id: string): Run | null {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toRun(r) : null;
  }

  latestRun(taskId: string): Run | null {
    return this.memo(`run:${taskId}`, () => this.latestRunUncached(taskId));
  }

  private latestRunUncached(taskId: string): Run | null {
    const query = this.latestImplementationRunQuery ??= this.db.prepare("SELECT * FROM runs WHERE task_id = ? AND role = 'implement' ORDER BY started_at DESC, rowid DESC LIMIT 1");
    const r = query.get(taskId) as Row | undefined;
    return r ? this.toRun(r) : null;
  }

  runsFor(taskId: string): Run[] {
    return (this.db.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY started_at').all(taskId) as Row[]).map(r => this.toRun(r));
  }

  runningRunsOn(machineId: string): Run[] {
    return (this.db.prepare("SELECT * FROM runs WHERE machine_id = ? AND status = 'running'").all(machineId) as Row[]).map(r => this.toRun(r));
  }

  updateRun(id: string, patch: Partial<Omit<Run, 'id' | 'task_id'>>): void {
    for (const k of Object.keys(patch)) {
      if (!(k in RunPatchSchema.shape)) throw new Error(`Cannot update run column ${k}`);
    }
    const validated = RunPatchSchema.parse(patch);
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(validated)) {
      sets.push(`${k} = ?`);
      if (v === undefined || v === null) vals.push(null);
      else if (typeof v === 'boolean') vals.push(v ? 1 : 0);
      else if (Array.isArray(v) || typeof v === 'object') vals.push(JSON.stringify(v));
      else vals.push(v as string | number);
    }
    if (!sets.length) return;
    const usage = validated.status === 'failed' && validated.ended_at != null ? readUsageStopReason(validated.stop_reason) : null;
    const run = usage ? this.getRun(id) : null;
    this.db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    if (run?.role === 'implement' && run.ended_at === null && usage) {
      const holds = this.usageHolds(run.machine_id);
      const now = Date.now();
      const hold = nextUsageHold(holds[run.agent] ?? null, usage[1] ? Number(usage[1]) : null, now);
      this.setMeta(`agent_usage:${run.machine_id}`, JSON.stringify({ ...holds, [run.agent]: hold }));
    }
    // Every way a run ends (its worker, exit confirmation, recovery, an owner's attestation) sets ended_at here, so
    // this is the one place that forgets the question its agent was asking.
    if (validated.ended_at != null) this.setMeta(askingKey(id), null);
    this.invalidate();
  }

  /**
   * What the worker last reported as the question in a running agent's latest message: '' for none, null when it
   * never reported one (workers from before 0.9.9). An ended run asks nothing, and a late report from its worker is
   * not recorded.
   */
  runAsking(runId: string): string | null {
    const run = this.getRun(runId);
    if (!run || run.ended_at != null) return null;
    return this.getMeta(askingKey(runId));
  }

  setRunAsking(runId: string, asking: string): void {
    const run = this.getRun(runId);
    if (!run || run.ended_at != null) return;
    this.setMeta(askingKey(runId), asking);
  }

  // ---------- locks ----------

  /** The computer a session or a running task works on, or null when that is not known. */
  machineOf(holder: string): string | null {
    const row = (holder.startsWith('session:') ? this.db.prepare('SELECT machine_id FROM sessions WHERE id = ?') : this.db.prepare('SELECT machine_id FROM tasks WHERE id = ?')).get(holder) as { machine_id: string | null } | undefined;
    return row?.machine_id ?? null;
  }

  /** Whether two holders work on different computers, whose files are separate copies. Then they are told, not stopped. */
  onOtherComputer(holder: string, mine: string | null): string | null {
    const machine = this.machineOf(holder);
    return machine !== null && mine !== null && machine !== mine ? machine : null;
  }

  /** `elsewhere` lists others changing the same files in their own copy on another computer. It never refuses. */
  claimLocks(projectId: string, holder: string, patterns: string[], reason: string | null, ttlMinutes: number) {
    return tx(this.db, () => {
      const norm = patterns.map(normalizePattern), machine = this.machineOf(holder);
      const conflicts: { pattern: string; holder: string; reason: string | null }[] = [];
      const elsewhere: { pattern: string; holder: string; reason: string | null; machine: string }[] = [];
      const add = (by: string, found: (typeof conflicts)[number]) => {
        const other = this.onOtherComputer(by, machine);
        if (other) elsewhere.push({ ...found, machine: nameOf(this, other) }); else conflicts.push(found);
      };
      for (const lock of this.activeLocks(projectId)) {
        if (lock.holder === holder) continue;
        if (scopesOverlap(norm, [lock.pattern]).length) add(lock.holder, { pattern: fromLiteralPattern(lock.pattern), holder: lock.holder, reason: lock.reason });
      }
      for (const { task, scope } of this.activeScopes(projectId)) {
        if (task.id === holder || task.assignee === holder) continue;
        const hits = scopesOverlap(norm, scope);
        if (hits.length) add(task.assignee?.startsWith('session:') ? task.assignee : task.id, { pattern: fromLiteralPattern(hits[0]!), holder: task.id, reason: `task "${clip(task.title, 50)}" (${task.status})` });
      }
      if (conflicts.length) return { ok: false, conflicts, elsewhere };
      const until = Date.now() + ttlMinutes * 60_000;
      for (const p of norm) {
        this.db.prepare('DELETE FROM locks WHERE project_id = ? AND holder = ? AND pattern = ?').run(projectId, holder, p);
        this.db.prepare('INSERT INTO locks (id, project_id, pattern, holder, reason, lease_until, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(shortId('l'), projectId, p, holder, reason, until, Date.now());
      }
      this.event(projectId, null, 'info', 'lock.claimed', `${holder} reserved ${norm.map(fromLiteralPattern).join(', ')}${reason ? ` for ${clip(reason, 60)}` : ''}`);
      return { ok: true, conflicts, elsewhere };
    });
  }

  releaseLocks(projectId: string, holder: string, patterns?: string[]): number {
    this.changed();
    if (patterns?.length) {
      let n = 0;
      // A file reserved by an edit hook is stored as its encoded name; releasing the plain name must find it.
      for (const p of [...new Set(patterns.flatMap(p => [normalizePattern(p), literalPattern(normalizePattern(p))]))]) n += Number(this.db.prepare('DELETE FROM locks WHERE project_id = ? AND holder = ? AND pattern = ?').run(projectId, holder, p).changes);
      return n;
    }
    return Number(this.db.prepare('DELETE FROM locks WHERE project_id = ? AND holder = ?').run(projectId, holder).changes);
  }

  /** `literal`: the inputs are real edited file names (hooks), not patterns or folders (yard_who, lock.check). */
  whoHas(projectId: string, filePaths: string[], opts: { literal?: boolean } = {}): { path: string; holder: string; detail: string }[] {
    const out: { path: string; holder: string; detail: string }[] = [];
    for (const path of filePaths.map(p => opts.literal ? literalPattern(normalizePattern(p)) : normalizePattern(p))) {
      for (const lock of this.activeLocks(projectId)) {
        if (scopesOverlap([path], [lock.pattern]).length) out.push({ path: fromLiteralPattern(path), holder: lock.holder, detail: `reserved ${fromLiteralPattern(lock.pattern)}${lock.reason ? `: ${lock.reason}` : ''}` });
      }
      for (const { task, scope } of this.activeScopes(projectId)) {
        if (scopesOverlap([path], scope).length) out.push({ path: fromLiteralPattern(path), holder: task.assignee?.startsWith('session:') ? task.assignee : task.id, detail: `task "${clip(task.title, 50)}" (${task.status})` });
      }
    }
    return out;
  }

  // ---------- machines and sessions ----------

  heartbeatMachine(id: string, name: string, info: MachineInfo, isHub = false): void {
    this.db.prepare(
      `INSERT INTO machines (id, name, info, last_seen, is_hub) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, info = excluded.info, last_seen = excluded.last_seen, is_hub = MAX(machines.is_hub, excluded.is_hub)`,
    ).run(id, name, JSON.stringify(info), Date.now(), isHub ? 1 : 0);
  }

  /** A computer whose agents use this hub without running its tasks never reports, so what is known comes from joining. */
  noteMachine(id: string, about: { name: string; platform: string; version: string }): void {
    const info = { agents: [], repos: {}, maxParallel: 0, running: 0, loadPerCpu: 0, freeMemMb: 0, platform: about.platform, version: about.version };
    this.db.prepare(`INSERT INTO machines (id, name, info, last_seen, is_hub) VALUES (?, ?, ?, ?, 0)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, info = excluded.info, last_seen = excluded.last_seen WHERE is_hub = 0`).run(id, about.name, JSON.stringify(info), Date.now());
    this.invalidate();
  }

  /** Its agents were here just now. Says nothing about a computer that runs tasks, which reports for itself. */
  touchMachine(id: string): void {
    this.db.prepare(`UPDATE machines SET last_seen = ? WHERE id = ? AND is_hub = 0 AND NOT EXISTS (SELECT 1 FROM fleet_credentials
      WHERE machine_id = machines.id AND revoked_at IS NULL AND expires_at > ? AND (may IS NULL OR may LIKE '%work%'))`).run(Date.now(), id, Date.now());
  }

  /** Its connection closed, so the hub need not wait for a report that may be minutes away. */
  machineLeft(id: string): void {
    const machine = this.getMachineUncached(id);
    if (!machine?.info.beatSec) return;
    this.db.prepare('UPDATE machines SET info = ? WHERE id = ?').run(JSON.stringify({ ...machine.info, beatSec: 0 }), id);
    this.invalidate();
  }

  getMachine(id: string): Machine | null {
    return this.memo(`machine:${id}`, () => this.getMachineUncached(id));
  }

  private getMachineUncached(id: string): Machine | null {
    const r = this.db.prepare('SELECT * FROM machines WHERE id = ?').get(id) as Row | undefined;
    return r ? { ...(r as unknown as Machine), info: savedInfo(String(r.info)), is_hub: Boolean(r.is_hub) } : null;
  }

  listMachines(): Machine[] {
    return (this.db.prepare('SELECT * FROM machines ORDER BY is_hub DESC, name').all() as Row[]).map((r) => ({
      ...(r as unknown as Machine), info: savedInfo(String(r.info)), is_hub: Boolean(r.is_hub),
    }));
  }

  registerSession(name: string, agent: string | null, projectId: string | null, cwd: string | null, machineId: string | null): string {
    const existing = this.db.prepare('SELECT id FROM sessions WHERE name = ? AND COALESCE(project_id, \'\') = COALESCE(?, \'\') AND COALESCE(machine_id, \'\') = COALESCE(?, \'\') ORDER BY rowid LIMIT 1').get(name, projectId, machineId) as { id: string } | undefined;
    // Retain matching legacy IDs, but never move another project's locks or claims by reusing its name.
    const id = existing?.id ?? `session:${sha1(JSON.stringify([name, projectId, machineId])).slice(0, 24)}`;
    this.db.prepare(
      `INSERT INTO sessions (id, name, agent, project_id, cwd, machine_id, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, cwd = excluded.cwd, agent = excluded.agent, machine_id = excluded.machine_id`,
    ).run(id, name, agent, projectId, cwd, machineId, Date.now());
    // Registration is identity discovery, not evidence that this caller holds any current task generation.
    return id;
  }

  touchSession(id: string): void {
    this.db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').run(Date.now(), id);
  }

  listSessions(projectId?: string): { id: string; name: string; agent: string | null; cwd: string | null; last_seen: number }[] {
    const sql = projectId ? 'SELECT * FROM sessions WHERE project_id = ? ORDER BY last_seen DESC' : 'SELECT * FROM sessions ORDER BY last_seen DESC';
    return (projectId ? this.db.prepare(sql).all(projectId) : this.db.prepare(sql).all()) as { id: string; name: string; agent: string | null; cwd: string | null; last_seen: number }[];
  }

  /** The same for a reader of one project. Others can hold a task up, as something it needs or through the shared budget. Their names and amounts stay out. */
  blockerInProject(task: Task, now = Date.now(), reservationHolder?: string): string | null {
    const why = this.blocker(task, now, reservationHolder);
    if (why === null) return null;
    const linked = [...this.depsOf(task.id), ...(task.wait_for ? [this.getTask(task.wait_for)] : [])];
    if (linked.some((t) => t && t.project_id !== task.project_id && t.status !== 'done')) return 'Waiting for other work to finish.';
    return this.blocker(task, now, reservationHolder, false) === null ? 'Waiting for the budget to allow it.' : why;
  }

  /**
   * An interactive agent (Claude Code, Codex, T3...) takes a task to do in its own checkout. `forMachine` is the joined
   * computer it works on.
   */
  claimForSession(sessionId: string, projectId: string, taskId?: string, opts: { forMachine?: string } = {}): Task | null {
    return tx(this.db, () => {
      const machine = (this.db.prepare('SELECT machine_id FROM sessions WHERE id = ?').get(sessionId) as { machine_id: string | null } | undefined)?.machine_id ?? null;
      const candidates = taskId ? [this.getTask(taskId)].filter((t): t is Task => !!t) : this.listTasks(projectId, ['queued']).sort((a, b) => b.priority - a.priority);
      for (const t of candidates) {
        if (t.project_id !== projectId) throw new Error(`${t.id} belongs to a different project.`);
        if (t.feedback_sha) {
          if (taskId) throw new Error(`${t.id} needs a managed worker with the reviewed commit.`);
          continue;
        }
        if (t.native_handoff && !taskId) continue;
        const nativeReclaim = !!taskId && !!t.native_handoff && t.status === 'needs_human';
        if (t.status !== 'queued' && !nativeReclaim) {
          if (taskId) throw new Error(`${t.id} is ${t.status}, not available.`);
          continue;
        }
        if (!fits(this, t.run_on, machine)) {
          if (taskId) throw new Error(`${t.id} runs only on ${placeName(this, t.run_on)}.`);
          continue;
        }
        // What another computer handed in is not its to withdraw.
        if (opts.forMachine && t.native_handoff && t.origin_machine !== opts.forMachine && parseHandoff(t.native_handoff)?.origin !== opts.forMachine) {
          throw new Error(`${t.id} was handed in from another computer. Take it again there, or ask the user.`);
        }
        const why = opts.forMachine ? this.blockerInProject(t, Date.now(), sessionId) : this.blocker(t, Date.now(), sessionId);
        if (why) {
          if (taskId) throw new Error(`${t.id} cannot start yet: ${why}`);
          continue;
        }
        if (t.native_handoff) {
          // Only explicit native reclaim retires a prior submitted artifact. No files/refs are removed.
          this.db.prepare('UPDATE tasks SET native_handoff = NULL WHERE id = ?').run(t.id);
        }
        this.advanceGeneration(t.id);
        const claimed = this.updateTask(t.id, { status: 'running', assignee: sessionId, machine_id: null, attempts: t.attempts + 1, control: null, attention: null, not_before: null, started_at: Date.now(), lease_until: Date.now() + 60 * 60_000 });
        this.event(projectId, t.id, 'info', 'task.claimed', `${sessionId.replace('session:', '')} is working on "${t.title}" in its own session`);
        return claimed;
      }
      return null;
    });
  }

  /** A lost answer makes a client submit again. It then gets the task as it is now, and nothing is submitted twice. */
  submittedBefore(sessionId: string, taskId: string, generation: number | undefined, branch: string): Task | null {
    const previous = this.getTask(taskId);
    const replay = parseHandoff(previous?.native_handoff);
    if (!previous || replay?.sessionId !== sessionId || replay.sessionGeneration !== generation || replay.branch !== branch) return null;
    if (!replay.sha) throw new Error(previous.status === 'running' ? 'Native capture is still in progress; inspect this task before retrying.' : 'Native capture did not complete. Take this task again by id in your native client and resubmit.');
    if (['needs_human', 'failed', 'canceled'].includes(previous.status)) throw new Error(`Native handoff is ${previous.status}. Take this task again by id after resolving it; no new artifact was submitted.`);
    return previous;
  }

  /**
   * Work that a session on a joined computer sent as a commit, which the hub already holds. Who owns the task is decided
   * here, after the transfer, in the same step that takes it from the session.
   */
  acceptUploadedHandoff(p: { sessionId: string; taskId: string; generation?: number; branch: string; head: string; summary: string }, hubMachineId: string): Task {
    return tx(this.db, () => {
      const already = this.submittedBefore(p.sessionId, p.taskId, p.generation, p.branch);
      if (already) return already;
      const task = this.assertTaskOwner(p.taskId, { generation: p.generation, assignee: p.sessionId, statuses: ['running'] });
      if (task.control) throw new Error(`Task control pending: ${task.control}`);
      const session = this.db.prepare('SELECT cwd, machine_id, agent, project_id FROM sessions WHERE id = ?').get(p.sessionId) as { cwd: string | null; machine_id: string | null; agent: string | null; project_id: string | null } | undefined;
      if (!session?.machine_id || session.project_id !== task.project_id) throw new Error('This session does not belong to the project of this task.');
      this.advanceGeneration(task.id);
      const owned = this.updateTask(task.id, { summary: clip(p.summary, 1200), ready_at: null });
      return this.queueSessionHandoff(owned, { sessionId: p.sessionId, sessionGeneration: task.generation, machineId: hubMachineId, agent: session.agent ?? 'native',
        cwd: session.cwd ?? session.machine_id, branch: p.branch, sha: p.head, origin: session.machine_id });
    });
  }

  /** Atomic retirement of the captured native generation into ordinary hub run ownership. */
  beginSessionHandoff(sessionId: string, taskId: string, generation: number | undefined, branch: string, machineId: string, summary: string, sourceCwd?: string): { task: Task; run: Run | null } {
    return tx(this.db, () => {
      const already = this.submittedBefore(sessionId, taskId, generation, branch);
      if (already) return { task: already, run: null };
      const task = this.assertTaskOwner(taskId, { generation, assignee: sessionId, statuses: ['running'] });
      if (task.control) throw new Error(`Task control pending: ${task.control}`);
      const session = this.db.prepare('SELECT cwd, machine_id, agent, project_id FROM sessions WHERE id = ?').get(sessionId) as { cwd: string | null; machine_id: string | null; agent: string | null; project_id: string | null } | undefined;
      if (!session?.cwd || session.project_id !== task.project_id) throw new Error('Register this native session with its project and source checkout before branch handoff.');
      if (session.machine_id !== machineId) throw new Error('Unsupported remote native handoff: source checkout must be on the hub/shared repository and registered with the hub machine ID. Native binary export is not implemented; scoped worker credentials cannot submit sessions. Managed remote workers remain supported.');
      // MCP pins the source when this task is taken; later status calls may visit another checkout.
      // assertNativeSource still validates that checkout/branch against this hub repository.
      const data: NativeHandoff = { sessionId, sessionGeneration: task.generation, branch, cwd: sourceCwd ?? session.cwd, machineId, agent: session.agent ?? 'native', sha: null };
      this.advanceGeneration(taskId);
      this.db.prepare('UPDATE tasks SET native_handoff = ? WHERE id = ?').run(JSON.stringify(data), taskId);
      const owned = this.updateTask(taskId, { assignee: `machine:${machineId}`, machine_id: machineId, summary: clip(summary, 1200), lease_until: Date.now() + LEASE_MS, attention: 'Capturing native artifact; no checks accepted', head_sha: null, ready_at: null });
      const run = this.startRun(owned, machineId, 'native', null, '');
      this.releaseSessionTaskLocks(task, sessionId);
      return { task: owned, run };
    });
  }

  queueSessionHandoff(task: Task, data: NativeHandoff): Task {
    return tx(this.db, () => {
      this.assertTaskOwner(task.id, { generation: task.generation, assignee: task.assignee! });
      if (!data.sha) throw new Error('Native handoff has no captured commit.');
      this.db.prepare('UPDATE tasks SET native_handoff = ? WHERE id = ?').run(JSON.stringify(data), task.id);
      const next = this.updateTask(task.id, { status: 'queued', assignee: null, machine_id: null, worktree: null, branch: null, base_sha: null, head_sha: data.sha, lease_until: null, attention: 'Native artifact queued for full checks and review' });
      this.releaseSessionTaskLocks(task, data.sessionId);
      this.event(task.project_id, task.id, 'info', 'session.handoff', `Native commit ${data.sha} queued for verification; source checkout preserved.`);
      return next;
    });
  }

  private releaseSessionTaskLocks(task: Task, sessionId: string): void {
    const others = this.listTasks(task.project_id, ['running', 'verifying', 'ready', 'merging']).filter(other => other.id !== task.id && other.assignee === sessionId);
    const releasable = task.scope.filter(pattern => !others.some(other => scopesOverlap([pattern], other.scope).length));
    if (releasable.length) this.releaseLocks(task.project_id, sessionId, releasable);
  }

  finishForSession(sessionId: string, taskId: string, summary: string, outcome: 'done' | 'failed', branch?: string, generation?: number): Task {
    return tx(this.db, () => {
      const t = this.assertTaskOwner(taskId, { generation, assignee: sessionId, statuses: ['running'] });
      if (branch) {
        throw new Error('Branch submission requires the asynchronous session.finish API capture; no artifact accepted by direct finishForSession.');
      }
      if (outcome === 'done' && t.control) throw new Error(`Task control pending: ${t.control}`);
      if (outcome === 'done' && !t.allow_no_changes) {
        throw new Error('Code work requires a committed branch submission for verification. Pass branch to session.finish; report-only completion requires an explicitly created allowNoChanges task.');
      }
      const next = this.updateTask(taskId, { status: outcome, summary: clip(summary, 1200), finished_at: Date.now(), lease_until: null, attention: null });
      if (outcome === 'done') this.cancelRaceRivals(next);
      this.releaseSessionTaskLocks(t, sessionId);
      this.event(t.project_id, taskId, outcome === 'done' ? 'success' : 'error', `task.${outcome}`, `${sessionId.replace('session:', '')} finished "${t.title}": ${clip(summary, 160)}`);
      return next;
    });
  }

  // ---------- messages ----------

  sendMessage(projectId: string, from: string, to: string, body: string, taskId?: string | null, origin?: string): number {
    const r = this.db.prepare('INSERT INTO messages (project_id, sender, recipient, task_id, body, ts, origin_machine) VALUES (?, ?, ?, ?, ?, ?, ?)').run(projectId, from, to, taskId ?? null, clip(body, 2000), Date.now(), origin ?? null);
    return Number(r.lastInsertRowid);
  }

  /** `machine` names the joined computer a note came from. `passes` leaves out notes from computers it says no to. */
  inbox(projectId: string, reader: string, aliases: string[] = [], passes: (origin: string) => boolean = () => true): { id: number; from: string; body: string; task_id: string | null; ts: number; machine: string | null }[] {
    const names = [reader, ...aliases, '*'];
    const origins = (this.db.prepare('SELECT DISTINCT origin_machine AS id FROM messages WHERE project_id = ? AND origin_machine IS NOT NULL').all(projectId) as { id: string }[]).map((r) => r.id);
    const kept = origins.filter(passes);
    const rows = this.db
      .prepare(
        `SELECT m.id, m.sender AS "from", m.body, m.task_id, m.ts, m.origin_machine AS origin FROM messages m
         WHERE m.project_id = ? AND m.recipient IN (${names.map(() => '?').join(',')}) AND m.sender != ?
         AND (m.origin_machine IS NULL OR m.origin_machine IN (${kept.map(() => '?').join(',')}))
         AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.reader = ?) ORDER BY m.id LIMIT 50`,
      )
      .all(projectId, ...names, reader, ...kept, reader) as { id: number; from: string; body: string; task_id: string | null; ts: number; origin: string | null }[];
    for (const r of rows) this.db.prepare('INSERT OR IGNORE INTO message_reads (message_id, reader) VALUES (?, ?)').run(r.id, reader);
    return rows.map(({ origin, ...row }) => ({ ...row, machine: origin && nameOf(this, origin) }));
  }

  // ---------- events ----------

  event(projectId: string | null, taskId: string | null, level: YardEvent['level'], kind: string, message: string, data?: unknown): void {
    this.db.prepare('INSERT INTO events (project_id, task_id, level, kind, message, data, ts) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(projectId, taskId, level, kind, message, data === undefined ? null : JSON.stringify(data), Date.now());
  }

  /**
   * `ownerOnly: false` is for paired workers. It leaves out events only the owner may read (the Projects view's, and
   * amounts of the shared budget), and every event without a project: those are about the hub, other computers and what
   * all projects spend together.
   */
  eventsSince(afterId: number, projectId?: string | null, limit = 200, taskId?: string | null, opts: { ownerOnly?: boolean } = {}): YardEvent[] {
    const where = ['id > ?'];
    const params: (string | number)[] = [afterId];
    if (opts.ownerOnly === false) {
      where.push('project_id IS NOT NULL');
      where.push(...OWNER_ONLY_EVENT_PREFIXES.map(() => 'kind NOT LIKE ?'));
      params.push(...OWNER_ONLY_EVENT_PREFIXES.map((prefix) => `${prefix}%`));
    }
    if (projectId) {
      where.push('(project_id = ? OR project_id IS NULL)');
      params.push(projectId);
    }
    if (taskId) {
      where.push('task_id = ?');
      params.push(taskId);
    }
    const rows = this.db.prepare(`SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...params, limit) as Row[];
    return rows.reverse().map((r) => ({ ...(r as unknown as YardEvent), data: r.data ? JSON.parse(String(r.data)) : null }));
  }

  lastEventId(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events').get() as { id: number }).id;
  }
}

export interface LiveOverlap {
  otherId: string;
  otherTitle: string;
  file: string;
}

/**
 * Edit-time conflict detection. When two running tasks touch the same file, the one that started
 * later is paused and resumes after the other merges, instead of both finishing and colliding at merge time.
 */
export function checkLiveOverlap(coord: Coordinator, taskId: string, runId: string, touched: string[], owner?: ClaimOwner): LiveOverlap | null {
  return coord.withRunOwner(runId, owner, () => {
    coord.updateRun(runId, { touched });
    const me = coord.getTask(taskId);
    if (!me || !touched.length || !coord.configFor(me.project_id).liveOverlapCheck) return null;
    for (const { task: other, scope } of coord.activeScopes(me.project_id, me.id)) {
      const hits = scopesOverlap(touched.map(literalPattern), scope);
      if (!hits.length) continue;
      const otherFirst = ['ready', 'merging', 'verifying'].includes(other.status) || (other.started_at ?? 0) <= (me.started_at ?? 0);
      if (otherFirst) return { otherId: other.id, otherTitle: other.title, file: fromLiteralPattern(hits[0]!.split(' ~ ')[0]!) };
    }
    return null;
  }, taskId);
}
