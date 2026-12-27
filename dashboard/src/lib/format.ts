import type { TaskStatus } from './types';

export const LABEL: Record<TaskStatus, string> = {
  queued: 'Waiting', running: 'Working', verifying: 'Checking', ready: 'Ready to merge', merging: 'Merging',
  done: 'Done', needs_human: 'Needs you', failed: 'Failed', canceled: 'Canceled',
};

// What the latest run is doing inside a stage, in plain words. Unknown phases show nothing.
const PHASE: Record<string, string> = {
  prepare: 'Setting up', setup: 'Installing dependencies', route: 'Choosing a model', agent: 'Coding',
  collect: 'Saving its work', verify: 'Running checks', review_wait: 'In review', review: 'In review',
};

export const usd = (n: number | null | undefined) => !n ? '$0' : n < 0.01 ? '<$0.01' : '$' + n.toFixed(2);
export const clip = (s: string | null | undefined, n: number) => !s ? '' : s.length > n ? s.slice(0, n - 1) + '…' : s;
export const costOf = (cost: number | null | undefined, budget: number | null | undefined) => cost ? usd(cost) + (budget ? ' of $' + budget : '') : '';

/**
 * Requests are written as paragraphs; a row needs the gist. Mirrors taskTitle() in src/text.ts for titles stored by
 * older hubs and CLIs, which kept up to 200 characters of the request.
 */
export function shortTitle(s: string | null | undefined, max = 96): string {
  const line = String(s || '').replace(/\s+/g, ' ').trim();
  for (const stop of line.matchAll(/[.!?](?=\s+[A-Z0-9"'`(\[])/g)) {
    if (line.slice(0, stop.index).includes(' ')) return clip(line.slice(0, stop.index), max);
  }
  return clip(line, max);
}

export const shortQuoted = (message: string) => String(message || '').replace(/"([^"]{97,})"/g, (_, title: string) => '"' + shortTitle(title) + '"');
// The feed names a task in passing; a few words identify it, and the full name is one click away.
export const feedText = (message: string) => String(message || '')
  .replace(/"([^"]{49,})"/g, (_, title: string) => '"' + clip(shortTitle(title), 48) + '"')
  .replace(/ \(m-[a-z0-9-]+\)$/, '');

/** Time since a moment, for work in progress: "under 1m", "12m", "1h 35m". */
export function elapsed(from: number | null | undefined, now: number): string {
  if (!from || from > now) return '';
  const m = Math.floor((now - from) / 60000);
  return m < 1 ? 'under 1m' : m < 60 ? m + 'm' : Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm';
}

/** How long ago something happened: "40s ago", "3m ago", "2h ago". */
export function ago(at: number | null | undefined, now: number): string {
  if (at === null || at === undefined || at > now + 1000) return 'age unknown';
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  return seconds < 60 ? seconds + 's ago' : seconds < 3600 ? Math.floor(seconds / 60) + 'm ago' : seconds < 86400 ? Math.floor(seconds / 3600) + 'h ago' : Math.floor(seconds / 86400) + 'd ago';
}

/**
 * For rows that redraw on a slow clock: under a minute reads "just now", so a row never shows a count of seconds that
 * stopped moving ("0s ago" for half a minute). Places that tick every second keep ago() and its seconds.
 */
export function roughAgo(at: number | null | undefined, now: number): string {
  const text = ago(at, now);
  return text.endsWith('s ago') ? 'just now' : text;
}

export const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** A time on a clock, with the day when it is not today: "11:02 PM", "Dec 2, 11:02 PM". */
export function when(ts: number, now: number): string {
  const day = new Date(ts).toDateString() === new Date(now).toDateString();
  return day ? clock(ts) : new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export const plural = (count: number, one: string, many: string) => count + ' ' + (count === 1 ? one : many);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A length of time in the words a person would say: "under a minute", "40 minutes", "5 hours", "2 days". */
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < MINUTE) return 'under a minute';
  if (ms < HOUR) return plural(Math.floor(ms / MINUTE), 'minute', 'minutes');
  if (ms < 2 * DAY) return plural(Math.max(1, Math.round(ms / HOUR)), 'hour', 'hours');
  return plural(Math.round(ms / DAY), 'day', 'days');
}

/** How long ago, in words: "just now", "5 minutes ago", "2 hours ago". */
export function agoWords(at: number, now: number): string {
  return now - at < MINUTE ? 'just now' : duration(now - at) + ' ago';
}

/** A day as a person names it: "today", "yesterday", a weekday within the week, otherwise the date. */
export function dayName(ts: number, now: number): string {
  const start = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const days = Math.round((start(now) - start(ts)) / DAY);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return new Date(ts).toLocaleDateString([], { weekday: 'long' });
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** A moment with its day when it is not today: "4:10 PM", "yesterday 4:10 PM", "Tuesday 4:10 PM". */
export function dayAndClock(ts: number, now: number): string {
  const day = dayName(ts, now);
  return day === 'today' ? clock(ts) : day + ' ' + clock(ts);
}

export function phaseOf(t: { status: TaskStatus; phase?: string | null; needsApproval?: boolean; attention?: string | null; waiting?: string | null }): string {
  // Finished work waits for one thing only: remote access, which its computer needs to send it.
  if (t.status === 'ready' && t.waiting) return 'Waiting for remote access';
  if (t.status === 'ready') return t.needsApproval || t.attention ? 'Ready to approve' : 'Merging soon';
  // A phase describes live work; a stopped or finished task keeps its last one only as history.
  if (t.status !== 'running' && t.status !== 'verifying') return '';
  return PHASE[String(t.phase || '').split(':')[0] ?? ''] || '';
}

/** Agent activity arrives as "<kind> <text>" with absolute worktree paths and environment prefixes. */
export function tidyPaths(text: string | null | undefined, worktree?: string | null): string {
  // Only the step into the task's own working copy is noise; "cd packages/web && npm test" says where it ran.
  // A quoted path may hold spaces; an unquoted one cannot. Either must end at the task's own folder.
  const step = (quoted: (quote: string) => string, bare: string) => new RegExp('cd (?:"' + quoted('"') + '/?"|\'' + quoted('\'') + '/?\'|' + bare + '/?)[ \\t]*(?:;|&&)[ \\t]*', 'g');
  const entered = String(text || '').replace(step((quote) => '/[^' + quote + '\\n]*/t-[0-9a-f]{8,}', '/[^\\s"\']*/t-[0-9a-f]{8,}'), '');
  const exact = worktree ? worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
  const plain = (worktree ? entered.replace(step(() => exact, exact), '') : entered)
    .replace(/(?:export )?PATH="[^"\n]*(?:"|…)[ \t]*;?[ \t]*/g, '');
  const local = worktree ? plain.split(worktree + '/').join('').split(worktree).join('its working copy') : plain;
  return local.replace(/\/[^\s"']*\/t-[0-9a-f]{8,}(\/?)/g, (_, slash: string) => slash ? '' : 'its working copy');
}

export function tidyActivity(line: string | null | undefined): string {
  const text = tidyPaths(line).trim();
  const [kind, ...rest] = text.split(' ');
  const body = rest.join(' ');
  if (kind === 'says') return body;
  if (kind === 'tool') return /^Bash\s*…?$/.test(body) ? 'Running a command' : body.replace(/^Bash /, 'Running: ');
  if (kind === 'edit') return 'Editing ' + body.replace(/^(?:Write|Edit|MultiEdit) /, '');
  if (kind === 'start') return 'Started ' + body.replace(/ in\s*$/, '');
  return text;
}

export const unknown = (value: unknown) => value === null || value === undefined || value === '' ? 'Unknown' : String(value);
