import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUpFromLine, CircleAlert, CircleCheck, CircleHelp, CircleX, CreditCard, Ellipsis, MessageCircle, TriangleAlert, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/arc/button/button';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@/components/arc/popover/popover';
import { Textarea } from '@/components/arc/textarea/textarea';
import { hasNeedAction, NATIVE_GUIDANCE, takesGuidance, type NeedItem } from '@/lib/derive';
import { clearSent, takeDraft, useDraft } from '@/lib/drafts';
import { featuresOf } from '@/lib/features';
import { duration, shortTitle } from '@/lib/format';
import { runLater, undo, useWaiting } from '@/lib/later';
import { CHAT_LINK_SCHEMES, portfolioOf, safeLink } from '@/lib/portfolio';
import { choosePanel } from '@/lib/panels';
import { go } from '@/lib/route';
import { holdsUp, type TurnItem } from '@/lib/turn';
import type { AttentionItem } from '@/lib/types';
import type { DeliverResult } from '../../../src/deliver-types';
import { useAction, type ActionState } from './action';
import { useHub, useStore } from './hub';
import { openProject } from './ProjectParts';
import { CancelTask } from './NeedRow';
import { readFinishedAgain } from './useTurn';
import { focusAfterRemoval } from './focus';
import { useArmed } from './approve';
import styles from './TurnRow.module.css';

export const YOU_DECIDE = 'Decide this yourself. Choose the simplest option that is easy to change later, and say in your summary what you chose and why.';

interface RowProps { first: boolean; offline: boolean; now: number; /** On a project's own page its name is said once, at the top. */ named?: boolean }

type Tone = 'success' | 'warning' | 'danger' | 'info';
/** The kind of thing, so the list can be scanned without reading it. */
function signOf(item: TurnItem): { icon: LucideIcon; tone: Tone } {
  if (item.kind === 'deliver') return { icon: ArrowUpFromLine, tone: item.work.problem ? 'danger' : 'info' };
  if (item.kind === 'task') {
    if (item.need.kind === 'approval') return { icon: CircleCheck, tone: 'success' };
    return item.need.kind === 'question' || item.need.kind === 'place' ? { icon: CircleHelp, tone: 'warning' } : { icon: CircleX, tone: 'danger' };
  }
  if (item.kind === 'open' && item.chat) return { icon: MessageCircle, tone: item.chat.state === 'error' ? 'danger' : 'warning' };
  if (item.kind === 'open' && item.view) return { icon: CreditCard, tone: 'warning' };
  return { icon: TriangleAlert, tone: item.urgent ? 'danger' : 'warning' };
}

export function TurnRow({ item, ...row }: { item: TurnItem } & RowProps) {
  switch (item.kind) {
    case 'task': return <TaskRow item={item} {...row} />;
    case 'deliver': return <DeliverRow item={item} {...row} />;
    case 'fix': return <FixRow item={item} {...row} />;
    case 'open': return <OpenRow item={item} {...row} />;
  }
}

/** What is going on at the left, the one thing that solves it at the right; stacked on a phone. */
function Layout({ item, named = true, onOpen, notes, action, more, children, error }: {
  item: TurnItem; named?: boolean; /** The title leads to the details. */ onOpen?: () => void; notes?: React.ReactNode; action: React.ReactNode; more?: React.ReactNode; children?: React.ReactNode; error?: ActionState;
}) {
  const { icon: Icon, tone } = signOf(item);
  const row = useRef<HTMLLIElement>(null), used = useRef(false);
  // Once its work is done the row leaves; focus goes on to the next one instead of the top of the page (NeedRow does the same).
  useLayoutEffect(() => {
    const node = row.current;
    return () => { const active = document.activeElement; if (node?.contains(active) || (node && used.current && (!active || active === document.body))) focusAfterRemoval(node); };
  }, []);
  return (
    <li ref={row} className={styles.row} onClick={() => { used.current = true; }} {...(item.kind === 'task' && item.need.kind === 'approval' ? { 'data-approve-for': item.need.id } : {})}>
      <Icon size={19} strokeWidth={1.85} aria-hidden="true" className={styles.sign} data-tone={tone} />
      <div className={styles.copy}>
        {named && item.project && <p className={styles.project}>{item.project}</p>}
        <h3 className={styles.title}>{onOpen ? <button type="button" className={styles.titleButton} onClick={onOpen}>{item.title}</button> : item.title}</h3>
        {item.text && <p className={styles.text}>{item.text}</p>}
        {notes}
        {error?.status === 'error' && <p className={styles.error} role="alert">{error.error}</p>}
      </div>
      <div className={styles.side}>{action}{more}</div>
      {children ? <div className={styles.wide}>{children}</div> : null}
    </li>
  );
}

