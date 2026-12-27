import type { FinishedWork } from '../../../src/deliver-types';
import type { DomainUptime, OverviewRow, PortfolioChat, PortfolioOverview, Renewal } from '../../../src/portfolio-types';
import type { NeedItem } from './derive';
import { clip, plural, shortTitle } from './format';
import { homeHealth, orderRows, sharedRenewals } from './portfolio';
import type { Board } from './types';

/**
 * Home's one list: everything that waits on the owner, whatever it comes from, each with one thing that solves it.
 * docs/DASHBOARD.md has the reasons for the order and for what is left out.
 */
export type TurnItem =
  | { kind: 'task'; need: NeedItem } & Common
  | { kind: 'deliver'; work: FinishedWork } & Common
  /** A coding agent can fix it, so one press starts that work. */
  | { kind: 'fix'; yardProjectId: string; portfolioId: string; request: string } & Common
  | { kind: 'open'; url: string | null; portfolioId: string | null; view: 'subscriptions' | null; chat?: PortfolioChat } & Common;

interface Common {
  id: string;
  project: string | null;
  title: string;
  /** What is going on, in a sentence. */
  text: string | null;
  /** Since when it waits. */
  since: number | null;
  urgent: boolean;
  score: number;
}

export interface TurnInput {
  board: Board;
  needs: readonly NeedItem[];
  overview: PortfolioOverview | null;
  chats: readonly PortfolioChat[];
  uptime: readonly { projectId: string; projectName: string; check: DomainUptime }[];
  finished: readonly FinishedWork[];
  now: number;
}

/** What an hour of waiting costs. Finished work that waits for approval stops nobody, so it counts half. */
const CUSTOMERS = 5, DEADLINE = 3, BLOCKED = 1, DONE = 0.5;
/** What it takes the owner: a press, or a moment of thought. */
const TAP = 1, THINK = 2;
const CHAT_ERROR_MS = 24 * 3600_000, FIXED_MS = 24 * 3600_000, SSL_SOON_DAYS = 14, SSL_URGENT_DAYS = 2;

/** Requests start with these words, so a fix that is already being made is recognized and not offered twice. */
export const fixTitle = (what: string, project: string) => `Fix ${what} of ${project}`;

/** What waiting costs, divided by the minutes it takes: short things that hold up others go first. */
export function turnItems(input: TurnInput): TurnItem[] {
  const { board, now } = input;
  const nameOf = (id: string | undefined) => board.projects.find((p) => p.id === id)?.name ?? null;
  const taskOf = new Map(board.attention.map((a) => [a.id, a]));
  const items: TurnItem[] = input.needs.map((need) => {
    const row = taskOf.get(need.id);
    const blocks = row?.blocks ?? 0, asks = need.kind === 'question';
    return {
      kind: 'task', id: need.id, need, project: nameOf(row?.projectId ?? board.active.find((t) => t.id === need.id)?.projectId),
      title: asks && need.question ? need.question : shortTitle(need.title), text: asks ? shortTitle(need.title) : taskText(need, row?.summary ?? null),
      since: row?.since ?? null, urgent: false, score: ((need.kind === 'approval' ? DONE : BLOCKED) + BLOCKED * blocks) / (asks ? THINK : TAP),
    };
  });
  for (const work of input.finished) {
    if (work.sending) continue;
    items.push({
      kind: 'deliver', id: `deliver:${work.projectId}`, work, project: work.name, since: null, urgent: false, score: DONE * 0.9,
      title: `${plural(work.count, 'finished change', 'finished changes')} can go ${work.way === 'pull_request' ? 'to GitHub' : `into ${work.name}`}`,
      text: work.problem ?? clip(work.tasks.map((t) => shortTitle(t.title, 60)).join(', '), 200),
    });
  }
  const busy = new Set([...board.active, ...board.attention].map((t) => shortTitle(t.title)));
  // A finished fix takes effect only with the next release. Until then another one would be paid for twice.
  const fixed = new Set([...input.finished.flatMap((w) => w.tasks), ...board.recentDone.filter((t) => now - (t.finishedAt ?? 0) < FIXED_MS)].map((t) => shortTitle(t.title)));
  for (const item of projectItems(input)) {
    const request = item.kind === 'fix' ? item.request.split('\n')[0]! : '';
    if (busy.has(request)) continue;
    if (item.kind !== 'fix' || !fixed.has(request)) { items.push(item); continue; }
    const { yardProjectId: _yard, request: _request, ...rest } = item;
    items.push({ ...rest, kind: 'open', url: null, view: null, text: 'An agent finished a fix. Add it to the project and release it to see if the problem is gone.', score: DONE / THINK });
  }
  for (const chat of input.chats) {
    if (chat.state !== 'needs_you' && !(chat.state === 'error' && chat.updatedAt !== null && now - chat.updatedAt < CHAT_ERROR_MS)) continue;
    const project = input.overview?.rows.find((r) => r.project.id === chat.projectId)?.project.name ?? null;
    items.push({ kind: 'open', id: `chat:${chat.app}:${chat.id}`, url: chat.openUrl, portfolioId: chat.projectId, view: null, chat, project, title: chat.title,
      text: chat.state === 'error' ? 'This chat stopped with an error.' : 'An agent is waiting for your answer in this chat.', since: chat.updatedAt, urgent: false, score: BLOCKED / THINK });
  }
  for (const r of sharedRenewals(input.overview).overdue) items.push(bill(r, null));
  return items.sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.score - a.score || (a.since ?? now) - (b.since ?? now));
}

