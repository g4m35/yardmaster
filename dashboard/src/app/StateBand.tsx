import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import type { PauseView } from '@/lib/derive';
import { plural, when } from '@/lib/format';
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
  const queued = useHub((s) => s.queuedActions);
  const now = useNow(1000);
  return (
    <div className={styles.band}>
      {link === 'offline' && <Offline plain={plain} />}
      {queued.length > 0 && <QueuedActionsBand offline={link === 'offline'} />}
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

function QueuedActionsBand({ offline }: { offline: boolean }) {
  const store = useStore();
  const queued = useHub((s) => s.queuedActions);
  const replaying = useHub((s) => s.replayingQueue);
  const tap = useTapSize();
  const failed = queued.filter((q) => q.status === 'failed').length;
  const title = replaying
    ? 'Sending queued actions'
    : failed > 0
      ? `${plural(failed, 'queued action', 'queued actions')} could not be applied`
      : offline
        ? `${plural(queued.length, 'action', 'actions')} queued for reconnect`
        : `${plural(queued.length, 'queued action', 'queued actions')} waiting to send`;
  return (
    <Alert tone={failed > 0 ? 'warning' : 'info'} title={title}>
      <span className={styles.queueList} role="list">
        {queued.map((item) => (
          <span key={item.id} className={styles.queueItem} role="listitem">
            <span className={styles.queueCopy}>
              <span className={styles.queueLabel}>{item.label}</span>
              <span className={styles.queueMeta}>
                {item.status === 'failed' ? item.error ?? 'Refused by the hub.' : offline ? 'Will send automatically once reconnected.' : 'Waiting to send.'}
              </span>
            </span>
            <Button size={tap} variant="ghost" disabled={replaying} onClick={() => store.discardQueuedAction(item.id)}>Discard</Button>
          </span>
        ))}
      </span>
      <span className={styles.queueActions}>
        {!offline && <Button size={tap} variant="secondary" loading={replaying} onClick={() => store.retryQueuedActions()}>Send now</Button>}
        {queued.length > 1 && <Button size={tap} variant="ghost" disabled={replaying} onClick={() => store.clearQueuedActions()}>Clear queue</Button>}
      </span>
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
