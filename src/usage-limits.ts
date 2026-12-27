const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const QUOTA = /\b(?:usage[ _-]+limit(?:[ _-]+reached)?|(?:insufficient_|exceeded_)?quota|hit your (?:(?:session|weekly|daily) )?limit|subscription limit|spend cap|out of (?:credits|usage))\b/i;
const BUSY = /\b(?:429|529|overloaded|too many requests)\b/i;
const USAGE_WARNING = /\b(?:approaching|nearing|close to)\b|\b(?:usage limit|quota|rate limit) warning\b|\bwarning\b(?!.*\b(?:hit|reached|exceeded|exhausted)\b)/i;
const RATE_LIMIT = /\brate[ _-]+limit(?:[ _-]+exceeded)?\b/i;

export function withoutUsageWarnings(output: string): string {
  return output.split('\n').filter(line => !(USAGE_WARNING.test(line) && (QUOTA.test(line) || RATE_LIMIT.test(line)))).join('\n');
}

export function usageLimit(output: string, now = Date.now()): { reset: number | null } | null {
  output = withoutUsageWarnings(output);
  if (!QUOTA.test(output) && (!RATE_LIMIT.test(output) || BUSY.test(output))) return null;
  const at = resetTime(output, now);
  // A provider that says its quota resets immediately is reporting a short retry.
  if (at === now) return null;
  return { reset: validReset(at) ? at : null };
}

function validReset(at: number): boolean {
  return Number.isFinite(new Date(at).getTime());
}

function resetTime(output: string, now: number): number {
  const epoch = /\bresets?[_ ]at["']?\s*[:=]\s*["']?(\d{10}|\d{13})\b/i.exec(output)?.[1];
  if (epoch) return Number(epoch) * (epoch.length === 10 ? 1000 : 1);
  const seconds = /\b(?:resets?_in_seconds|retry-after)["']?\s*[:=]\s*["']?(\d+)\b/i.exec(output)?.[1];
  if (seconds) return now + Number(seconds) * 1000;
  const reset = /\b(?:resets?(?:[_ ]at)?|try again at)\s*["']?\s*[:=]?\s*["']?([^\r\n"]+)/i.exec(output)?.[1]?.trim() ?? '';
  const date = /^(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?|[a-z]{3,9} \d{1,2}(?:st|nd|rd|th)?,? \d{4},? \d{1,2}:\d{2}\s*(?:am|pm))/i.exec(reset)?.[0];
  if (date) return Date.parse(date.replace(/(\d)(?:st|nd|rd|th)\b/gi, '$1'));
  const relative = /\b(?:resets?|try again|retry)\s+(?:in|after)\s+((?:\d+\s*(?:hours?|minutes?|seconds?|[hms])\s*)+)/i.exec(output)?.[1];
  if (relative) {
    const byUnit: Record<string, number> = { h: 60 * MINUTE, m: MINUTE, s: 1000 };
    const delay = [...relative.matchAll(/(\d+)\s*([hms])/gi)].reduce((ms, match) => ms + Number(match[1]) * byUnit[match[2]!.toLowerCase()]!, 0);
    return now + delay;
  }
  const clock = /^(\d{1,2})(?::([0-5]\d))?\s*(am|pm)\b(?:\s*\(([\w+/-]+)\)|\s+(UTC|GMT)\b)?/i.exec(reset);
  const hours = Number(clock?.[1]);
  if (!clock || hours < 1 || hours > 12) return NaN;
  return nextClockTime(now, hours % 12 + (clock[3]!.toLowerCase() === 'pm' ? 12 : 0), Number(clock[2] ?? 0), clock[4] ?? clock[5]);
}

function nextClockTime(now: number, hour: number, minute: number, timeZone?: string): number {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
    // Look only at upcoming occurrences. This also handles an hour that repeats or is skipped at a clock change.
    const minuteStart = now - now % MINUTE;
    const target = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;
    for (let step = 1; step <= 26 * 60; step++) {
      const at = minuteStart + step * MINUTE;
      if (formatter.format(at) === target) return at;
    }
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
  }
  return NaN;
}

// Run finalization already travels over the owner-fenced worker API, including on joined machines.
export const usageStopReason = (reset: number | null) => reset === null ? 'usage_limit' : `usage_limit:${reset}`;
export const readUsageStopReason = (reason: string | null | undefined) => /^usage_limit(?::(\d{10,16}))?$/.exec(reason ?? '');

export interface UsageHold { until: number; streak: number }

export function nextUsageHold(previous: UsageHold | null, reset: number | null, now: number): UsageHold {
  if (reset !== null && validReset(reset)) {
    const until = Math.max(reset, previous?.streak === 0 ? previous.until : 0);
    return { until: Math.max(now + MINUTE, Math.min(now + 8 * DAY, until)), streak: 0 };
  }
  // Several processes can report the same outage. Increase the delay only after a later probe.
  if (previous && previous.until > now) return previous;
  const streak = previous && previous.until + DAY > now ? Math.min(5, previous.streak + 1) : 1;
  return { until: now + Math.min(60, 5 * 2 ** (streak - 1)) * MINUTE, streak };
}

export const USAGE_HOLD = 'Agent usage hold: ';

export function usageWaitMessage(label: string, hold: UsageHold): string {
  const time = new Date(hold.until);
  const today = time.toDateString() === new Date().toDateString();
  const when = today ? 'at ' + time.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    : 'on ' + time.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const action = hold.streak === 0 ? 'This can start again' : 'Yardmaster will try again';
  return `${label} has reached its usage limit. ${action} ${when}.`;
}
