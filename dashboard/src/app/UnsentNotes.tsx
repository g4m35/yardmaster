import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { clip, shortTitle } from '@/lib/format';
import { dropUnsentNote, updateUnsentNote, useUnsentNotes, type UnsentNote } from '@/lib/notes';
import { linkOf } from '@/lib/store';
import { useAction } from './action';
import { useHub, useStore } from './hub';
import styles from './UnsentNotes.module.css';

/** Notes that did not reach a task that was tried again, all of them or one task's. */
export function UnsentNotes({ taskId }: { taskId?: string }) {
  const notes = useUnsentNotes().filter((n) => !taskId || n.id === taskId);
  if (!notes.length) return null;
  return <div className={styles.notes}>{notes.map((n) => <Unsent key={n.id} note={n} />)}</div>;
}

/** One alert that turns from the problem into the confirmation in place, so nothing jumps. */
function Unsent({ note: n }: { note: UnsentNote }) {
  const store = useStore();
  const offline = useHub((s) => linkOf(s) === 'offline');
  const [state, run] = useAction();
  const name = shortTitle(n.title, 60);
  const send = () => run(async () => {
    try {
      await store.act('task.control', { id: n.id, action: 'redirect', note: n.note, by: 'dashboard' });
      updateUnsentNote(n.id, { sent: true });
    } catch (e) {
      // The new reason replaces the old one in the same alert.
      updateUnsentNote(n.id, { error: (e as Error).message });
    }
  });
  if (n.sent) {
    return <Alert tone="success" title={`Your note reached “${name}”`} onDismiss={() => dropUnsentNote(n.id)}>{`Sent: “${clip(n.note, 300)}”`}</Alert>;
  }
  return (
    <Alert tone="danger" title={`“${name}” was tried again without your note`} onDismiss={() => dropUnsentNote(n.id)}>
      <span className={styles.text}>{`Your note did not arrive: “${clip(n.note, 300)}” ${n.error}`}</span>
      <Button size="sm" variant="secondary" disabled={offline} loading={state.status === 'pending'} onClick={send}>Send the note again</Button>
    </Alert>
  );
}
