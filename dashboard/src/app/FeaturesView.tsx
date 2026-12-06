import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { featureGroups, reviewOf } from '@/lib/derive';
import { digestSummary, featuresOf } from '@/lib/features';
import { agoWords, dayName, duration, usd } from '@/lib/format';
import { activeChats, CHAT_APP, CHAT_LINK_SCHEMES, CHAT_STATE, orderRows, portfolioOf } from '@/lib/portfolio';
import { go, routeHash } from '@/lib/route';
import type { FeaturePiece, FeatureRow, Scorecard } from '../../../src/features-types';
import type { OverviewRow, PortfolioChat } from '../../../src/portfolio-types';
import { Pips, piecesText, Screenshot, StageBadges } from './FeatureParts';
import { mainRegion } from './focus';
import { useFeatures, useHub, useNow, usePortfolio, useStore } from './hub';
import { ExternalLink } from './ProjectParts';
import { Term } from './Term';
import styles from './FeaturesView.module.css';

/** Set by a row's "Name this feature", so the feature opens with its naming form ready. */
let nameOnOpen: string | null = null;
export const takeNameOnOpen = (id: string) => { const match = nameOnOpen === id; nameOnOpen = null; return match; };

export const openFeature = (id: string) => go({ view: 'features', feature: id, task: null, entry: null });
export const openPiece = (taskId: string) => go({ view: 'features', task: taskId, entry: null, feature: null });

/**
 * The home: what the owner will be able to do, grouped by what it needs from them. A feature is the outcome; its pieces
 * are tasks. Reading order: what changed since the last look, a few plain numbers, then the features themselves.
 */
export function FeaturesView({ offline }: { offline: boolean }) {
  const store = useStore();
  const features = featuresOf(store);
  useEffect(() => features.retain(), [features]);
  const board = useHub((s) => s.board);
  const list = useFeatures((s) => s.list);
  const scorecard = useFeatures((s) => s.scorecard);
  const digest = useFeatures((s) => s.digest);
  const error = useFeatures((s) => s.error);
  const pending = useFeatures((s) => s.pending);
  const oldHub = useFeatures((s) => s.oldHub);
  const now = useNow(30_000);
  const groups = useMemo(() => list ? featureGroups(list.features) : null, [list]);
  const [marked, setMarked] = useState(false);
  const { needs, worth, chats, names } = useHomeProjects();

  if (!board) return <Loading />;
  if (!board.projects.length) {
    return <EmptyState title="Add a repository" description="Run ym init in your repository."
      action={<CopyButton value="ym init" label="Copy ym init" />} />;
  }
  if (oldHub) {
    return (
      <Alert tone="info" title="Update Yardmaster on the hub to see features">
        <span className={styles.alertText}>
          Your <Term word="hub">hub</Term> runs an older Yardmaster that does not group work into features. Everything is still under Work.
        </span>
        <Button size="sm" variant="secondary" onClick={() => go({ view: 'work', task: null, entry: null })}>Open Work</Button>
      </Alert>
    );
  }
  const failed = error && (
    <Alert tone="warning" title="Your features could not be read">
      <span className={styles.alertText}>{error}{list ? ' Showing what was read last.' : ''}</span>
      <Button size="sm" variant="secondary" loading={pending} disabled={pending} onClick={() => { void features.read({ scorecard: true }); }}>Read again</Button>
    </Alert>
  );
  if (!list || !groups) return failed || <Loading />;

  const review = reviewOf(groups);
  const summary = digest ? digestSummary(digest, now) : null;
  return (
    <div className={styles.features} aria-busy={pending}>
      {failed}
      {summary && <SinceLastLooked lead={summary.lead} lines={summary.lines} onRead={() => { features.markRead(); setMarked(true); mainRegion()?.focus(); }} />}
      <p className="sr-only" role="status">{marked && !summary ? 'Marked as read' : ''}</p>
      <ScorecardView card={scorecard} now={now} />
      {!list.features.length ? (
        <>
          <Group id="f-needs" title="Needs you" items={[]} now={now} offline={offline} projects={needs} />
          <WorthALook rows={worth} />
          <EmptyState title="Add work to see it here as a feature"
            description="Each feature is something you will be able to do. Its pieces are the tasks a coding agent works on." />
          <AgentChats chats={chats} names={names} now={now} />
        </>
      ) : (
        <>
          <Group id="f-needs" title="Needs you" items={groups.needs} now={now} review={review?.piece ?? null} reviewFor={review?.feature.id ?? null} offline={offline} projects={needs} />
          <Group id="f-progress" title="In progress" items={groups.progress} now={now} offline={offline} />
          <AgentChats chats={chats} names={names} now={now} />
          <WorthALook rows={worth} />
          <Group id="f-planned" title="Planned" items={groups.planned} now={now} offline={offline} />
          <Group id="f-finished" title="Finished recently" items={groups.finished} now={now} offline={offline} />
        </>
      )}
    </div>
  );
}

