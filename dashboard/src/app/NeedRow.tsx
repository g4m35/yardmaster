import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Badge, type BadgeTone } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { ConfirmMorph } from '@/components/arc/confirm-morph/confirm-morph';
import { Textarea } from '@/components/arc/textarea/textarea';
import { hasNeedAction, NATIVE_GUIDANCE, takesGuidance, type NeedItem } from '@/lib/derive';
import { clearSent, takeDraft, useDraft } from '@/lib/drafts';
import { clip, shortTitle } from '@/lib/format';
import { featuresOf } from '@/lib/features';
import { choosePanel, type Panel } from '@/lib/panels';
import { printable } from '@/lib/printable';
import { go, useRoute } from '@/lib/route';
import { summariesOf } from '@/lib/summaries';
import type { AttentionKind } from '@/lib/types';
import { useAction } from './action';
import { useArmed } from './approve';
import { Screenshot } from './FeatureParts';
import { focusAfterRemoval } from './focus';
import { useStore } from './hub';
import { Term } from './Term';
import styles from './NeedRow.module.css';

export const KIND: Record<AttentionKind, { label: string; tone: BadgeTone }> = {
  question: { label: 'Question', tone: 'warning' },
  approval: { label: 'Ready to merge', tone: 'info' },
  scope: { label: 'Changed other files', tone: 'warning' },
  failure: { label: 'Stopped', tone: 'danger' },
  stuck: { label: 'Stuck', tone: 'danger' },
  other: { label: 'Needs you', tone: 'warning' },
  place: { label: 'Where it may run', tone: 'warning' },
};

/**
 * One thing waiting on the owner with its controls in place. Work and Features show the same row, so answers, notes,
 * drafts and the two-press approval behave the same on both. On Features (`plain`) approval leads with what approving
 * does, the agent's summary and the screenshot, says "Approve" and keeps the code one press away; `head` is off when
 * the feature row above already names the work.
 */
export function NeedRow({ item, primary, disabled, plain = false, head = true, screenshot = false }: {
  item: NeedItem; primary: boolean; disabled: boolean; plain?: boolean; head?: boolean; screenshot?: boolean;
}) {
  const route = useRoute();
  const open = (panel?: Panel) => { if (panel) choosePanel(item.id, panel); go({ ...route, task: item.id, entry: null, feature: null }); };
  const kind = KIND[item.kind];
  const nativeQuestion = item.kind === 'question' && item.native && takesGuidance({ status: item.status });
  const label = item.status === 'failed' ? 'Failed'
    : item.kind === 'approval' ? (plain ? 'Ready for your OK' : <>Ready to <Term word="merge">merge</Term></>) : kind.label;
  const rowRef = useRef<HTMLLIElement>(null);
  // A control used here (by click, Enter or the A key) is disabled once its work is done, and a browser then drops focus
  // to the page body before the row leaves; the row remembers it was used so focus still moves on.
  const used = useRef(false);
  // Runs before the row leaves the page, while focus is still inside it.
  useLayoutEffect(() => {
    const row = rowRef.current;
    return () => {
      const active = document.activeElement;
      if (row?.contains(active) || (row && used.current && (!active || active === document.body))) focusAfterRemoval(row);
    };
  }, []);
  return (
    <li ref={rowRef} className={styles.need} data-kind={item.kind} onClick={() => { used.current = true; }}>
      {head ? (
        <div className={styles.head}>
          <Badge size="sm" tone={kind.tone}>{label}</Badge>
          <button type="button" className={styles.title} data-item={item.id} onClick={() => open()}>{shortTitle(item.title)}</button>
        </div>
      ) : null}
      {item.kind === 'question' && takesGuidance(item)
        ? <Answer item={item} primary={primary} disabled={disabled} />
        : item.kind === 'approval'
          ? <Approve item={item} primary={primary} disabled={disabled} onRead={() => open('change')} plain={plain} screenshot={screenshot} />
          : item.kind === 'place'
            ? <AgreePlace item={item} primary={primary} disabled={disabled} onRead={() => open('details')} />
          : !hasNeedAction(item)
            ? <Why text={item.question ?? ''} />
            : <Retry item={item} primary={primary} disabled={disabled} foldNote />}
      {nativeQuestion && <Why text={NATIVE_GUIDANCE} />}
    </li>
  );
}

function Why({ text }: { text: string }) {
  if (!text) return null;
  return <p className={styles.why}>{clip(text, 600)}</p>;
}

