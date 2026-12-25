import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { featureGroups, featureNeeds, stopReason, type NeedItem } from '@/lib/derive';
import { digestSummary, featuresOf } from '@/lib/features';
import { agoWords, dayName, duration, usd } from '@/lib/format';
import { activeChats, CHAT_APP, CHAT_LINK_SCHEMES, CHAT_STATE, dueWords, homeHealth, money, orderRows, portfolioOf, sharedRenewals } from '@/lib/portfolio';
import { go, routeHash } from '@/lib/route';
import type { FeatureRow, Scorecard } from '../../../src/features-types';
import type { OverviewRow, PortfolioChat, Renewal } from '../../../src/portfolio-types';
import { Pips, piecesText, Screenshot, StageBadges } from './FeatureParts';
import { focusAfterRemoval, mainRegion } from './focus';
import { useFeatures, useHub, useNow, usePortfolio, useStore, useTapSize } from './hub';
import { NeedRow } from './NeedRow';
import { ExternalLink } from './ProjectParts';
import { Term } from './Term';
import styles from './FeaturesView.module.css';

/** Set by a row's "Name this feature", so the feature opens with its naming form ready. */
let nameOnOpen: string | null = null;
export const takeNameOnOpen = (id: string) => { const match = nameOnOpen === id; nameOnOpen = null; return match; };

export const openFeature = (id: string) => go({ view: 'overview', feature: id, task: null, entry: null });
export const openPiece = (taskId: string) => go({ view: 'overview', task: taskId, entry: null, feature: null });

/**
 * The home: what the owner will be able to do, grouped by what it needs from them. A feature is the outcome; its pieces
 * are tasks. Reading order: what needs the owner, with its controls in place; what changed since the last look; the
 * work in progress and its chats; what is worth a look; what is planned and finished; and last, a few plain numbers.
 */
