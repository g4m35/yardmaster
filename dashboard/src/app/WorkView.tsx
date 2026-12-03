import { useEffect, useState, type ReactNode } from 'react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Button } from '@/components/arc/button/button';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { queueReason, warningGroups, type PauseView, type WorkLists } from '@/lib/derive';
import { clip, costOf, elapsed, LABEL, phaseOf, roughAgo, shortQuoted, shortTitle, tidyActivity, usd } from '@/lib/format';
import { go, useRoute } from '@/lib/route';
import { linkOf } from '@/lib/store';
import type { ActiveTask, Board, CanceledTask, DoneTask, QueuePage, Warning } from '@/lib/types';
import { useHub, useNow, useStore } from './hub';
import { NeedRow } from './NeedRow';
import styles from './WorkView.module.css';

export function WorkView({ lists, paused, primaryNeed }: { lists: WorkLists | null; paused: PauseView | null; primaryNeed: string | undefined }) {
  const board = useHub((s) => s.board);
  const registry = useHub((s) => s.registry);
  const offline = useHub((s) => linkOf(s) === 'offline');
  if (!board || !lists) return <Loading />;
  if (!board.projects.length) {
    return <EmptyState title="No project yet" description="Run ym init in your repository."
      action={<CopyButton value="ym init" label="Copy ym init" />} />;
  }
  const { needs, working, queued } = lists;
  const groups = warningGroups(board.warnings);
  const finished = finishedRecently(board);
  const nothing = !needs.length && !working.length && !queued.length && !finished.length;
  // Connected sessions or agent runs the hub can see; an installed client alone does not take work.
  const connected = board.sessions.length > 0 || (registry?.entries ?? []).some((e) => e.state !== 'unconnected');

  return (
    <div className={styles.work}>
      {needs.length > 0 && (
        <Section id="needs" title="Needs you" count={needs.length}>
          <ul className={styles.group}>
            {needs.map((item) => <NeedRow key={item.id} item={item} primary={item.id === primaryNeed} disabled={offline} />)}
          </ul>
        </Section>
      )}
      {groups.length > 0 && (
        <Section id="headsup" title="Heads up" count={groups.reduce((n, g) => n + g.items.length, 0)}>
          <Accordion defaultOpen={-1} items={groups.map((g) => ({ title: g.title, content: <WarningList items={g.items} /> }))} />
        </Section>
      )}
      {nothing && (
        <EmptyState title={paused ? 'Paused, and nothing is queued' : 'Nothing queued'}
          description={[
            paused ? '' : 'Choose Add work to queue a task.',
            connected ? '' : 'No coding agent is connected yet: run ym connect all in your repository.',
          ].filter(Boolean).join(' ')}
          action={connected ? undefined : <CopyButton value="ym connect all" label="Copy ym connect all" />} />
      )}
      {working.length > 0 && (
        <Section id="working" title="Working" count={working.length}>
          <ul className={styles.group}>{working.map((t) => <WorkingRow key={t.id} task={t} />)}</ul>
        </Section>
      )}
      {queued.length > 0 && <Queue queued={queued} board={board} paused={!!paused} />}
      {finished.length > 0 && (
        <Section id="finished" title="Finished recently" count={finished.length}>
          <ul className={styles.group}>{finished.map((t) => <DoneRow key={t.id} task={t} />)}</ul>
        </Section>
      )}
    </div>
  );
}

function Section({ id, title, count, children }: { id: string; title: string; count?: number; children: ReactNode }) {
  return (
    <section className={styles.section} aria-labelledby={id + '-h'}>
      <h2 id={id + '-h'} className={styles.heading}>{title}{count !== undefined && <span className={styles.count}>{count}</span>}</h2>
      {children}
    </section>
  );
}

function Loading() {
  return (
    <div className={styles.work} aria-busy="true">
      {[3, 4, 2].map((lines, i) => (
        <section key={i} className={styles.section}><Skeleton lines={1} className={styles.headingSkeleton} /><div className={styles.group}><Skeleton lines={lines} className={styles.rowSkeleton} /></div></section>
      ))}
    </div>
  );
}

/** Opens a task beside the page (or as a sheet on phones). */
function useOpen() {
  const route = useRoute();
  return (id: string) => go({ ...route, task: id, entry: null });
}

function WorkingRow({ task: t }: { task: ActiveTask }) {
  const open = useOpen();
  const now = useNow(1000);
  const who = t.assignee?.startsWith('session:') ? t.assignee.slice(8) + ' (its own session)' : t.agent;
  const phase = phaseOf(t);
  const activity = t.status === 'running' ? tidyActivity(t.lastActivity) : '';
  const time = t.status === 'ready' && t.readyAt ? 'ready ' + roughAgo(t.readyAt, now) : elapsed(t.startedAt, now);
  return (
    <li className={styles.row}>
      <button type="button" className={styles.rowButton} data-item={t.id} onClick={() => open(t.id)}>
        <span className={styles.rowMain}>
          <span className={styles.rowTitle}>{shortTitle(t.title)}</span>
          <span className={styles.rowMeta}>
            <span className={styles.status}>{LABEL[t.status]}{phase ? ' · ' + phase : ''}</span>
            {who ? <span>{who}{t.model ? ' · ' + t.model : ''}</span> : null}
          </span>
          {activity && <span className={styles.activity}>{clip(activity, 140)}</span>}
        </span>
        <span className={styles.rowSide}>
          <span className={styles.num}>{time}</span>
          <span className={styles.num}>{costOf(t.cost, t.budget)}</span>
        </span>
      </button>
    </li>
  );
}

