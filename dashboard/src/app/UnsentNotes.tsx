import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { clip, shortTitle } from '@/lib/format';
import { discardNote, noteAttempt, noteMissed, noteReached, noteSent, taskStatus, TAKES_NOTES, useUnsentNotes, type UnsentNote } from '@/lib/notes';
import { linkOf } from '@/lib/store';
import type { TaskStatus } from '@/lib/types';
import { useAction } from './action';
import { useHub, useStore } from './hub';
import styles from './UnsentNotes.module.css';

/** Notes that did not reach a task that was tried again, in the project view shown: all of them or one task's. */
export function UnsentNotes({ taskId }: { taskId?: string }) {
  const choice = useHub((s) => s.choice);
  const notes = useUnsentNotes().filter((n) => n.scope === choice && (!taskId || n.taskId === taskId));
  if (!notes.length) return null;
  // Keyed by the note, not the task: a newer note for the same task is a new alert with its own send.
  return <div className={styles.notes}>{notes.map((n) => <Unsent key={n.key} note={n} />)}</div>;
}

/** Why a note cannot be sent to a task in this state, or null when it can. */
function refusal(status: TaskStatus | null): string | null {
  if (status === null || TAKES_NOTES.includes(status)) return null;
  if (status === 'failed') return 'It stopped again, so it cannot take a note now. Try it again from Needs you and add the note there.';
  if (status === 'ready') return 'It finished this attempt and waits for your approval, so a note no longer changes it.';
  if (status === 'merging') return 'It is being merged, so a note no longer changes it.';
  return 'It has finished, so a note no longer changes it.';
}

/** One alert that turns from the problem into the confirmation in place, so nothing jumps. */
function Unsent({ note: n }: { note: UnsentNote }) {
  const store = useStore();
  const offline = useHub((s) => linkOf(s) === 'offline');
  // Only a board read after the note was kept says where the task is now.
  const status = useHub((s) => s.board && (s.boardAt ?? 0) >= n.keptAt ? taskStatus(s.board, n.taskId) : null);
  const [state, run] = useAction();
  const name = shortTitle(n.title, 60);
  const why = refusal(status);
  const send = () => run(async () => {
    const attempt = noteAttempt();
    try {
      await store.act('task.control', { id: n.taskId, action: 'redirect', note: n.note, by: 'dashboard' });
      noteSent(n.key);
      noteReached(n.taskId, attempt);
    } catch (e) {
      // The new reason replaces the old one in the same alert.
      noteMissed(n.key, (e as Error).message);
    }
  });
  if (n.sent) {
    return <Alert tone="success" title={`Your note reached “${name}”`} onDismiss={() => discardNote(n.key)}>{`Sent: “${clip(n.note, 300)}”`}</Alert>;
  }
  return (
    <Alert tone="danger" title={`“${name}” was tried again without your note`}>
      <span className={styles.text}>{`Your note did not arrive: “${clip(n.note, 300)}” ${why ?? n.error}`}</span>
      <span className={styles.actions}>
        {!why && <Button size="sm" variant="secondary" disabled={offline} loading={state.status === 'pending'} onClick={send}>Send the note again</Button>}
        {/* Alone, it is the alert's one action and lines up with the text like any other. */}
        <Button size="sm" variant={why ? 'secondary' : 'ghost'} onClick={() => discardNote(n.key)}>Discard note</Button>
      </span>
    </Alert>
  );
}