function Failed({ error }: { error: string }) {
  return <p className={styles.error} role="alert">{error}</p>;
}

/**
 * The question, the box for the answer right under it, and the one button that sends it. The answer is guidance, one
 * call, so it is offered only while the hub acts on guidance; a task that failed with a question is tried again instead.
 */
export function Answer({ item, primary, disabled }: { item: NeedItem; primary: boolean; disabled: boolean }) {
  const store = useStore();
  const key = 'answer:' + item.id;
  const [text, setText] = useDraft(key);
  const [state, run] = useAction();
  const send = () => { const sent = takeDraft(key); return run(async () => { await store.act('task.control', { id: item.id, action: 'redirect', note: sent.text.trim(), by: 'dashboard' }); clearSent(sent); featuresOf(store).acted(); }); };
  const running = item.status === 'running';
  // Filled only while it can be pressed: a disabled filled button would be the page's one primary action.
  const off = disabled || !text.trim();
  return (
    <>
      <blockquote className={styles.question}>{item.question || clip(item.why, 600)}</blockquote>
      <Textarea label="Your answer" data-note={item.id} value={text} rows={2} maxLength={4000}
        description={running ? 'The agent restarts with your answer and keeps its work so far.' : 'The task goes back in the queue with your answer.'}
        onChange={(e) => setText(e.target.value)} />
      {state.status === 'error' && <Failed error={state.error} />}
      <div className={styles.actions}>
        <Button variant={primary && !off ? 'primary' : 'secondary'} disabled={off} loading={state.status === 'pending'} onClick={send}>
          {state.status === 'done' && !text ? 'Answer sent' : 'Answer and restart'}
        </Button>
        <CancelTask id={item.id} disabled={disabled} />
      </div>
    </>
  );
}

export function Approve({ item, primary, disabled, onRead, plain = false, screenshot = false }: {
  item: NeedItem; primary: boolean; disabled: boolean; onRead?: () => void; plain?: boolean; screenshot?: boolean;
}) {
  const store = useStore();
  const [state, run] = useAction();
  const armed = useArmed(item.id);
  const done = state.status === 'done';
  return (
    <>
      {plain ? (
        <>
          <p className={styles.why}>Approving adds this finished work to your project.</p>
          <AgentSummary id={item.id} head={item.headSha ?? null} />
          {screenshot && <Screenshot taskId={item.id} large alt={`Screenshot of ${shortTitle(item.title)}`} />}
        </>
      ) : <Why text={item.why} />}
      {state.status === 'error' && <Failed error={state.error} />}
      <div className={styles.actions} data-approve-for={item.id}>
        <Button variant={primary && !disabled && !done ? 'primary' : 'secondary'} data-approve={item.id} aria-keyshortcuts="A" disabled={disabled || done} loading={state.status === 'pending'}
          onClick={() => run(async () => { await store.act('task.control', { id: item.id, action: 'approve', by: 'dashboard', expectedCommit: item.headSha ?? undefined }); featuresOf(store).acted(); })}>
          {plain ? (done ? 'Approved' : 'Approve') : (done ? 'Approved, merging' : 'Approve and merge')}
        </Button>
        {onRead && <Button variant={plain ? 'ghost' : 'secondary'} onClick={onRead}>{plain ? 'See the code changes' : 'Read the change'}</Button>}
        <CancelTask id={item.id} disabled={disabled} />
      </div>
      <p className={styles.hint} role="status">{armed ? (plain ? 'Press A again, or Enter, to approve.' : 'Press A again, or Enter, to approve and merge.') : ''}</p>
    </>
  );
}

/**
 * An agent on a joined computer wants work done on another one. Agreeing lets it start there. The finished change still
 * goes through the usual checks and approval. `prompt` is shown whole, because it is what the owner agrees to.
 */
export function AgreePlace({ item, primary, disabled, prompt, files, onRead }: { item: NeedItem; primary: boolean; disabled: boolean; prompt?: string | null; files?: string[]; onRead?: () => void }) {
  const store = useStore();
  const [state, run] = useAction();
  const done = state.status === 'done';
  return (
    <>
      <Why text={printable(item.why)} />
      {prompt && <blockquote className={styles.question}>{printable(prompt)}</blockquote>}
      {files && files.length > 0 && <p className={styles.why}>Files: {printable(files.join(', '))}</p>}
      {state.status === 'error' && <Failed error={state.error} />}
      <div className={styles.actions}>
        <Button variant={primary && !disabled && !done ? 'primary' : 'secondary'} disabled={disabled || done} loading={state.status === 'pending'}
          onClick={() => run(async () => { await store.act('task.control', { id: item.id, action: 'approve', place: true, by: 'dashboard' }); featuresOf(store).acted(); })}>
          {done ? 'Allowed' : 'Let it run there'}
        </Button>
        {onRead && <Button variant="secondary" onClick={onRead}>Read the request</Button>}
        <CancelTask id={item.id} disabled={disabled} />
      </div>
    </>
  );
}

