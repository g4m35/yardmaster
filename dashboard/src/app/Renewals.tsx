import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Alert } from '@/components/arc/alert/alert';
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
import { dateWords, dayOf, dueWords, INTERVAL, isoDay, money, portfolioOf, refusal, type Refusal, type RenewalDraft } from '@/lib/portfolio';
import { RENEWAL_CURRENCIES, type Renewal, type RenewalInterval } from '../../../src/portfolio-types';
import { mainRegion, useReturnFocus } from './focus';
import { useNow, usePortfolio, useStore, useTapSize } from './hub';
import { Term } from './Term';
import styles from './Renewals.module.css';

export interface ProjectName { id: string; name: string }

/** Upcoming renewals in due order, with what they cost each month per currency. Added, changed and removed in a dialog. */
export function Renewals({ offline, projects }: { offline: boolean; projects: ProjectName[] }) {
  const store = useStore();
  const result = usePortfolio((s) => s.renewals);
  const error = usePortfolio((s) => s.renewalsError);
  const now = useNow(60_000);
  const tap = useTapSize();
  // `renewal: null` adds a new one. Each opening is a new session, so a closing dialog keeps its content while it leaves.
  const [dialog, setDialog] = useState<{ open: boolean; renewal: Renewal | null; session: number }>({ open: false, renewal: null, session: 0 });
  const edit = (renewal: Renewal | null) => setDialog((d) => ({ open: true, renewal, session: d.session + 1 }));
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const renewals = result ? [...result.renewals].sort((a, b) => a.nextDue.localeCompare(b.nextDue) || a.name.localeCompare(b.name)) : null;

  const heading = (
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
    body = <EmptyState title="Add a subscription to see when it renews" description="Hosting, domains and other bills you enter here show their next date and what they cost each month."
      action={<Button variant="secondary" disabled={offline} onClick={() => edit(null)}>Add a renewal</Button>} />;
  } else {
    body = (
      <>
        {failed && <p className={styles.problem}>{`Renewals could not be read again. ${failed} Showing what was read last.`}</p>}
        <ul className={styles.list}>
          {renewals.map((r) => (
            <li key={r.id}>
              <button type="button" className={styles.row} data-renewal={r.id} onClick={() => edit(r)} aria-label={`Change ${r.name}`}>
                <span className={styles.main}>
                  <span className={styles.name}>{r.name}</span>
                  <span className={styles.facts}>
                    <span>{INTERVAL[r.interval]}</span>
                    <span>{r.projectId ? names.get(r.projectId) ?? HIDDEN_PROJECT : 'Shared'}</span>
                  </span>
                </span>
                <span className={styles.side}>
                  <span className={styles.amount}>{money(r.amount, r.currency)}</span>
                  <span className={r.dueInDays < 0 ? styles.overdue : styles.due}>{`${dateWords(r.nextDue, now)}, ${dueWords(r.dueInDays)}`}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        {result && result.monthlyTotals.length > 0 && (
          <p className={styles.totals}>
            Each month: {result.monthlyTotals.map((t) => money(Math.round(t.perMonth * 100) / 100, t.currency)).join(' and ')}.{' '}
            <span className={styles.note}>Yearly renewals count as a twelfth; one-time ones are left out. Currencies are not converted.</span>
          </p>
        )}
      </>
    );
  }
  return (
    <section className={styles.section} aria-labelledby="p-renewals-h">
      <div className={styles.head}>
        {heading}
        {renewals && renewals.length > 0 && <Button size={tap} variant="secondary" disabled={offline} onClick={() => edit(null)}>Add a renewal</Button>}
      </div>
      {body}
      {dialog.session > 0 && <RenewalDialog key={dialog.session} open={dialog.open} renewal={dialog.renewal}
        projects={projects} offline={offline} onOpenChange={(open) => { if (!open) setDialog((d) => ({ ...d, open: false })); }} />}
    </section>
  );
}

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

function RenewalDialog({ open, renewal, projects, offline, onOpenChange }: {
  open: boolean; renewal: Renewal | null; projects: ProjectName[]; offline: boolean; onOpenChange: (open: boolean) => void;
}) {
  const store = useStore();
  const now = useNow(60_000);
  useReturnFocus(open, mainRegion);
  const [name, setName] = useState(renewal?.name ?? '');
  const [amount, setAmount] = useState<number | null>(renewal?.amount ?? null);
  const [currency, setCurrency] = useState<string>(renewal?.currency ?? 'USD');
  const [due, setDue] = useState(renewal?.nextDue ?? '');
  const [interval, setRenewInterval] = useState<RenewalInterval>(renewal?.interval ?? 'monthly');
  const [project, setProject] = useState(renewal?.projectId ?? SHARED);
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
    setName(''); setAmount(null); setCurrency('USD'); setDue(''); setRenewInterval('monthly'); setProject(SHARED); setNotes('');
    setOutcome({ kind: 'idle' }); setDueProblem(null);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (offline || outcome.kind === 'pending') return;
    if (!dayOf(due)) { setDueProblem('Choose the next due date.'); return; }
    setDueProblem(null);
    // An empty amount is sent as missing, so the hub says what it needs in its own words.
    const input: RenewalDraft = { name, currency, nextDue: due, interval, projectId: project === SHARED ? null : project, notes };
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