/** One line for the whole queue; the full list in start order folds open in place. */
function Queue({ queued, board, paused }: { queued: ActiveTask[]; board: Board; paused: boolean }) {
  const open = useOpen();
  const store = useStore();
  const [extraPages, setExtraPages] = useState(0);
  const [loaded, setLoaded] = useState<{ board: Board; pages: number; page: QueuePage }>();
  const [failed, setFailed] = useState<{ board: Board; message: string }>();
  const [retry, setRetry] = useState(0);
  const offline = useHub(s => linkOf(s) === 'offline');
  const reason = paused ? null : queueReason(board.warnings, queued);
  const first = queued[0]!;
  const total = board.queuedTotal ?? queued.length;
  const currentPage = loaded?.board === board ? loaded : undefined;
  const ids = new Set(queued.map(t => t.id));
  const items = [...queued, ...(currentPage?.page.items.filter(t => !ids.has(t.id)) ?? [])];
  const error = failed?.board === board ? failed.message : '';
  const next = currentPage ? currentPage.page.next : board.queueAfter;
  const pending = extraPages > 0 && currentPage?.pages !== extraPages && !error;
  useEffect(() => {
    if (!extraPages || offline || currentPage?.pages === extraPages) return;
    const projectId = store.scope;
    let current = true;
    const load = async () => {
      let after = currentPage ? currentPage.page.next : board.queueAfter ?? null;
      const items = currentPage ? [...currentPage.page.items] : [];
      for (let n = currentPage?.pages ?? 0; n < extraPages && after; n++) {
        const next = await store.rpc<QueuePage>('board.queue', { projectId, after });
        if (!current || projectId !== store.scope) return;
        items.push(...next.items);
        after = next.next;
      }
      if (current && projectId === store.scope) setLoaded({ board, pages: extraPages, page: { items: [...new Map(items.map(t => [t.id, t])).values()], next: after } });
    };
    setFailed(undefined);
    void load().catch(e => { if (current) setFailed({ board, message: (e as Error).message }); });
    return () => { current = false; };
  }, [board, currentPage, extraPages, offline, retry, store]);
  return (
    <Section id="queued" title="Queued" count={total}>
      <div className={styles.queue}>
        <p className={styles.queueLine}>
          <button type="button" className={styles.inlineLink} data-item={total === 1 ? first.id : undefined} onClick={() => open(first.id)}>{shortTitle(first.title, 80)}</button>
          {reason && <span className={styles.queueReason}>{reason}</span>}
        </p>
        {total > 1 && (
          <Accordion defaultOpen={-1} items={[{
            title: 'Show queue',
            content: (
              <>
                <ol className={styles.queueList}>
                  {items.map((t) => (
                    <li key={t.id}>
                      <button type="button" className={styles.queueItem} data-item={t.id} onClick={() => open(t.id)}>
                        <span className={styles.rowTitle}>{shortTitle(t.title)}</span>
                        {t.waiting && t.waiting !== reason && <span className={styles.activity}>{t.waiting}</span>}
                      </button>
                    </li>
                  ))}
                </ol>
                {error && <p role="alert">{error}</p>}
                {next && <Button size="sm" variant="secondary" loading={pending} disabled={offline}
                  onClick={() => error ? setRetry(n => n + 1) : setExtraPages(n => n + 1)}>{error ? 'Retry loading queue' : 'Load more tasks'}</Button>}
              </>
            ),
          }]} />
        )}
      </div>
    </Section>
  );
}

type FinishedTask = (DoneTask & { canceled?: false }) | (CanceledTask & { canceled: true; summary?: undefined });

/** Merged work and canceled work, newest first. Hubs before 0.9.10 send no canceled list. */
function finishedRecently(board: Board): FinishedTask[] {
  const canceled = (board.recentCanceled ?? []).map((t) => ({ ...t, canceled: true as const }));
  return [...board.recentDone, ...canceled].sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
}

function DoneRow({ task: t }: { task: FinishedTask }) {
  const open = useOpen();
  // A slow clock is enough: under a minute the row reads "just now".
  const now = useNow(30_000);
  return (
    <li className={styles.row}>
      <button type="button" className={styles.rowButton} data-item={t.id} onClick={() => open(t.id)}>
        <span className={styles.rowMain}>
          <span className={styles.rowTitle}>{shortTitle(t.title)}</span>
          {t.canceled ? <span className={styles.activity}>{LABEL.canceled}</span> : t.summary && <span className={styles.activity}>{clip(t.summary, 160)}</span>}
        </span>
        <span className={styles.rowSide}>
          <span className={styles.num}>{t.finishedAt ? roughAgo(t.finishedAt, now) : ''}</span>
          <span className={styles.num}>{t.cost ? usd(t.cost) : ''}</span>
        </span>
      </button>
    </li>
  );
}

function WarningList({ items }: { items: Warning[] }) {
  const open = useOpen();
  return (
    <ul className={styles.warnings}>
      {items.map((w, i) => (
        <li key={(w.taskId ?? 'hub') + i}>
          {shortQuoted(w.message)}
          {w.taskId && <> <button type="button" className={styles.inlineLink} onClick={() => open(w.taskId!)}>Open task</button></>}
        </li>
      ))}
    </ul>
  );
}
