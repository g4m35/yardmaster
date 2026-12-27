import { useEffect, useState } from 'react';
import { ArrowUpRight, Plus } from 'lucide-react';
import { Button } from '@/components/arc/button/button';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import type { WorkLists } from '@/lib/derive';
import { busyChats, portfolioOf, safeLink } from '@/lib/portfolio';
import { go } from '@/lib/route';
import type { TurnItem } from '@/lib/turn';
import type { OverviewRow } from '../../../src/portfolio-types';
import { useAction } from './action';
import { useHub, useNow, usePortfolio, useStore } from './hub';
import { ChatRow, DoneRow, Section, stillToSend, WorkingRow } from './HomeView';
import { ProjectWorkspace } from './ProjectWorkspace';
import { TurnRow } from './TurnRow';
import home from './HomeView.module.css';
import styles from './ProjectView.module.css';

/** What a project is doing right now, in one sentence. */
export function projectLine(row: OverviewRow, needs: number, working: number): string {
  if (needs) return needs === 1 ? '1 thing needs you' : `${needs} things need you`;
  if (working) return `${working} being worked on`;
  return row.health === 'unknown' && !row.project.yardProjectId ? 'Nothing is connected yet' : 'Nothing needs you';
}

/**
 * One project in the same three parts as Home. Builds, deployments, pull requests and settings are for the rarer visit,
 * so they are read and shown only when asked for.
 */
export function ProjectView({ projectId, turn, lists, offline, onNewTask }: {
  projectId: string; turn: TurnItem[] | null; lists: WorkLists | null; offline: boolean; onNewTask: (yardProjectId?: string) => void;
}) {
  const store = useStore();
  const board = useHub((s) => s.board);
  const overview = usePortfolio((s) => s.overview);
  const chats = usePortfolio((s) => s.chats);
  const now = useNow(30_000);
  const [technical, setTechnical] = useState(false);
  const [site, setSite] = useState<string | null>(null);
  const row = overview?.rows.find((r) => r.project.id === projectId);
  useEffect(() => {
    if (offline) return;
    let live = true;
    portfolioOf(store).uptime(projectId).then((rows) => { if (live && Array.isArray(rows)) setSite(rows[0]?.check.url ?? null); }, () => undefined);
    return () => { live = false; };
  }, [store, projectId, offline]);
  if (!row || !turn || !board || !lists) {
    return overview && !row ? <ProjectWorkspace projectId={projectId} offline={offline} onNewTask={(id) => onNewTask(id)} /> : <Skeleton lines={3} label="Loading the project" />;
  }
  const yard = row.project.yardProjectId, name = row.project.name;
  const needs = turn.filter((item) => item.kind === 'fix' ? item.portfolioId === projectId : item.kind === 'deliver' ? item.work.projectId === yard
    : item.kind === 'task' ? !!yard && board.attention.some((a) => a.id === item.need.id && a.projectId === yard) : item.portfolioId === projectId || (!item.portfolioId && item.project === name));
  const working = lists.working.filter((t) => !!yard && t.projectId === yard);
  const talking = busyChats(chats).filter((c) => c.projectId === projectId);
  const done = board.recentDone.filter((t) => !!yard && t.projectId === yard);
  const release = row.deployment.state === 'ready' ? row.deployment.latestProduction : null;
  const url = safeLink(site ?? release?.siteUrl);
  return (
    <div className={home.home}>
      <header className={styles.head}>
        <div className={styles.copy}>
          <button type="button" className={styles.back} onClick={() => go({ view: 'projects', project: null, task: null, entry: null })}>Back to Projects</button>
          <h1 className={styles.title}>{name}</h1>
          <p className={styles.line}>{projectLine(row, needs.length, working.length + talking.length)}</p>
        </div>
        <div className={styles.actions}>
          {url && <a className={styles.site} href={url} target="_blank" rel="noreferrer noopener">Open the site<ArrowUpRight size={15} aria-hidden="true" /></a>}
          {!yard && row.project.path && <LetAgentsWork path={row.project.path} offline={offline} />}
        </div>
      </header>
      {/* The first thing on the page: in a trial, people who wanted a change looked for it in the project's settings. */}
      {yard && (
        <button type="button" className={styles.ask} disabled={offline} onClick={() => onNewTask(yard)} aria-haspopup="dialog">
          <span className={styles.askText}>Ask an agent to add or change something in {name}</span>
          <span className={styles.askSign} aria-hidden="true"><Plus size={18} /></span>
        </button>
      )}
      {needs.length > 0 && <Section id="turn" title="Your turn" count={needs.length}>
        <ul className={home.list}>{needs.map((item, i) => <TurnRow key={item.id} item={item} first={i === 0} offline={offline} now={now} named={false} />)}</ul>
      </Section>}
      {working.length + talking.length > 0 && <Section id="working" title="Being worked on" count={working.length + talking.length}>
        <ul className={home.list}>
          {working.map((task) => <WorkingRow key={task.id} task={task} project={null} now={now} />)}
          {talking.map((chat) => <ChatRow key={chat.id} chat={chat} project={null} now={now} />)}
        </ul>
      </Section>}
      {done.length > 0 && <Section id="finished" title="Finished"><ul className={home.list}>{done.map((task) => <DoneRow key={task.id} task={task} project={null} now={now} waits={stillToSend(turn, task)} />)}</ul></Section>}
      <section className={styles.technical}>
        <Button variant="secondary" aria-expanded={technical} onClick={() => setTechnical((v) => !v)}>{technical ? 'Hide code, releases and settings' : 'Code, releases and settings'}</Button>
        {technical && <ProjectWorkspace projectId={projectId} offline={offline} embedded onNewTask={(id) => onNewTask(id)} />}
      </section>
    </div>
  );
}

/** A project that is only watched becomes one that agents can work on, with one press. */
function LetAgentsWork({ path, offline }: { path: string; offline: boolean }) {
  const store = useStore();
  const [state, run] = useAction();
  const start = () => void run(async () => {
    await store.rpc('onboarding.initProject', { path, writeConfig: false });
    await Promise.all([store.refresh(), portfolioOf(store).readAll(true)]);
  });
  return (
    <>
      {state.status === 'error' && <p className={styles.problem} role="alert">{state.error}</p>}
      <Button disabled={offline} loading={state.status === 'pending'} onClick={start}>Let agents work on it</Button>
    </>
  );
}