/** The other things that can be done, behind one button, so that a row has one obvious choice. */
function More({ about, children }: { about: string; children: React.ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild><Button variant="ghost" className={styles.dots} aria-label={`More for ${about}`}><Ellipsis size={18} aria-hidden="true" /></Button></PopoverTrigger>
      <PopoverContent className={styles.menu} align="end" aria-label={`More for ${about}`}>{children}</PopoverContent>
    </Popover>
  );
}
function MenuItem({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return <PopoverClose asChild><button type="button" className={styles.menuItem} onClick={onClick}>{children}</button></PopoverClose>;
}

function Proof({ row, now }: { row: AttentionItem | undefined; now: number }) {
  const blocks = holdsUp(row?.blocks);
  const checked = row?.proof ? [row.proof.checks && 'Checks passed', row.proof.review && 'reviewed by another agent'].filter(Boolean).join(', ') : null;
  const facts = [blocks, row?.since ? `Waiting ${duration(now - row.since)}` : null].filter(Boolean).join(' · ');
  if (checked === null && !facts) return null;
  return (
    <p className={styles.notes}>
      {checked !== null && <span className={styles.proof} data-ok={!!checked || undefined}>
        {!checked && <CircleAlert size={15} aria-hidden="true" />}{checked ? checked[0]!.toUpperCase() + checked.slice(1) : 'Only the agent itself checked this'}
      </span>}
      {facts && <span>{facts}</span>}
    </p>
  );
}

type Asking = 'answer' | 'change' | 'hint';
const ASK: Record<Asking, { label: string; send: string; done: string }> = {
  answer: { label: 'Your answer', send: 'Send answer', done: 'Answer sent' },
  change: { label: 'What should be different?', send: 'Send it back', done: 'Sent back' },
  hint: { label: 'What should it do differently?', send: 'Try again with this', done: 'Trying again' },
};

function TaskRow({ item, first, offline, now, named }: { item: Extract<TurnItem, { kind: 'task' }> } & RowProps) {
  const store = useStore();
  const { need } = item;
  const row = useHub((s) => s.board?.attention.find((a) => a.id === need.id));
  const [asking, setAsking] = useState<Asking | null>(null);
  const [state, run] = useAction();
  const adding = useWaiting(need.id);
  const armed = useArmed(need.id);
  const control = (params: Record<string, unknown>) => run(async () => {
    await store.act('task.control', { id: need.id, by: 'dashboard', ...params });
    if (params.action === 'retry') featuresOf(store).retried(need.id);
    featuresOf(store).acted();
  });
  const open = () => go({ view: 'overview', task: need.id, entry: null });
  const add = () => runLater(need.id, () => void control({ action: 'approve', expectedCommit: need.headSha ?? undefined }));
  const primary = first && !asking ? 'primary' : 'secondary';
  const off = offline || state.status === 'pending' || state.status === 'done';
  const busy = state.status === 'pending';
  const answers = need.kind === 'question' && takesGuidance(need);
  const button = (label: string, done: string, onClick: () => void) => (
    <Button variant={off ? 'secondary' : primary} disabled={off} loading={busy} onClick={onClick} data-item={need.id}>{state.status === 'done' ? done : label}</Button>
  );
  const action = adding ? <Undo id={need.id} />
    : !hasNeedAction(need) ? <Button variant="secondary" onClick={open} data-item={need.id}>Open</Button>
    : answers ? (asking || state.status === 'done' ? null : <Button variant={primary} disabled={offline} onClick={() => setAsking('answer')} data-item={need.id}>Answer</Button>)
    : need.kind === 'approval' ? <Button variant={off ? 'secondary' : primary} disabled={off} loading={busy} onClick={add} data-item={need.id} data-approve={need.id} aria-keyshortcuts="A">{state.status === 'done' ? 'Approved' : 'Approve'}</Button>
    : need.kind === 'place' ? button('Allow it to run there', 'Allowed', () => void control({ action: 'approve', place: true }))
    : need.kind === 'scope' ? <Button variant={primary} onClick={() => { choosePanel(need.id, 'change'); open(); }} data-item={need.id}>Review the change</Button>
    : button('Try again', 'Trying again', () => void control({ action: 'retry' }));
  return (
    <Layout item={item} named={named} onOpen={open} error={state} notes={<><Proof row={row} now={now} />{armed && <p className={styles.notes} role="status">Press A again, or Enter, to approve.</p>}</>} action={state.status === 'done' && answers ? <span className={styles.undo} role="status">Answer sent</span> : action}
      more={!adding && !asking && <More about={shortTitle(need.title)}>
        <MenuItem onClick={open}>See the details</MenuItem>
        {need.kind === 'approval' && need.headSha && !need.native && <MenuItem onClick={() => setAsking('change')}>Ask for a change</MenuItem>}
        {(need.kind === 'failure' || need.kind === 'stuck' || need.kind === 'other') && !need.native && <MenuItem onClick={() => setAsking('hint')}>Give it a hint</MenuItem>}
        <div className={styles.menuEnd}><CancelTask id={need.id} disabled={offline} /></div>
      </More>}>
      {need.native && takesGuidance({ status: need.status }) ? <p className={styles.text}>{NATIVE_GUIDANCE}</p> : asking && <Ask need={need} asking={asking} offline={offline} state={state} onClose={() => setAsking(null)}
        onSend={async (note) => {
          const sent = await (asking === 'change' ? run(async () => { await store.act('task.requestChanges', { id: need.id, commit: need.headSha, note }); featuresOf(store).acted(); })
            : control({ action: asking === 'answer' ? 'redirect' : 'retry', note }));
          if (sent) setAsking(null);
          return sent;
        }} />}
    </Layout>
  );
}

/** Takes the focus of the button it replaces, so it can be reached in time with a keyboard too. */
function Undo({ id }: { id: string }) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!document.activeElement || document.activeElement === document.body) button.current?.focus({ preventScroll: true }); }, []);
  return <span className={styles.undo} role="status">Approved. You add it to the project next. <Button ref={button} variant="secondary" onClick={() => undo(id)}>Undo</Button></span>;
}

