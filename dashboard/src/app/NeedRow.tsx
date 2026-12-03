import { useState } from 'react';
import { Badge, type BadgeTone } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { ConfirmMorph } from '@/components/arc/confirm-morph/confirm-morph';
import { Textarea } from '@/components/arc/textarea/textarea';
import type { NeedItem } from '@/lib/derive';
import { draft, setDraft } from '@/lib/drafts';
import { clip, shortTitle } from '@/lib/format';
import { choosePanel, type Panel } from '@/lib/panels';
import { go, useRoute } from '@/lib/route';
import type { HubStore } from '@/lib/store';
import type { AttentionKind, TaskStatus } from '@/lib/types';
import { useAction } from './action';
import { useArmed } from './approve';
import { useStore } from './hub';
import styles from './NeedRow.module.css';

export const KIND: Record<AttentionKind, { label: string; tone: BadgeTone }> = {
  question: { label: 'Question', tone: 'warning' },
  approval: { label: 'Ready to merge', tone: 'info' },
  scope: { label: 'Changed other files', tone: 'warning' },
  failure: { label: 'Stopped', tone: 'danger' },
  stuck: { label: 'Stuck', tone: 'danger' },
  other: { label: 'Needs you', tone: 'warning' },
};

/**
 * Restart with the owner's words. A stopped task takes them as guidance and goes back in the queue; a running agent
 * restarts with them and keeps its work; a task that gave up is first put back in the queue.
 */
export async function restartWithNote(store: HubStore, id: string, status: TaskStatus, note: string) {
  const text = note.trim();
  if (!text) return store.act('task.control', { id, action: 'retry', by: 'dashboard' });
  if (status === 'failed' || status === 'canceled') await store.rpc('task.control', { id, action: 'retry', by: 'dashboard' });
  return store.act('task.control', { id, action: 'redirect', note: text, by: 'dashboard' });
}

export function NeedRow({ item, primary, disabled }: { item: NeedItem; primary: boolean; disabled: boolean }) {
  const route = useRoute();
  const open = (panel?: Panel) => { if (panel) choosePanel(item.id, panel); go({ ...route, task: item.id, entry: null }); };
  const kind = KIND[item.kind];
  return (
    <li className={styles.need} data-kind={item.kind}>
      <div className={styles.head}>
        <Badge size="sm" tone={kind.tone}>{item.status === 'failed' ? 'Failed' : kind.label}</Badge>
        <button type="button" className={styles.title} data-item={item.id} onClick={() => open()}>{shortTitle(item.title)}</button>
      </div>
      {item.kind === 'question'
        ? <Answer item={item} primary={primary} disabled={disabled} />
        : item.kind === 'approval'
          ? <Approve item={item} primary={primary} disabled={disabled} onRead={() => open('change')} />
          : <Retry item={item} primary={primary} disabled={disabled} onReview={() => open('change')} />}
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

/** The question, the box for the answer right under it, and the one button that sends it. */
export function Answer({ item, primary, disabled }: { item: NeedItem; primary: boolean; disabled: boolean }) {
  const store = useStore();
  const key = 'answer:' + item.id;
  const [text, setText] = useState(() => draft(key));
  const [state, run] = useAction();
  const send = () => run(async () => { await restartWithNote(store, item.id, item.status, text); setDraft(key, ''); });
  const running = item.status === 'running';
  return (
    <>
      <blockquote className={styles.question}>{item.question || clip(item.why, 600)}</blockquote>
      <Textarea label="Your answer" data-note={item.id} value={text} rows={2} maxLength={4000}
        description={running ? 'The agent restarts with your answer and keeps its work so far.' : 'The task goes back in the queue with your answer.'}
        onChange={(e) => { setText(e.target.value); setDraft(key, e.target.value); }} />
      {state.status === 'error' && <Failed error={state.error} />}
      <div className={styles.actions}>
        <Button variant={primary ? 'primary' : 'secondary'} disabled={disabled || !text.trim()} loading={state.status === 'pending'} onClick={send}>
          {state.status === 'done' ? 'Answer sent' : 'Answer and restart'}
        </Button>
        <CancelTask id={item.id} disabled={disabled} />
      </div>
    </>
  );
}

export function Approve({ item, primary, disabled, onRead }: { item: NeedItem; primary: boolean; disabled: boolean; onRead?: () => void }) {
  const store = useStore();
  const [state, run] = useAction();
  const armed = useArmed(item.id);
  return (
    <>
      <Why text={item.why} />
      {state.status === 'error' && <Failed error={state.error} />}
      <div className={styles.actions} data-approve-for={item.id}>
        <Button variant={primary ? 'primary' : 'secondary'} data-approve={item.id} aria-keyshortcuts="A" disabled={disabled || state.status === 'done'} loading={state.status === 'pending'}
          onClick={() => run(() => store.act('task.control', { id: item.id, action: 'approve', by: 'dashboard' }))}>
          {state.status === 'done' ? 'Approved, merging' : 'Approve and merge'}
        </Button>
        {onRead && <Button variant="secondary" onClick={onRead}>Read the change</Button>}
        <CancelTask id={item.id} disabled={disabled} />
      </div>
      <p className={styles.hint} role="status">{armed ? 'Press A again, or Enter, to approve and merge.' : ''}</p>
    </>
  );
}

/** Stopped work: the real reason, then try again, with a note for the next attempt when the owner has one. */
export function Retry({ item, primary, disabled, onReview }: { item: NeedItem; primary: boolean; disabled: boolean; onReview: () => void }) {
  const store = useStore();
  const key = 'note:' + item.id;
  const [text, setText] = useState(() => draft(key));
  const [noting, setNoting] = useState(() => !!draft(key));
  const [state, run] = useAction();
  const retry = () => run(async () => { await restartWithNote(store, item.id, item.status, noting ? text : ''); setDraft(key, ''); });
  const label = state.status === 'done' ? 'Queued again' : noting && text.trim() ? 'Try again with this note' : 'Try again';
  return (
    <>
      <Why text={item.why} />
      {noting && (
        <Textarea label="Note for the next attempt" data-note={item.id} value={text} rows={2} maxLength={4000} autoFocus
          onChange={(e) => { setText(e.target.value); setDraft(key, e.target.value); }} />
      )}
      {state.status === 'error' && <Failed error={state.error} />}
      <div className={styles.actions}>
        {item.kind === 'scope' && <Button variant={primary ? 'primary' : 'secondary'} onClick={onReview}>Review allowed files</Button>}
        <Button variant={primary && item.kind !== 'scope' ? 'primary' : 'secondary'} disabled={disabled || state.status === 'done'} loading={state.status === 'pending'} onClick={retry}>{label}</Button>
        {!noting && <Button variant="ghost" onClick={() => setNoting(true)}>Add a note</Button>}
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
