import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import type { PauseView } from '@/lib/derive';
import { when } from '@/lib/format';
import { linkOf } from '@/lib/store';
import { useAction } from './action';
import { Details } from './Details';
import { useHub, useNow, useStore, useTapSize } from './hub';
import styles from './StateBand.module.css';

/**
 * Interruption that changes which actions the owner can take. `plain` (Features and Projects) says it in the owner's
 * words with the technical detail behind Details; Work keeps the hub's own words in view.
 */
export function StateBand({ paused, plain = false }: { paused: PauseView | null; plain?: boolean }) {
  const link = useHub(linkOf);
  const now = useNow(1000);
  return (
    <div className={styles.band}>
      {link === 'offline' && <Offline plain={plain} />}
      {paused && link !== 'offline' && <Paused paused={paused} now={now} />}
    </div>
  );
}

/** The board could not be read. With the stream still open the hub is up but not answering reads, which needs its own words. */
function Offline({ plain }: { plain: boolean }) {
  const store = useStore();
  const error = useHub((s) => s.boardError);
  const streaming = useHub((s) => s.streamAlive);
  const tap = useTapSize();
  const [state, run] = useAction();
  // The hub's own errors for an unreachable or failing hub already say to run ym doctor; say it once.
  const advice = /ym doctor/.test(error ?? '') ? '' : ' If this lasts, run ym doctor on the hub.';
  const technical = `${error ? error + ' ' : ''}You can change work once the hub responds.${advice}`;
  const retry = <Button size={tap} variant="secondary" loading={state.status === 'pending'} onClick={() => run(() => store.refresh())}>Retry now</Button>;
  if (plain) {
    return (
      <Alert tone="danger" title="Yardmaster on this computer is not answering">
        <span className={styles.text}>Showing what was last read. Changes are off until it answers again.</span>
        <div className={styles.details}><Details><p className={styles.technical}>{technical}</p></Details></div>
        {retry}
      </Alert>
    );
  }
  return (
    <Alert tone="danger" title={streaming ? 'The hub is not returning your work' : 'The hub stopped answering'}>
      <span className={styles.text}>{technical}</span>
      {retry}
    </Alert>
  );
}

function Paused({ paused, now }: { paused: PauseView; now: number }) {
  const store = useStore();
  const tap = useTapSize();
  const [state, run] = useAction();
  const who = paused.by === 'you' || !paused.by ? 'you' : paused.by;
  const at = paused.since ? ` at ${when(paused.since, now)}` : '';
  const names = paused.all ? 'Every project is paused' : paused.projects.length > 1 ? `${paused.projects.length} projects are paused` : `${paused.projects[0]?.name ?? 'This project'} is paused`;
  // A pause of every project is lifted for every project; a project's own pause only for that project.
  const resume = () => run(() => Promise.all(paused.all ? [store.act('fleet.resume', { projectId: null, by: 'dashboard' })]
    : paused.projects.map((p) => store.act('fleet.resume', { projectId: p.id, by: 'dashboard' }))));
  return (
    <Alert tone="warning" title={names}>
      <span className={styles.text}>Paused by {who}{at}. New tasks stay queued.</span>
      {state.status === 'error' && <span className={styles.error} role="alert">{state.error}</span>}
      <Button size={tap} variant="secondary" loading={state.status === 'pending'} onClick={resume}>{paused.all ? 'Resume all projects' : paused.projects.length > 1 ? 'Resume projects' : 'Resume project'}</Button>
    </Alert>
  );
}
