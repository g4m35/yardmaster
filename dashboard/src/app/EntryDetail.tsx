import { Button } from '@/components/arc/button/button';
import { ago, unknown, usd } from '@/lib/format';
import { go } from '@/lib/route';
import { canStop, linkOf } from '@/lib/store';
import type { RegistryEntry } from '@/lib/types';
import { useAction } from './action';
import { useHub, useNow, useStore } from './hub';
import styles from './TaskDetail.module.css';

export function entryFacts(e: RegistryEntry, receivedAt: number | null, refreshFailed: boolean, now: number): [string, string][] {
  return [
    ['Record', e.id], ['State', e.state + ' · ' + unknown(e.status)],
    ['Snapshot', (refreshFailed ? 'Refresh failed · received ' : 'Received ') + ago(receivedAt, now)],
    ['Machine', unknown(e.machineName || e.machineId)], ['Connection', e.online === true ? 'Heartbeat received' : e.online === false ? 'Heartbeat overdue' : 'Unknown'],
    ['Agent', unknown(e.agent)], ['Model', unknown(e.model)], ['Role', unknown(e.role)],
    ['Phase', unknown(e.phase)], ['Effort', unknown(e.effort)], ['PID', unknown(e.pid)],
    ['Process start', e.processStartedAt == null ? 'Unknown' : new Date(e.processStartedAt).toLocaleString()],
    ['Owned utility children', e.utilityChildren == null ? 'Unknown' : e.utilityChildren.length ? e.utilityChildren.map((c) => `${c.command ?? c.token ?? 'process'}: ${c.state}${c.pid == null ? ' (no recorded PID)' : ` (PID ${c.pid})`}`).join('; ') + (e.utilityChildrenTruncated ? '; more records omitted' : '') : 'None recorded'],
    ['Task', unknown(e.taskId)], ['Run', unknown(e.runId)], ['Session', unknown(e.sessionId)],
    ['Generation', unknown(e.generation)], ['Freshness', unknown(e.freshness) + ' · ' + ago(e.lastSeenAt, now)],
    ['Last activity', unknown(e.lastActivity)],
    ['Effort source', unknown(e.effortSource)],
    ['Launch identity', unknown(e.launchFingerprint)],
    ['Usage', e.usage ? (e.usage.provenance === 'unknown' ? 'Unknown' : usd(e.usage.costUsd) + ' · ' + e.usage.provenance + ' · ' + e.usage.tokensIn + ' in / ' + e.usage.tokensOut + ' out') : 'Unknown'],
    ['Cache read / write', unknown(e.cache?.readTokens) + ' / ' + unknown(e.cache?.writeTokens) + ' tokens'],
  ];
}

/** One agent record, as the hub reports it. Unknown is said plainly; nothing is inferred. */
export function EntryDetail({ id }: { id: string }) {
  const store = useStore();
  const state = useHub((s) => s);
  const now = useNow(5000);
  const [stop, runStop] = useAction();
  const entry = state.registry?.entries.find((e) => e.id === id);
  if (!entry) return <p className={styles.note}>This record is no longer in the latest report from the hub. Close details to see the current list.</p>;
  const offline = linkOf(state) === 'offline';
  const stoppable = !!entry.taskId && entry.capabilities?.requestStop === true && canStop(state, entry.taskId) && !offline;
  return (
    <div className={styles.detail}>
      <div className={styles.actions}>
        {entry.taskId && entry.capabilities?.inspect && <Button variant="secondary" onClick={() => go({ view: 'system', task: entry.taskId!, entry: null })}>Open exact task</Button>}
        {stoppable && <Button variant="secondary" loading={stop.status === 'pending'} onClick={() => runStop(() => store.requestStop(entry.taskId!))}>{stop.status === 'done' ? 'Stop requested' : 'Request task stop'}</Button>}
      </div>
      {stop.status === 'error' && <p className={styles.error} role="alert">{stop.error}</p>}
      <dl className={styles.facts}>{entryFacts(entry, state.registryAt, !!state.registryError, now).map(([k, v]) => <div key={k} className={styles.fact}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      <p className={styles.note}>{entry.taskId ? 'Stopping a task asks the coding agent to stop; wait for the next update to confirm it exited.' : 'No task is linked to this record. Connect a coding agent with ym connect all; installing an agent does not connect it by itself.'}</p>
      <p className={styles.note}>Unknown means the hub has no confirmed report for that field. A recent check-in does not prove the process is still running. Yardmaster cannot stop sessions you started outside it.</p>
    </div>
  );
}
