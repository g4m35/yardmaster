import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Button } from '@/components/arc/button/button';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import type { WorkLists } from '@/lib/derive';
import { featuresOf } from '@/lib/features';
import { agoWords, clip, duration, plural, shortTitle } from '@/lib/format';
import { busyChats, CHAT_APP, CHAT_LINK_SCHEMES, safeLink } from '@/lib/portfolio';
import { go } from '@/lib/route';
import type { TurnItem } from '@/lib/turn';
import type { ActiveTask, Board, DoneTask } from '@/lib/types';
import type { FinishedWork } from '../../../src/deliver-types';
import type { PortfolioChat } from '../../../src/portfolio-types';
import { useFeatures, useHub, useNow, usePortfolio, useStore } from './hub';
import { TurnRow } from './TurnRow';
import styles from './HomeView.module.css';

/** Short lists are never folded: in a trial, people took what was folded away for done. */
const FINISHED = 5, FOLD_OVER = 12;

/**
 * Home answers three questions in order: what needs me, what is being worked on, what is finished. Every row that
 * needs the owner has one button that solves it; everything else about it is one press away.
 */
export function HomeView({ items, sending, lists, offline, onNew, onAddProject }: {
  items: TurnItem[] | null; sending: readonly FinishedWork[]; lists: WorkLists | null; offline: boolean; onNew: () => void; onAddProject: () => void;
}) {
  const store = useStore();
  const board = useHub((s) => s.board);
  const chats = usePortfolio((s) => s.chats);
  const overview = usePortfolio((s) => s.overview);
  const now = useNow(30_000);
  const [all, setAll] = useState(false);
  useEffect(() => featuresOf(store).retain(), [store]);
  const running = useMemo(() => busyChats(chats), [chats]);
  if (!board || !lists || !items) return <Loading />;
  if (!board.projects.length && !overview?.rows.length) {
    return <EmptyState title="Add your first project" description="Choose the folder of something you are building. Coding agents can then work on it here."
      action={<Button onClick={onAddProject} disabled={offline}>Add a project</Button>} />;
  }
  const shown = all ? items : items.slice(0, FOLD_OVER);
  const nameOf = (id: string | undefined) => board.projects.find((p) => p.id === id)?.name ?? null;
  const chatProject = (chat: PortfolioChat) => overview?.rows.find((r) => r.project.id === chat.projectId)?.project.name ?? null;
  const done = board.recentDone.slice(0, FINISHED);
  return (
    <div className={styles.home}>
      {items.length > 0 ? (
        <Section id="turn" title="Your turn" count={items.length}>
          <ul className={styles.list}>
            {shown.map((item, i) => <TurnRow key={item.id} item={item} first={i === 0} offline={offline} now={now} />)}
          </ul>
          {shown.length < items.length && <button type="button" className={styles.more} onClick={() => setAll(true)}>Show {items.length - shown.length} more</button>}
        </Section>
      ) : (
        <div className={styles.clear}>
          <p>{lists.working.length + running.length ? 'Agents are working. Check back here later.' : 'Everything you asked for is finished.'}</p>
          <Button onClick={onNew} disabled={offline || !board.projects.length} aria-haspopup="dialog">Ask an agent</Button>
        </div>
      )}
      {lists.working.length + running.length + lists.queued.length + sending.length > 0 && (
        <Section id="working" title="Being worked on" count={lists.working.length + running.length + sending.length}>
          <ul className={styles.list}>
            {sending.map((work) => (
              <li key={work.projectId} className={styles.row}><span className={styles.main}>
                <span className={styles.title}>Sending {plural(work.count, 'finished change', 'finished changes')} {work.way === 'pull_request' ? 'to GitHub' : `into ${work.name}`}</span>
                <span className={styles.meta}>{work.name} · You can leave this page</span>
              </span></li>
            ))}
            {lists.working.map((task) => <WorkingRow key={task.id} task={task} project={nameOf(task.projectId)} now={now} />)}
            {running.map((chat) => <ChatRow key={`${chat.app}:${chat.id}`} chat={chat} project={chatProject(chat)} now={now} />)}
          </ul>
          {lists.queued.length > 0 && <Queued board={board} first={lists.queued[0]!} />}
        </Section>
      )}
      {done.length > 0 && (
        <Section id="finished" title="Finished">
          <ul className={styles.list}>{done.map((task) => <DoneRow key={task.id} task={task} project={nameOf(task.projectId)} now={now} waits={stillToSend(items, task)} />)}</ul>
          <Pace />
        </Section>
      )}
      {board.projects.length > 0 && <button type="button" className={styles.more} onClick={() => go({ view: 'work', task: null, entry: null })}>See all work, or pause it</button>}
    </div>
  );
}

/** The hub lists what it can still send; a task it does not list needs nothing more. */
export const stillToSend = (items: readonly TurnItem[], task: DoneTask) => items.some((item) => item.kind === 'deliver' && item.work.tasks.some((t) => t.id === task.id));

