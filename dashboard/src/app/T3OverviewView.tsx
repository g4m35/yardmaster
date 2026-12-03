import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge, type BadgeTone } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { Select } from '@/components/arc/select/select';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { T3_OVERVIEW_MAX_AGE_MS, t3ActionState, type T3ActionState, type T3NextAction, type T3Overview, type T3Thread } from '../../../src/t3-overview-types';
import { useNow, useStore } from './hub';
import styles from './T3OverviewView.module.css';

const PAGE_SIZE = 30;
const states: Record<T3ActionState, { label: string; tone: BadgeTone; rank: number }> = {
  'follow-up': { label: 'Follow-up', tone: 'warning', rank: 0 },
  blocked: { label: 'Blocked', tone: 'danger', rank: 1 },
  working: { label: 'Working', tone: 'info', rank: 2 },
  unknown: { label: 'Unknown', tone: 'neutral', rank: 3 },
  done: { label: 'Done', tone: 'success', rank: 4 },
};
const filterOptions = [{ value: 'all', label: 'All states' }, ...(['working', 'blocked', 'done', 'follow-up', 'unknown'] as const)
  .map(value => ({ value, label: states[value].label }))];
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const time = (value: string) => date.format(new Date(value));
const runLabels: Record<string, string> = {
  idle: 'Idle', preparing: 'Preparing', starting: 'Starting', queued: 'Queued', running: 'Running',
  waiting: 'Waiting', completed: 'Run completed', failed: 'Run failed', cancelled: 'Canceled', canceled: 'Canceled',
  interrupted: 'Interrupted', unknown: 'Unknown',
};
const unavailableCopy: Record<Extract<T3Overview, { state: 'unavailable' }>['reason'], string> = {
  missing: 'Save an owner-only snapshot at ~/.yardmaster/t3-overview.json, then read it here.',
  invalid: 'Replace t3-overview.json with a valid version 1 snapshot.',
  oversize: 'Keep t3-overview.json under 1 MiB.',
  'private-file': 'Use a regular file owned by your hub user with mode 0600 or stricter.',
};

function priority(value: T3NextAction['priority']): number {
  if (typeof value === 'number') return value;
  const ranks = { urgent: 0, high: 1, medium: 2, normal: 2, low: 3, P0: 0, P1: 1, P2: 2, P3: 3 };
  return value ? ranks[value] : 1000;
}

export function T3OverviewView() {
  const store = useStore();
  const now = useNow(30_000);
  const generation = useRef(0);
  const [result, setResult] = useState<T3Overview | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState(false);
  const [selectedState, setSelectedState] = useState('all');
  const [selectedProject, setSelectedProject] = useState('*');
  const [pageSize, setPageSize] = useState(PAGE_SIZE);

  const read = useCallback(async (refresh: boolean) => {
    const attempt = ++generation.current;
    setPending(true);
    setError(false);
    try {
      const next = await store.rpc<T3Overview>('owner.t3Overview', { refresh });
      if (attempt === generation.current) setResult(next);
    } catch {
      if (attempt === generation.current) setError(true);
    } finally {
      if (attempt === generation.current) setPending(false);
    }
  }, [store]);
  useEffect(() => {
    void read(false);
    return () => { generation.current++; };
  }, [read]);

  const data = result && result.state !== 'unavailable' ? result : null;
  const stale = !!data && (data.state === 'stale' || error || now - Date.parse(data.generatedAt) > T3_OVERVIEW_MAX_AGE_MS);
  const selected = data?.projects.some(p => p.id === selectedProject) ? selectedProject : '*';
  const rows = useMemo(() => {
    if (!data) return [];
    const actions = new Map(data.nextActions.map(action => [action.threadId, action]));
    const projects = new Map(data.projects.map(project => [project.id, project.title]));
    return data.threads.map(thread => {
      const action = actions.get(thread.id);
      return { thread, action, project: projects.get(thread.projectId) ?? thread.projectId, state: t3ActionState(thread, action) };
    }).filter(row => (selectedState === 'all' || row.state === selectedState) &&
      (selected === '*' || row.thread.projectId === selected))
      .sort((a, b) => states[a.state].rank - states[b.state].rank || priority(a.action?.priority) - priority(b.action?.priority) ||
        Number(b.thread.pinned) - Number(a.thread.pinned) || Date.parse(b.thread.updatedAt) - Date.parse(a.thread.updatedAt));
  }, [data, selected, selectedState]);

  if (!result && pending) return <Skeleton lines={5} label="Loading T3 overview" />;
  return <div className={styles.overview} aria-busy={pending}>
    <div className={styles.toolbar}>
      {data ? <p className={styles.source} role="status">
        {stale ? 'Last known snapshot' : data.source === 'live' ? 'Read from T3' : 'Imported snapshot'} <time dateTime={data.generatedAt}>{time(data.generatedAt)}</time>
      </p> : null}
      <Button size="sm" variant="secondary" loading={pending} disabled={pending} onClick={() => { void read(!!data?.projects.length); }}>
        {data?.projects.length ? 'Refresh from T3' : 'Read snapshot'}
      </Button>
    </div>
    {error && <Alert tone="warning" title="Could not read the overview">{data ? 'Showing the last snapshot.' : 'Check the hub connection and try again.'}</Alert>}
    {result?.state === 'unavailable' && <Alert tone="info" title="T3 snapshot unavailable">{unavailableCopy[result.reason]}</Alert>}
    {stale && !error && <Alert tone="warning" title={data?.reason === 'unreachable' ? 'T3 could not refresh' : 'This snapshot is stale'}>
      {data?.reason === 'unreachable' ? 'Showing the private import from the time above.' : 'Refresh to check current thread status.'}
    </Alert>}
    {data && <>
      <div className={styles.filters}>
        <Select label="State" value={selectedState} options={filterOptions}
          onValueChange={value => { setSelectedState(value); setPageSize(PAGE_SIZE); }} />
        <Select label="Project" value={selected} options={[{ value: '*', label: 'All projects' }, ...data.projects.map(p => ({ value: p.id, label: p.title }))]}
          onValueChange={value => { setSelectedProject(value); setPageSize(PAGE_SIZE); }} />
      </div>
      {rows.length ? <ul className={styles.threads} aria-label="T3 threads">
        {rows.slice(0, pageSize).map(row => <ThreadRow key={row.thread.id} {...row} stale={stale} />)}
      </ul> : <p className={styles.meta}>{data.threads.length ? 'No threads match these filters.' : 'No threads are available for the configured projects.'}</p>}
      {rows.length > pageSize && <div><Button size="sm" variant="secondary" onClick={() => setPageSize(size => size + PAGE_SIZE)}>Show more threads</Button></div>}
    </>}
  </div>;
}

