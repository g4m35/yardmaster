import { useEffect, useState } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import type { PauseView } from '@/lib/derive';
import { when } from '@/lib/format';
import { linkOf, POLL_MS } from '@/lib/store';
import { useAction } from './action';
import { useHub, useNow, useStore } from './hub';
import styles from './StateBand.module.css';

const QUIET_MS = 8000;

/** What the owner must know before reading anything else: the hub is unreachable, updates stopped, or work is paused. */
export function StateBand({ paused }: { paused: PauseView | null }) {
  const link = useHub(linkOf);
  const boardAt = useHub((s) => s.boardAt);
  const boardError = useHub((s) => s.boardError);
  const now = useNow(1000);
  // Said once the stream has been quiet a while, so a page that is still connecting does not flash a warning.
  const [quietSince, setQuietSince] = useState<number | null>(null);
  useEffect(() => { setQuietSince(link === 'stale' ? Date.now() : null); }, [link]);
  const quiet = link === 'stale' && quietSince !== null && now - quietSince > QUIET_MS;
  return (
    <div className={styles.band}>
      {link === 'offline' && <Offline error={boardError} />}
      {quiet && boardAt && (
        <Alert tone="warning" title="Live updates are not arriving">
          {`The page reads the hub every ${POLL_MS / 1000} seconds instead. The top bar shows how old the data is.`}
        </Alert>
      )}
      {paused && link !== 'offline' && <Paused paused={paused} now={now} />}
    </div>
  );
}

function Offline({ error }: { error: string | null }) {
  const store = useStore();
  const [state, run] = useAction();
  return (
    <Alert tone="danger" title="The hub stopped answering">
      <span className={styles.text}>Buttons that change work are off until it answers again. The page retries every few seconds. If this lasts, run ym doctor on the hub.{error && !/Cannot reach/.test(error) ? ` ${error}` : ''}</span>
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