export function FeaturesView({ offline, needs, primaryNeed }: { offline: boolean; needs: readonly NeedItem[]; primaryNeed: string | undefined }) {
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
  const retried = useFeatures((s) => s.retried);
  const now = useNow(30_000);
  const tap = useTapSize();
  const groups = useMemo(() => list ? featureGroups(list.features, retried) : null, [list, retried]);
  const [marked, setMarked] = useState(false);
  const home = useHomeProjects();

  if (!board) return <Loading />;
  if (!board.projects.length) {
    return (
      <EmptyState title="Add a repository" description="Run ym init in your repository to coordinate AI tasks and features."
        action={
          <span style={{ display: 'inline-flex', gap: '8px', flexWrap: 'wrap' }}>
            <CopyButton value="ym init" label="Copy ym init" />
            <Button variant="secondary" onClick={() => go({ view: 'projects', task: null, entry: null, feature: null, project: null })}>Open Projects</Button>
          </span>
        } />
    );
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
  // While the hub is not answering, the band at the top of the page says so once; a second notice here would repeat it.
  const failed = error && !offline && (
    <Alert tone="warning" title="Your features could not be read">
      <span className={styles.alertText}>{error}{list ? ' Showing what was read last.' : ''}</span>
      <Button size={tap} variant="secondary" loading={pending} disabled={pending} onClick={() => { void features.read({ scorecard: true }); }}>Read again</Button>
    </Alert>
  );
  if (!list || !groups) {
    if (offline) return <p className={styles.note}>Your features show here once Yardmaster answers again.</p>;
    return failed || <Loading />;
  }

  const summary = digest ? digestSummary(digest, now) : null;
  return (
    <div className={styles.features} aria-busy={pending}>
      {failed}
      <Group id="f-needs" title="Needs you" items={groups.needs} now={now} offline={offline} projects={home.needs} renewals={home.overdue} needs={needs} primaryNeed={primaryNeed} />
      {summary && <SinceLastLooked lead={summary.lead} lines={summary.lines} tap={tap} onRead={() => { features.markRead(); setMarked(true); mainRegion()?.focus(); }} />}
      <p className="sr-only" role="status">{marked && !summary ? 'Marked as read' : ''}</p>
      {!list.features.length ? (
        <>
          <EmptyState title="Add work to see it here as a feature"
            description="Each feature is something you will be able to do. Its pieces are the tasks a coding agent works on." />
          <AgentChats chats={home.chats} names={home.names} now={now} />
          <WorthALook rows={home.worth} renewals={home.soon} />
        </>
      ) : (
        <>
          <Group id="f-progress" title="In progress" items={groups.progress} now={now} offline={offline} />
          <AgentChats chats={home.chats} names={home.names} now={now} />
          <WorthALook rows={home.worth} renewals={home.soon} />
          <Group id="f-planned" title="Planned" items={groups.planned} now={now} offline={offline} />
          <Group id="f-finished" title="Finished recently" items={groups.finished} now={now} offline={offline} />
        </>
      )}
      <ScorecardView card={scorecard} now={now} />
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

/**
 * `next` names the heading that takes focus when this section leaves the page while focus is inside it (Needs you
 * empties and its last piece of work moves on), so focus never falls to the top of the page.
 */
function Section({ id, title, count, next, children }: { id: string; title: ReactNode; count?: number; next?: string | undefined; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    return () => { if (node?.hasAttribute('data-focus-after') && node.contains(document.activeElement)) focusAfterRemoval(node); };
  }, []);
  return (
    <section ref={ref} className={styles.section} aria-labelledby={id + '-h'} data-focus-after={next}>
      <h2 id={id + '-h'} className={styles.heading} tabIndex={-1}>{title}{count !== undefined && <span className={styles.count}>{' '}{count}</span>}</h2>
      {children}
    </section>
  );
}

// ---------- since you last looked ----------

function SinceLastLooked({ lead, lines, tap, onRead }: { lead: string; lines: { featureId: string; name: string; text: string }[]; tap: 'sm' | 'md'; onRead: () => void }) {
  return (
    <section className={styles.digest} aria-label="Since you last looked">
      <p className={styles.digestLead}>{lead}</p>
      {lines.length > 0 && (
        <ul className={styles.digestLines}>
          {lines.map((line) => (
            <li key={line.featureId}>
              <a className={styles.link} href={routeHash({ view: 'overview', feature: line.featureId, task: null, entry: null })}>{line.name}</a>{' '}{line.text}
            </li>
          ))}
        </ul>
      )}
      <div><Button size={tap} variant="secondary" onClick={onRead}>Mark as read</Button></div>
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
      </>}
      {children}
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
          <Tile label="Features waiting on you" value={<span className={styles.num}>{card.waitingOnYou.count}</span>}
            context={!card.waitingOnYou.count ? 'Nothing is waiting' : card.waitingOnYou.oldestSince ? `Oldest for ${duration(now - card.waitingOnYou.oldestSince)}` : undefined} />
          <FirstTryTile card={card} />
          <CostTile card={card} />
        </ul>
      )}
    </Section>
  );
}