export function Section({ id, title, count, children }: { id: string; title: string; count?: number; children: ReactNode }) {
  return (
    <section className={styles.section} aria-labelledby={`home-${id}`}>
      <h2 id={`home-${id}`} className={styles.heading}>{title}{count !== undefined && <span className={styles.count}> {count}</span>}</h2>
      {children}
    </section>
  );
}

function Loading() {
  return (
    <div className={styles.home} aria-busy="true">
      {[3, 2].map((lines, i) => <div key={i} className={styles.loading}><Skeleton lines={lines} label={i ? undefined : 'Loading your work'} /></div>)}
    </div>
  );
}

const STEPS = ['Writing', 'Checking', 'Adding to the project'] as const;
const stepOf = (task: ActiveTask) => task.status === 'running' ? (/^(verify|review)/.test(task.phase ?? '') ? 1 : 0) : task.status === 'verifying' ? 1 : 2;

export function WorkingRow({ task, project, now }: { task: ActiveTask; project: string | null; now: number }) {
  const step = stepOf(task);
  return (
    <li>
      <button type="button" className={styles.row} data-item={task.id} onClick={() => go({ view: 'overview', task: task.id, entry: null })}>
        <span className={styles.main}>
          <span className={styles.title}>{shortTitle(task.title)}</span>
          <span className={styles.meta}>{[project, task.waiting ?? STEPS[step], task.startedAt ? duration(now - task.startedAt) : null].filter(Boolean).join(' · ')}</span>
        </span>
        <span className={styles.steps} role="img" aria-label={`Step ${step + 1} of ${STEPS.length}: ${STEPS[step]}`}>
          {STEPS.map((name, i) => <span key={name} data-on={i <= step || undefined} data-now={i === step || undefined} />)}
        </span>
      </button>
    </li>
  );
}

export function ChatRow({ chat, project, now }: { chat: PortfolioChat; project: string | null; now: number }) {
  const href = safeLink(chat.openUrl, CHAT_LINK_SCHEMES);
  const text = (
    <span className={styles.main}>
      <span className={styles.title}>{chat.title}</span>
      <span className={styles.meta}>{[project, `Chat in ${CHAT_APP[chat.app]}`, chat.updatedAt ? `active ${agoWords(chat.updatedAt, now)}` : null].filter(Boolean).join(' · ')}</span>
    </span>
  );
  return <li>{href ? <a className={styles.row} href={href} target="_blank" rel="noreferrer noopener">{text}<ArrowUpRight size={16} aria-label="Opens the chat" className={styles.icon} /></a> : <div className={styles.row}>{text}</div>}</li>;
}

function Queued({ board, first }: { board: Board; first: ActiveTask }) {
  const total = board.queuedTotal ?? 1;
  return (
    <button type="button" className={styles.more} onClick={() => go({ view: 'work', task: null, entry: null })}>
      {plural(total, 'task waits', 'tasks wait')}{total === 1 && first.waiting ? `: ${clip(first.waiting, 90)}` : ''}
    </button>
  );
}

/** `waits`: finished, and still to be sent to the project. */
export function DoneRow({ task, project, now, waits }: { task: DoneTask; project: string | null; now: number; waits: boolean }) {
  const url = safeLink(task.sentUrl);
  return (
    <li className={url ? styles.withLink : undefined}>
      <button type="button" className={styles.row} data-item={task.id} onClick={() => go({ view: 'overview', task: task.id, entry: null })}>
        <span className={styles.main}>
          <span className={styles.title}>{shortTitle(task.title)}</span>
          {task.summary && <span className={styles.text}>{task.summary}</span>}
          <span className={styles.meta}>{[project, task.finishedAt ? agoWords(task.finishedAt, now) : null, waits ? 'not in the project yet' : null].filter(Boolean).join(' · ')}</span>
        </span>
      </button>
      {url && <a className={styles.link} href={url} target="_blank" rel="noreferrer noopener" aria-label={`Open on GitHub: ${shortTitle(task.title)}`}>Open on GitHub</a>}
    </li>
  );
}

/** Whether work is getting faster, from the hub's own records. Money has its own page, where its limits fit too. */
function Pace() {
  const card = useFeatures((s) => s.scorecard);
  const weeks = card?.weeks ?? [];
  const last = weeks.at(-1)?.finished ?? 0, before = weeks.at(-2)?.finished ?? 0;
  if (!card || !last) return null;
  const change = before === last ? 'the same as the week before' : `${before} the week before`;
  const time = card.startToFinish.median;
  return (
    <p className={styles.pace}>
      {last} finished in 7 days, {change}.{time !== null && card.startToFinish.sample > 2 ? ` Usually done ${duration(time)} after it starts.` : ''}
    </p>
  );
}
