const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const QUOTA = /\b(?:(?:usage|session|weekly|daily|5-hour|subscription)[ _-]+limit(?:[ _-]+(?:has been|was))?[ _-]+(?:reached|exceeded)|hit (?:your|the) (?:(?:usage|session|weekly|daily|5-hour) )?limit|insufficient_quota|exceeded your (?:current )?quota|quota will reset|spend cap|out of (?:credits|(?:extra )?usage))\b/i;
const QUOTA_REJECTION = /\bquota (?:exceeded|exhausted|reached)\b/i;
const BUSY = /\b(?:429|529|overloaded|(?:at|over) capacity|too many requests|rate[ _-]+limit(?:[ _-]+exceeded)?)\b/i;
const AUTH = /\b(?:not logged in|please log in|authentication|unauthorized|invalid api key|401|login required|run .*login)\b/i;
const USAGE_WARNING = /\b(?:approaching|nearing|close to)\b|\b(?:usage limit|quota|rate limit) warning\b|\bwarning\b(?!.*\b(?:hit|reached|exceeded|exhausted)\b)/i;
const OTHER_SOURCE = /\b(?:disk|edquot|storage|github(?:\.com)?|npm|registry)\b/i;

export function providerFailureText(output: string): string {
  return output.split('\n').filter(line => !OTHER_SOURCE.test(line) &&
    !(USAGE_WARNING.test(line) && /\b(?:quota|limit)\b/i.test(line))).join('\n');
}

export const authenticationFailure = (text: string): boolean => AUTH.test(text);
export const temporaryProviderFailure = (text: string): boolean => BUSY.test(text);

export function usageLimit(output: string, now = Date.now()): { reset: number | null } | null {
  const provider = providerFailureText(output);
  if (authenticationFailure(provider)) return null;
  const at = resetTime(provider, now);
  if (!QUOTA.test(provider) && !(QUOTA_REJECTION.test(provider) && (BUSY.test(provider) || validReset(at)))) return null;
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
  const named = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})(?:st|nd|rd|th)?(?: at)? (\d{1,2})(?::([0-5]\d))?\s*(am|pm)\b(?:\s*\(([\w+/-]+)\)|\s+(UTC|GMT)\b)?/i.exec(reset);
  if (named) return namedReset(now, named);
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

function namedReset(now: number, match: RegExpExecArray): number {
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const month = months.indexOf(match[1]!.toLowerCase());
  const day = Number(match[2]);
  const hours = Number(match[3]);
  if (hours < 1 || hours > 12 || day < 1 || day > 31) return NaN;
  const hour = hours % 12 + (match[5]!.toLowerCase() === 'pm' ? 12 : 0);
  const minute = Number(match[4] ?? 0);
  const year = new Date(now).getUTCFullYear();
  // Without a year, choose the nearest occurrence, including a date across New Year.
  const wall = [year - 1, year, year + 1].map(y => Date.UTC(y, month, day, hour, minute))
    .filter(at => new Date(at).getUTCDate() === day)
    .sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
  if (wall === undefined) return NaN;
  const zone = match[6] ?? match[7];
  if (!zone) return new Date(new Date(wall).getUTCFullYear(), month, day, hour, minute).getTime();
  const format = (timeZone: string) => new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  try {
    const formatter = format(zone);
    const target = format('UTC').format(wall);
    for (let offset = -14 * 60; offset <= 14 * 60; offset++) {
      const at = wall + offset * MINUTE;
      if (formatter.format(at) === target) return at;
    }
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
  }
  return NaN;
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
  return `${label} has reached its usage limit. Yardmaster will try it again ${when}.`;
}
