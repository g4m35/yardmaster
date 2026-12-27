import type { FeaturePiece, FeatureRow } from '../../../src/features-types';
import { plural } from './format';
import type { ActiveTask, AttentionKind, Board, PausedProject, TaskStatus, Warning, WarningKind } from './types';

/** One thing waiting on the owner. The same list feeds the sentence, the section, the tab and the page title. */
export interface NeedItem {
  id: string;
  title: string;
  status: TaskStatus;
  native?: boolean;
  headSha?: string | null;
  kind: AttentionKind;
  why: string;
  waiting?: string | null;
  question: string | null;
}

const ASKED = /^The (?:coding )?agent stopped to ask a question: "([\s\S]*)"\. Answer it by adding details/;
const SCOPE_OUTSIDE = /Changed files outside its (?:declared scope|allowed list)/;

/** Older hubs send no kind; the status and the hub's own sentences still tell them apart. */
function kindOf(item: Board['attention'][number]): AttentionKind {
  if (item.kind) return item.kind;
  if (item.status === 'ready') return 'approval';
  if (ASKED.test(item.why)) return 'question';
  if (SCOPE_OUTSIDE.test(item.why)) return 'scope';
  return item.status === 'failed' || item.status === 'needs_human' ? 'failure' : 'other';
}

export function needsYou(board: Board): NeedItem[] {
  const items: NeedItem[] = board.attention.map((a) => ({
    id: a.id, title: a.title, status: a.status, kind: kindOf(a), why: a.why, waiting: a.waiting,
    native: a.native, headSha: a.headSha, question: a.question ?? ASKED.exec(a.why)?.[1] ?? null,
  }));
  // A running agent that asks something is waiting on the owner before the watchdog stops it.
  const listed = new Set(items.map((i) => i.id));
  for (const t of board.active) {
    if (t.asking && !listed.has(t.id)) items.push({ id: t.id, title: t.title, status: t.status, native: t.native, kind: 'question', why: '', question: t.asking });
  }
  // Questions first (an agent is blocked), then approvals (finished work waits), then everything stopped.
  const order: AttentionKind[] = ['question', 'approval', 'place', 'scope', 'failure', 'stuck', 'other'];
  return items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

export const WORKING: TaskStatus[] = ['running', 'verifying', 'ready', 'merging'];

const GUIDANCE_STATES: TaskStatus[] = ['queued', 'running', 'verifying', 'needs_human'];

/** The board sends a flag and task detail sends the record. The hub rejects redirects for either native case. */
export function takesGuidance(task: { status: TaskStatus; native?: boolean; native_handoff?: string | null }): boolean {
  return !task.native && !task.native_handoff && GUIDANCE_STATES.includes(task.status);
}

/** A native question can only offer a retry after the task stops. */
export function hasNeedAction(item: NeedItem): boolean {
  return !(item.kind === 'question' && item.native && item.status !== 'needs_human' && takesGuidance({ status: item.status }));
}

export const NATIVE_GUIDANCE = 'Your coding agent session holds this task. Make the change there, take the task again by its id, and submit it again.';

export interface WorkLists {
  needs: NeedItem[];
  working: ActiveTask[];
  queued: ActiveTask[];
}

export function workLists(board: Board): WorkLists {
  const needs = needsYou(board);
  const asked = new Set(needs.map((n) => n.id));
  // Closest to merging first.
  const order: TaskStatus[] = ['merging', 'ready', 'verifying', 'running'];
  const working = board.active.filter((t) => WORKING.includes(t.status) && !asked.has(t.id))
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const queued = board.active.filter((t) => t.status === 'queued' && !asked.has(t.id));
  return { needs, working, queued };
}

/** What is paused in the view: every project, or the projects paused one by one (with who and since when). */
export interface PauseView { all: boolean; by: string | null; since: number | null; projects: PausedProject[] }

export function pauseView(board: Board, projectId: string | null): PauseView | null {
  if (board.paused.paused && board.paused.scope === 'all') return { all: true, by: board.paused.by ?? null, since: board.paused.since ?? null, projects: [] };
  const listed = (board.pausedProjects ?? []).filter((p) => !projectId || p.id === projectId);
  if (listed.length) return { all: false, by: listed[0]!.by, since: listed[0]!.since, projects: listed };
  // An older hub reports a scoped pause only in the scoped view, without the time.
  if (board.paused.paused) {
    const name = board.projects.find((p) => p.id === projectId)?.name ?? 'This project';
    return { all: false, by: board.paused.by ?? null, since: board.paused.since ?? null, projects: projectId ? [{ id: projectId, name, by: board.paused.by ?? 'you', since: board.paused.since ?? 0 }] : [] };
  }
  return null;
}

/** The one sentence at the top of the page. */
export function statusSentence(board: Board, lists: WorkLists, paused: PauseView | null): string {
  if (!board.projects.length) return 'No project yet';
  const parts: string[] = [];
  const needs = lists.needs.length;
  const moving = lists.working.length;
  const waiting = board.queuedTotal ?? lists.queued.length;
  if (needs) parts.push(`${plural(needs, 'task needs', 'tasks need')} you.`);
  if (moving) parts.push(`${plural(moving, 'task', 'tasks')} working.`);
  if (waiting) parts.push(`${plural(waiting, 'task', 'tasks')} waiting${paused ? ' while paused' : ''}.`);
  if (!parts.length) return paused ? 'Paused. Nothing is running' : 'All quiet. Nothing is running';
  if (!needs) parts.push('Nothing needs you.');
  return parts.join(' ').replace(/\.$/, '');
}

/** Features in the hub's order under the four headings of the Features view. A flag that needs the owner wins over the stage. */
export interface FeatureGroups { needs: FeatureRow[]; progress: FeatureRow[]; planned: FeatureRow[]; finished: FeatureRow[] }

export const needsOwner = (f: Pick<FeatureRow, 'flags'>) => f.flags.includes('needs_you') || f.flags.includes('stuck');

/**
 * `retried` holds pieces the owner just sent back with Try again: a feature whose every waiting piece is among them is
 * being built again, so it leaves Needs you before the next list read says so.
 */
export function featureGroups(features: readonly FeatureRow[], retried: readonly string[] = []): FeatureGroups {
  const groups: FeatureGroups = { needs: [], progress: [], planned: [], finished: [] };
  const sentBack = new Set(retried);
  const handled = (f: FeatureRow) => {
    const waiting = f.pieces.filter((p) => p.wait !== null);
    return waiting.length > 0 && waiting.every((p) => sentBack.has(p.taskId));
  };
  for (const row of features) {
    const sent = sentBack.size > 0 && handled(row);
    if (needsOwner(row) && !sent) { groups.needs.push(row); continue; }
    // Sent back is no longer stuck, so the flag goes with it until the next read of the list says so too.
    const f = sent && row.flags.includes('stuck') ? { ...row, flags: row.flags.filter((flag) => flag !== 'stuck') } : row;
    if (f.stage === 'finished') groups.finished.push(f);
    else if (f.stage === 'planned') groups.planned.push(f);
    else groups.progress.push(f);
  }
  return groups;
}

/** The piece that has waited on the owner longest, which is where a review starts. */
export function waitingPiece(f: FeatureRow): FeaturePiece | null {
  const waiting = f.pieces.filter((p) => p.wait !== null);
  return waiting.sort((a, b) => (a.waitingSince ?? Infinity) - (b.waitingSince ?? Infinity))[0] ?? null;
}

/** The Features view's one primary action: review the first feature that needs the owner, when one does. */
export function reviewOf(groups: FeatureGroups): { feature: FeatureRow; piece: FeaturePiece } | null {
  for (const feature of groups.needs) {
    const piece = waitingPiece(feature);
    if (piece) return { feature, piece };
  }
  return null;
}

/**
 * The pieces of a feature that wait on the owner, as the board's own need rows, longest waiting first. A piece the
 * board does not list (another project in view, or a read still on its way) has no controls here; its row still opens.
 */
export function featureNeeds(f: FeatureRow, needs: readonly NeedItem[]): NeedItem[] {
  const byId = new Map(needs.map((n) => [n.id, n]));
  return f.pieces.filter((p) => p.wait !== null)
    .sort((a, b) => (a.waitingSince ?? Infinity) - (b.waitingSince ?? Infinity))
    .flatMap((p) => byId.get(p.taskId) ?? []);
}

/** The Features view's one primary action: the first control in Needs you, in the order the page shows them. */
export function firstFeatureNeed(groups: FeatureGroups, needs: readonly NeedItem[]): string | undefined {
  for (const f of groups.needs) {
    const item = featureNeeds(f, needs).find(hasNeedAction);
    if (item) return item.id;
  }
  return undefined;
}

/** The reason a stuck feature's stopped piece gave, in the hub's words, or null. */
export function stopReason(f: FeatureRow): string | null {
  if (!f.flags.includes('stuck')) return null;
  const stopped = f.pieces.filter((p) => (p.wait === 'failure' || p.wait === 'stuck' || p.wait === 'other') && p.why)
    .sort((a, b) => (a.waitingSince ?? Infinity) - (b.waitingSince ?? Infinity));
  return stopped[0]?.why ?? null;
}

/**
 * The opening of the Features heading: features that need the owner, then projects that do, then shared renewals that
 * are overdue. Together they are the one needs-you number the page uses for the Needs you heading and the tab title.
 * "3 features need you. 1 project needs you. 1 renewal is overdue".
 */
export function needsParts(features: number, projects: number, renewals = 0): string[] {
  const parts: string[] = [];
  if (features) parts.push(`${plural(features, 'feature needs', 'features need')} you.`);
  if (projects) parts.push(`${plural(projects, 'project needs', 'projects need')} you.`);
  if (renewals) parts.push(`${plural(renewals, 'renewal is', 'renewals are')} overdue.`);
  return parts;
}

/**
 * The one sentence at the top of the Features view, in the same shape as statusSentence:
 * "1 feature needs you. 1 project needs you. 3 features in progress". `projects` counts projects that need the owner.
 */
export function featureSentence(groups: FeatureGroups, paused: PauseView | null, projects = 0, renewals = 0): string {
  const needs = groups.needs.length;
  const parts = needsParts(needs, projects, renewals);
  // A count names what it counts when the clause before it named something else, or nothing.
  let named = needs > 0 && !projects && !renewals;
  const count = (n: number) => { const words = named ? String(n) : plural(n, 'feature', 'features'); named = true; return words; };
  if (groups.progress.length) parts.push(`${count(groups.progress.length)} in progress.`);
  if (groups.planned.length) parts.push(`${count(groups.planned.length)} planned${paused ? ' while paused' : ''}.`);
  if (groups.finished.length) parts.push(`${count(groups.finished.length)} finished recently.`);
  if (!parts.length) return paused ? 'Paused. Nothing in progress' : 'No features yet';
  if (!needs && !projects && !renewals) parts.push('Nothing needs you.');
  return parts.join(' ').replace(/\.$/, '');
}

export interface WarningGroup { kind: WarningKind | 'other'; title: string; items: Warning[] }

const SLOW = /^"[^"]*" has run/;

