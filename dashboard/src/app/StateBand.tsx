import { useEffect, useState } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import type { PauseView } from '@/lib/derive';
import { when } from '@/lib/format';
import { linkOf, POLL_MS } from '@/lib/store';
import { useAction } from './action';
import { useHub, useNow, useStore } from './hub';
import { UnsentNotes } from './UnsentNotes';
import styles from './StateBand.module.css';

const QUIET_MS = 8000;

/** What the owner must know before reading anything else: the hub is unreachable, updates stopped, or work is paused. */
export function StateBand({ paused }: { paused: PauseView | null }) {
  const link = useHub(linkOf);
  const boardAt = useHub((s) => s.boardAt);
  const now = useNow(1000);
  // Said once the stream has been quiet a while, so a page that is still connecting does not flash a warning.
  const [quietSince, setQuietSince] = useState<number | null>(null);
  useEffect(() => { setQuietSince(link === 'stale' ? Date.now() : null); }, [link]);
  const quiet = link === 'stale' && quietSince !== null && now - quietSince > QUIET_MS;
  return (
    <div className={styles.band}>
      {link === 'offline' && <Offline />}
      {quiet && boardAt && (
        <Alert tone="warning" title="Live updates are not arriving">
          {`The page reads the hub every ${POLL_MS / 1000} seconds instead. The top bar shows how old the data is.`}
        </Alert>
      )}
      {paused && link !== 'offline' && <Paused paused={paused} now={now} />}
      <UnsentNotes />
    </div>
  );
}

/** The board could not be read. With the stream still open the hub is up but not answering reads, which needs its own words. */
function Offline() {
  const store = useStore();
  const error = useHub((s) => s.boardError);
  const streaming = useHub((s) => s.streamAlive);
  const [state, run] = useAction();
  // The hub's own errors for an unreachable or failing hub already say to run ym doctor; say it once.
  const advice = /ym doctor/.test(error ?? '') ? '' : ' If this lasts, run ym doctor on the hub.';
  return (
    <Alert tone="danger" title={streaming ? 'The hub is not returning your work' : 'The hub stopped answering'}>
      <span className={styles.text}>{error ? error + ' ' : ''}Buttons that change work are off until a read works again. The page tries again every few seconds.{advice}</span>
      <Button size="sm" variant="secondary" loading={state.status === 'pending'} onClick={() => run(() => store.refresh())}>Retry now</Button>
    </Alert>
  );
}

function Paused({ paused, now }: { paused: PauseView; now: number }) {
  const store = useStore();
  const [state, run] = useAction();
  const who = paused.by === 'you' || !paused.by ? 'you' : paused.by;
  const at = paused.since ? ` at ${when(paused.since, now)}` : '';
  const names = paused.all ? 'Every project is paused' : paused.projects.length > 1 ? `${paused.projects.length} projects are paused` : `${paused.projects[0]?.name ?? 'This project'} is paused`;
  // A pause of every project is lifted for every project; a project's own pause only for that project.
  const resume = () => run(() => Promise.all(paused.all ? [store.act('fleet.resume', { projectId: null, by: 'dashboard' })]
    : paused.projects.map((p) => store.act('fleet.resume', { projectId: p.id, by: 'dashboard' }))));
  return (
    <Alert tone="warning" title={names}>
      <span className={styles.text}>Paused by {who}{at}. Nothing new starts until you resume. Work you add waits in the queue.</span>
      {state.status === 'error' && <span className={styles.error} role="alert">{state.error}</span>}
      <Button size="sm" variant="secondary" loading={state.status === 'pending'} onClick={resume}>{paused.all ? 'Resume all projects' : paused.projects.length > 1 ? 'Resume projects' : 'Resume project'}</Button>
    </Alert>
  );
}
