import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import { ArrowUpRight, Sparkles, Upload } from 'lucide-react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { ConfirmMorph } from '@/components/arc/confirm-morph/confirm-morph';
import { DatePicker } from '@/components/arc/date-picker/date-picker';
import { Dialog, DialogContent } from '@/components/arc/dialog/dialog';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Input } from '@/components/arc/input/input';
import { MoneyInput } from '@/components/arc/money-input/money-input';
import { RadioGroup } from '@/components/arc/radio-group/radio-group';
import { Select } from '@/components/arc/select/select';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { Textarea } from '@/components/arc/textarea/textarea';
import { detectCsvSubscriptions } from '@/lib/csv-subscriptions';
import { dateWords, dayOf, dueWords, INTERVAL, isoDay, money, portfolioOf, refusal, safeLink, type Refusal, type RenewalDraft } from '@/lib/portfolio';
import { RENEWAL_CURRENCIES, type DetectedSubscription, type Renewal, type RenewalInterval } from '../../../src/portfolio-types';
import { mainRegion, useReturnFocus } from './focus';
import { useNow, usePortfolio, useStore, useTapSize } from './hub';
import { Term } from './Term';
import styles from './Renewals.module.css';

export interface ProjectName { id: string; name: string }

/** Upcoming renewals in due order, with what they cost each month per currency. Added, changed and removed in a dialog. */
export function Renewals({ offline, projects, filterProjectId, hideHeading = false }: { offline: boolean; projects: ProjectName[]; filterProjectId?: string; hideHeading?: boolean }) {
  const store = useStore();
  const result = usePortfolio((s) => s.renewals);
  const error = usePortfolio((s) => s.renewalsError);
  const now = useNow(60_000);
  const tap = useTapSize();
  // `renewal: null` adds a new one. Each opening is a new session, so a closing dialog keeps its content while it leaves.
  const [dialog, setDialog] = useState<{ open: boolean; renewal: Renewal | null; session: number }>({ open: false, renewal: null, session: 0 });
  const edit = (renewal: Renewal | null) => setDialog((d) => ({ open: true, renewal, session: d.session + 1 }));
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const rawRenewals = result
    ? (filterProjectId ? result.renewals.filter((r) => r.projectId === filterProjectId) : result.renewals)
    : null;
  const renewals = rawRenewals ? [...rawRenewals].sort((a, b) => a.nextDue.localeCompare(b.nextDue) || a.name.localeCompare(b.name)) : null;

  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState<string | null>(null);
  const [detected, setDetected] = useState<{
    source: 'scan' | 'csv';
    items: DetectedDraft[];
    skippedCount: number;
    dismissedCount: number;
    subtitle: string;
  } | null>(null);
  const [savingBulk, setSavingBulk] = useState(false);
  const [bulkMessage, setBulkMessage] = useState<string | null>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);
  const autoScannedRef = useRef(false);

  const runDetect = async () => {
    if (offline || detecting) return;
    setDetecting(true);
    setDetectError(null);
    setBulkMessage(null);
    try {
      const res = await portfolioOf(store).detectRenewals(filterProjectId);
      setDetected({
        source: 'scan',
        skippedCount: res.skippedCount,
        dismissedCount: res.dismissedCount ?? 0,
        subtitle: 'Scanned project stacks, monorepos, env key names (never secret values), local tools, and public RDAP domain expiry dates.',
        items: res.suggestions.map((s) => ({
          ...s,
          selected: s.suggestedAmount > 0,
          amountText: String(s.suggestedAmount),
        })),
      });
    } catch (e) {
      setDetectError((e as Error).message);
    } finally {
      setDetecting(false);
    }
  };

  useEffect(() => {
    if (offline || autoScannedRef.current || !renewals || renewals.length > 0 || detected) return;
    autoScannedRef.current = true;
    void runDetect();
  }, [offline, renewals, detected]);

  const handleCsvFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setDetectError(null);
    setBulkMessage(null);
    try {
      const text = await file.text();
      const parsed = detectCsvSubscriptions(text, result?.renewals ?? []);
      setDetected({
        source: 'csv',
        skippedCount: parsed.skippedTracked,
        dismissedCount: 0,
        subtitle: `Parsed ${parsed.transactionsRead} expenses from ${file.name} locally in your browser. Nothing was uploaded.`,
        items: parsed.candidates.map((c) => ({
          id: c.id,
          name: c.name,
          category: c.confidence === 'recurring' ? `Recurring (${c.occurrences}×)` : 'Known vendor',
          suggestedAmount: c.amount,
          currency: 'USD',
          interval: c.interval,
          nextDue: c.nextDue,
          dateSource: 'rdap',
          projectId: filterProjectId ?? null,
          projectNames: [],
          evidence: `Last charged ${c.lastCharged} · "${c.sampleDescription}"`,
          pricingNote: 'Exact amount from statement',
          billingUrl: '',
          selected: true,
          amountText: String(c.amount),
        })),
      });
    } catch (e) {
      setDetectError((e as Error).message);
    }
  };

  const dismissOneDetected = async (id: string) => {
    if (!detected || offline) return;
    setDetectError(null);
    try {
      if (detected.source === 'scan') await portfolioOf(store).dismissDetected(id);
      setDetected((cur) => cur ? {
        ...cur,
        items: cur.items.filter((x) => x.id !== id),
        dismissedCount: cur.source === 'scan' ? cur.dismissedCount + 1 : cur.dismissedCount,
      } : null);
    } catch (e) {
      setDetectError((e as Error).message);
    }
  };

  const restoreDismissed = async () => {
    if (offline) return;
    setDetectError(null);
    try {
      await portfolioOf(store).resetDismissed();
      await runDetect();
    } catch (e) {
      setDetectError((e as Error).message);
    }
  };

  const saveSuggestion = async (item: DetectedDraft): Promise<boolean> => {
    const amount = Number(item.amountText);
    if (!Number.isFinite(amount) || amount < 0) return false;
    await portfolioOf(store).saveRenewal({
      name: item.name,
      amount,
      currency: item.currency,
      nextDue: item.nextDue,
      interval: item.interval,
      projectId: filterProjectId ?? item.projectId,
      notes: item.pricingNote,
      // The scan supplies a suggested link. A later rename must not pin it as a manual URL.
      url: '',
    });
    return true;
  };

  const addOneDetected = async (id: string) => {
    if (!detected || offline) return;
    const item = detected.items.find((x) => x.id === id);
    if (!item) return;
    setDetectError(null);
    try {
      const ok = await saveSuggestion(item);
      if (!ok) { setDetectError(`Enter a valid amount for ${item.name}.`); return; }
      setDetected((cur) => cur ? { ...cur, items: cur.items.filter((x) => x.id !== id), skippedCount: cur.skippedCount + 1 } : null);
      setBulkMessage(`Added ${item.name}.`);
    } catch (e) {
      setDetectError((e as Error).message);
    }
  };

  const addSelectedDetected = async () => {
    if (!detected || offline || savingBulk) return;
    const picked = detected.items.filter((x) => x.selected);
    if (!picked.length) return;
    setSavingBulk(true);
    setDetectError(null);
    let added = 0;
    const doneIds = new Set<string>();
    try {
      for (const item of picked) {
        const ok = await saveSuggestion(item);
        if (!ok) throw new Error(`Enter a valid amount for ${item.name}.`);
        doneIds.add(item.id);
        added++;
      }
      setDetected((cur) => cur ? { ...cur, items: cur.items.filter((x) => !doneIds.has(x.id)), skippedCount: cur.skippedCount + added } : null);
      setBulkMessage(`Added ${added} ${added === 1 ? 'subscription' : 'subscriptions'}.`);
    } catch (e) {
      if (doneIds.size) {
        setDetected((cur) => cur ? { ...cur, items: cur.items.filter((x) => !doneIds.has(x.id)), skippedCount: cur.skippedCount + doneIds.size } : null);
      }
      setDetectError((e as Error).message);
    } finally {
      setSavingBulk(false);
    }
  };

  const heading = hideHeading ? (
    <h2 id="p-renewals-h" className="sr-only">Renewals</h2>
  ) : (
    <h2 id="p-renewals-h" className={styles.heading}>
      <Term word="renewal" standalone>Renewals</Term>{renewals && renewals.length > 0 && <span className={styles.count}>{' '}{renewals.length}</span>}
    </h2>
  );
  let body: ReactNode;
  // While the hub is not answering, the band at the top of the page says so once; a read error here would repeat it.
  const failed = offline ? null : error;
  if (!renewals) {
    body = offline && error ? <p className={styles.note}>Your renewals show here once Yardmaster answers again.</p> : failed ? (
      <div className={styles.failed}>
        <p className={styles.problem}>{`Your renewals could not be read. ${failed}`}</p>
        <Button size={tap} variant="secondary" onClick={() => { void portfolioOf(store).readRenewals(); }}>Read renewals again</Button>
      </div>
    ) : <Skeleton lines={2} label="Loading renewals" className={styles.skeleton} />;
  } else if (!renewals.length) {
    body = !detected && (
      <EmptyState
        title="Add or auto-detect your subscriptions"
        description="Scan your project stacks, custom domains (with live RDAP expiry dates), and local tools, or import a bank/card CSV statement locally for exact bills."
        action={
          <span className={styles.headActions}>
            <Button disabled={offline} loading={detecting} onClick={() => { void runDetect(); }}>
              <Sparkles size={15} aria-hidden="true" />
              Detect subscriptions
            </Button>
            <Button variant="secondary" disabled={offline} onClick={() => csvInputRef.current?.click()}>
              <Upload size={15} aria-hidden="true" />
              Import statement CSV
            </Button>
            <Button variant="ghost" disabled={offline} onClick={() => edit(null)}>Add manually</Button>
          </span>
        }
      />
    );
  } else {
    body = (
      <>
        {failed && <p className={styles.problem}>{`Renewals could not be read again. ${failed} Showing what was read last.`}</p>}
        <ul className={styles.list}>
          {renewals.map((r) => {
            const siteHref = safeLink(r.url);
            return (
              <li key={r.id} className={styles.trackedItem}>
                <button type="button" className={styles.row} data-renewal={r.id} onClick={() => edit(r)} aria-label={`Change ${r.name}`}>
                  <span className={styles.main}>
                    <span className={styles.name}>{r.name}</span>
                    <span className={styles.facts}>
                      <span>{INTERVAL[r.interval]}</span>
                      <span>{r.projectId ? names.get(r.projectId) ?? HIDDEN_PROJECT : 'Shared'}</span>
                      {r.notes && <span className={styles.rowNote}>{r.notes}</span>}
                    </span>
                  </span>
                  <span className={styles.side}>
                    <span className={styles.amount}>{money(r.amount, r.currency)}</span>
                    <span className={r.dueInDays < 0 ? styles.overdue : styles.due}>{`${dateWords(r.nextDue, now)}, ${dueWords(r.dueInDays)}`}</span>
                  </span>
                </button>
                {siteHref && (
                  <a
                    className={styles.siteLink}
                    href={siteHref}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label={`Open ${r.name} dashboard`}
                    title={`Open ${r.name} dashboard`}
                  >
                    Dashboard
                    <ArrowUpRight size={13} aria-hidden="true" />
                  </a>
                )}
              </li>
            );
          })}
        </ul>
        {!filterProjectId && result && result.monthlyTotals.length > 0 && (
          <p className={styles.totals}>
            Each month: {result.monthlyTotals.map((t) => money(Math.round(t.perMonth * 100) / 100, t.currency)).join(' and ')}.{' '}
            <span className={styles.note}>Yearly renewals count as a twelfth; one-time ones are left out. Currencies are not converted.</span>
          </p>
        )}
      </>
    );
  }
  const selectedCount = detected ? detected.items.filter((x) => x.selected).length : 0;
  return (
    <section className={styles.section} aria-labelledby="p-renewals-h">
      <input
        ref={csvInputRef}
        type="file"
        accept=".csv,text/csv"
        hidden
        aria-label="Import bank or credit card CSV statement"
        onChange={(e) => { void handleCsvFile(e); }}
      />
      <div className={styles.head}>
        {heading}
        <div className={styles.headActions}>
          <Button size={tap} variant="secondary" loading={detecting} disabled={offline || detecting} onClick={() => { void runDetect(); }}>
            <Sparkles size={14} aria-hidden="true" />
            Detect subscriptions
          </Button>
          <Button size={tap} variant="secondary" disabled={offline} onClick={() => csvInputRef.current?.click()}>
            <Upload size={14} aria-hidden="true" />
            Import CSV
          </Button>
          {renewals && renewals.length > 0 && <Button size={tap} variant="secondary" disabled={offline} onClick={() => edit(null)}>Add a renewal</Button>}
        </div>
      </div>

      {detectError && <p className={styles.problem} role="alert">{detectError}</p>}
      {bulkMessage && <p className={styles.success} role="status">{bulkMessage}</p>}

      {body}

      {detected && (
        <div className={styles.detectCard} role="region" aria-label="Detected subscriptions">
          <div className={styles.detectHead}>
            <div>
              <h3 className={styles.detectTitle}>
                {detected.items.length
                  ? `${detected.source === 'csv' ? 'Found' : 'Detected'} ${detected.items.length} ${detected.items.length === 1 ? 'subscription' : 'subscriptions'}`
                  : detected.source === 'csv' ? 'No untracked recurring subscriptions found in this CSV' : 'All detected services are already tracked'}
              </h3>
              <p className={styles.note}>
                {detected.subtitle}
                {detected.skippedCount > 0 ? ` (${detected.skippedCount} already tracked)` : ''}
              </p>
            </div>
            <div className={styles.headActions}>
              {detected.dismissedCount > 0 && (
                <Button size="sm" variant="ghost" disabled={offline} onClick={() => { void restoreDismissed(); }}>
                  Restore {detected.dismissedCount} ignored
                </Button>
              )}
              {detected.items.length > 0 && (
                <Button size="sm" loading={savingBulk} disabled={offline || savingBulk || selectedCount === 0} onClick={() => { void addSelectedDetected(); }}>
                  Track selected ({selectedCount})
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => setDetected(null)}>Close</Button>
            </div>
          </div>

          {detected.items.length > 0 && (
            <ul className={styles.detectList}>
              {detected.items.map((item) => {
                const billingHref = safeLink(item.billingUrl);
                const updateItem = (patch: Partial<DetectedDraft>) => setDetected((cur) => cur ? {
                  ...cur,
                  items: cur.items.map((x) => (x.id === item.id ? { ...x, ...patch } : x)),
                } : null);
                return (
                  <li key={item.id} className={styles.detectRow}>
                    <input
                      type="checkbox"
                      className={styles.detectCheck}
                      aria-label={`Select ${item.name}`}
                      checked={item.selected}
                      onChange={(e) => updateItem({ selected: e.target.checked })}
                    />
                    <div className={styles.detectInfo}>
                      <div className={styles.detectTop}>
                        <span className={styles.name}>{item.name}</span>
                        <Badge size="sm">{item.category}</Badge>
                        {item.dateSource === 'rdap' && (
                          <Badge size="sm" tone="success">{detected.source === 'csv' ? 'Exact bill' : 'Real expiry'}</Badge>
                        )}
                        <Badge size="sm" tone="neutral">
                          {item.projectId ? names.get(item.projectId) ?? 'Project' : 'Shared'}
                        </Badge>
                        {billingHref && (
                          <a className={styles.billingLink} href={billingHref} target="_blank" rel="noreferrer noopener">
                            Billing
                            <ArrowUpRight size={12} aria-hidden="true" />
                          </a>
                        )}
                      </div>
                      <span className={styles.detectMeta}>{item.evidence} · {item.pricingNote}</span>
                    </div>
                    <div className={styles.detectControls}>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className={`${styles.miniInput} ${styles.amountInput}`}
                        aria-label={`${item.name} amount in USD`}
                        value={item.amountText}
                        onChange={(e) => updateItem({ amountText: e.target.value })}
                      />
                      <select
                        className={styles.intervalSelect}
                        aria-label={`${item.name} billing interval`}
                        value={item.interval}
                        onChange={(e) => updateItem({ interval: e.target.value as RenewalInterval })}
                      >
                        <option value="monthly">Monthly</option>
                        <option value="yearly">Yearly</option>
                      </select>
                      <input
                        type="date"
                        className={`${styles.miniInput} ${styles.dateInput}`}
                        aria-label={`${item.name} next due date`}
                        value={item.nextDue}
                        onChange={(e) => updateItem({ nextDue: e.target.value })}
                      />
                      <Button size="sm" variant="secondary" disabled={offline || savingBulk} onClick={() => { void addOneDetected(item.id); }}>
                        Track
                      </Button>
                      <Button size="sm" variant="ghost" disabled={offline || savingBulk} onClick={() => { void dismissOneDetected(item.id); }}>
                        Ignore
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {dialog.session > 0 && <RenewalDialog key={dialog.session} open={dialog.open} renewal={dialog.renewal}
        defaultProjectId={filterProjectId}
        projects={projects} offline={offline} onOpenChange={(open) => { if (!open) setDialog((d) => ({ ...d, open: false })); }} />}
    </section>
  );
}

type DetectedDraft = DetectedSubscription & { selected: boolean; amountText: string };

const SHARED = '__shared';
/** A removed project that Yardmaster manages is only hidden; its renewals keep it for when its folder is added again. */
const HIDDEN_PROJECT = 'A hidden project';
/** The date picker's calendar and the currency list mark their open trigger this way. */
const OPEN_POPUP = '[aria-haspopup="dialog"][aria-expanded="true"], [aria-haspopup="listbox"][aria-expanded="true"]';
const INTERVALS: { value: RenewalInterval; label: string }[] = [
  { value: 'monthly', label: 'Monthly' }, { value: 'yearly', label: 'Yearly' }, { value: 'one-time', label: 'One time' },
];
const isInterval = (v: string): v is RenewalInterval => INTERVALS.some((i) => i.value === v);

function minorDigits(currency: string): number {
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2; }
  catch { return 2; }
}

type Outcome = { kind: 'idle' } | { kind: 'pending' } | { kind: 'saved'; renewal: Renewal } | { kind: 'removed'; name: string } | { kind: 'refused'; refusal: Refusal };

function RenewalDialog({ open, renewal, defaultProjectId, projects, offline, onOpenChange }: {
  open: boolean; renewal: Renewal | null; defaultProjectId?: string; projects: ProjectName[]; offline: boolean; onOpenChange: (open: boolean) => void;
}) {
  const store = useStore();
  const now = useNow(60_000);
  useReturnFocus(open, mainRegion);
  const [name, setName] = useState(renewal?.name ?? '');
  const [amount, setAmount] = useState<number | null>(renewal?.amount ?? null);
  const [currency, setCurrency] = useState<string>(renewal?.currency ?? 'USD');
  const [due, setDue] = useState(renewal?.nextDue ?? '');
  const [interval, setRenewInterval] = useState<RenewalInterval>(renewal?.interval ?? 'monthly');
  const [project, setProject] = useState(renewal?.projectId ?? defaultProjectId ?? SHARED);
  const [url, setUrl] = useState(renewal?.urlInferred ? '' : renewal?.url ?? '');
  const [notes, setNotes] = useState(renewal?.notes ?? '');
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });
  const [dueProblem, setDueProblem] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const digits = minorDigits(currency);
  const fields: Record<string, string> = outcome.kind === 'refused' ? outcome.refusal.fields : {};
  // A renewal of a hidden project keeps that project unless the owner picks another; it is never moved to Shared unasked.
  const hiddenProject = project !== SHARED && !projects.some((p) => p.id === project);
  const formRef = useRef<HTMLFormElement>(null);

  const reset = () => {
    setName(''); setAmount(null); setCurrency('USD'); setDue(''); setRenewInterval('monthly'); setProject(defaultProjectId ?? SHARED); setUrl(''); setNotes('');
    setOutcome({ kind: 'idle' }); setDueProblem(null);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (offline || outcome.kind === 'pending') return;
    if (!dayOf(due)) { setDueProblem('Choose the next due date.'); return; }
    setDueProblem(null);
    // An empty amount is sent as missing, so the hub says what it needs in its own words.
    const input: RenewalDraft = { name, currency, nextDue: due, interval, projectId: project === SHARED ? null : project, url, notes };
    if (amount !== null) input.amount = amount;
    if (renewal) input.id = renewal.id;
    setOutcome({ kind: 'pending' });
    try {
      const saved = await portfolioOf(store).saveRenewal(input);
      setOutcome({ kind: 'saved', renewal: saved });
    } catch (e) {
      setOutcome({ kind: 'refused', refusal: refusal((e as Error).message) });
    }
  }

  const title = renewal ? `Change ${renewal.name}` : 'Add a renewal';
  let body: ReactNode;
  if (outcome.kind === 'saved') {
    body = (
      <div className={styles.form}>
        <Alert tone="success" title={`${outcome.renewal.name} saved`}>
          {`${money(outcome.renewal.amount, outcome.renewal.currency)}, next due ${dateWords(outcome.renewal.nextDue, now)}, ${dueWords(outcome.renewal.dueInDays)}.`}
        </Alert>
        <div className={styles.actions}>
          {!renewal && <Button variant="secondary" onClick={reset}>Add another renewal</Button>}
          <Button onClick={() => onOpenChange(false)}>Close</Button>
        </div>
      </div>
    );
  } else if (outcome.kind === 'removed') {
    body = (
      <div className={styles.form}>
        <Alert tone="success" title={`${outcome.name} removed`}>It is no longer listed under renewals.</Alert>
        <div className={styles.actions}><Button onClick={() => onOpenChange(false)}>Close</Button></div>
      </div>
    );
  } else {
    const general = outcome.kind === 'refused' && !Object.keys(fields).length ? outcome.refusal.text : null;
    body = (
      <form ref={formRef} className={styles.form} onSubmit={submit} noValidate aria-label={title}>
        <Input label="Service name" value={name} maxLength={100} autoComplete="off" autoFocus placeholder="For example: Vercel Pro"
          error={fields.name} onChange={(e) => setName(e.target.value)} />
        <MoneyInput label="Amount" value={amount === null ? null : Math.round(amount * 10 ** digits)} currency={currency}
          currencies={[...RENEWAL_CURRENCIES]} quickAdd={[]} min={0} error={fields.amount ?? fields.currency}
          onValueChange={(_, details) => setAmount(details.major)} onCurrencyChange={setCurrency} />
        <div className={styles.field}>
          <DatePicker label="Next due date" value={dayOf(due) ?? undefined} showToday
            onChange={(d) => { setDue(d ? isoDay(d) : ''); setDueProblem(null); }} />
          {(dueProblem ?? fields.nextDue) && <p className={styles.problem}>{dueProblem ?? fields.nextDue}</p>}
        </div>
        <RadioGroup label="How often it renews" options={INTERVALS} value={interval} onValueChange={(v) => { if (isInterval(v)) setRenewInterval(v); }} />
        {fields.interval && <p className={styles.problem}>{fields.interval}</p>}
        <Select label="Project" value={project} onValueChange={setProject}
          options={[{ value: SHARED, label: 'Shared by every project' }, ...projects.map((p) => ({ value: p.id, label: p.name })),
            ...(hiddenProject ? [{ value: project, label: HIDDEN_PROJECT }] : [])]} />
        {fields.projectId && <p className={styles.problem}>{fields.projectId}</p>}
        <Input label="Dashboard / billing URL" value={url} maxLength={500} autoComplete="off" placeholder="https://example.com/billing"
          error={fields.url} onChange={(e) => setUrl(e.target.value)} />
        <Textarea label="Notes" description="Optional." value={notes} rows={2} maxLength={1000} error={fields.notes} onChange={(e) => setNotes(e.target.value)} />
        {general && <p className={styles.problem} role="alert">{`The renewal was not saved. ${general}`}</p>}
        {outcome.kind === 'refused' && !general && <p className="sr-only" role="alert">{`The renewal was not saved. ${outcome.refusal.text}`}</p>}
        <div className={styles.actions}>
          {renewal && (
            <ConfirmMorph className={styles.remove} label="Remove renewal" prompt={`Remove ${renewal.name}?`} confirmLabel="Remove" cancelLabel="Keep it"
              pendingLabel="Removing" doneLabel="Removed" disabled={offline}
              onConfirm={async () => {
                setRemoveError(null);
                try {
                  await portfolioOf(store).removeRenewal(renewal.id);
                } catch (e) {
                  setRemoveError((e as Error).message);
                  throw e;
                }
                setOutcome({ kind: 'removed', name: renewal.name });
              }} />
          )}
          <Button type="submit" loading={outcome.kind === 'pending'} disabled={offline}>{renewal ? 'Save changes' : 'Save renewal'}</Button>
        </div>
        {removeError && <p className={styles.problem} role="alert">{`The renewal was not removed. ${removeError}`}</p>}
        {offline && <p className={styles.note}>Reconnect to the hub to save renewals.</p>}
      </form>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* The dialog hears Escape before an open calendar or currency list can claim it, so it waits while one is open:
          that Escape closes only the top layer, and the next one closes the dialog. */}
      <DialogContent className={styles.dialog} title={title} aria-describedby={undefined}
        onEscapeKeyDown={(event) => { if (formRef.current?.querySelector(OPEN_POPUP)) event.preventDefault(); }}>{body}</DialogContent>
    </Dialog>
  );
}