function Loading() {
  return (
    <div className={styles.features} aria-busy="true">
      <Skeleton lines={2} label="Loading your features" className={styles.tilesSkeleton} />
      {[3, 2].map((lines, i) => (
        <section key={i} className={styles.section}><Skeleton lines={1} className={styles.headingSkeleton} /><div className={styles.group}><Skeleton lines={lines} className={styles.rowSkeleton} /></div></section>
      ))}
    </div>
  );
}

function Section({ id, title, count, children }: { id: string; title: ReactNode; count?: number; children: ReactNode }) {
  return (
    <section className={styles.section} aria-labelledby={id + '-h'}>
      <h2 id={id + '-h'} className={styles.heading}>{title}{count !== undefined && <span className={styles.count}>{' '}{count}</span>}</h2>
      {children}
    </section>
  );
}

// ---------- since you last looked ----------

function SinceLastLooked({ lead, lines, onRead }: { lead: string; lines: { featureId: string; name: string; text: string }[]; onRead: () => void }) {
  return (
    <section className={styles.digest} aria-label="Since you last looked">
      <p className={styles.digestLead}>{lead}</p>
      {lines.length > 0 && (
        <ul className={styles.digestLines}>
          {lines.map((line) => (
            <li key={line.featureId}>
              <a className={styles.link} href={routeHash({ view: 'features', feature: line.featureId, task: null, entry: null })}>{line.name}</a>{' '}{line.text}
            </li>
          ))}
        </ul>
      )}
      <div><Button size="sm" variant="secondary" onClick={onRead}>Mark as read</Button></div>
    </section>
  );
}

// ---------- scorecard ----------

const NOT_YET = 'Not enough finished work yet';

function Tile({ label, value, context, children }: { label: string; value: ReactNode | null; context?: ReactNode; children?: ReactNode }) {
  return (
    <li className={styles.tile}>
      <h3 className={styles.tileLabel}>{label}</h3>
      {value === null ? <p className={styles.tileEmpty}>{NOT_YET}</p> : <>
        <p className={styles.tileValue}>{value}</p>
        {context ? <p className={styles.tileContext}>{context}</p> : null}
        {children}
      </>}
    </li>
  );
}

/** Rounded from the hub's rate and sample, so it always reads as a count of features. */
export function firstTryCount(firstTry: Scorecard['firstTry']): { worked: number; of: number } | null {
  if (firstTry.rate === null || !firstTry.sample) return null;
  return { worked: Math.min(firstTry.sample, Math.max(0, Math.round(firstTry.rate * firstTry.sample))), of: firstTry.sample };
}

function ScorecardView({ card, now }: { card: Scorecard | null; now: number }) {
  const pending = useFeatures((s) => s.pending);
  return (
    <Section id="f-score" title="How work is going">
      {!card ? (pending ? <Skeleton lines={2} label="Loading the numbers" className={styles.tilesSkeleton} /> : <p className={styles.note}>These numbers could not be read.</p>) : (
        <ul className={styles.tiles}>
          <FinishedTile card={card} />
          <Tile label="Typical time to finish" value={card.startToFinish.median === null ? null : duration(card.startToFinish.median)}
            context={card.startToFinish.low !== null && card.startToFinish.high !== null && duration(card.startToFinish.low) !== duration(card.startToFinish.high)
              ? `Most take ${duration(card.startToFinish.low)} to ${duration(card.startToFinish.high)}` : undefined} />
          <Tile label="Waiting on you" value={<span className={styles.num}>{card.waitingOnYou.count}</span>}
            context={!card.waitingOnYou.count ? 'Nothing is waiting' : card.waitingOnYou.oldestSince ? `Oldest for ${duration(now - card.waitingOnYou.oldestSince)}` : undefined} />
          <FirstTryTile card={card} />
          <Tile label="Cost per finished feature"
            value={card.costPerFinished === null ? null : <><span className={styles.num}>{usd(card.costPerFinished)}</span>{card.estimated && <span className={styles.estimated}> estimated</span>}</>}
            context={card.thrownAway.usd > 0
              ? `${usd(card.thrownAway.usd)} spent on work that was thrown away${card.thrownAway.share !== null ? ` (${Math.round(card.thrownAway.share * 100)}%)` : ''}`
              : 'Nothing spent on work that was thrown away'} />
        </ul>
      )}
    </Section>
  );
}

