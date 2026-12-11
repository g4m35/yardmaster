import type { Renewal, RenewalInterval } from '../../../src/portfolio-types';
import { classifySubscription, serviceInfo } from '../../../src/portfolio/renewal-identity';

export interface CsvCandidate {
  id: string;
  name: string;
  amount: number;
  interval: RenewalInterval;
  nextDue: string;
  occurrences: number;
  lastCharged: string;
  confidence: 'recurring' | 'known-vendor';
  sampleDescription: string;
}

export interface CsvImportResult {
  candidates: CsvCandidate[];
  transactionsRead: number;
  skippedTracked: number;
}

const IGNORE_ROW = /\b(?:payment\s+thank\s+you|autopay|online\s+payment|ach\s+transfer|direct\s+deposit|wire\s+transfer|interest\s+charge|late\s+fee|cashback|reward\s+credit)\b/i;

/** RFC-4180-safe CSV parser handling quoted fields, embedded commas, and CRLF. */
export function parseCsvRows(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

function parseDateIso(raw: string): string | null {
  const s = raw.trim();
  // YYYY-MM-DD or YYYY/MM/DD
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s);
  if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
  // MM/DD/YYYY or MM-DD-YYYY or MM/DD/YY
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/.exec(s);
  if (m) {
    const year = m[3]!.length === 2 ? `20${m[3]}` : m[3]!;
    return `${year}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}`;
  }
  const ts = Date.parse(s);
  if (!Number.isFinite(ts)) return null;
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function parseAmount(raw: string): number | null {
  const s = raw.trim().replace(/[$,\s]/g, '');
  if (!s) return null;
  const neg = s.startsWith('(') && s.endsWith(')');
  const num = Number(neg ? `-${s.slice(1, -1)}` : s);
  return Number.isFinite(num) ? num : null;
}

function daysDiff(isoA: string, isoB: string): number {
  return Math.round((Date.parse(`${isoB}T00:00:00Z`) - Date.parse(`${isoA}T00:00:00Z`)) / 86_400_000);
}

function addPeriod(iso: string, interval: RenewalInterval, todayIso: string): string {
  const months = interval === 'yearly' ? 12 : 1;
  let [y, mo, d] = iso.split('-').map(Number) as [number, number, number];
  const step = () => {
    const idx = y * 12 + (mo - 1) + months;
    y = Math.floor(idx / 12);
    mo = (idx % 12) + 1;
    const maxD = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(Math.min(d, maxD)).padStart(2, '0')}`;
  };
  let next = step();
  while (next < todayIso) next = step();
  return next;
}

function normalizeMerchant(description: string): { key: string; label: string; knownInterval?: RenewalInterval } {
  const merchant = description
    .replace(/^(?:sq\s*\*|sp\s*\*|tst\s*\*|stripe\s*\*|paypal\s*\*|google\s*\*|apple\.com\/bill\s*)/i, '')
    // Remove statement references before classification. Keep domain prefixes
    // and separators intact so a registration cannot turn into a service.
    .replace(/(?:^|\s)#[a-z0-9-]+(?=\s|$)/gi, ' ')
    .replace(/\s+\d{4,}\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const match = classifySubscription(merchant);
  if (match?.kind === 'domain') return { key: match.id, label: match.explicit ? 'Domain: ' + match.host : match.host };
  if (match?.kind === 'service') {
    const info = serviceInfo(match.id);
    if (info.statementInterval) {
      const label = info.statementName ?? info.name;
      return { key: match.id, label, knownInterval: info.statementInterval };
    }
  }
  if (match?.kind === 'combined' && match.ids.length) {
    // Do not send a statement reference or a truncated merchant name to the hub.
    // Only suggest a period if all the services agree.
    const periods = new Set(match.ids.map(id => serviceInfo(id).statementInterval));
    const [period] = periods;
    const label = match.ids.map(id => serviceInfo(id).statementName ?? serviceInfo(id).name).join(' + ');
    return { key: combinedKey(match.ids), label, knownInterval: periods.size === 1 ? period : undefined };
  }
  if (match?.kind === 'combined') return { key: labelKey(merchant), label: merchant };
  const cleaned = merchant
    .replace(/\b\d{4,}\b/g, ' ')
    .replace(/#[a-z0-9-]+/gi, ' ')
    .replace(/\b(?:san francisco|new york|mountain view|seattle|austin|wilmington|dublin|london|us|ca|ny|tx|de|wa|gb|ie)\b/gi, ' ')
    .replace(/[^a-z0-9.&+/\-\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').slice(0, 3).join(' ');
  const label = words
    ? words.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())
    : description.slice(0, 40).trim();
  return { key: match?.id ?? labelKey(label), label };
}

interface ParsedTx {
  date: string;
  description: string;
  amount: number;
}

const combinedKey = (ids: string[]) => 'combined:' + [...ids].sort().join('+');
const labelKey = (label: string) => 'label:' + label.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\.$/, '');

function trackingKey(label: string): string {
  const match = classifySubscription(label);
  if (match?.kind === 'combined' && match.ids.length) return combinedKey(match.ids);
  if (match && match.kind !== 'combined') return match.id;
  return labelKey(label);
}

/**
 * Parses a local bank or credit-card CSV statement and identifies recurring subscriptions and known SaaS charges
 * with exact dollar amounts and computed next renewal dates. Runs 100% locally.
 */
export function detectCsvSubscriptions(
  csvText: string,
  existingRenewals: readonly Renewal[],
  now = Date.now(),
): CsvImportResult {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return { candidates: [], transactionsRead: 0, skippedTracked: 0 };

  const header = rows[0]!.map((h) => h.toLowerCase());
  const dateCol = header.findIndex((h) => /date/.test(h));
  const descCol = header.findIndex((h) => /desc|merchant|name|payee|vendor|memo/.test(h));
  const amountCol = header.findIndex((h) => /^amount$|charge|total/.test(h));
  const debitCol = header.findIndex((h) => /debit|withdrawal|outflow/.test(h));

  if (dateCol < 0 || descCol < 0 || (amountCol < 0 && debitCol < 0)) {
    throw new Error('Could not find Date, Description, and Amount columns in this CSV.');
  }

  const rawTxs: { date: string; description: string; signed: number }[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i]!;
    const date = parseDateIso(r[dateCol] ?? '');
    const description = (r[descCol] ?? '').trim();
    const rawAmt = debitCol >= 0 && r[debitCol]?.trim() ? r[debitCol]! : (r[amountCol] ?? '');
    const signed = parseAmount(rawAmt);
    if (!date || !description || signed === null || signed === 0 || IGNORE_ROW.test(description)) continue;
    rawTxs.push({ date, description, signed });
  }

  // Detect sign convention: Chase/Mercury use negative for expenses; Amex/Apple Card/Debit columns use positive.
  const negatives = rawTxs.filter((t) => t.signed < 0).length;
  const positives = rawTxs.filter((t) => t.signed > 0).length;
  const expensesAreNegative = debitCol < 0 && negatives > positives;

  const txs: ParsedTx[] = rawTxs
    .filter((t) => (expensesAreNegative ? t.signed < 0 : t.signed > 0))
    .map((t) => ({ date: t.date, description: t.description, amount: Math.round(Math.abs(t.signed) * 100) / 100 }));

  const groups = new Map<string, { label: string; knownInterval?: RenewalInterval; txs: ParsedTx[] }>();
  for (const tx of txs) {
    const norm = normalizeMerchant(tx.description);
    if (norm.label.length < 2 || norm.label.length > 100) continue;
    const g = groups.get(norm.key);
    if (g) g.txs.push(tx);
    else groups.set(norm.key, { label: norm.label, knownInterval: norm.knownInterval, txs: [tx] });
  }

  const today = new Date(now);
  const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  // Unknown merchants still deduplicate by their full label, never a substring.
  const tracked = new Set(existingRenewals.map(r => trackingKey(r.name)));

  const candidates: CsvCandidate[] = [];
  let skippedTracked = 0;

  for (const [key, group] of groups) {
    const sorted = [...group.txs].sort((a, b) => a.date.localeCompare(b.date));
    const latest = sorted[sorted.length - 1]!;
    let detectedInterval: RenewalInterval | null = null;
    let confidence: 'recurring' | 'known-vendor' | null = null;

    if (sorted.length >= 2) {
      const gaps: number[] = [];
      for (let i = 1; i < sorted.length; i++) gaps.push(daysDiff(sorted[i - 1]!.date, sorted[i]!.date));
      const monthlyGaps = gaps.filter((g) => g >= 24 && g <= 38);
      const yearlyGaps = gaps.filter((g) => g >= 345 && g <= 385);
      const amounts = sorted.map((t) => t.amount);
      const minA = Math.min(...amounts);
      const maxA = Math.max(...amounts);
      const consistentAmount = minA > 0 && (maxA - minA) / maxA <= 0.25;

      if (monthlyGaps.length >= 1 && (consistentAmount || group.knownInterval)) {
        detectedInterval = 'monthly';
        confidence = 'recurring';
      } else if (yearlyGaps.length >= 1 && (consistentAmount || group.knownInterval)) {
        detectedInterval = 'yearly';
        confidence = 'recurring';
      }
    }

    if (!detectedInterval && group.knownInterval) {
      detectedInterval = group.knownInterval;
      confidence = 'known-vendor';
    }

    if (!detectedInterval || !confidence) continue;
    if (tracked.has(key)) { skippedTracked++; continue; }

    candidates.push({
      id: `csv:${key}`,
      name: group.label,
      amount: latest.amount,
      interval: detectedInterval,
      nextDue: addPeriod(latest.date, detectedInterval, todayIso),
      occurrences: sorted.length,
      lastCharged: latest.date,
      confidence,
      sampleDescription: latest.description,
    });
  }

  candidates.sort((a, b) =>
    (a.confidence === 'recurring' ? 0 : 1) - (b.confidence === 'recurring' ? 0 : 1)
    || b.amount - a.amount
    || a.name.localeCompare(b.name),
  );

  return { candidates, transactionsRead: txs.length, skippedTracked };
}
