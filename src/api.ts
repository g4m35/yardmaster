import { readT3Overview } from './t3-overview.ts';
import { Portfolio } from './portfolio/service.ts';
import { portfolioMethods } from './portfolio/rpc.ts';
import { RunPatchSchema, ScopePattern, LiteralPath, TouchedSchema } from './run-schema.ts';
import { submitSessionHandoff } from './handoff.ts';
import { Deliveries } from './deliver.ts';
import * as z from 'zod/v4';
import { appendFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileTail } from './file-tail.ts';
import { checkLiveOverlap, type Coordinator, type TaskPatch } from './coordinator.ts';
import { ACTIVE_STATUSES, asksPlace, isSettled, NewTaskSchema, STATUS_LABEL, TASK_STATUSES, TERMINAL_STATUSES, type Machine, type Task, type TaskStatus } from './types.ts';
import { hasAgentsNow, isOlder, isOnline, MachineName, MachineReport, mergeInfo } from './machines.ts';
import { paths } from './paths.ts';
import { clip, formatUsd } from './text.ts';
import { ArtifactDiffCache, changeSince, mainRepoRoot, revParse } from './git.ts';
import { loadConfig, PROJECT_CONFIG_FILE, routingFor, writeProjectConfig, type Config } from './config.ts';
import { LocalConfigureSchema, localModelStatus, updateLocalModelConfig } from './local-models.ts';
import { detectAgents } from './adapters/index.ts';
import { connectAgents, inspectAgents } from './connect.ts';
import { detectVerify } from './detect.ts';
import { VERSION } from './version.ts';
import type { OnboardingSnapshot } from './onboarding-types.ts';
import type { CloudStatus } from './cloud-config.ts';
import { COST_PROVENANCES } from './usage.ts';
import type { Supervisor } from './supervisor.ts';
import { diskReport } from './janitor.ts';
import { BudgetDenied, dayKey } from './budgets.ts';
import type { UsageCoverage } from './features-types.ts';
import { buildReport } from './report.ts';
import { addLesson, creditLessons, lessonFromFix, lessonsFor, listLessons, markUsed, renderLessons } from './lessons.ts';
import { coupling, filesIn } from './imports.ts';
import { joinLink } from './join-link.ts';
import { PairingStore } from './pairing.ts';
import { MACHINE_USES, savedUses, type MachineUse } from './machine-uses.ts';
import { fits, mayGoElsewhere, noteReady, placeWait, PLATFORMS, setElsewhere, shortName, wordsReach, workAway } from './placement.ts';
import { buildRegistry } from './registry.ts';
import { literalPattern, normalizePattern, scopesOverlap } from './scope.ts';
import { tx } from './transaction.ts';
import { WORKER_ACTIVE_STATUSES, WORKER_FINALIZE_STATUSES } from './worker-policy.ts';
import { recordUtility, runUtilityKey, utilitiesStopped, utilities, taskHasPendingUtilities } from './utility-records.ts';
import { noteControllerActivity } from './controller-activity.ts';
import { loadPlugins } from './plugins.ts';
import { planService, providerInventory } from './providers.ts';
import { beginService, finishService, resolveService, serviceHolds } from './service-holds.ts';
import { DeviceEvidenceSchema, bindingProblem, deviceEvidence, recordDeviceEvidence } from './device-evidence.ts';
import { listLeases, queuePosition } from './leases.ts';
import { QUESTION } from './watchdog.ts';
import { inspectTaskPullRequest } from './task-pull-request.ts';
import { hasVerification } from './verification.ts';
import { parsePatch } from './unified-diff.ts';
import { attentionKind, attentionReason, needsApproval, waitsOnOwner } from './attention.ts';
import { AssignSchema, DigestSchema, LandedSchema, ListSchema, RenameSchema, ScorecardSchema, ScreenshotSchema, assignFeature, featureDigest, featureScorecard, featureScreenshot, listFeatures, recordLanded, renameFeature, sentUrl } from './features.ts';

/**
 * The single API surface. The hub serves it over HTTP, the CLI and MCP server call it locally or
 * remotely, and remote workers use it to report progress. One implementation, so behavior cannot drift.
 */

export interface HubHooks {
  machineId: string;
  /** Set only by the HTTP entry point; these controllers recover through their own journals. */
  externalWorker?: boolean;
  supervisor?: Supervisor;
  stopRunning?: (projectId?: string | null) => void;
  integrationHead?: (projectId: string) => Promise<string | null>;
  adoptIntegration?: (projectId: string, head: string, by: string, note: string) => Promise<void>;
  cleanPlan?: (projectId?: string) => Promise<unknown>;
  cleanRun?: (projectId?: string, planId?: string) => Promise<unknown>;
  captureNative?: (params: Parameters<typeof submitSessionHandoff>[2]) => Promise<Task>;
  /** One Projects service per hub, shared by its local and HTTP method tables (its caches and chat poller live there). */
  portfolio?: Portfolio;
  /** One per hub, so that a second press joins what is already being sent. */
  deliveries?: Deliveries;
  /** The hub's connection to the relay for remote access. */
  cloud?: {
    status: () => CloudStatus;
    reload: () => CloudStatus;
    setAccessCode: (code: string) => { updatedAt: number };
    clearAccessCode: () => void;
    invite: (ttlMs?: number) => { id: string; code: string; expiresAt: number };
    /** Where another computer can reach this hub, with the key it must find there, or why it cannot yet. */
    joinAddress: () => { hub: string; hubKey: string } | { problem: string };
  };
  /** For joined computers, whose access is to one project: reasons that would tell about others are left out. */
  oneProject?: boolean;
  /** For requests that a joined computer sent through the relay. */
  overRelay?: boolean;
  /** Ends open connections that use a revoked credential. */
  credentialRevoked?: (credentialId: string) => void;
}

const Id = z.string().min(1);
/** Ids that end up in file paths must be plain. */
const TaskId = z.string().regex(/^t-[a-z0-9]+$/, 'not a task id');
const RunId = z.string().regex(/^r-[a-z0-9]+$/, 'not a run id');
// statuses: which states the owner may still update from (default running/verifying). A remote worker reporting a
// failed upload does so from "ready".
const Generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Owner = z.object({ generation: Generation.optional(), attempt: z.number().int().optional(), assignee: z.string(), statuses: z.array(z.enum(['running', 'verifying', 'ready'])).optional() });
const StatusList = z.array(z.enum(TASK_STATUSES)).optional();

/** `gone` tells a method that waits to end, with the reason: nobody waits for its answer any more, or the hub stops. */
function method<S extends z.ZodType, R>(schema: S, fn: (p: z.infer<S>, gone?: AbortSignal) => R | Promise<R>) {
  return { schema, fn };
}

const EventsSinceSchema = z.object({ after: z.number().int().default(0), projectId: z.string().nullish(), taskId: z.string().nullish(), limit: z.number().int().max(1000).default(200) });

/** What a paired worker reads for events.since: only events of its own project, and none that are for the owner. */
export function workerEventsSince(coord: Coordinator) {
  return method(EventsSinceSchema, (p) => coord.eventsSince(p.after, p.projectId, p.limit, p.taskId, { ownerOnly: false }));
}

/** The amounts behind a refused budget, for the owner only. Written after the refused step was rolled back. */
function withOwnerDetail<T>(coord: Coordinator, taskId: string, step: () => T): T {
  try { return step(); } catch (err) {
    const task = err instanceof BudgetDenied && err.ownerDetail ? coord.getTask(taskId) : null;
    if (task) coord.event(task.project_id, task.id, 'warn', 'owner.budget', (err as BudgetDenied).ownerDetail!);
    throw err;
  }
}

export function activityLogPath(runId: string): string {
  if (!/^r-[a-z0-9]+$/.test(runId)) throw new Error('bad run id');
  return join(paths.logs(), `${runId}.log`);
}

export type { AttentionKind } from './attention.ts';

/**
 * What was checked besides the agent's own word: the project's checks ran on this exact version, and another agent
 * reviewed it. A page can say "not checked" instead of letting finished work look proven.
 */
function proofOf(coord: Coordinator, t: Task): { checks: boolean; review: boolean } {
  const config = coord.configFor(t.project_id);
  const review = coord.runsFor(t.id).filter((r) => r.role === 'review' && r.verdict && r.verdict_sha === t.head_sha).at(-1);
  return { checks: hasVerification([...config.verify, ...(t.verify ?? [])], config.services),
    review: !!review && (JSON.parse(review.verdict!) as { verdict?: string }).verdict === 'approve' };
}

function attentionItems(coord: Coordinator, tasks: Task[]) {
  return tasks
    .filter(waitsOnOwner)
    .map((t) => {
      const { why, question } = attentionReason(t);
      const away = workAway(coord, t);
      return { id: t.id, projectId: t.project_id, title: t.title, status: t.status, native: Boolean(t.native_handoff), headSha: t.head_sha, why: away ? `${why}. ${away}` : why, waiting: away, kind: attentionKind(t), question,
        since: t.attention_since ?? t.ready_at ?? t.finished_at, summary: clip(t.summary, 400) || null, blocks: coord.dependentsOf(t.id).filter((d) => !TERMINAL_STATUSES.includes(d.status)).length, proof: t.status === 'ready' ? proofOf(coord, t) : null };
    });
}

/**
 * A running agent's question, when its latest message asks one and nothing has happened since. Workers report it from
 * the whole message, because the activity line keeps only the message's start and the question usually comes last.
 * Workers from before 0.9.9 report only the activity line, so for them the question is read from that line.
 */
function runAsking(coord: Coordinator, run: { id: string; last_activity: string | null; ended_at: number | null } | null | undefined): string | null {
  // A task can still read as running for a moment after its run ended; the ended run asks nothing.
  if (!run || run.ended_at != null) return null;
  const reported = coord.runAsking(run.id);
  if (reported !== null) return reported || null;
  if (!run.last_activity?.startsWith('says ')) return null;
  const text = run.last_activity.slice(5).trim();
  return QUESTION.test(text.slice(-300)) ? text : null;
}