function ThreadRow({ thread, action, project, state, stale }: {
  thread: T3Thread; action?: T3NextAction; project: string; state: T3ActionState; stale: boolean;
}) {
  const run = Object.hasOwn(runLabels, thread.runState) ? runLabels[thread.runState] : thread.runState;
  const evidence = (Array.isArray(action?.evidence) ? action.evidence : [action?.evidence]).filter(Boolean);
  return <li className={styles.row}>
    <div className={styles.rowHead}>
      <div className={styles.heading}>
        <h2>{action?.goal || thread.title}</h2>
        <p className={styles.meta}>{project}{action?.goal && action.goal !== thread.title ? ' · ' + thread.title : ''}</p>
      </div>
      <Badge size="sm" tone={states[state].tone}>{states[state].label}</Badge>
    </div>
    <p className={styles.meta}>
      {stale ? 'Last known T3 status' : 'T3 status'} · {thread.settled ? 'Settled' : run}
      {thread.openPullRequestCount > 0 && (' · ' + thread.openPullRequestCount + (thread.openPullRequestCount === 1 ? ' open PR' : ' open PRs'))}
    </p>
    {action?.nextAction && <p><strong>Next action</strong> · {action.nextAction} <span className={styles.meta}>· {action.owner || 'Owner unspecified'}</span></p>}
    {!action?.nextAction && action?.owner && <p><strong>Owner</strong> · {action.owner}</p>}
    {action?.blocker ? <p><strong>Blocker</strong> · {action.blocker}</p>
      : run === 'Waiting' && !thread.settled ? <p className={styles.meta}>Waiting reason unrecorded.</p> : null}
    {action?.recommendation && <p><strong>Recommendation</strong> · {action.recommendation}</p>}
    {evidence.length > 0 && <details className={styles.evidence}><summary>Evidence</summary>
      <ul>{evidence.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </details>}
    <div className={styles.rowFoot}>
      <p className={styles.meta}>{action?.verifiedAt
        ? <>Last verified <time dateTime={action.verifiedAt}>{time(action.verifiedAt)}</time></>
        : <>Verification unrecorded · Thread updated <time dateTime={thread.updatedAt}>{time(thread.updatedAt)}</time></>}</p>
      {thread.link && <a className={styles.link} href={thread.link} referrerPolicy="no-referrer"
        target={thread.link.startsWith('https:') ? '_blank' : undefined} rel="noreferrer">Open in T3</a>}
    </div>
  </li>;
}