const QUEUE_STALL = /is (?:ready but hasn't started|waiting to start)/;

/** Warnings of one kind fold into one line with a count; queue stalls are told by the Waiting section instead. */
export function warningGroups(warnings: Warning[]): WarningGroup[] {
  const groups = new Map<WarningGroup['kind'], Warning[]>();
  for (const w of warnings) {
    const kind = w.kind ?? (SLOW.test(w.message) ? 'slow_progress' : QUEUE_STALL.test(w.message) ? 'queue_stall' : 'other');
    if (kind === 'queue_stall') continue;
    groups.set(kind, [...(groups.get(kind) ?? []), w]);
  }
  return [...groups].map(([kind, items]) => ({ kind, items, title: groupTitle(kind, items) }));
}

function groupTitle(kind: WarningGroup['kind'], items: Warning[]): string {
  const n = items.length;
  switch (kind) {
    case 'slow_progress': return n === 1 ? '1 task is running without changing any files' : `${n} tasks are running without changing any files`;
    case 'integration_hold': return n === 1 ? 'Merging is held for 1 project' : `Merging is held for ${n} projects`;
    case 'budget': return 'Today\'s budget may run out';
    default: return n === 1 ? '1 other warning' : `${n} other warnings`;
  }
}

/** Why waiting work has not started, said once for the whole list. */
export function queueReason(warnings: Warning[], queued: ActiveTask[]): string | null {
  const stalls = warnings.filter((w) => w.kind === 'queue_stall' || QUEUE_STALL.test(w.message));
  const shared = stalls.map((w) => w.detail ?? w.message.replace(/^.*?is (?:ready but hasn't started|waiting to start): /, '')).filter(Boolean);
  const common = shared.find((reason, _, all) => all.filter((r) => r === reason).length * 2 >= all.length);
  if (common) return common.charAt(0).toUpperCase() + common.slice(1);
  return queued[0]?.waiting ?? null;
}