/** The pause in view, plus when it began, so a page can say since when. */
function pausedNow(coord: Coordinator, projectId?: string | null) {
  const state = coord.pausedState(projectId);
  const raw = state.scope === 'all' ? coord.getMeta('paused:*') : state.scope === 'project' && projectId ? coord.getMeta(`paused:${projectId}`) : null;
  return { ...state, since: raw ? (JSON.parse(raw) as { at?: number }).at ?? null : null };
}

/** Projects paused one by one. A pause of all projects is reported by `paused`, as before. */
function pausedProjects(coord: Coordinator) {
  return coord.listProjects().flatMap((p) => {
    const raw = coord.getMeta(`paused:${p.id}`);
    if (!raw) return [];
    const pause = JSON.parse(raw) as { by: string; at: number };
    return [{ id: p.id, name: p.name, by: pause.by, since: pause.at }];
  });
}

function queueWaiting(coord: Coordinator, task: Task, now: number, machines: Machine[], oneProject = false): string | null {
  const blocked = oneProject ? coord.blockerInProject(task, now) : coord.blocker(task, now);
  if (blocked || task.native_handoff) return blocked;
  const place = placeWait(coord, task, machines, now);
  if (place) return place;
  const online = machines.filter(m => isOnline(m, now) && fits(coord, task.run_on, m.id));
  if (!online.length) return 'No worker online. Run ym doctor.';
  const routes = task.agent ? [task.agent] : routingFor(coord.configFor(task.project_id), task.tier);
  const eligible = online.filter(m => m.info.repos?.[task.project_id] && routes.some(a => m.info.agents.includes(a)));
  if (!eligible.length) {
    return 'No coding agent available for this project. Run ym doctor.';
  }
  if (task.feedback_sha && !eligible.some(m => m.info.reviewFeedback === true)) {
    return `Waiting for a newer Yardmaster on ${eligible.map(m => m.name).join(', ')}. Update it there to handle review feedback.`;
  }
  // Said only when no machine could take it, or it would explain a wait that is about something else.
  if (eligible.every(m => m.info.holding)) return `${eligible[0]!.name} is not starting new work: ${eligible[0]!.info.holding}.`;
  return null;
}

function boardTask(coord: Coordinator, t: Task, now: number, machines?: Machine[], oneProject = false) {
  const run = t.status === 'queued' && !t.attempts ? null : coord.latestRun(t.id);
  return {
    id: t.id, projectId: t.project_id, title: t.title, status: t.status, native: Boolean(t.native_handoff),
    label: STATUS_LABEL[t.status], agent: run?.agent ?? t.agent, model: run?.model ?? t.model,
    machine: t.machine_id, assignee: t.assignee, cost: t.cost_usd, budget: t.budget_usd,
    attempt: t.attempts, maxAttempts: t.max_attempts, phase: run?.phase ?? null,
    createdAt: t.created_at, startedAt: t.started_at, readyAt: t.ready_at,
    needsApproval: needsApproval(t),
    lastActivity: t.status === 'running' ? run?.last_activity ?? null : null,
    asking: t.status === 'running' ? runAsking(coord, run) : null,
    waiting: t.status === 'queued' ? machines ? queueWaiting(coord, t, now, machines, oneProject) : coord.blocker(t, now) : workAway(coord, t),
    runOn: t.run_on,
    scope: t.scope,
    featureId: t.feature_id ?? null,
  };
}

type QueueCursor = { createdAt: number; id: string };
function boardQueue(coord: Coordinator, projectId: string | null, limit: number, after: QueueCursor | null = null, machines = coord.listMachines()) {
  const tasks = coord.queuedTasks(projectId, limit + 1, after);
  const last = tasks[limit - 1];
  const next = tasks.length > limit && last ? { createdAt: last.created_at, id: last.id } : null;
  const now = Date.now();
  return { items: tasks.slice(0, limit).map(t => boardTask(coord, t, now, machines)), next };
}

function projectSpend(coord: Coordinator, projectId: string, now: number): number {
  return Number((coord.db.prepare('SELECT COALESCE(SUM(day_cost_micros), 0) AS micros FROM usage_ledger WHERE day = ? AND project_id = ?').get(dayKey(now), projectId) as { micros: number }).micros) / 1_000_000;
}

// Keep the total and breakdown on one ledger snapshot, including today's corrections to older runs.
// SQLite takes provenance from the unique max sequence per run (the latest cumulative snapshot).
function boardUsage(coord: Coordinator, now: number) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const rows = coord.db.prepare(`WITH recorded AS (
      SELECT run_id, provenance, MAX(sequence), SUM(day_cost_micros) AS micros
      FROM usage_ledger WHERE day = ? GROUP BY run_id
    ), daily AS (
      -- The old planner sent amounts without their source, even for estimated work.
      SELECT CASE WHEN r.role = 'plan' AND r.generation = 0 THEN 'unknown' ELSE rec.provenance END AS provenance,
        rec.micros FROM recorded rec LEFT JOIN runs r ON r.id = rec.run_id
      UNION ALL
      SELECT 'unknown', 0 FROM runs r WHERE r.started_at <= ?
        AND (r.started_at >= ? OR r.ended_at >= ?
          -- A cleanup failure can have an end timestamp before exit has been confirmed.
          OR r.status IN ('running', 'lost', 'cleanup_failed'))
        AND NOT EXISTS (SELECT 1 FROM recorded WHERE run_id = r.id)
    )
    SELECT provenance, COUNT(*) AS runs, SUM(micros) AS micros FROM daily GROUP BY provenance`)
    .all(dayKey(now), now, midnight, midnight);
  const bucket = () => ({ runs: 0, usd: 0 });
  const usageToday: UsageCoverage['cost'] = {
    reported: bucket(), estimated: bucket(), mixed: bucket(), local: bucket(), unknown: bucket(),
  };
  let micros = 0;
  for (const row of rows) {
    const source = row.provenance;
    const key = source === 'actual' ? 'reported'
      : source === 'estimated' || source === 'mixed' || source === 'local' ? source : 'unknown';
    usageToday[key].runs += Number(row.runs);
    usageToday[key].usd += Number(row.micros) / 1_000_000;
    micros += Number(row.micros);
  }
  return { spentToday: micros / 1_000_000, usageToday };
}

interface MachineAccess { may: MachineUse[]; projects: Set<string> }

/** What each joined computer's live access lets it do, and where. Nothing, once it ended. The hub and a computer with the owner's own token have no entry. */
function machineAccess(coord: Coordinator, now: number): Map<string, MachineAccess> {
  const found = new Map<string, MachineAccess>();
  for (const row of coord.db.prepare('SELECT machine_id, project_id, may, revoked_at IS NULL AND expires_at > ? AS live FROM fleet_credentials').all(now) as { machine_id: string; project_id: string; may: string | null; live: number }[]) {
    const access = found.get(row.machine_id) ?? { may: [], projects: new Set<string>() };
    found.set(row.machine_id, access);
    if (!row.live) continue;
    const more = savedUses(row.may);
    access.may = MACHINE_USES.filter(use => access.may.includes(use) || more.includes(use));
    access.projects.add(row.project_id);
  }
  return found;
}

function boardMachine(coord: Coordinator, m: Machine, access: MachineAccess | null, projectId: string | null, now: number) {
  const onlyAgents = access !== null && access.may.includes('agents') && !access.may.includes('work');
  return { id: m.id, name: m.name, online: isOnline(m, now) || (onlyAgents && hasAgentsNow(m, now)), lastSeenAt: m.last_seen, isHub: m.is_hub, agents: m.info.agents, running: m.info.running, maxParallel: m.info.maxParallel, diskFreeGb: m.info.diskFreeGb ?? null, worktreesGb: m.info.worktreesGb ?? null, loadPerCpu: m.info.loadPerCpu, freeMemMb: m.info.freeMemMb,
    platform: m.info.platform ?? null, version: m.info.version ?? null, outdated: isOlder(m.info.version, VERSION), holding: m.info.holding ?? null,
    limited: coord.limitedAgents(m.id, now),
    may: access?.may ?? null, elsewhere: !m.is_hub && mayGoElsewhere(coord, m.id),
    hasProject: m.is_hub || !projectId || (m.info.repos[projectId] !== undefined && (!access || access.projects.has(projectId))) };
}

export function boardSummary(coord: Coordinator, projectId?: string | null, supervisor?: Supervisor, queueLimit?: number, oneProject = false) {
  return coord.pass(() => boardSummaryInPass(coord, projectId, supervisor, queueLimit, oneProject));
}

