import { randomBytes } from 'node:crypto';
import * as z from 'zod/v4';
import type { Db } from '../db.ts';
import { RENEWAL_CURRENCIES, type MonthlyTotal, type Renewal, type RenewalCurrency, type RenewalInterval, type RenewalsResult } from '../portfolio-types.ts';
import { lookupVendorBillingUrl } from './detect-subscriptions.ts';

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isCalendarDate(value: string): boolean {
  const m = DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo);
}

export function isSafeHttpUrl(value: string): boolean {
  if (!value) return true;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Ported from Project Hub's validateSubscription. "Shared" there is a null project here. */
export const RenewalInputSchema = z.strictObject({
  id: z.string().regex(/^rn-[a-f0-9]{12}$/, 'Unknown renewal.').optional(),
  name: z.string().trim().min(1, 'Enter a service name.').max(100, 'Keep the service name under 100 characters.'),
  amount: z.number({ error: 'Enter an amount.' }).finite().min(0, 'Enter an amount of zero or more.').max(1e9, 'Enter a smaller amount.'),
  currency: z.string().transform((s) => s.trim().toUpperCase()).pipe(z.enum(RENEWAL_CURRENCIES, { error: 'Choose a supported currency.' })),
  nextDue: z.string().refine(isCalendarDate, 'Choose a valid due date.'),
  interval: z.enum(['monthly', 'yearly', 'one-time'], { error: 'Choose how often it renews.' }),
  projectId: z.string().min(1).nullable(),
  notes: z.string().max(1000, 'Keep notes under 1000 characters.').default(''),
  url: z.string().trim().max(500, 'Keep the link under 500 characters.').refine(isSafeHttpUrl, 'Use an https:// or http:// link.').default(''),
});
export type RenewalInputParsed = z.infer<typeof RenewalInputSchema>;

// ---------------- dates ----------------

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parts(date: string): [number, number, number] {
  const m = DATE.exec(date);
  if (!m) throw new Error(`Not a date: ${date}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** Months later, keeping the original day where the month has it (31 Jan, 28/29 Feb, 31 Mar), clamped otherwise. */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = parts(date);
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return `${pad(year, 4)}-${pad(month)}-${pad(Math.min(d, daysInMonth(year, month)))}`;
}

export function daysBetween(from: string, to: string): number {
  const [a, b] = [parts(from), parts(to)];
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86_400_000);
}

/** Today's date where the hub runs, as YYYY-MM-DD. */
export function localDate(now = Date.now()): string {
  const d = new Date(now);
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The next due date still to come (today counts), counted from the saved date so the day of the month never drifts,
 * and the one before it when the saved date has passed. One-time renewals are never rolled.
 */
export function rollForward(stored: string, interval: RenewalInterval, today: string): { nextDue: string; lastDue: string | null } {
  if (interval === 'one-time' || stored >= today) return { nextDue: stored, lastDue: null };
  const step = interval === 'monthly' ? 1 : 12;
  const [sy, sm] = parts(stored);
  const [ty, tm] = parts(today);
  // Start just before the right month instead of stepping one period at a time from a possibly old date.
  let n = Math.max(1, Math.floor(((ty - sy) * 12 + (tm - sm)) / step) - 1);
  while (addMonths(stored, n * step) < today) n++;
  return { nextDue: addMonths(stored, n * step), lastDue: addMonths(stored, (n - 1) * step) };
}

// ---------------- storage ----------------

interface Row {
  id: string; name: string; amount: number; currency: string; next_due: string; interval: string;
  project_id: string | null; notes: string; url?: string; updated_at: number;
}

function view(row: Row, today: string): Renewal {
  const interval = row.interval as RenewalInterval;
  const { nextDue, lastDue } = rollForward(row.next_due, interval, today);
  const savedUrl = (row.url ?? '').trim();
  const url = savedUrl || lookupVendorBillingUrl(row.name);
  return {
    id: row.id, name: row.name, amount: row.amount, currency: row.currency as RenewalCurrency, nextDue, lastDue, interval,
    projectId: row.project_id, notes: row.notes, url, urlInferred: !savedUrl && !!url,
    updatedAt: row.updated_at, dueInDays: daysBetween(today, nextDue),
  };
}

export function monthlyTotals(renewals: readonly Renewal[]): MonthlyTotal[] {
  const totals = new Map<RenewalCurrency, number>();
  for (const r of renewals) {
    if (r.interval === 'one-time') continue;
    totals.set(r.currency, (totals.get(r.currency) ?? 0) + (r.interval === 'monthly' ? r.amount : r.amount / 12));
  }
  return [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([currency, sum]) => ({ currency, perMonth: Math.round(sum * 100) / 100 }));
}

export class RenewalStore {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  list(today: string, projectId?: string): RenewalsResult {
    const rows = (projectId === undefined
      ? this.db.prepare('SELECT * FROM portfolio_renewals').all()
      : this.db.prepare('SELECT * FROM portfolio_renewals WHERE project_id = ? OR project_id IS NULL').all(projectId)) as unknown as Row[];
    const renewals = rows.map((r) => view(r, today)).sort((a, b) => a.nextDue.localeCompare(b.nextDue) || a.name.localeCompare(b.name));
    return { renewals, monthlyTotals: monthlyTotals(renewals) };
  }

  get(id: string, today: string): Renewal | null {
    const row = this.db.prepare('SELECT * FROM portfolio_renewals WHERE id = ?').get(id) as Row | undefined;
    return row ? view(row, today) : null;
  }

  /**
   * `projectExists` keeps a renewal from pointing at a project that is not listed. A renewal may keep the project it
   * already has, though: a hidden managed project's renewals wait for it to come back.
   */
  save(input: RenewalInputParsed, projectExists: (id: string) => boolean, today: string, now = Date.now()): Renewal {
    const stored = input.id ? this.db.prepare('SELECT project_id FROM portfolio_renewals WHERE id = ?').get(input.id) as { project_id: string | null } | undefined : undefined;
    const kept = stored !== undefined && input.projectId === stored.project_id;
    if (input.projectId !== null && !kept && !projectExists(input.projectId)) throw new Error('Choose a listed project, or none for a shared renewal.');
    if (input.id && !stored) throw new Error('That renewal no longer exists.');
    const id = input.id ?? `rn-${randomBytes(6).toString('hex')}`;
    // A blank field stays blank on disk. Only the read path suggests a billing page.
    const url = input.url ?? '';
    this.db.prepare(`INSERT INTO portfolio_renewals (id, name, amount, currency, next_due, interval, project_id, notes, url, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, amount = excluded.amount,
      currency = excluded.currency, next_due = excluded.next_due, interval = excluded.interval, project_id = excluded.project_id,
      notes = excluded.notes, url = excluded.url, updated_at = excluded.updated_at`)
      .run(id, input.name, input.amount, input.currency, input.nextDue, input.interval, input.projectId, input.notes, url, now);
    return this.get(id, today)!;
  }

  remove(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM portfolio_renewals WHERE id = ?').run(id).changes) > 0;
  }

  /** A removed project's renewals become shared instead of disappearing with it. */
  detachProject(projectId: string): void {
    this.db.prepare('UPDATE portfolio_renewals SET project_id = NULL WHERE project_id = ?').run(projectId);
  }

  /** Vendor/domain IDs the owner marked as free-tier or ignored. */
  dismissedIds(): Set<string> {
    const rows = this.db.prepare('SELECT vendor_id FROM portfolio_dismissed_subscriptions').all() as { vendor_id: string }[];
    return new Set(rows.map((r) => r.vendor_id));
  }

  dismissDetected(vendorId: string, now = Date.now()): void {
    this.db.prepare(`INSERT INTO portfolio_dismissed_subscriptions (vendor_id, dismissed_at)
      VALUES (?, ?) ON CONFLICT(vendor_id) DO UPDATE SET dismissed_at = excluded.dismissed_at`).run(vendorId, now);
  }

  resetDismissed(): number {
    return Number(this.db.prepare('DELETE FROM portfolio_dismissed_subscriptions').run().changes);
  }
}
