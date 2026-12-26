import { createHash, randomBytes } from 'node:crypto';

export function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

export function shortId(prefix: string): string {
  return `${prefix}-${randomBytes(8).toString('hex')}`;
}

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'to', 'of', 'in', 'on', 'for', 'with', 'is', 'it', 'this', 'that', 'be',
  'please', 'make', 'sure', 'so', 'we', 'i', 'can', 'should', 'into', 'from', 'by', 'as', 'at',
]);

export function wordSet(s: string): Set<string> {
  const words = s
    .toLowerCase()
    .replace(/[^a-z0-9_./]+/g, ' ')
    .split(' ')
    .map((w) => w.replace(/^[./]+|[./]+$/g, '').replace(/(?<=\w{3})(ing|es|s)$/, ''))
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  return new Set(words);
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

export function taskFingerprint(title: string, prompt: string, options: Record<string, unknown> = {}): string {
  // Similar words are not task identity: order, case, scope and acceptance options can change the work.
  return `request-v2:${sha1(canonicalJson({ title: title.trim(), prompt: prompt.trim(), options }))}`;
}

/** Normalizes noisy failure output (timestamps, durations, hex ids, line numbers) so repeated failures hash identically. */
export function errorFingerprint(output: string): string {
  const normalized = output
    .split('\n')
    .slice(-40)
    .join('\n')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g, '<ts>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .replace(/\d+(\.\d+)?\s?(ms|s|sec|seconds|m)\b/g, '<dur>')
    .replace(/:\d+:\d+/g, ':<l>:<c>')
    .replace(/\/[^\s'"]*\/(?=[^/\s]+)/g, '<path>/')
    .replace(/\s+/g, ' ')
    .trim();
  return sha1(normalized).slice(0, 16);
}

/**
 * Check output without the lines a package manager or test runner prints around the real failure, so the short summary
 * a person sees starts with what went wrong. Output that is nothing but such lines is kept whole.
 */
export function withoutRunnerNoise(output: string): string {
  // npm starts with exactly two "> " lines, the script's name and its command, then a blank line. Gradle's "> Task"
  // lines look alike and can name the failure.
  const kept = output.replace(/^\s*> (?!Task |Configure )\S.*\n> .*\n\s*\n/, '').split('\n').filter(line => !/^\s*(?:npm (?:notice|warn)\b|(?:ℹ|#) (?:(?:tests|suites|pass|duration_ms) [\d.]+|(?:cancelled|skipped|todo) 0)\s*$)/i.test(line));
  return kept.some(line => line.trim()) ? kept.join('\n') : output;
}

export function tail(s: string, lines: number, maxChars = 4000): string {
  const out = s.split('\n').slice(-lines).join('\n');
  return out.length > maxChars ? out.slice(-maxChars) : out;
}

/** Characters that change what a terminal shows, such as ones that hide or reorder the text after them. */
export const HIDING = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** Text somebody else wrote, for a terminal: every character that could hide something is written out. Lines stay lines. */
export function printable(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(new RegExp(HIDING, 'gu'), (c) => (c === '\n' || c === '\t' ? c : `\\u${c.codePointAt(0)!.toString(16).padStart(4, '0')}`));
}

export function clip(s: string | null | undefined, max: number): string {
  if (!s) return '';
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

/**
 * A short display title for a request: its first sentence, clipped. People write requests as paragraphs;
 * boards, notifications and event lines need the gist, and the full text stays in the task's prompt.
 */
export function taskTitle(text: string, max = 96): string {
  const line = (text.split('\n').find((l) => l.trim()) ?? '').replace(/\s+/g, ' ').trim();
  // A sentence ends at ". " before a capital or digit, so "v1.2" and "file.ts" do not end one. A one-word
  // lead-in ("1.", "Dr.", "e.g.") is not a sentence either.
  for (const stop of line.matchAll(/[.!?](?=\s+[A-Z0-9"'`(\[])/g)) {
    if (line.slice(0, stop.index).includes(' ')) return clip(line.slice(0, stop.index), max);
  }
  return clip(line, max);
}

/**
 * Agent activity is shown to people: drop the "cd into the worktree first" prefix agents put on every
 * command and the worktree path itself, so the visible part of a clipped line is the actual work.
 */
export function activityText(text: string, worktree: string): string {
  if (!worktree) return text;
  const quoted = worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(`^\\s*cd\\s+["']?${quoted}/?["']?\\s*(?:;|&&)\\s*`), '')
    .replaceAll(`${worktree}/`, '');
}

/** Stable JSON for fingerprinting tool-call inputs regardless of key order. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${canonicalJson(val)}`).join(',')}}`;
}

export function formatUsd(n: number): string {
  if (n === 0) return '$0';
  if (n < 0.01) return '<$0.01';
  return `$${n.toFixed(2)}`;
}

export function ago(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return '-';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

/** A run's new stop reason, keeping the cause an earlier one recorded, so recovery never erases why the run stopped. */
export function keepCause(reason: string, previous: string | null): string {
  const cause = /\bCause: .+$/s.exec(previous ?? '')?.[0];
  return cause && !reason.includes(cause) ? `${reason.replace(/\.$/, '')}. ${cause}` : reason;
}