/** One box for words to the agent. For a question, the owner may also leave the choice to it. */
function Ask({ need, asking, offline, state, onSend, onClose }: { need: NeedItem; asking: Asking; offline: boolean; state: ActionState; onSend: (note: string) => Promise<boolean>; onClose: () => void }) {
  const key = `${asking === 'answer' ? 'answer' : 'guide'}:${need.id}`;
  const [text, setText] = useDraft(key);
  const [sending, setSending] = useState<'text' | 'decide' | null>(null);
  const words = ASK[asking];
  const send = async (note: string, by: 'text' | 'decide') => {
    setSending(by);
    const sent = takeDraft(key);
    if (await onSend(note) && by === 'text') clearSent(sent);
    setSending(null);
  };
  const submit = (event: FormEvent) => { event.preventDefault(); if (text.trim()) void send(text.trim(), 'text'); };
  const off = offline || state.status === 'pending';
  return (
    <form className={styles.ask} onSubmit={submit}>
      <Textarea label={words.label} data-note={need.id} value={text} rows={2} maxLength={3000} autoFocus onChange={(e) => setText(e.target.value)} />
      <div className={styles.askActions}>
        <Button type="submit" disabled={off || !text.trim()} variant={text.trim() ? 'primary' : 'secondary'} loading={sending === 'text'}>{words.send}</Button>
        {asking === 'answer' && <Button type="button" variant="secondary" disabled={off} loading={sending === 'decide'} onClick={() => void send(YOU_DECIDE, 'decide')}>You decide</Button>}
        <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
      </div>
    </form>
  );
}