export function CostTile({ card }: { card: Scorecard }) {
  const { costPerFinished, costPerFinishedEstimated, firstTry, coverage, thrownAway } = card;
  const legacy = costPerFinishedEstimated === undefined;
  const label = legacy ? 'All spend per finished feature' : 'Cost per finished feature';
  const average = !firstTry.sample ? null : costPerFinished === null ? 'Unknown' : (
    <><span className={styles.num}>{usd(costPerFinished)}</span>{(costPerFinishedEstimated ?? card.estimated) && <span className={styles.estimated}> estimated</span>}</>
  );
  const context = costPerFinished === null
    ? (legacy ? 'Incomplete cost records for the last 28 days' : 'Some finished pieces lack a full cost history in the last 28 days')
    : (legacy ? 'All work in the last 28 days' : 'Attempts and reviews of finished pieces in the last 28 days');
  const partial = coverage && (coverage.cost.unknown.runs > 0 || coverage.unfinished > 0);
  const share = thrownAway.share === null ? '' : ` (${Math.round(thrownAway.share * 100)}%)`;
  return (
    <Tile label={label} value={average} context={context}>
      {thrownAway.usd > 0 && <p className={styles.tileContext}>
        All work{partial ? ' (partial)' : ''} · {usd(thrownAway.usd)}{share} on failed or canceled work and failed attempts
      </p>}
    </Tile>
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

function Group({ id, title, items, now, offline, projects = [], renewals = [], needs, primaryNeed }: {
  id: string; title: string; items: FeatureRow[]; now: number; offline: boolean; projects?: HomeRow[];
  /** Set on Needs you only: shared renewals that are overdue, each its own line. */
  renewals?: Renewal[];
  /** Set on Needs you only: the board's need rows, so each feature's waiting pieces get their controls in place. */
  needs?: readonly NeedItem[]; primaryNeed?: string | undefined;
}) {
  if (!items.length && !projects.length && !renewals.length) return null;
  return (
    <Section id={id} title={title} count={items.length + projects.length + renewals.length} next={needs ? 'f-progress-h' : undefined}>
      {items.length > 0 && (
        <ul className={styles.group}>
          {items.map((f) => <FeatureItem key={f.id} feature={f} now={now} offline={offline} needs={needs ? featureNeeds(f, needs) : []} primaryNeed={primaryNeed} />)}
        </ul>
      )}
      {projects.length > 0 && <ProjectLines rows={projects} label="Projects that need you" />}
      {renewals.length > 0 && <RenewalLines renewals={renewals} label="Shared renewals that are overdue" />}
    </Section>
  );
}

/** A project as the home counts it: `home` leaves out its own features when they are listed on the page. */
type HomeRow = { row: OverviewRow; home: ReturnType<typeof homeHealth> };

/** A managed project's line says only what it needs apart from its own features, when they are listed above it. */
function ProjectLines({ rows, label }: { rows: HomeRow[]; label: string }) {
  return (
    <ul className={styles.projectLines} aria-label={label}>
      {rows.map(({ row, home }) => (
        <li key={row.project.id}>
          <a className={styles.link} href={routeHash({ view: 'projects', project: row.project.id, task: null, entry: null })}>{row.project.name}</a>: {home.why}
        </li>
      ))}
    </ul>
  );
}

function RenewalLines({ renewals, label }: { renewals: Renewal[]; label: string }) {
  return (
    <ul className={styles.projectLines} aria-label={label}>
      {renewals.map((r) => (
        <li key={r.id}>
          <a className={styles.link} href={routeHash({ view: 'projects', task: null, entry: null })}>{r.name}</a>
          {`: ${money(r.amount, r.currency)}, ${r.dueInDays < 0 ? dueWords(r.dueInDays) : `due ${dueWords(r.dueInDays)}`}. ${r.projectId === null ? 'Shared by every project.' : 'For a project you removed from the list.'}`}
        </li>
      ))}
    </ul>
  );
}

/**
 * At-risk projects and shared renewals due within 3 days: nothing to do yet, so short lines after the work in progress
 * and its chats, not under Needs you. An overdue renewal needs the owner, so it sits under Needs you instead.
 */
function WorthALook({ rows, renewals }: { rows: HomeRow[]; renewals: Renewal[] }) {
  if (!rows.length && !renewals.length) return null;
  return (
    <Section id="f-worth" title="Worth a look" count={rows.length + renewals.length}>
      {rows.length > 0 && <ProjectLines rows={rows} label="Projects worth a look" />}
      {renewals.length > 0 && <RenewalLines renewals={renewals} label="Shared renewals due soon" />}
    </Section>
  );
}

// ---------- projects and chats from the Projects view ----------

/**
 * The home screen's reads from Projects: projects that need the owner or are worth a look, shared renewals that are
 * overdue or due soon, and chats that are working or waiting. They are separate requests from the features list, so
 * they never hold it up, and a failure shows nothing here. A managed project counts for what it needs apart from its
 * own features, which are listed already.
 */
function useHomeProjects(): { needs: HomeRow[]; worth: HomeRow[]; overdue: Renewal[]; soon: Renewal[]; chats: PortfolioChat[]; names: Map<string, string> } {
  const store = useStore();
  const portfolio = portfolioOf(store);
  useEffect(() => portfolio.retain('home'), [portfolio]);
  const overview = usePortfolio((s) => s.overview);
  const failed = usePortfolio((s) => !!s.overviewError || s.oldHub);
  const section = usePortfolio((s) => s.chats);
  const scope = useHub((s) => s.choice) || null;
  const shown = overview && !failed ? overview : null;
  const rows = useMemo(() => shown ? orderRows(shown.rows).map((row) => ({ row, home: homeHealth(row, scope) })) : [], [shown, scope]);
  const needs = useMemo(() => rows.filter((r) => r.home.health === 'needs_you'), [rows]);
  const worth = useMemo(() => rows.filter((r) => r.home.health === 'at_risk'), [rows]);
  const { overdue, soon } = useMemo(() => sharedRenewals(shown), [shown]);
  const chats = useMemo(() => section?.state === 'ready' ? activeChats(section.chats) : [], [section]);
  const names = useMemo(() => new Map(overview?.rows.map((r) => [r.project.id, r.project.name]) ?? []), [overview]);
  return { needs, worth, overdue, soon, chats, names };
}

function AgentChats({ chats, names, now }: { chats: PortfolioChat[]; names: Map<string, string>; now: number }) {
  if (!chats.length) return null;
  return (
    <Section id="f-chats" title={<>In <Term word="agent">agent</Term> chats</>} count={chats.length}>
      <ul className={styles.group}>
        {chats.map((chat) => {
          const state = CHAT_STATE[chat.state];
          const project = chat.projectId ? names.get(chat.projectId) : undefined;
          return (
            <li key={`${chat.app}:${chat.id}`} className={styles.chat}>
              <span className={styles.chatHead}>
                <span className={styles.name}>{chat.title}</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <Badge size="sm" tone={state.tone}>{state.label}</Badge>
                  <CopyButton value={chat.title} label="Copy chat title" iconOnly />
                </span>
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

/**
 * The row's second line. A flagged feature says why; a stuck one adds the stopped piece's own reason, so the owner
 * reads what went wrong without opening it, unless a control shown under the row (`shown`) already says it. Otherwise
 * the outcome, or what is happening now.
 */
export function featureLine(f: FeatureRow, shown: readonly NeedItem[] = []): string | null {
  if (f.flags.length > 0 && f.why) {
    const reason = stopReason(f);
    const said = shown.some((n) => n.why === reason || n.question === reason);
    return reason && !said && !f.why.includes(reason) ? `${f.why} ${reason}` : f.why;
  }
  return f.outcome || currentStep(f);
}

export function featureTime(f: FeatureRow, now: number): string {
  if (f.stage === 'finished' && f.finishedAt) return 'Finished ' + agoWords(f.finishedAt, now);
  if (f.flags.includes('needs_you') && f.waitingSince) return 'Waiting on you for ' + duration(now - f.waitingSince);
  if (f.flags.includes('stuck') && f.waitingSince) return 'Stuck for ' + duration(now - f.waitingSince);
  return (f.stage === 'planned' ? 'Added ' : 'Started ') + dayName(f.startedAt, now);
}

/**
 * One feature. Under Needs you, its waiting pieces follow with their own controls (answer, try again, approve), the
 * same rows Work shows: one piece shows its controls directly, several each get a sub-row naming the piece.
 */
function FeatureItem({ feature: f, now, offline, needs, primaryNeed }: { feature: FeatureRow; now: number; offline: boolean; needs: NeedItem[]; primaryNeed?: string | undefined }) {
  const line = featureLine(f, needs);
  const tap = useTapSize();
  const shots = new Set(f.pieces.filter((p) => p.hasScreenshot).map((p) => p.taskId));
  return (
    <li className={styles.row}>
      <button type="button" className={styles.rowButton} data-feature={f.id} data-pieces={f.pieces.map((p) => p.taskId).join(' ')} onClick={() => openFeature(f.id)}>
        <span className={styles.rowMain}>
          <span className={styles.name}>{f.name}</span>
          <span className={styles.facts}>
            <StageBadges stage={f.stage} flags={f.flags} />
            <span className={styles.pieces}><Pips done={f.piecesDone} total={f.piecesTotal} /><span>{piecesText(f)}</span></span>
          </span>
          {line && <span className={f.flags.length ? styles.lineClamped : styles.line}>{line}</span>}
        </span>
        <span className={styles.rowSide}>
          <span className={styles.when}>{featureTime(f, now)}</span>
          {f.cost > 0 && <span className={styles.num}>{usd(f.cost)}</span>}
        </span>
        {f.screenshotTaskId && <Screenshot key={f.screenshotTaskId} taskId={f.screenshotTaskId} />}
      </button>
      {needs.length > 0 && (
        <ul className={styles.needs} aria-label={`What ${f.name} needs from you`}>
          {needs.map((item) => <NeedRow key={item.id} item={item} primary={item.id === primaryNeed} disabled={offline} plain head={needs.length > 1} screenshot={shots.has(item.id)} />)}
        </ul>
      )}
      {!f.named && (
        <div className={styles.rowActions}>
          <Button size={tap} variant="ghost" disabled={offline} onClick={() => { nameOnOpen = f.id; openFeature(f.id); }}>Name this feature</Button>
        </div>
      )}
    </li>
  );
}