function taskText(need: NeedItem, summary: string | null): string | null {
  if (need.kind === 'approval') return need.waiting ?? summary;
  return plainReason(need.why);
}

/** The hub's reason without the error it quotes; the details keep every word. */
export function plainReason(why: string): string | null {
  const plain = why.replace(/ with the same error: "[\s\S]*?"(?=\.|$)/, ' with the same error').replace(/(\ban error)(?: message)?: [\s\S]*$/, '$1.');
  return clip(plain, 180) || null;
}

function bill(r: Renewal, project: string | null): TurnItem {
  return { kind: 'open', id: `bill:${r.id}`, url: null, portfolioId: null, view: 'subscriptions', project, title: `${r.name} is overdue`,
    text: `It was due ${r.dueInDays === -1 ? 'yesterday' : `${-r.dueInDays} days ago`}.`, since: null, urgent: false, score: DEADLINE / THINK };
}

/** At most one line per project: the worst thing. Work that waits for the owner has its own line, so it is not said again. */
function projectItems({ overview, uptime }: TurnInput): TurnItem[] {
  const items: TurnItem[] = [], down = new Set<string>();
  for (const { projectId, projectName, check } of uptime) {
    const row = overview?.rows.find((r) => r.project.id === projectId);
    if (!check.ok) {
      down.add(projectId);
      items.push(solve(row, projectId, projectName, { what: 'the website', title: `${check.host} is down`, text: 'People cannot open it right now.', detail: `${check.host} does not answer: ${check.error ?? `HTTP ${check.status}`}.`, urgent: true, cost: CUSTOMERS, since: null, url: check.url }));
    } else if (check.sslDaysLeft !== null && check.sslDaysLeft <= SSL_SOON_DAYS) {
      items.push(solve(row, projectId, projectName, { what: 'the security certificate', title: check.sslDaysLeft <= 0 ? `The security certificate of ${check.host} has expired` : `${check.host} will stop opening in ${plural(check.sslDaysLeft, 'day', 'days')}`,
        text: check.sslDaysLeft <= 0 ? 'Browsers warn people away from the site.' : 'Its security certificate runs out, and browsers will block the site.', detail: `The certificate of ${check.host} expires on ${check.sslExpiresOn}.`, urgent: check.sslDaysLeft <= SSL_URGENT_DAYS, cost: DEADLINE, since: null, url: check.url }));
    }
  }
  for (const row of overview?.rows ?? []) {
    if (down.has(row.project.id)) continue;
    const release = row.deployment.state === 'ready' ? row.deployment.latestProduction : null;
    const name = row.project.name;
    if (release?.state === 'failed') {
      items.push(solve(row, row.project.id, name, { what: 'the failed release', title: 'The latest release failed', text: 'The version before it may still be live.', detail: `The latest ${release.environment || 'production'} deployment failed.`, urgent: false, cost: 2, since: release.createdAt, url: release.url }));
    } else if (row.build.state === 'ready' && row.build.tone === 'bad') {
      items.push(solve(row, row.project.id, name, { what: 'the failing checks', title: 'The checks fail', text: 'Fix this before you release a new version.', detail: `The ${nameOnly(row.build.runTitle) || 'CI'} workflow fails on ${nameOnly(row.build.branch)}.`, urgent: false, cost: 1.5, since: null, url: row.build.url ?? null }));
    } else if (homeHealth(row, null).health === 'needs_you' && !isOwnWork(row)) {
      if (row.nextRenewal && row.nextRenewal.dueInDays < 0) items.push(bill(row.nextRenewal, name));
      else if (!row.chats?.needsYou) items.push({ kind: 'open', id: `project:${row.project.id}`, url: null, portfolioId: row.project.id, view: null, project: name, title: `${name} needs a look`, text: row.why, since: null, urgent: false, score: BLOCKED / THINK });
    }
  }
  return items;
}