function DeliverRow({ item, first, offline, named }: { item: Extract<TurnItem, { kind: 'deliver' }> } & RowProps) {
  const store = useStore();
  const [state, run] = useAction();
  const [result, setResult] = useState<DeliverResult | null>(null);
  const { work } = item, github = work.way === 'pull_request';
  const send = () => void run(async () => {
    try { setResult(await store.act<DeliverResult>('work.deliver', { projectId: work.projectId })); featuresOf(store).acted(); } finally { readFinishedAgain(); }
  });
  const url = safeLink(result?.url);
  return (
    <Layout item={item} named={named} error={state.status === 'error' && state.error === work.problem ? undefined : state}
      notes={<p className={styles.notes}>{result?.state === 'sending' ? 'Still sending. You can leave this page.' : github ? 'Opens one pull request on GitHub. Nothing goes live yet.' : 'Updates your project folder on your main computer.'}</p>}
      action={url ? <a className={styles.link} href={url} target="_blank" rel="noreferrer noopener">Open on GitHub</a>
        : <Button variant={first && state.status !== 'done' ? 'primary' : 'secondary'} disabled={offline || state.status === 'done'} loading={state.status === 'pending'} onClick={send} data-item={item.id}>
          {state.status === 'done' ? (result?.state === 'sending' ? 'Sending' : result?.state === 'nothing' ? 'Nothing to send' : 'Sent') : work.problem ? 'Try again' : github ? 'Send to GitHub' : 'Add to project'}
        </Button>} />
  );
}

/** One press starts the work that fixes it, with no form between. */
function FixRow({ item, first, offline, named }: { item: Extract<TurnItem, { kind: 'fix' }> } & RowProps) {
  const store = useStore();
  const [state, run] = useAction();
  const started = useRef<string | null>(null);
  const fix = () => void run(async () => {
    const title = item.request.split('\n')[0]!;
    const r = await store.act<{ created: { id: string }[]; duplicates: { existing: string }[] }>('task.add', { projectId: item.yardProjectId, tasks: [{ title, prompt: item.request }], createdBy: 'dashboard' });
    started.current = r.created[0]?.id ?? r.duplicates[0]?.existing ?? null;
  });
  return (
    <Layout item={item} named={named} error={state}
      action={state.status === 'done' && started.current
        ? <Button variant="secondary" onClick={() => go({ view: 'overview', task: started.current, entry: null })}>View progress</Button>
        : <Button variant={first ? 'primary' : 'secondary'} disabled={offline} loading={state.status === 'pending'} onClick={fix} data-item={item.id}>Fix with an agent</Button>}
      more={<More about={item.title}><MenuItem onClick={() => openProject(item.portfolioId)}>See the project</MenuItem></More>} />
  );
}

function OpenRow({ item, first, named }: { item: Extract<TurnItem, { kind: 'open' }> } & RowProps) {
  const store = useStore();
  const href = safeLink(item.url, item.chat ? CHAT_LINK_SCHEMES : undefined);
  const inside = () => {
    if (item.view) { void portfolioOf(store).readRenewals(); go({ view: item.view, task: null, entry: null }); }
    else if (item.portfolioId) openProject(item.portfolioId);
  };
  return (
    <Layout item={item} named={named} action={href
      ? <a className={styles.link} data-item={item.id} href={href} target="_blank" rel="noreferrer noopener">{item.chat ? 'Open the chat' : 'Open'}</a>
      : item.view || item.portfolioId ? <Button variant={first ? 'primary' : 'secondary'} onClick={inside} data-item={item.id}>{item.view ? 'See the bill' : 'Open'}</Button> : null} />
  );
}