function boardSummaryInPass(coord: Coordinator, projectId?: string | null, supervisor?: Supervisor, queueLimit?: number, oneProject = false) {
  const scope = projectId ?? null;
  const tasks = [...(queueLimit
    ? coord.listTasks(scope, [...ACTIVE_STATUSES, 'needs_human'])
    : coord.openTasks(scope)), ...coord.recentlyFinished(projectId, 'failed', 20)];
  const totals = coord.taskTotals(scope);
  const counts = totals.counts;
  const now = Date.now();
  const machines = coord.listMachines();
  const active = tasks.filter(t => !TERMINAL_STATUSES.includes(t.status) && t.status !== 'needs_human')
    .map(t => boardTask(coord, t, now, machines, oneProject));
  const access = machineAccess(coord, now);
  const queue = queueLimit ? boardQueue(coord, scope, queueLimit, null, machines) : null;
  const visibleQueue = new Set(queue?.items.map(t => t.id));
  const projects = coord.listProjects();
  const budgetProject = projectId ? coord.getProject(projectId) : projects[0] ?? null;
  return {
    ...(queue ? { queuedTotal: counts.queued ?? 0, queueAfter: queue.next } : {}),
    projects: projects.map((p) => ({ id: p.id, name: p.name, base: p.base_branch })),
    counts,
    active: queue ? [...active, ...queue.items] : active,
    attention: attentionItems(coord, tasks),
    recentDone: coord.recentlyFinished(projectId, 'done', 8).map((t) => ({ id: t.id, title: t.title, summary: clip(t.summary, 160), cost: t.cost_usd, finishedAt: t.finished_at, projectId: t.project_id, landedAt: t.landed_at, sentUrl: sentUrl(coord, t) })),
    // Its own field, so pages from before 0.9.10 never show a canceled task as finished work.
    recentCanceled: coord.recentlyFinished(projectId, 'canceled', 8).map((t) => ({ id: t.id, title: t.title, cost: t.cost_usd, finishedAt: t.finished_at })),
    ...boardUsage(coord, now),
    dailyBudget: budgetProject ? coord.configFor(budgetProject.id).budget.dailyUsd : null,
    dailyBudgetProject: budgetProject ? { id: budgetProject.id, name: budgetProject.name } : null,
    totalSpent: totals.spent,
    machines: machines.map((m) => boardMachine(coord, m, m.is_hub ? null : access.get(m.id) ?? null, scope, now)),
    paused: pausedNow(coord, projectId),
    pausedProjects: pausedProjects(coord).filter((p) => !projectId || p.id === projectId),
    warnings: (supervisor?.current(projectId) ?? []).filter(w => !queue || w.kind !== 'queue_stall' || visibleQueue.has(w.taskId ?? '')).map((w) => ({ taskId: w.taskId, message: w.message, since: w.since, kind: w.kind, detail: w.detail ?? null })),
    budgetRunsOutAt: supervisor?.projectedBudgetOut() ?? null,
    sessions: coord.listSessions(projectId ?? undefined).filter((s) => now - s.last_seen < 30 * 60_000).map((s) => ({ id: s.id, agent: s.agent, cwd: s.cwd })),
  };
}

const LISTED_MACHINES = 8;
type BoardMachine = ReturnType<typeof boardSummary>['machines'][number];

/** One line, so an agent can choose where a task runs. */
function machinesLine(all: BoardMachine[], forMachine?: string): string | null {
  const machines = all.filter(m => m.hasProject || m.id === forMachine);
  if (!machines.length) return null;
  const about = (m: BoardMachine) => {
    const which = forMachine ? m.id === forMachine ? 'this computer' : m.isHub ? 'hub' : '' : m.isHub ? 'this hub' : '';
    const what = [which, m.platform ? PLATFORMS[m.platform] ?? m.platform : ''].filter(Boolean).join(', ');
    const load = `${m.running}/${m.maxParallel} busy${m.holding ? `, not starting work: ${clip(m.holding, 60)}` : ''}`;
    const state = m.may && !m.may.includes('work') ? ['runs no tasks'] : !m.online ? [m.id === forMachine ? 'not taking tasks now' : 'away'] : [m.agents.join(', ') || 'no agents', load];
    return `${clip(shortName(m), 40)} (${[what, ...state].filter(Boolean).join('; ')})`;
  };
  const shown = machines.sort((a, b) => Number(b.isHub) - Number(a.isHub) || Number(b.online) - Number(a.online)).slice(0, LISTED_MACHINES).map(about);
  return `Machines: ${shown.join(', ')}${machines.length > LISTED_MACHINES ? ` and ${machines.length - LISTED_MACHINES} more` : ''}`;
}

/**
 * Compact text form for agents: a few hundred tokens instead of a JSON dump. `forMachine` is the joined computer that
 * asks. It may read one project, so nothing about the others is in it.
 */