function FinishedTile({ card }: { card: Scorecard }) {
  const weeks = card.weeks.slice(-4);
  const current = weeks.at(-1);
  const before = weeks.at(-2);
  const most = Math.max(1, ...weeks.map((w) => w.finished));
  return (
    <Tile label="Finished in the last 7 days" value={current ? <span className={styles.num}>{current.finished}</span> : null}
      context={before ? `${before.finished} the week before` : undefined}>
      <span className={styles.bars} role="img" aria-label={`Finished each week, oldest first: ${weeks.map((w) => w.finished).join(', ')}`}>
        {weeks.map((w, i) => <span key={w.start} className={styles.bar} data-current={i === weeks.length - 1 || undefined} style={{ height: `${Math.round((w.finished / most) * 100)}%` }} />)}
      </span>
    </Tile>
  );
}

function FirstTryTile({ card }: { card: Scorecard }) {
  const count = firstTryCount(card.firstTry);
  return (
    <Tile label="Worked first try" value={count ? <span className={styles.num}>{count.worked} of {count.of}</span> : null}
      context={count ? <>Finished features that passed on their first <Term word="attempt">attempt</Term></> : undefined} />
  );
}

// ---------- the list ----------

function Group({ id, title, items, now, offline, review = null, reviewFor = null, projects = [] }: {
  id: string; title: string; items: FeatureRow[]; now: number; offline: boolean; review?: FeaturePiece | null; reviewFor?: string | null; projects?: OverviewRow[];
}) {
  if (!items.length && !projects.length) return null;
  return (
    <Section id={id} title={title} count={items.length + projects.length}>
      {items.length > 0 && (
        <ul className={styles.group}>
          {items.map((f) => <FeatureItem key={f.id} feature={f} now={now} offline={offline} review={f.id === reviewFor ? review : null} />)}
        </ul>
      )}
      {projects.length > 0 && <ProjectLines rows={projects} label="Projects that need you" />}
    </Section>
  );
}

function ProjectLines({ rows, label }: { rows: OverviewRow[]; label: string }) {
  return (
    <ul className={styles.projectLines} aria-label={label}>
      {rows.map((row) => (
        <li key={row.project.id}>
          <a className={styles.link} href={routeHash({ view: 'projects', project: row.project.id, task: null, entry: null })}>{row.project.name}</a>: {row.why}
        </li>
      ))}
    </ul>
  );
}

/** At-risk projects: nothing to do yet, so short lines after the work in progress and its chats, not under Needs you. */
function WorthALook({ rows }: { rows: OverviewRow[] }) {
  if (!rows.length) return null;
  return (
    <Section id="f-worth" title="Worth a look" count={rows.length}>
      <ProjectLines rows={rows} label="Projects worth a look" />
    </Section>
  );
}

// ---------- projects and chats from the Projects view ----------

/**
 * The home screen's two reads from Projects: projects that need the owner or are worth a look, and chats that are
 * working or waiting. They are separate requests from the features list, so they never hold it up, and a failure shows
 * nothing here.
 */