/** Older hubs do not say apart that only the project's own tasks need the owner; those have their own lines here. */
const isOwnWork = (row: OverviewRow) => !row.withoutFeatures && /features? (?:is|are) waiting for you/.test(row.why);

/** Names from GitHub go into an agent's request: only what a name needs, so that none can carry instructions. */
const nameOnly = (text: string | null | undefined) => (text ?? '').replace(/[^\p{L}\p{N} ._/-]+/gu, ' ').trim().slice(0, 60);

function solve(row: OverviewRow | undefined, portfolioId: string, project: string, p: { what: string; title: string; text: string; detail: string; urgent: boolean; cost: number; since: number | null; url: string | null }): TurnItem {
  const common = { id: `project:${portfolioId}:${p.what}`, project, title: p.title, text: p.text, since: p.since, urgent: p.urgent, score: p.cost / TAP };
  const yard = row?.project.yardProjectId;
  if (!yard) return { kind: 'open', url: p.url, portfolioId, view: null, ...common };
  const request = `${fixTitle(p.what, project)}\n\n${p.detail} Find the cause, fix it in the code and check that it works.${p.url ? ` Details: ${p.url}` : ''} If the cause is outside this code, such as an account, a bill or a setting, change nothing and say what the owner has to do.`;
  return { kind: 'fix', yardProjectId: yard, portfolioId, request, ...common };
}

/** Projects with what they need and how much is being worked on, the ones that need the owner first. The same order everywhere. */
export function projectRows(overview: PortfolioOverview, board: Board, items: readonly TurnItem[], working: readonly { projectId?: string }[], chats: readonly PortfolioChat[]) {
  return orderRows(overview.rows).map((row) => ({
    row,
    needs: items.filter((item) => isOfProject(item, row, board)).length,
    working: working.filter((t) => !!row.project.yardProjectId && t.projectId === row.project.yardProjectId).length + chats.filter((c) => c.projectId === row.project.id).length,
  })).sort((a, b) => Number(b.needs > 0) - Number(a.needs > 0) || Number(b.working > 0) - Number(a.working > 0));
}

/** Whether a row belongs to this project. By id: a project can have another name in Projects than in its folder. */
export function isOfProject(item: TurnItem, row: OverviewRow, board: Board): boolean {
  const { id, name, yardProjectId } = row.project;
  switch (item.kind) {
    case 'fix': return item.portfolioId === id;
    case 'deliver': return item.work.projectId === yardProjectId;
    case 'task': return !!yardProjectId && [...board.attention, ...board.active].some((t) => t.id === item.need.id && t.projectId === yardProjectId);
    case 'open': return item.portfolioId ? item.portfolioId === id : item.project === name;
  }
}

/** Why it is worth doing now, in words instead of a score. */
export function holdsUp(blocks: number | undefined): string | null {
  return blocks ? `Holding up ${plural(blocks, 'more task', 'more tasks')}` : null;
}