export function boardText(coord: Coordinator, projectId?: string | null, supervisor?: Supervisor, opts: { forMachine?: string } = {}): string {
  const scoped = opts.forMachine !== undefined && projectId ? projectId : null;
  const b = boardSummary(coord, projectId, supervisor, undefined, scoped !== null);
  const lines: string[] = [];
  const counts = Object.entries(b.counts).map(([k, v]) => `${STATUS_LABEL[k as TaskStatus] ?? k}: ${v}`).join(', ');
  const spent = scoped ? `Spent today on this project: ${formatUsd(projectSpend(coord, scoped, Date.now()))}` : `Spent today: ${formatUsd(b.spentToday)}`;
  lines.push(`Tasks: ${counts || 'none'}. ${spent}.${b.paused.paused ? ` PAUSED by ${b.paused.by}: no new work starts.` : ''}`);
  const machines = machinesLine(b.machines, opts.forMachine);
  if (machines) lines.push(machines);
  const own = new Set(b.active.map(t => t.id));
  for (const w of b.warnings) if (!scoped || own.has(w.taskId ?? '')) lines.push(`~ ${clip(w.message, 200)}`);
  for (const a of b.attention) lines.push(`! ${a.id} ${clip(a.title, 60)}: ${clip(a.why, 160)}`);
  for (const t of b.active) {
    const who = t.assignee?.startsWith('session:') ? t.assignee.slice(8) : t.agent ?? '';
    const detail = t.waiting ?? t.lastActivity ?? '';
    lines.push(`- ${t.id} [${t.label}] ${clip(t.title, 60)}${who ? ` (${who})` : ''}${detail ? ` - ${clip(detail, 90)}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * Whether a holder is a tool connection working in the caller's folder, which may be the caller under an older session
 * id. This only shapes the message: the edit stays blocked, and releasing works only for the connection that holds it.
 */
function isToolSessionHere(coord: Coordinator, holder: string, caller: string, cwd: string): boolean {
  const find = (id: string) => coord.db.prepare('SELECT name, cwd, machine_id FROM sessions WHERE id = ?').get(id) as { name: string; cwd: string | null; machine_id: string | null } | undefined;
  const other = find(holder);
  if (!other?.cwd || other.name.startsWith('hook-') || other.machine_id !== find(caller)?.machine_id) return false;
  return `${cwd}/`.startsWith(`${other.cwd}/`) || `${other.cwd}/`.startsWith(`${cwd}/`);
}

/**
 * The files of someone else's task, as a brief names them. A pattern is free text, and so is what a run says it
 * touched. From a computer whose words do not reach this one, only the overlap with this task's own files is named.
 */
function filesToName(coord: Coordinator, task: Task, other: Task, scope: string[]): string[] {
  if (!wordsReach(coord, other.origin_machine, task.machine_id)) return task.scope.filter((mine) => scopesOverlap([mine], scope).length);
  return wordsReach(coord, coord.reporter(other), task.machine_id) ? scope : coord.effectiveScope(other);
}

export function buildMethods(coord: Coordinator, hooks: HubHooks) {
  const artifactDiffs = new ArtifactDiffCache();
  const deliveries = hooks.deliveries ?? new Deliveries(coord);
  const scopedLessons = (projectId: string, raw: unknown): string[] => {
    const ids = [...new Set(z.array(Id).max(20).parse(raw))];
    for (const id of ids) if (!coord.db.prepare('SELECT 1 FROM lessons WHERE id = ? AND project_id = ?').get(id, projectId)) throw new Error('Lesson does not belong to this run project.');
    return ids;
  };
  const pairing = new PairingStore(coord.db, { ownerId: 'personal' });
  const owner = { kind: 'owner' as const, ownerId: 'personal' };
  const resolveProject = async (cwd?: string, projectId?: string) => {
    if (projectId) {
      const p = coord.getProject(projectId);
      if (!p) throw new Error(`Unknown project ${projectId}. Run "ym init" in that repository.`);
      return p;
    }
    if (!cwd) throw new Error('Pass a project id or a working directory.');
    return (await coord.projectForPath(cwd)) ?? (await coord.registerProject(cwd));
  };

  return {
    'run.service': method(z.object({ runId: RunId, taskId: TaskId, owner: Owner,
      action: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('begin'), requestId: z.uuid(), capability: Id.max(300), provider: Id.max(100), receiptPath: Id.max(4096) }),
        z.object({ kind: z.literal('finish'), requestId: z.uuid(), status: z.enum(['passed', 'failed', 'unknown']), reaped: z.boolean(),
          evidence: DeviceEvidenceSchema.optional(), receiptPath: z.string().max(4096).optional() }),
      ]) }), p => coord.withRunOwner(p.runId, { ...p.owner, statuses: p.action.kind === 'begin' ? WORKER_ACTIVE_STATUSES : WORKER_FINALIZE_STATUSES }, () => {
      const task = coord.getTask(p.taskId)!, run = coord.getRun(p.runId)!;
      if (p.action.kind === 'begin') {
        if (task.control) throw new Error('Task control pending; service dispatch denied');
        beginService(coord.db, `task:${task.id}`, p.action, { projectId: task.project_id, taskIds: [task.id], runId: run.id, machineId: run.machine_id });
        coord.event(task.project_id, task.id, 'info', 'service.started', `Starting ${p.action.capability} via ${p.action.provider}; request ${p.action.requestId}`, p.action);
      } else {
        const evidence = p.action.evidence;
        if (evidence && bindingProblem(evidence, { requestId: p.action.requestId, projectId: task.project_id, taskId: task.id })) throw new Error('Device evidence does not belong to this task request');
        finishService(coord.db, `task:${task.id}`, p.action.requestId, p.action.status, p.action.reaped);
        if (evidence) recordDeviceEvidence(coord.db, evidence, p.action.receiptPath ?? null);
      }
      if (hooks.externalWorker) noteControllerActivity(coord.db, task.id, run.machine_id, p.owner.generation!);
    }, p.taskId)),
    'providers.pending': method(z.object({}), () => serviceHolds(coord.db)),
    // Leases are the hub machine's own; a remote worker's simulators are coordinated in that machine's database.
    'devices.status': method(z.object({ projectId: Id.optional(), taskId: TaskId.optional(), limit: z.number().int().min(1).max(100).default(10) }), p => {
      const leases = listLeases(coord.db);
      return { machineId: hooks.machineId, leases: leases.map(lease => ({ ...lease, position: queuePosition(leases, lease) })),
        evidence: deviceEvidence(coord.db, { projectId: p.projectId, taskId: p.taskId, limit: p.limit }) };
    }),
    'providers.resolve': method(z.object({ requestId: z.uuid(), note: z.string().min(12).max(4000) }), p => tx(coord.db, () => {
      const held = serviceHolds(coord.db).find(hold => hold.requestId === p.requestId);
      if (!held) throw new Error('No unresolved service request with that ID');
      for (const id of held.taskIds) {
        const task = coord.getTask(id);
        if (task && ['queued', 'ready', 'merging'].includes(task.status)) coord.updateTask(id, { status: 'needs_human', attention: 'Service inspection recorded. Retry explicitly when ready.' });
      }
      const resolved = resolveService(coord.db, p.requestId, p.note);
      coord.event(resolved.projectId, null, 'warn', 'service.resolved', `Owner recorded inspection for provider request ${p.requestId}: ${p.note}`, resolved);
      return resolved;
    })),
    'run.utility': method(z.object({ runId: RunId, taskId: TaskId, owner: Owner,
      operation: z.discriminatedUnion('action', [
        z.object({ action: z.literal('intent'), token: Id, command: z.string().min(1).max(2000), preserving: z.boolean().optional(), preservationId: Id.optional() }),
        z.object({ action: z.literal('spawn'), token: Id, pid: z.number().int().positive(), startedAt: z.number().nullable() }),
        z.object({ action: z.literal('exit'), token: Id, pid: z.number().int().positive().nullable(), startedAt: z.number().nullable(), reaped: z.boolean() }),
      ]) }), p => tx(coord.db, () => {
      const run = coord.getRun(p.runId);
      if (!run || run.task_id !== p.taskId || run.generation !== p.owner.generation || p.owner.assignee !== `machine:${run.machine_id}`) throw new Error('Utility does not belong to this recorded run.');
      if (p.operation.action === 'exit' && !['running', 'lost', 'cleanup_failed'].includes(run.status) &&
          !coord.db.prepare("SELECT 1 FROM budget_reservations WHERE run_id = ? AND state = 'held'").get(run.id) && coord.getMeta(runUtilityKey(run.id)) === null) return;
      if (p.operation.action === 'intent') {
        const current = coord.getTask(p.taskId);
        if (current?.generation === p.owner.generation && current.assignee === p.owner.assignee && current.status === 'canceled') throw new Error('Task control pending: cancel');
        const task = coord.assertTaskOwner(p.taskId, { ...p.owner, statuses: WORKER_ACTIVE_STATUSES });
        const preservationId = p.operation.preservationId;
        const preserving = p.operation.preserving && !!preservationId && run.status === 'stopped' && run.pid === null &&
          utilities(coord.db, runUtilityKey(run.id)).every(child => child.state === 'exited' || child.preservationId === preservationId);
        if (task.control && !preserving) throw new Error(`Task control pending: ${task.control}`);
        if (run.status === 'cleanup_failed') throw new Error('Run cannot launch another utility while process cleanup is unconfirmed.');
      }
      recordUtility(coord.db, runUtilityKey(p.runId), p.operation);
      if (hooks.externalWorker) noteControllerActivity(coord.db, p.taskId, run.machine_id, p.owner.generation);
    })),
    'run.usage': method(z.object({ runId: RunId, taskId: TaskId, owner: Owner, sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      usage: z.object({ costUsd: z.number().finite().nonnegative(), tokensIn: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), tokensOut: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        provenance: z.enum(COST_PROVENANCES), cacheReadTokens: z.number().int().nonnegative().nullable(), cacheWriteTokens: z.number().int().nonnegative().nullable() }) }),
      (p) => coord.recordRunUsage(p.runId, p.taskId, p.owner, p.sequence, p.usage)),
    'run.exit': method(z.object({ runId: RunId, taskId: TaskId, owner: Owner, reaped: z.literal(true), process: z.object({ pid: z.number().int().positive(), startedAt: z.number().finite().positive() }).optional(), noLaunchPhase: z.string().min(1).optional() }), (p) => {
      coord.confirmRunExit(p.runId, p.taskId, p.owner, p.process, p.noLaunchPhase);
    }),
    'owner.t3Overview': method(z.strictObject({}), () => readT3Overview()),
    // Features: owner-only like every method scoped worker authorization does not list (src/pairing.ts denies by default).
    'features.list': method(ListSchema, (p) => listFeatures(coord, { ...p, supervisor: hooks.supervisor, machineId: hooks.machineId })),
    'features.rename': method(RenameSchema, (p) => renameFeature(coord, p)),
    'features.assign': method(AssignSchema, (p) => assignFeature(coord, p)),
    'features.scorecard': method(ScorecardSchema, (p) => featureScorecard(coord, p)),
    'features.digest': method(DigestSchema, (p) => featureDigest(coord, p)),
    'features.screenshot': method(ScreenshotSchema, (p) => featureScreenshot(coord, { taskId: p.taskId, machineId: hooks.machineId })),
    'features.landed': method(LandedSchema, (p) => recordLanded(coord, p)),
    'work.finished': method(z.object({}), () => deliveries.list()),
    'work.deliver': method(z.object({ projectId: Id }), (p) => deliveries.deliver(p.projectId)),
    'local.status': method(z.strictObject({}), () => localModelStatus(loadConfig())),
    'local.configure': method(LocalConfigureSchema, async p => localModelStatus(await updateLocalModelConfig(p))),
    'fleet.identity': method(z.object({}), () => ({ kind: 'owner' } as { kind: 'owner' | 'worker'; machineId?: string; projectId?: string; expiresAt?: number })),
    // The hub answers this for a joined computer, which can end only its own access (src/hub.ts).
    'fleet.leave': method(z.object({}), (): null => { throw new Error('Only a joined computer can leave a hub.'); }),
    'integration.confirmStopped': method(z.object({ projectId: Id, by: z.string().default('you'), note: z.string().min(12).max(4000) }),
      (p) => coord.confirmIntegrationStopped(p.projectId, p.by, p.note)),
    'integration.adopt': method(z.object({ projectId: Id, head: z.string().regex(/^[a-f0-9]{40,64}$/), by: z.string().default('you'), note: z.string().min(12).max(4000) }), p => {
      if (!hooks.adoptIntegration) throw new Error('Start the hub before adopting interrupted integration work.');
      return hooks.adoptIntegration(p.projectId, p.head, p.by, p.note);
    }),
    'registry.list': method(z.object({ projectId: Id.optional(), historyLimit: z.number().int().min(0).max(500).default(100) }), (p) => buildRegistry(coord.db, p)),
    // Owner-only: neither a paired device nor another machine may add computers that run code for this hub.
    'fleet.invite': method(z.object({ projectId: Id.optional(), projectIds: z.array(Id).min(1).max(100).optional(), ttlMs: z.number().int().optional(), credentialTtlMs: z.number().int().optional(),
      may: z.array(z.enum(['work', 'agents'])).min(1).optional() }), (p) => {
      const projects = coord.listProjects();
      const projectIds = p.projectIds ?? (p.projectId ? [p.projectId] : projects.map(project => project.id));
      if (!projectIds.length) throw new Error('Add a project first: go to its folder on the hub computer and run ym start.');
      const address = hooks.cloud?.joinAddress() ?? { problem: 'Start Yardmaster first: ym hub start' };
      const made = pairing.createInvitation(owner, { projectIds, ttlMs: p.ttlMs, credentialTtlMs: p.credentialTtlMs, may: p.may });
      return { ...made, projects: projects.filter(project => projectIds.includes(project.id)).map(project => ({ id: project.id, name: project.name })),
        link: 'problem' in address ? null : joinLink({ ...address, code: made.code }), linkProblem: 'problem' in address ? address.problem : null };
    }),
    'fleet.devices': method(z.object({}), () => ({ credentials: pairing.listCredentials(owner), invitations: pairing.listInvitations(owner) })),
    'fleet.revoke': method(z.object({ id: Id, invitation: z.boolean().default(false) }), (p) => {
      if (p.invitation) return pairing.revokeInvitation(owner, p.id);
      const revoked = pairing.revokeCredential(owner, p.id);
      if (revoked) hooks.credentialRevoked?.(p.id);
      return revoked;
    }),
    // Owner-only: whether agents on a joined computer may have work done on the others without asking.
    'machine.elsewhere': method(z.object({ machineId: Id, allow: z.boolean() }), (p) => setElsewhere(coord, p.machineId, p.allow)),
    'project.register': method(z.object({ cwd: z.string() }), (p) => coord.registerProject(p.cwd)),
    'project.resolve': method(z.object({ cwd: z.string().optional(), projectId: z.string().optional() }), (p) => resolveProject(p.cwd, p.projectId)),
    'project.list': method(z.object({}), () => coord.listProjects()),
    'providers.list': method(z.object({ projectId: Id }), async (p) => {
      const project = coord.getProject(p.projectId);
      if (!project) throw new Error('Unknown project');
      const config = coord.configFor(project.id), loaded = await loadPlugins();
      return { machineId: hooks.machineId, ...providerInventory(config.services, loaded.providers, project.root),
        verification: config.services.verify.map(check => planService(check.capability, config.services, loaded.providers, project.root, process.env, check.input)),
        errors: loaded.errors.map(error => ({ dir: error.dir, error: 'Plugin could not be loaded; inspect it on the hub.' })) };
    }),

    'task.add': method(
      z.object({ projectId: Id, tasks: z.array(NewTaskSchema).min(1).max(50), createdBy: z.string().default('cli'), force: z.boolean().optional() }),
      (p) => coord.addTasks(p.projectId, p.tasks, p.createdBy, { force: p.force }),
    ),
    'task.list': method(z.object({ projectId: z.string().nullish(), statuses: StatusList }), (p) => coord.listTasks(p.projectId ?? null, p.statuses)),
    'task.get': method(z.object({ id: Id }), (p) => {
      const task = coord.getTask(p.id);
      if (!task) throw new Error(`No task ${p.id}`);
      return {
        task,
        label: STATUS_LABEL[task.status],
        waiting: task.status === 'queued' ? queueWaiting(coord, task, Date.now(), coord.listMachines(), hooks.oneProject) : workAway(coord, task),
        deps: coord.depsOf(task.id).map((d) => ({ id: d.id, title: d.title, status: d.status })),
        dependents: coord.dependentsOf(task.id).map((d) => ({ id: d.id, title: d.title, status: d.status })),
        runs: coord.runsFor(task.id),
        events: coord.eventsSince(0, null, 40, task.id, { ownerOnly: !hooks.oneProject }),
        devices: deviceEvidence(coord.db, { taskId: task.id, limit: 3 }),
      };
    }),
    'task.peek': method(z.object({ id: Id }), (p) => {
      const t = coord.getTask(p.id);
      return { status: t?.status ?? 'missing', control: t?.control ?? null, assignee: t?.assignee ?? null, attempts: t?.attempts ?? 0, generation: t?.generation ?? 0, head_sha: t?.head_sha ?? null, branch: t?.branch ?? null, lease_until: t?.lease_until ?? null };
    }),
    // A retry's note is optional, but a blank one is a mistake: it would restart the task without what the owner meant to say.
    'task.control': method(z.object({ id: Id, action: z.enum(['retry', 'cancel', 'stop', 'approve', 'prioritize', 'redirect', 'confirm-stopped']), by: z.string().default('you'), note: z.string().max(4000).optional(),
      remote: z.boolean().optional(), expectedCommit: z.string().regex(/^[a-f0-9]{40,64}$/).optional(),
      /** With approve: only agree to where the task runs, and never to merging it. */
      place: z.boolean().optional() })
      .refine((p) => p.action !== 'retry' || p.note === undefined || p.note.trim() !== '', { message: 'Write the note, or leave it out to try the task again without one.', path: ['note'] }),
    (p) => coord.control(p.id, p.action, p.by, p.note, { remote: p.remote, expectedCommit: p.expectedCommit, place: p.place,
      clearUsageHold: p.by === 'you' || p.by === 'dashboard' })),
    'task.pullRequest': method(z.object({ id: TaskId, commit: z.string().regex(/^[a-f0-9]{40,64}$/) }), async p => {
      const task = coord.getTask(p.id);
      const root = task && coord.getProject(task.project_id)?.root;
      if (!root || !task?.branch) return null;
      if (task.head_sha !== p.commit) throw new Error('Open the latest change to check its pull request.');
      return inspectTaskPullRequest(root, task.branch, p.commit);
    }),
    'task.requestChanges': method(z.object({ id: TaskId, commit: z.string().regex(/^[a-f0-9]{40,64}$/),
      path: LiteralPath.optional(), line: z.number().int().positive().max(2147483647).optional(), note: z.string().trim().min(1).max(3000),
    }).refine((p) => (p.path === undefined) === (p.line === undefined), { message: 'Name the file and the line, or neither.', path: ['line'] }), async p => {
      const task = coord.getTask(p.id);
      const root = task && coord.getProject(task.project_id)?.root;
      if (!root || !task?.base_sha || task.head_sha !== p.commit) throw new Error('Open the latest change before requesting edits.');
      // Most owners say what should be different, not where. A line is only for those who read the code.
      if (p.path === undefined || p.line === undefined) return coord.requestChanges(p.id, 'dashboard', p.note, { commit: p.commit });
      const change = await artifactDiffs.read(root, task.base_sha, p.commit);
      const section = parsePatch(change.patch, change.files).sections.find(file => file.path === p.path);
      if (!section?.lines.some(line => line.kind === 'add' && line.number === p.line)) {
        throw new Error('Choose an added line in the saved change.');
      }
      return coord.requestChanges(p.id, 'dashboard', p.note, { commit: p.commit, path: p.path, line: p.line });
    }),
    // The change itself, so the owner can read it before approving. Owner-only: workers are not allowlisted.
    'task.diff': method(z.object({ id: TaskId }), async (p) => {
      const task = coord.getTask(p.id);
      if (!task) throw new Error(`No task ${p.id}`);
      const none = (note: string) => ({ source: null, files: [], patch: '', truncated: false, note });
      if (!task.base_sha) return none('Nothing changed yet. The change appears here once an agent starts.');
      const copy = task.worktree && existsSync(task.worktree) ? task.worktree : null;
      // A saved artifact is what approval merges; a live working copy is what an unfinished attempt has so far.
      const artifact = task.head_sha && (['verifying', 'ready', 'merging', 'done', 'canceled'].includes(task.status) || !copy);
      const root = coord.getProject(task.project_id)?.root;
      try {
        if (artifact && root) return { source: 'artifact', ...(await artifactDiffs.read(root, task.base_sha, task.head_sha!)), note: null };
        if (copy) return { source: 'working copy', ...(await changeSince(copy, task.base_sha, null)), note: null };
      } catch (err) {
        return none(`This hub cannot read the change: ${clip((err as Error).message, 200)}`);
      }
      return none('Its working copy is on another machine or was removed, and no saved change has reached this hub.');
    }),
    'task.logs': method(z.object({ id: Id, lines: z.number().int().min(1).max(2000).default(80) }), (p) => {
      const run = coord.latestRun(p.id);
      if (!run) return '';
      const file = activityLogPath(run.id);
      return fileTail(file, p.lines);
    }),
    'task.update': method(z.object({ id: TaskId, patch: z.record(z.string(), z.unknown()), owner: Owner.optional() }), (p) => tx(coord.db, () => {
      const owner = p.owner ?? { assignee: '' }, updated = coord.updateTaskIfOwner(p.id, owner, p.patch as TaskPatch);
      if (p.patch.status === 'ready') noteReady(coord, p.id, owner, !hooks.oneProject ? null : hooks.overRelay ? 'relay' : 'direct');
      return updated;
    })),
    // Explicit administrative writes never masquerade as a worker claim.
    'task.adminUpdate': method(z.object({ id: TaskId, patch: z.record(z.string(), z.unknown()) }), (p) => coord.updateTask(p.id, p.patch as TaskPatch, { requestEdit: true })),
    // The owner's answer to "it changed files outside its scope": widen (or correct) what the task may touch.
    // A running attempt keeps the list it started with; the new list applies from the next attempt.
    'task.setScope': method(z.object({ id: TaskId, scope: z.array(ScopePattern.transform(p => p.trim()).pipe(z.string().min(1).max(300))).max(200), by: z.string().default('you') }), (p) => tx(coord.db, () => {
      const task = coord.getTask(p.id);
      if (!task) throw new Error(`No task ${p.id}`);
      if (task.status === 'done' || task.status === 'canceled') throw new Error(`"${clip(task.title, 60)}" is ${STATUS_LABEL[task.status].toLowerCase()}; its files can no longer change.`);
      const scope = [...new Set(p.scope.map(normalizePattern))];
      // The attempt in flight still works under the list it started with, and that list is what keeps
      // overlapping tasks from starting. Files can be added to it now, never taken away. No declared list
      // can mean "everything", so giving one to an active task would also take files away.
      const narrows = task.scope.length ? task.scope.some((pattern) => !scope.includes(pattern)) : scope.length > 0;
      if (ACTIVE_STATUSES.includes(task.status) && narrows) {
        throw new Error(`"${clip(task.title, 60)}" is ${STATUS_LABEL[task.status].toLowerCase()}. Files can be added to its list now; remove files after this attempt ends.`);
      }
      const next = coord.updateTask(p.id, { scope, scope_inferred: false }, { requestEdit: true });
      coord.event(task.project_id, task.id, 'info', 'task.scope', `${p.by} set the files "${task.title}" may change: ${scope.length ? clip(scope.join(', '), 300) : 'none declared'}`);
      return next;
    })),
    // A report never submits a code artifact for landing. Keep general worker `done` writes forbidden.
    'task.completeReport': method(z.object({ taskId: TaskId, runId: RunId, owner: Owner.optional(), head: z.string().regex(/^[a-f0-9]{40,64}$/), summary: z.string().max(2000) }), (p) => tx(coord.db, () => {
      const owner = p.owner && { ...p.owner, statuses: ['verifying', 'done'] as TaskStatus[] };
      const run = coord.assertRunOwner(p.runId, owner, p.taskId);
      const task = coord.getTask(p.taskId)!;
      if (!task.allow_no_changes || task.head_sha !== p.head || run.role !== 'implement' || run.status !== 'succeeded' || run.pid !== null || run.touched.length ||
          taskHasPendingUtilities(coord.db, task.id) || coord.runsFor(task.id).some(r => ['running', 'lost', 'cleanup_failed'].includes(r.status))) {
        throw new Error('Report completion requires an explicit unchanged report and confirmed process exit. Code artifacts require verification and integration.');
      }
      if (task.status === 'done') return task; // A lost response cannot duplicate its completion event.
      if (task.control) throw new Error(`Task control pending: ${task.control}`);
      coord.confirmRunExit(run.id, task.id, owner!);
      const completed = coord.updateTask(task.id, { status: 'done', finished_at: Date.now(), ready_at: null, lease_until: null,
        summary: clip(p.summary, 1500), attention: null, retry_note: null, last_error: null, error_fp: null, same_error_count: 0 });
      coord.cancelRaceRivals(completed);
      coord.event(task.project_id, task.id, 'success', 'task.done', `Completed report "${task.title}" without file changes; no code integration requested.`, { runId: run.id, reportOnly: true });
      return completed;
    })),
    'task.context': method(z.object({ id: Id }), (p) => {
      const task = coord.getTask(p.id);
      if (!task) throw new Error(`No task ${p.id}`);
      const cfg = coord.configFor(task.project_id);
      // A raced dependency is represented by whichever member won.
      const winner = (d: Task) => (d.race_group ? coord.raceMembers(d.race_group).find((x) => x.status === 'done') ?? d : d);
      const passes = (origin: string | null) => wordsReach(coord, origin, task.machine_id);
      const titleOf = (t: Task) => (passes(t.origin_machine) ? t.title : 'a task from another computer');
      const active = coord.activeScopes(task.project_id, task.id);
      const others = active.map(({ task: o, scope }) => ({ id: o.id, title: titleOf(o), scope: filesToName(coord, task, o, scope) }));
      const graph = cfg.coupling !== 'off' ? coord.graphs.get(task.project_id) : undefined;
      const coupled = graph && task.scope.length
        ? active.flatMap(({ task: o, scope }) => coupling(graph, task.scope, scope).slice(0, 2).map((c) => `${c.mine} ${c.direction === 'imports' ? 'imports' : 'is imported by'} ${c.theirs}, which ${o.id} "${clip(titleOf(o), 40)}" is changing`))
        : [];
      const lessons = cfg.learning.lessons ? lessonsFor(coord, task, cfg.learning.maxLessonsPerBrief, passes) : [];
      // A small map of how the owned files connect to the rest of the code, so the agent spends fewer steps exploring.
      const fullGraph = coord.graphs.get(task.project_id);
      const map = fullGraph && task.scope.length
        ? filesIn(fullGraph, task.scope).slice(0, 8).map((f) => {
            const uses = [...(fullGraph.deps.get(f) ?? [])].slice(0, 5);
            const usedBy = [...(fullGraph.rdeps.get(f) ?? [])].slice(0, 5);
            return `${f}${uses.length ? ` imports ${uses.join(', ')}` : ''}${usedBy.length ? `${uses.length ? ';' : ''} used by ${usedBy.join(', ')}` : ''}`;
          }).filter((l) => l.includes(' '))
        : [];
      return {
        // A report written here can still repeat what an earlier attempt on another computer said, such as its error.
        deps: coord.depsOf(task.id).map(winner).filter((d) => d.status === 'done').map((d) => ({ id: d.id, title: titleOf(d), summary: [d.origin_machine, d.summary_machine, ...d.joined_by].every(passes) ? clip(d.summary, 500) : '' })),
        others,
        messages: coord.inbox(task.project_id, task.id, [], passes),
        guidance: task.guidance,
        coupling: coupled.slice(0, 6),
        lessons: lessons.length ? renderLessons(lessons) : '',
        lessonIds: lessons.map((l) => l.id),
        map,
      };
    }),
    'task.usage': method(z.object({ id: TaskId, costUsd: z.number().min(0), tokensIn: z.number().int().min(0), tokensOut: z.number().int().min(0), owner: Owner.optional(), runId: RunId.optional() }), (p) => {
      return coord.withRunOwner(p.runId ?? '', p.owner && { ...p.owner, statuses: WORKER_FINALIZE_STATUSES },
        () => { throw new Error('Unsequenced task usage is no longer accepted. Upgrade the worker to run.usage absolute snapshots.'); }, p.id);
    }),
    'task.touched': method(z.object({ taskId: TaskId, runId: RunId, files: TouchedSchema, owner: Owner.optional() }), (p) => checkLiveOverlap(coord, p.taskId, p.runId, p.files, p.owner)),
    'task.event': method(
      z.object({ projectId: z.string().nullable(), taskId: z.string().nullable(), level: z.enum(['info', 'warn', 'error', 'success']), kind: z.string(), message: z.string(), data: z.unknown().optional(), owner: Owner.optional() }),
      (p) => tx(coord.db, () => {
        if (p.taskId) {
          const task = coord.assertTaskOwner(p.taskId, p.owner && { ...p.owner, statuses: WORKER_FINALIZE_STATUSES });
          if (task.project_id !== p.projectId) throw new Error('Event project does not match its task.');
        }
        return coord.event(p.projectId, p.taskId, p.level, p.kind, p.message, p.data);
      }),
    ),
    'task.wait': method(z.object({ ids: z.array(Id).min(1).max(50), timeoutSec: z.number().min(0).max(600).default(60),
      // 'any' returns at the first finished task, so one slow task never hides the others.
      until: z.enum(['all', 'any']).default('all') }), async (p, gone) => {
      const settled = (t: Task | null) => !t || isSettled(t);
      const deadline = Date.now() + p.timeoutSec * 1000;
      for (;;) {
        const tasks = p.ids.map((id) => coord.getTask(id));
        if ((p.until === 'any' ? tasks.some(settled) : tasks.every(settled)) || Date.now() >= deadline) {
          const machines = coord.listMachines(), now = Date.now();
          return tasks.map((t, i) => (t ? { id: t.id, title: t.title, status: t.status, label: STATUS_LABEL[t.status], summary: clip(t.summary, 400), attention: t.attention, waiting: t.status === 'queued' ? queueWaiting(coord, t, now, machines, hooks.oneProject) : workAway(coord, t), asksPlace: asksPlace(t) } : { id: p.ids[i]!, status: 'missing' as const }));
        }
        await new Promise((r) => setTimeout(r, 1000));
        gone?.throwIfAborted();
      }
    }),

    // Hook operations stay small; canonical session registration is a separate identity step.
    'hook.check': method(z.object({ projectId: Id, paths: z.array(z.string()).min(1).max(50), cwd: z.string(), sessionId: Id }), (p) => {
      const holders = coord.whoHas(p.projectId, p.paths, { literal: true });
      if (!holders.length) return null;
      // A folder is shared workspace, not proof that two native clients are the same session.
      const registered = coord.db.prepare('SELECT id FROM sessions WHERE id = ? AND project_id = ?').get(p.sessionId, p.projectId);
      const machine = registered ? coord.machineOf(p.sessionId) : null;
      const others = holders.filter((h) => (!registered || h.holder !== p.sessionId) && !coord.onOtherComputer(h.holder, machine));
      // Taking a task also reserves its files. Name the task: releasing the reservation alone would not unblock the edit.
      const held = others.find((h) => h.holder === others[0]!.holder && h.detail.startsWith('task ')) ?? others[0];
      return held ? { ...held, toolSession: isToolSessionHere(coord, held.holder, p.sessionId, p.cwd) } : null;
    }),
    'hook.reserve': method(z.object({ projectId: Id, sessionName: Id, cwd: z.string(), paths: z.array(z.string()).min(1).max(50), machineId: z.string().nullish() }), (p) => {
      const sessionId = coord.registerSession(p.sessionName, 'hooked-agent', p.projectId, p.cwd, p.machineId ?? null);
      // Edited files are names, not patterns: a file literally called src/*.ts must not reserve every .ts file.
      return coord.claimLocks(p.projectId, sessionId, p.paths.map(literalPattern), 'edited in an interactive session', 20);
    }),
    'board.status': method(z.object({ projectId: z.string().nullish(), queueLimit: z.number().int().min(1).max(50).optional() }),
      (p) => boardSummary(coord, p.projectId, hooks.supervisor, p.queueLimit)),
    'board.queue': method(z.object({ projectId: z.string().nullish(),
      after: z.object({ createdAt: z.number().int().nonnegative(), id: TaskId }).nullish(),
    }), (p) => coord.pass(() => boardQueue(coord, p.projectId ?? null, 20, p.after))),
    'board.dependencies': method(z.object({ projectId: z.string().nullish() }), p =>
      coord.listTasks(p.projectId ?? null, ['queued', ...ACTIVE_STATUSES]).map(t => ({ id: t.id, title: t.title }))),
    'board.text': method(z.object({ projectId: z.string().nullish() }), (p) => boardText(coord, p.projectId, hooks.supervisor)),
    'fleet.pause': method(z.object({ projectId: z.string().nullish(), stopRunning: z.boolean().default(false), by: z.string().default('you') }), (p) => {
      coord.setPaused(p.projectId ?? null, true, p.by);
      if (p.stopRunning) {
        // Running agents save their partial work and go back to the queue; they continue on resume.
        for (const t of coord.listTasks(p.projectId ?? null, ['running'])) if (!t.assignee?.startsWith('session:')) coord.updateTask(t.id, { control: 'stop-pause' });
        hooks.stopRunning?.(p.projectId);
      }
      return coord.pausedState(p.projectId);
    }),
    'fleet.resume': method(z.object({ projectId: z.string().nullish(), by: z.string().default('you') }), (p) => {
      coord.setPaused(p.projectId ?? null, false, p.by);
      if (p.projectId) coord.setPaused(null, false, p.by);
      return coord.pausedState(p.projectId);
    }),
    'disk.report': method(z.object({ projectId: z.string().nullish() }), (p) => diskReport(coord, p.projectId ?? null)),
    'events.since': method(EventsSinceSchema, (p) => coord.eventsSince(p.after, p.projectId, p.limit, p.taskId)),

    'lock.claim': method(
      z.object({ projectId: Id, holder: Id, patterns: z.array(ScopePattern).min(1).max(100), reason: z.string().nullish(), ttlMinutes: z.number().min(1).max(24 * 60).default(30) }),
      (p) => coord.claimLocks(p.projectId, p.holder, p.patterns, p.reason ?? null, p.ttlMinutes),
    ),
    'lock.release': method(z.object({ projectId: Id, holder: Id, patterns: z.array(ScopePattern).max(200).optional() }), (p) => coord.releaseLocks(p.projectId, p.holder, p.patterns)),
    // Each path is compared with every reservation and active scope on the shared event loop; keep a request small.
    'lock.check': method(z.object({ projectId: Id, paths: z.array(ScopePattern).min(1).max(50) }), (p) => coord.whoHas(p.projectId, p.paths)),

    'session.register': method(z.object({ name: Id, agent: z.string().nullish(), projectId: z.string().nullish(), cwd: z.string().nullish(), machineId: z.string().nullish() }), (p) =>
      coord.registerSession(p.name, p.agent ?? null, p.projectId ?? null, p.cwd ?? null, p.machineId ?? null),
    ),
    'session.heartbeat': method(z.object({ sessionId: Id, claims: z.array(z.object({ taskId: TaskId, generation: Generation })).max(50) }), (p) =>
      p.claims.map((claim) => ({ taskId: claim.taskId, renewed: coord.renewSessionLease(claim.taskId, p.sessionId, claim.generation) })),
    ),
    'session.claim': method(z.object({ sessionId: Id, projectId: Id, taskId: z.string().optional() }), (p) => coord.claimForSession(p.sessionId, p.projectId, p.taskId)),
    'session.finish': method(z.object({ sessionId: Id, taskId: Id, summary: z.string(), outcome: z.enum(['done', 'failed']).default('done'), branch: z.string().optional(), sourceCwd: z.string().min(1).max(4096).optional(), generation: Generation.optional(),
      /** The commit a joined computer uploaded for this branch. */
      head: z.string().regex(/^[a-f0-9]{40}$/).optional() }), (p) =>
      p.branch ? (hooks.captureNative ? hooks.captureNative({ ...p, branch: p.branch }) : submitSessionHandoff(coord, hooks.machineId, { ...p, branch: p.branch })) : coord.finishForSession(p.sessionId, p.taskId, p.summary, p.outcome, undefined, p.generation),
    ),

    'msg.send': method(z.object({ projectId: Id, from: Id, to: Id, body: z.string().min(1).max(4000), taskId: z.string().nullish() }), (p) => coord.sendMessage(p.projectId, p.from, p.to, p.body, p.taskId)),
    'msg.inbox': method(z.object({ projectId: Id, reader: Id, aliases: z.array(z.string()).default([]) }), (p) => {
      // A task that reads its notes is an agent that runs by itself, so it gets what its brief would hold.
      const task = [p.reader, ...p.aliases].filter((name) => !name.startsWith('session:')).map((name) => coord.getTask(name)).find((t) => t !== null);
      return coord.inbox(p.projectId, p.reader, p.aliases, task ? (origin) => wordsReach(coord, origin, task.machine_id) : undefined);
    }),

    'machine.heartbeat': method(
      z.object({ id: Id, name: MachineName, info: MachineReport, running: z.array(z.object({ taskId: Id, generation: Generation.optional(), runId: z.string().nullish() })).default([]) }),
      (p) => {
        if (p.running.some((r) => !r.generation)) throw new Error('Heartbeat requires a valid claim generation. Upgrade the worker and reclaim the task.');
        coord.heartbeatMachine(p.id, p.name, mergeInfo(coord.getMachine(p.id)?.info, p.info), false);
        return {
          controls: p.running.map((r) => {
            const renewed = coord.renewLease(r.taskId, p.id, r.generation);
            if (hooks.externalWorker) noteControllerActivity(coord.db, r.taskId, p.id, r.generation);
            const t = coord.getTask(r.taskId);
            return { taskId: r.taskId, status: t?.status ?? 'missing', control: t?.control ?? null, assignee: t?.assignee ?? null, generation: t?.generation ?? 0, renewed };
          }),
        };
      },
    ),
    'machine.list': method(z.object({}), () => coord.listMachines()),

    'worker.claim': method(
      z.object({ machineId: Id, agents: z.array(z.string()), repos: z.record(z.string(), z.string()), runningByAgent: z.record(z.string(), z.number()).default({}),
        activeTaskIds: z.array(TaskId).max(100).default([]), reviewFeedback: z.boolean().default(false) }),
      async (p) => {
        const claim = coord.claimNext(p);
        if (!claim) return null;
        try {
          const startPoint = (await hooks.integrationHead?.(claim.project.id)) ?? (await revParse(claim.project.root, claim.project.base_branch));
          if (!startPoint) throw new Error(`could not find a starting commit for ${claim.project.name}`);
          coord.assertTaskOwner(claim.task.id, { generation: claim.task.generation, assignee: claim.task.assignee! });
          const config: Config = coord.configFor(claim.project.id);
          return { ...claim, config, startPoint };
        } catch (err) {
          coord.abandonUnlaunchedClaim(claim.task.id, claim.task.generation, p.machineId);
          // Give the claim back rather than leaving the task "running" with nobody on it.
          try {
            coord.updateTaskIfOwner(claim.task.id, { generation: claim.task.generation, assignee: claim.task.assignee! }, { status: 'queued', assignee: null, machine_id: null, lease_until: null, attempts: Math.max(0, claim.task.attempts - 1) });
          } catch { /* A canceled/reclaimed task belongs to its newer state. */ }
          throw err;
        }
      },
    ),
    'worker.project': method(z.object({ projectId: Id }), p => {
      const project = coord.getProject(p.projectId);
      if (!project) throw new Error('Unknown worker project.');
      return project;
    }),
    'run.start': method(z.object({ taskId: TaskId, machineId: Id, agent: Id, model: z.string().nullish(), logPath: z.string(), role: z.enum(['implement', 'review']).default('implement'), lessons: z.array(z.string()).max(20).default([]), owner: Owner.optional(), implementationExited: RunId.optional() }), (p) => withOwnerDetail(coord, p.taskId, () => tx(coord.db, () => {
      const task = coord.getTask(p.taskId);
      if (!task) throw new Error(`No task ${p.taskId}`);
      coord.assertTaskOwner(p.taskId, p.owner);
      if (p.owner!.assignee !== `machine:${p.machineId}`) throw new Error('Run machine does not match the claim owner.');
      const lessons = scopedLessons(task.project_id, p.lessons);
      const run = coord.startRun({ ...task, generation: p.owner!.generation! }, p.machineId, p.agent, p.model ?? null, p.logPath, p.role, p.implementationExited);
      // Immutable run provenance: review and upload can reuse this run's utilities after a phase exit.
      // Persist before the response permits launch; a same-host worker is not this hub's controller.
      if (hooks.externalWorker && p.machineId === hooks.machineId) coord.setMeta(`http_run:${run.id}`, '1');
      if (hooks.externalWorker) noteControllerActivity(coord.db, p.taskId, p.machineId, p.owner!.generation);
      if (lessons.length) {
        coord.updateRun(run.id, { lessons });
        markUsed(coord, lessons);
      }
      return run.id;
    }))),
    'lesson.add': method(z.object({ projectId: Id, text: z.string().min(12).max(1000), files: z.array(z.string()).default([]), source: z.enum(['you', 'agent', 'review', 'fix']).default('agent'), taskId: z.string().nullish() }), (p) =>
      addLesson(coord, p.projectId, p.text, p.source, p.files, p.taskId ?? null),
    ),
    'lesson.list': method(z.object({ projectId: Id, all: z.boolean().default(false) }), (p) => listLessons(coord, p.projectId, p.all)),
    'lesson.forget': method(z.object({ id: Id }), (p) => coord.db.prepare('UPDATE lessons SET disabled = 1 WHERE id = ?').run(p.id).changes),
    /** Called by a runner when an attempt ends well: learn from what it fixed, and credit the lessons it was given. */
    'lesson.outcome': method(z.object({ taskId: TaskId, runId: RunId, summary: z.string().max(4000), failureBefore: z.string().max(4000).nullish(), reviewIssues: z.array(z.string()).max(20).default([]), owner: Owner.optional() }), (p) => {
      coord.assertRunOwner(p.runId, p.owner, p.taskId);
      const task = coord.getTask(p.taskId);
      if (!task) return null;
      const cfg = coord.configFor(task.project_id);
      creditLessons(coord, coord.getRun(p.runId)?.lessons ?? [], task.attempts <= 1 && task.review_rounds === 0);
      // The checks may have run here, but the summary, the earlier error and what a reviewer said about the work can hold
      // the words of any computer that had the task, or whose agent asked for it: the owner agreed to one run of the
      // request, not to its words in later briefs. Words of several computers belong to none of them.
      const authors = new Set([...task.joined_by, ...(task.origin_machine ? [task.origin_machine] : [])]);
      if (!cfg.learning.lessons || authors.size > 1) return null;
      const [origin = null] = authors;
      if (p.failureBefore) {
        const text = lessonFromFix(task, p.failureBefore, p.summary);
        if (text) addLesson(coord, task.project_id, text, 'fix', task.scope, task.id, origin);
      }
      for (const issue of p.reviewIssues) addLesson(coord, task.project_id, `A reviewer flagged, and the fix was accepted: ${issue}`, 'review', task.scope, task.id, origin);
      return null;
    }),
    // `asking` is the question in the agent's latest message, worked out by the worker from the whole message ('' for none).
    'run.update': method(z.object({ runId: RunId, patch: RunPatchSchema, owner: Owner.optional(), launch: z.boolean().optional(), asking: z.string().max(1000).optional() }), (p) => {
      if (p.launch) {
        if (Object.keys(p.patch).length || p.asking !== undefined) throw new Error('Launch authorization cannot update a run.');
        return coord.launchBudget(p.runId, p.owner);
      }
      return coord.withRunOwner(p.runId, p.owner && { ...p.owner, statuses: WORKER_FINALIZE_STATUSES },
        () => {
          if (['cost_usd', 'tokens_in', 'tokens_out', 'cost_estimated'].some(k => k in p.patch)) throw new Error('Usage must be recorded through sequenced run.usage.');
          if ('lessons' in p.patch) {
            const run = coord.getRun(p.runId)!;
            const projectId = coord.getTask(run.task_id)?.project_id;
            const ids = scopedLessons(projectId ?? '', p.patch.lessons);
            const added = ids.filter(id => !run.lessons.includes(id));
            p.patch.lessons = [...new Set([...run.lessons, ...ids])];
            if ((p.patch.lessons as string[]).length > 20) throw new Error('A run may use at most 20 lessons.');
            coord.updateRun(p.runId, p.patch as never);
            markUsed(coord, added);
          } else coord.updateRun(p.runId, p.patch as never);
          if (p.patch.phase === 'agent' && typeof p.patch.pid === 'number') {
            const run = coord.getRun(p.runId)!;
            const task = coord.getTask(run.task_id);
            if (run.role === 'implement' && task?.status === 'running' && task.feedback_sha && !task.feedback_started) {
              coord.updateTask(task.id, { feedback_started: true });
            }
          }
          // Recorded only once the update itself was accepted. updateRun forgets it when the run ends, and an ended run
          // records none.
          if (p.asking !== undefined) coord.setRunAsking(p.runId, p.asking);
        });
    }),
    'run.log': method(z.object({ runId: RunId, lines: z.array(z.string()).max(500), owner: Owner.optional() }), (p) => {
      return coord.withRunOwner(p.runId, p.owner && { ...p.owner, statuses: WORKER_FINALIZE_STATUSES }, () => {
        if (p.lines.length) appendFileSync(activityLogPath(p.runId), p.lines.join('\n') + '\n');
      });
    }),

    // Owner-only: scoped worker RPC authorization denies all plan.* methods.
    'plan.confirmStopped': method(z.object({ runId: RunId, by: z.string().default('you'), note: z.string().min(12).max(4000) }),
      (p) => coord.confirmPlanStopped(p.runId, p.by, p.note)),
    'plan.start': method(z.object({ projectId: Id, machineId: Id, agent: Id, model: z.string().nullable(), owner: z.object({ pid: z.number().int().positive(), startedAt: z.number().finite().positive() }).optional() }),
      (p) => coord.startPlan(p.projectId, p.machineId, p.agent, p.model, p.owner)),
    'plan.heartbeat': method(z.object({ runId: RunId, owner: z.object({ pid: z.number().int().positive(), startedAt: z.number().finite().positive() }) }),
      (p) => coord.heartbeatPlan(p.runId, p.owner)),
    'plan.spawning': method(z.object({ runId: RunId }), (p) => {
      const run = coord.getRun(p.runId);
      if (!run || String(run.role) !== 'plan' || run.status !== 'running') throw new Error('No live planning run.');
      if (run.pid !== null || run.phase !== 'plan') throw new Error('Planning child launch is already in progress.');
      const invocation = coord.getPlanInvocation(run.id);
      if (!invocation || invocation.leaseUntil <= Date.now()) throw new Error('Planning invocation lease expired before launch.');
      coord.updateRun(run.id, { phase: 'plan:spawning' });
    }),
    'plan.spawn': method(z.object({ runId: RunId, pid: z.number().int().positive(), startedAt: z.number().finite().positive() }), (p) => {
      const run = coord.getRun(p.runId);
      if (!run || String(run.role) !== 'plan' || run.status !== 'running') throw new Error('No live planning run.');
      if (run.pid === p.pid && run.proc_started === p.startedAt) return;
      if (run.pid !== null || run.phase !== 'plan:spawning') throw new Error('Planning child requires a recorded spawn intent.');
      coord.updateRun(run.id, { phase: 'plan', pid: p.pid, proc_started: p.startedAt });
    }),
    'plan.usage': method(z.object({ runId: RunId, final: z.boolean().default(false), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      usage: z.object({ costUsd: z.number().finite().nonnegative(), tokensIn: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), tokensOut: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        provenance: z.enum(COST_PROVENANCES), cacheReadTokens: z.number().int().nonnegative().nullable(), cacheWriteTokens: z.number().int().nonnegative().nullable() }) }), (p) => {
      coord.recordPlanUsage(p.runId, p.sequence, p.usage, p.final);
    }),
    'plan.finish': method(z.object({ runId: RunId, reaped: z.boolean(), succeeded: z.boolean(), reason: z.string().optional(),
      process: z.object({ pid: z.number().int().positive(), startedAt: z.number().finite().positive() }).optional(), noLaunchPhase: z.string().optional(),
      spawnFailure: z.object({ status: z.literal('spawn_failed'), pid: z.null() }).optional() }), (p) => coord.finishPlan(p.runId, p)),
    'budget.today': method(z.object({}), () => coord.spentToday()),
    'spend.record': method(z.object({ projectId: z.string().nullable(), agent: Id, model: z.string().nullable(), costUsd: z.number().min(0), tokensIn: z.number().int().min(0), tokensOut: z.number().int().min(0), role: z.enum(['plan']) }), (p) =>
      coord.recordSpend({ ...p, machineId: hooks.machineId }),
    ),
    'report.summary': method(z.object({ projectId: z.string().nullish(), days: z.number().min(1).max(365).default(7) }), (p) => buildReport(coord.db, { projectId: p.projectId ?? null, days: p.days })),
    'clean.plan': method(z.object({ projectId: z.string().optional() }), (p) => {
      if (!hooks.cleanPlan) throw new Error('Cleanup runs on the hub machine.');
      return hooks.cleanPlan(p.projectId);
    }),
    'clean.run': method(z.object({ projectId: z.string().optional(), planId: z.string().min(1).optional() }), (p) => {
      if (!hooks.cleanRun) throw new Error('Cleanup runs on the hub machine.');
      return hooks.cleanRun(p.projectId, p.planId);
    }),

    // Owner-only onboarding & agent-connection helpers (denied to paired workers by default).
    'onboarding.status': method(z.object({}), async (): Promise<OnboardingSnapshot> => {
      const cfg = loadConfig();
      const now = Date.now();
      const machines = coord.listMachines();
      const online = machines.filter((m) => isOnline(m, now));
      const localRunners = detectAgents(cfg);
      const availableRunners = [...new Set([...localRunners, ...online.flatMap((m) => m.info.agents)])];
      const inspected = inspectAgents({ availableRunners });
      const local = await localModelStatus(cfg).catch(() => null);
      const localModelName = local?.settings?.models?.standard || local?.settings?.models?.strong || local?.settings?.models?.cheap || local?.models?.[0] || null;
      return {
        version: VERSION,
        skillInstalled: inspected.skillInstalled,
        projectsCount: coord.listProjects().length,
        machinesOnline: online.length,
        availableRunners,
        localModelReady: Boolean(local?.enabled && local?.reachable),
        localModelName,
        agents: inspected.agents,
        snippets: inspected.snippets,
      };
    }),
    'onboarding.connect': method(z.object({
      agent: z.enum(['claude', 'codex', 'cursor', 'opencode', 'gemini', 'all']),
      hooks: z.boolean().default(true),
      skill: z.boolean().default(true),
    }), async (p) => {
      const results = await connectAgents(p.agent === 'all' ? 'all' : [p.agent], { hooks: p.hooks, skill: p.skill });
      const cfg = loadConfig();
      const now = Date.now();
      const machines = coord.listMachines();
      const online = machines.filter((m) => isOnline(m, now));
      const localRunners = detectAgents(cfg);
      const availableRunners = [...new Set([...localRunners, ...online.flatMap((m) => m.info.agents)])];
      const inspected = inspectAgents({ availableRunners });
      const local = await localModelStatus(cfg).catch(() => null);
      const localModelName = local?.settings?.models?.standard || local?.settings?.models?.strong || local?.settings?.models?.cheap || local?.models?.[0] || null;
      const snapshot: OnboardingSnapshot = {
        version: VERSION,
        skillInstalled: inspected.skillInstalled,
        projectsCount: coord.listProjects().length,
        machinesOnline: online.length,
        availableRunners,
        localModelReady: Boolean(local?.enabled && local?.reachable),
        localModelName,
        agents: inspected.agents,
        snippets: inspected.snippets,
      };
      return { results, snapshot };
    }),
    'onboarding.initProject': method(z.object({
      path: z.string().min(1).max(4096),
      writeConfig: z.boolean().default(false),
    }), async (p) => {
      const expanded = p.path.startsWith('~/') ? join(homedir(), p.path.slice(2)) : p.path;
      const root = await mainRepoRoot(expanded);
      if (!root) throw new Error('That folder is not a git repository with a first commit.');
      const project = await coord.registerProject(root);
      let wroteConfig = false;
      const cfgPath = join(root, PROJECT_CONFIG_FILE);
      if (p.writeConfig && !existsSync(cfgPath)) {
        const verify = detectVerify(root);
        writeProjectConfig(root, { preset: 'balanced', verify });
        wroteConfig = true;
      }
      return { project, wroteConfig };
    }),
    'cloud.status': method(z.object({}), (): CloudStatus => {
      if (!hooks.cloud) {
        return { enabled: false, connected: false, url: null, hubId: null, hasAccessCode: false, lastConnectedAt: null, lastError: null };
      }
      return hooks.cloud.status();
    }),
    'cloud.reload': method(z.object({}), (): CloudStatus => {
      if (!hooks.cloud) throw new Error('Cloud relay runs on the hub machine.');
      return hooks.cloud.reload();
    }),
    'cloud.setAccessCode': method(z.object({ code: z.string().max(256) }), (p) => {
      if (!hooks.cloud) throw new Error('Cloud relay runs on the hub machine.');
      return hooks.cloud.setAccessCode(p.code);
    }),
    'cloud.clearAccessCode': method(z.object({}), () => {
      if (!hooks.cloud) throw new Error('Cloud relay runs on the hub machine.');
      hooks.cloud.clearAccessCode();
      return { cleared: true };
    }),
    'cloud.invite': method(z.object({ ttlMinutes: z.number().int().min(1).max(60).optional() }), (p) => {
      if (!hooks.cloud) throw new Error('Cloud relay runs on the hub machine.');
      return hooks.cloud.invite(p.ttlMinutes ? p.ttlMinutes * 60_000 : undefined);
    }),
    ...portfolioMethods(hooks.portfolio ?? new Portfolio(coord)),
  };
}

export type Methods = ReturnType<typeof buildMethods>;
export type MethodName = keyof Methods;
export type Client = {
  [K in MethodName]: (params: z.input<Methods[K]['schema']>) => Promise<Awaited<ReturnType<Methods[K]['fn']>>>;
};

export async function dispatch(methods: Methods, name: string, params: unknown, gone?: AbortSignal): Promise<unknown> {
  // Own properties only: names such as "constructor" exist on every object.
  const m = Object.hasOwn(methods, name) ? (methods as Record<string, { schema: z.ZodType; fn: (p: unknown, gone?: AbortSignal) => unknown }>)[name] : undefined;
  if (!m) throw new Error(`Unknown method ${name}`);
  const parsed = m.schema.safeParse(params ?? {});
  if (!parsed.success) throw new Error(`Invalid input for ${name}: ${z.prettifyError(parsed.error)}`);
  return await m.fn(parsed.data, gone);
}

export function localClient(methods: Methods): Client {
  return new Proxy({} as Client, {
    get: (_t, name: string) => (name === 'then' ? undefined : (params: unknown) => dispatch(methods, name, params)),
  });
}

export { remoteClient } from './rpc.ts';