function useHomeProjects(): { needs: OverviewRow[]; worth: OverviewRow[]; chats: PortfolioChat[]; names: Map<string, string> } {
  const store = useStore();
  const portfolio = portfolioOf(store);
  useEffect(() => portfolio.retain('home'), [portfolio]);
  const overview = usePortfolio((s) => s.overview);
  const failed = usePortfolio((s) => !!s.overviewError || s.oldHub);
  const section = usePortfolio((s) => s.chats);
  const rows = useMemo(() => overview && !failed ? orderRows(overview.rows) : [], [overview, failed]);
  const needs = useMemo(() => rows.filter((r) => r.health === 'needs_you'), [rows]);
  const worth = useMemo(() => rows.filter((r) => r.health === 'at_risk'), [rows]);
  const chats = useMemo(() => section?.state === 'ready' ? activeChats(section.chats) : [], [section]);
  const names = useMemo(() => new Map(overview?.rows.map((r) => [r.project.id, r.project.name]) ?? []), [overview]);
  return { needs, worth, chats, names };
}

function AgentChats({ chats, names, now }: { chats: PortfolioChat[]; names: Map<string, string>; now: number }) {
  if (!chats.length) return null;
  return (
    <Section id="f-chats" title="In agent chats" count={chats.length}>
      <ul className={styles.group}>
        {chats.map((chat) => {
          const state = CHAT_STATE[chat.state];
          const project = chat.projectId ? names.get(chat.projectId) : undefined;
          return (
            <li key={`${chat.app}:${chat.id}`} className={styles.chat}>
              <span className={styles.chatHead}>
                <span className={styles.name}>{chat.title}</span>
                <Badge size="sm" tone={state.tone}>{state.label}</Badge>
              </span>
              <span className={styles.chatFacts}>
                {project && chat.projectId && <a className={styles.link} href={routeHash({ view: 'projects', project: chat.projectId, task: null, entry: null })}>{project}</a>}
                <span>{CHAT_APP[chat.app]}</span>
                {chat.updatedAt && <span>{`active ${agoWords(chat.updatedAt, now)}`}</span>}
                {chat.openUrl && <ExternalLink url={chat.openUrl} schemes={CHAT_LINK_SCHEMES}>Open</ExternalLink>}
              </span>
              {chat.goal && <span className={styles.line}>{chat.goal}</span>}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** What is happening now, in the pieces' own words. */
const currentStep = (f: FeatureRow) => f.pieces.find((p) => p.step && p.stage !== 'finished' && p.stage !== 'dropped')?.step ?? null;

export function featureLine(f: FeatureRow): string | null {
  return (f.flags.length > 0 && f.why) || f.outcome || currentStep(f);
}

export function featureTime(f: FeatureRow, now: number): string {
  if (f.stage === 'finished' && f.finishedAt) return 'Finished ' + agoWords(f.finishedAt, now);
  if (f.flags.includes('needs_you') && f.waitingSince) return 'Waiting on you for ' + duration(now - f.waitingSince);
  if (f.flags.includes('stuck') && f.waitingSince) return 'Stuck for ' + duration(now - f.waitingSince);
  return (f.stage === 'planned' ? 'Added ' : 'Started ') + dayName(f.startedAt, now);
}

function FeatureItem({ feature: f, now, offline, review }: { feature: FeatureRow; now: number; offline: boolean; review: FeaturePiece | null }) {
  const line = featureLine(f);
  return (
    <li className={styles.row}>
      <button type="button" className={styles.rowButton} data-feature={f.id} data-pieces={f.pieces.map((p) => p.taskId).join(' ')} onClick={() => openFeature(f.id)}>
        <span className={styles.rowMain}>
          <span className={styles.name}>{f.name}</span>
          <span className={styles.facts}>
            <StageBadges stage={f.stage} flags={f.flags} />
            <span className={styles.pieces}><Pips done={f.piecesDone} total={f.piecesTotal} /><span>{piecesText(f)}</span></span>
          </span>
          {line && <span className={styles.line}>{line}</span>}
        </span>
        <span className={styles.rowSide}>
          <span className={styles.when}>{featureTime(f, now)}</span>
          {f.cost > 0 && <span className={styles.num}>{usd(f.cost)}</span>}
        </span>
        {f.screenshotTaskId && <Screenshot key={f.screenshotTaskId} taskId={f.screenshotTaskId} />}
      </button>
      {(review || !f.named) && (
        <div className={styles.rowActions}>
          {review && <Button size="sm" onClick={() => openPiece(review.taskId)}>Review</Button>}
          {!f.named && <Button size="sm" variant="ghost" disabled={offline} onClick={() => { nameOnOpen = f.id; openFeature(f.id); }}>Name this feature</Button>}
        </div>
      )}
    </li>
  );
}