/**
 * What the agent says it did, from the task's own record, read once per task and commit for every row that shows it.
 * It only adds to the row, so a task without one, or a read that fails, shows nothing; the approve control does not
 * wait for it.
 */
function AgentSummary({ id, head }: { id: string; head: string | null }) {
  const store = useStore();
  const reads = summariesOf(store);
  const [summary, setSummary] = useState<string | null>(() => reads.cached(id, head) ?? null);
  useEffect(() => {
    let live = true;
    const read = reads.want(id, head);
    read.promise.then((text) => { if (live) setSummary(text); });
    return () => { live = false; read.release(); };
  }, [reads, id, head]);
  if (!summary) return null;
  return <p className={styles.summary}><span className={styles.summaryLabel}>What the agent did: </span>{clip(summary, 600)}</p>;
}

/**
 * Stopped work: the real reason, an optional note for the next attempt, and one call that queues it again with the
 * note (the hub applies both or neither). The box shares its draft with the task's guidance box, so words typed after
 * the task is queued again are still there in its detail. A native handoff takes no note: the hub refuses it.
 */
export function Retry({ item, primary, disabled, foldNote = false, onReview }: {
  item: NeedItem; primary: boolean; disabled: boolean; foldNote?: boolean; onReview?: () => void;
}) {
  const store = useStore();
  const key = 'guide:' + item.id;
  const [text, setText] = useDraft(key);
  const [state, run] = useAction();
  const [noteOpen, setNoteOpen] = useState(false);
  const noteId = useId();
  const notes = !item.native;
  const showNote = notes && (!foldNote || noteOpen || Boolean(text));
  const review = item.kind === 'scope' ? onReview : undefined;
  const toggleNote = () => {
    if (showNote) setText('');
    setNoteOpen(!showNote);
  };
  const retry = () => {
    const sent = takeDraft(key);
    const note = notes ? sent.text.trim() : '';
    return run(async () => {
      await store.act('task.control', { id: item.id, action: 'retry', by: 'dashboard', ...(note ? { note } : {}) });
      if (notes) clearSent(sent);
      // Queued again is rework in progress: its feature leaves Needs you now, not at the next read of the list.
      featuresOf(store).retried(item.id);
      featuresOf(store).acted();
    });
  };
  return (
    <>
      <Why text={item.native && item.kind === 'question' ? item.question ?? '' : item.why} />
      {showNote && (
        <Textarea id={noteId} label="Retry note (optional)" data-note={item.id} value={text} rows={2} maxLength={4000} autoFocus={noteOpen}
          onFocus={() => setNoteOpen(true)} onChange={(e) => setText(e.target.value)} />
      )}
      {state.status === 'error' && <Failed error={`It was not queued again. ${state.error}`} />}
      <div className={styles.actions}>
        {review && <Button variant={primary ? 'primary' : 'secondary'} onClick={review}>Review allowed files</Button>}
        <Button variant={primary && !review && !disabled && state.status !== 'done' ? 'primary' : 'secondary'} disabled={disabled || state.status === 'done'} loading={state.status === 'pending'} onClick={retry}>
          {state.status === 'done' ? 'Queued again' : 'Try again'}
        </Button>
        {foldNote && notes && (
          <Button type="button" variant="ghost" aria-expanded={showNote} aria-controls={showNote ? noteId : undefined} onClick={toggleNote}>
            {showNote ? 'Remove note' : 'Add a note'}
          </Button>
        )}
        <CancelTask id={item.id} disabled={disabled} />
      </div>
    </>
  );
}

export function CancelTask({ id, disabled }: { id: string; disabled?: boolean }) {
  const store = useStore();
  return (
    <ConfirmMorph className={styles.cancel} label="Cancel task" prompt="Cancel this task?" confirmLabel="Cancel it" cancelLabel="Keep it"
      pendingLabel="Canceling" doneLabel="Canceled" disabled={disabled}
      onConfirm={() => store.act('task.control', { id, action: 'cancel', by: 'dashboard' })} />
  );
}
