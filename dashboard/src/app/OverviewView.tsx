import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, RotateCw, Wrench } from 'lucide-react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge, type BadgeTone } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import type { NeedItem, WorkLists } from '@/lib/derive';
import { agoWords, elapsed, LABEL, phaseOf, plural, shortTitle } from '@/lib/format';
import { activeChats, CHAT_APP, CHAT_LINK_SCHEMES, deploymentWords, dueWords, money, orderRows, portfolioOf, safeLink, sharedRenewals } from '@/lib/portfolio';
import { go } from '@/lib/route';
import type { DomainUptime, OverviewRow, PortfolioChat, Renewal } from '../../../src/portfolio-types';
import { useHub, useNow, usePortfolio, useStore, useTapSize } from './hub';
import { NeedRow } from './NeedRow';
import { openProject } from './ProjectParts';
import styles from './OverviewView.module.css';

type ProjectFilter = 'all' | 'attention' | 'healthy';

interface AttentionProjectItem {
  kind: 'project';
  id: string;
  severity: 'danger' | 'warning';
  tag: string;
  tagTone: BadgeTone;
  rank: number;
  projectId: string;
  yardProjectId: string | null;
  projectName: string;
  reason: string;
  actionLabel: string | null;
  actionUrl: string | null;
  runId: number | null;
  fixPrompt: string | null;
}

interface AttentionUptimeItem {
  kind: 'uptime';
  id: string;
  severity: 'danger' | 'warning';
  tag: string;
  tagTone: BadgeTone;
  rank: number;
  projectId: string;
  projectName: string;
  check: DomainUptime;
  reason: string;
}

interface AttentionRenewalItem {
  kind: 'renewal';
  id: string;
  severity: 'danger' | 'warning';
  tag: string;
  tagTone: BadgeTone;
  rank: number;
  renewal: Renewal;
}

interface AttentionChatItem {
  kind: 'chat';
  id: string;
  severity: 'danger' | 'warning';
  tag: string;
  tagTone: BadgeTone;
  rank: number;
  chat: PortfolioChat;
  projectName: string | null;
}

type AttentionEntry = AttentionProjectItem | AttentionUptimeItem | AttentionRenewalItem | AttentionChatItem;

const RECENT_ERROR_MS = 24 * 60 * 60_000;

/**
 * Turns each project that needs attention or is at risk into a concrete, action-ready triage row with the best
 * direct link (failed deployment, failed workflow run, or GitHub repo) so you never have to hunt for what broke.
 */
function buildProjectAttention(row: OverviewRow, now: number): AttentionProjectItem | null {
  if (row.health !== 'needs_you' && row.health !== 'at_risk') return null;
  const prod = row.deployment.state === 'ready' ? row.deployment.latestProduction : null;
  const buildBad = row.build.state === 'ready' && row.build.tone === 'bad';
  const openPrs = row.github.state === 'ready' ? row.github.openPullRequests : 0;
  const openIssues = row.github.state === 'ready' ? row.github.openIssues : 0;
  const repoUrl = row.project.repo ? safeLink(`https://github.com/${row.project.repo}`) : null;

  if (prod?.state === 'failed') {
    const when = prod.createdAt ? ` · ${agoWords(prod.createdAt, now)}` : '';
    const title = prod.title ? ` (${shortTitle(prod.title, 60)})` : '';
    return {
      kind: 'project',
      id: `proj:${row.project.id}`,
      severity: 'danger',
      tag: 'Deploy failed',
      tagTone: 'danger',
      rank: 0,
      projectId: row.project.id,
      yardProjectId: row.project.yardProjectId,
      projectName: row.project.name,
      reason: `${prod.environment || 'Production'} deployment failed${title}${when}`,
      actionLabel: safeLink(prod.url) ? 'View deploy' : repoUrl ? 'GitHub' : null,
      actionUrl: safeLink(prod.url) ?? repoUrl,
      runId: null,
      fixPrompt: `Investigate and fix the failing ${prod.environment || 'Production'} deployment for ${row.project.name}${prod.title ? ` (${prod.title})` : ''}.`,
    };
  }

  if (buildBad && row.build.state === 'ready') {
    const workflow = row.build.runTitle ? ` (${row.build.runTitle})` : '';
    const extra: string[] = [];
    if (openPrs) extra.push(plural(openPrs, 'open PR', 'open PRs'));
    if (openIssues) extra.push(plural(openIssues, 'issue', 'issues'));
    const suffix = extra.length ? ` · ${extra.join(', ')}` : '';
    const buildUrl = safeLink(row.build.url) ?? (row.project.repo ? safeLink(`https://github.com/${row.project.repo}/actions`) : null);
    return {
      kind: 'project',
      id: `proj:${row.project.id}`,
      severity: 'danger',
      tag: 'Build failed',
      tagTone: 'danger',
      rank: 1,
      projectId: row.project.id,
      yardProjectId: row.project.yardProjectId,
      projectName: row.project.name,
      reason: `Main branch build failed${workflow}${suffix}`,
      actionLabel: buildUrl ? 'View build' : null,
      actionUrl: buildUrl,
      runId: row.build.runId ?? null,
      fixPrompt: `Fix the failing "${row.build.runTitle ?? 'CI'}" workflow on ${row.build.branch} for ${row.project.name}${buildUrl ? ` (${buildUrl})` : ''}.`,
    };
  }

  if (row.health === 'needs_you') {
    return {
      kind: 'project',
      id: `proj:${row.project.id}`,
      severity: 'danger',
      tag: 'Needs you',
      tagTone: 'danger',
      rank: 2,
      projectId: row.project.id,
      yardProjectId: row.project.yardProjectId,
      projectName: row.project.name,
      reason: row.why,
      actionLabel: repoUrl ? 'GitHub' : null,
      actionUrl: repoUrl,
      runId: null,
      fixPrompt: null,
    };
  }

  return {
    kind: 'project',
    id: `proj:${row.project.id}`,
    severity: 'warning',
    tag: 'At risk',
    tagTone: 'warning',
    rank: 5,
    projectId: row.project.id,
    yardProjectId: row.project.yardProjectId,
    projectName: row.project.name,
    reason: row.why,
    actionLabel: repoUrl ? 'GitHub' : null,
    actionUrl: repoUrl,
    runId: null,
    fixPrompt: null,
  };
}

/**
 * Unified home command center: 4 real live numbers, one prioritized "Needs attention" queue,
 * live running agents/tasks, and a clean scannable table of active projects.
 */
export function OverviewView({
  offline,
  lists,
  primaryNeed,
  onAddProject,
  onFixWithAi,
}: {
  offline: boolean;
  lists: WorkLists | null;
  primaryNeed: string | undefined;
  onAddProject: () => void;
  onFixWithAi?: (yardProjectId: string, prompt: string) => void;
}) {
  const store = useStore();
  const portfolio = portfolioOf(store);
  useEffect(() => portfolio.retain('home'), [portfolio]);
  const board = useHub((s) => s.board);
  const overview = usePortfolio((s) => s.overview);
  const error = usePortfolio((s) => s.overviewError);
  const pending = usePortfolio((s) => s.pending);
  const chatSection = usePortfolio((s) => s.chats);
  const now = useNow(30_000);
  const tap = useTapSize();
  const [filter, setFilter] = useState<ProjectFilter>('all');
  const [showUnconnected, setShowUnconnected] = useState(false);
  const [uptimeChecks, setUptimeChecks] = useState<{ projectId: string; projectName: string; check: DomainUptime }[]>([]);
  const [rerunning, setRerunning] = useState<Record<string, 'pending' | 'done' | string>>({});

  useEffect(() => {
    if (offline || !overview) return;
    let alive = true;
    portfolio.uptime().then((rows) => { if (alive && Array.isArray(rows)) setUptimeChecks(rows); }).catch(() => { /* ignore on older hubs */ });
    return () => { alive = false; };
  }, [portfolio, offline, overview?.generatedAt]);

  const uptimeByProject = useMemo(() => {
    const map = new Map<string, DomainUptime>();
    for (const row of uptimeChecks) {
      const existing = map.get(row.projectId);
      if (!existing || (!row.check.ok && existing.ok)) map.set(row.projectId, row.check);
    }
    return map;
  }, [uptimeChecks]);

  const triggerRerun = async (projectId: string, runId: number) => {
    setRerunning((cur) => ({ ...cur, [projectId]: 'pending' }));
    try {
      await portfolio.rerunWorkflow(projectId, runId);
      setRerunning((cur) => ({ ...cur, [projectId]: 'done' }));
    } catch (e) {
      setRerunning((cur) => ({ ...cur, [projectId]: (e as Error).message }));
    }
  };

  const orderedRows = useMemo(() => (overview ? orderRows(overview.rows) : []), [overview]);
  const connectedRows = useMemo(() => orderedRows.filter((r) => r.health !== 'unknown'), [orderedRows]);
  const unconnectedRows = useMemo(() => orderedRows.filter((r) => r.health === 'unknown'), [orderedRows]);
  const names = useMemo(() => new Map(orderedRows.map((r) => [r.project.id, r.project.name])), [orderedRows]);

  const allChats = useMemo(() => (chatSection?.state === 'ready' ? chatSection.chats : []), [chatSection]);
  const liveChats = useMemo(() => activeChats(allChats), [allChats]);
  const attentionChats = useMemo(() => {
    const cutoff = now - RECENT_ERROR_MS;
    return allChats
      .filter((c) => c.state === 'needs_you' || (c.state === 'error' && c.updatedAt !== null && c.updatedAt >= cutoff))
      .slice(0, 6);
  }, [allChats, now]);

  const renewals = useMemo(() => sharedRenewals(overview), [overview]);

  const attentionItems = useMemo<AttentionEntry[]>(() => {
    const items: AttentionEntry[] = [];
    for (const row of uptimeChecks) {
      if (!row.check.ok) {
        items.push({
          kind: 'uptime',
          id: `up:${row.check.host}`,
          severity: 'danger',
          tag: 'Site down',
          tagTone: 'danger',
          rank: -1,
          projectId: row.projectId,
          projectName: row.projectName,
          check: row.check,
          reason: `${row.check.host} returned ${row.check.error || 'an error'}${row.check.latencyMs ? ` (${row.check.latencyMs}ms)` : ''}`,
        });
      } else if (row.check.sslDaysLeft !== null && row.check.sslDaysLeft <= 14) {
        items.push({
          kind: 'uptime',
          id: `ssl:${row.check.host}`,
          severity: 'warning',
          tag: 'SSL expiring',
          tagTone: 'warning',
          rank: 4,
          projectId: row.projectId,
          projectName: row.projectName,
          check: row.check,
          reason: `${row.check.host} SSL certificate expires in ${row.check.sslDaysLeft} days (${row.check.sslExpiresOn})`,
        });
      }
    }
    for (const row of orderedRows) {
      const item = buildProjectAttention(row, now);
      if (item) items.push(item);
    }
    for (const chat of attentionChats) {
      items.push({
        kind: 'chat',
        id: `chat:${chat.app}:${chat.id}`,
        severity: chat.state === 'error' ? 'danger' : 'warning',
        tag: chat.state === 'error' ? 'Chat error' : 'Waiting on you',
        tagTone: chat.state === 'error' ? 'danger' : 'warning',
        rank: chat.state === 'needs_you' ? 2 : 3,
        chat,
        projectName: chat.projectId ? names.get(chat.projectId) ?? null : null,
      });
    }
    for (const r of renewals.overdue) {
      items.push({ kind: 'renewal', id: `ren:${r.id}`, severity: 'danger', tag: 'Overdue', tagTone: 'danger', rank: 3, renewal: r });
    }
    for (const r of renewals.soon) {
      items.push({ kind: 'renewal', id: `ren:${r.id}`, severity: 'warning', tag: 'Due soon', tagTone: 'warning', rank: 6, renewal: r });
    }
    return items.sort((a, b) => a.rank - b.rank);
  }, [uptimeChecks, orderedRows, attentionChats, renewals, names, now]);

  const taskNeeds: readonly NeedItem[] = lists?.needs ?? [];
  const runningTasks = lists?.working ?? [];
  const totalAttention = taskNeeds.length + attentionItems.length;
  const totalRunning = liveChats.length + runningTasks.length;

  const stats = useMemo(() => {
    let openPrs = 0;
    let waitingReviews = 0;
    let prsProjects = 0;
    let healthy = 0;
    let failedBuilds = 0;
    let failedDeploys = 0;
    for (const r of connectedRows) {
      if (r.health === 'on_track') healthy++;
      if (r.build.state === 'ready' && r.build.tone === 'bad') failedBuilds++;
      if (r.deployment.state === 'ready' && r.deployment.latestProduction?.state === 'failed') failedDeploys++;
      if (r.github.state === 'ready' && r.github.openPullRequests > 0) {
        openPrs += r.github.openPullRequests;
        waitingReviews += r.github.waitingForReview;
        prsProjects++;
      }
    }
    return { openPrs, waitingReviews, prsProjects, healthy, totalConnected: connectedRows.length, failedBuilds, failedDeploys };
  }, [connectedRows]);

  const visibleProjects = useMemo(() => {
    if (filter === 'attention') return connectedRows.filter((r) => r.health === 'needs_you' || r.health === 'at_risk');
    if (filter === 'healthy') return connectedRows.filter((r) => r.health === 'on_track');
    return connectedRows;
  }, [connectedRows, filter]);

  if (!board || (!overview && !error && !offline)) {
    return (
      <div className={styles.overview} aria-busy="true">
        <Skeleton lines={2} label="Loading overview" className={styles.skeleton} />
        <Skeleton lines={4} className={styles.skeleton} />
      </div>
    );
  }

  const failedBanner = error && !offline && (
    <Alert tone="warning" title="Could not refresh project status">
      <span className={styles.alertText}>{error}{overview ? ' Showing the last update.' : ''}</span>
      <Button size={tap} variant="secondary" loading={pending} disabled={pending} onClick={() => { void portfolio.readOverview(true); }}>Try again</Button>
    </Alert>
  );

  if (!orderedRows.length && !taskNeeds.length && !runningTasks.length && !liveChats.length) {
    return (
      <div className={styles.overview}>
        {failedBanner}
        <EmptyState
          title="Add a project to start tracking"
          description="Connect a local folder or GitHub repository to watch builds, deployments, pull requests, and live agent chats."
          action={<Button onClick={onAddProject} disabled={offline}>Add project</Button>}
        />
      </div>
    );
  }

  const attentionParts: string[] = [];
  if (stats.failedDeploys) attentionParts.push(plural(stats.failedDeploys, 'failed deploy', 'failed deploys'));
  if (stats.failedBuilds) attentionParts.push(plural(stats.failedBuilds, 'failed build', 'failed builds'));
  if (taskNeeds.length) attentionParts.push(plural(taskNeeds.length, 'task', 'tasks'));
  if (attentionChats.length) attentionParts.push(plural(attentionChats.length, 'chat', 'chats'));
  const attentionSub = totalAttention === 0 ? 'All clear' : attentionParts.join(' · ') || 'Review below';

  const runningParts: string[] = [];
  if (liveChats.length) runningParts.push(plural(liveChats.length, 'agent chat', 'agent chats'));
  if (runningTasks.length) runningParts.push(plural(runningTasks.length, 'task', 'tasks'));
  const runningSub = totalRunning === 0 ? 'Idle right now' : runningParts.join(' · ');

  const prSub = stats.openPrs === 0
    ? 'None open'
    : stats.waitingReviews > 0
      ? `${plural(stats.waitingReviews, 'waiting for review', 'waiting for review')}`
      : `across ${plural(stats.prsProjects, 'project', 'projects')}`;

  const jumpTo = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  return (
    <div className={styles.overview} aria-busy={pending}>
      {failedBanner}

      <ul className={styles.stats} aria-label="Live summary">
        <li>
          <button type="button" className={styles.statCard} onClick={() => jumpTo('overview-attention')}>
            <span className={styles.statLabel}>Needs attention</span>
            <span className={styles.statValue} data-tone={totalAttention > 0 ? 'danger' : 'success'}>{totalAttention}</span>
            <span className={styles.statDetail}>{attentionSub}</span>
          </button>
        </li>
        <li>
          <button type="button" className={styles.statCard} data-static={totalRunning === 0 || undefined} onClick={() => totalRunning > 0 && jumpTo('overview-running')}>
            <span className={styles.statLabel}>Running now</span>
            <span className={styles.statValue} data-tone={totalRunning > 0 ? 'info' : undefined}>{totalRunning}</span>
            <span className={styles.statDetail}>{runningSub}</span>
          </button>
        </li>
        <li>
          <button type="button" className={styles.statCard} onClick={() => jumpTo('overview-projects')}>
            <span className={styles.statLabel}>Open PRs</span>
            <span className={styles.statValue}>{stats.openPrs}</span>
            <span className={styles.statDetail}>{prSub}</span>
          </button>
        </li>
        <li>
          <button type="button" className={styles.statCard} onClick={() => jumpTo('overview-projects')}>
            <span className={styles.statLabel}>Projects healthy</span>
            <span className={styles.statValue} data-tone={stats.totalConnected > 0 && stats.healthy === stats.totalConnected ? 'success' : undefined}>
              {stats.healthy} / {stats.totalConnected}
            </span>
            <span className={styles.statDetail}>
              {unconnectedRows.length ? `${unconnectedRows.length} unconnected` : stats.healthy === stats.totalConnected ? 'All connected' : `${stats.totalConnected - stats.healthy} to look at`}
            </span>
          </button>
        </li>
      </ul>

      <section id="overview-attention" className={styles.section} aria-labelledby="overview-attention-h">
        <div className={styles.sectionHead}>
          <h2 id="overview-attention-h" className={styles.heading}>
            Needs attention <span className={styles.count}>{totalAttention}</span>
          </h2>
        </div>
        {totalAttention === 0 ? (
          <div className={styles.allClear}>
            <span className={styles.clearDot} aria-hidden="true" />
            <span>All clear — no failed builds, broken deployments, or waiting agents.</span>
          </div>
        ) : (
          <ul className={styles.group}>
            {taskNeeds.map((item) => (
              <NeedRow key={item.id} item={item} primary={item.id === primaryNeed} disabled={offline} />
            ))}
            {attentionItems.map((entry) => {
              if (entry.kind === 'uptime') {
                return (
                  <li key={entry.id} className={styles.attentionRow} data-severity={entry.severity}>
                    <button
                      type="button"
                      className={styles.attentionMain}
                      data-project={entry.projectId}
                      onClick={() => openProject(entry.projectId, 'overview')}
                    >
                      <span className={styles.attentionTop}>
                        <span className={styles.projectTitle}>{entry.projectName}</span>
                        <Badge size="sm" tone={entry.tagTone}>{entry.tag}</Badge>
                      </span>
                      <span className={styles.reason}>{entry.reason}</span>
                    </button>
                    <div className={styles.attentionActions}>
                      {safeLink(entry.check.url) && (
                        <a className={styles.actionLink} href={safeLink(entry.check.url)!} target="_blank" rel="noreferrer noopener">
                          Open site
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </a>
                      )}
                      <Button size="sm" variant="secondary" onClick={() => openProject(entry.projectId, 'overview')}>
                        Inspect
                      </Button>
                    </div>
                  </li>
                );
              }
              if (entry.kind === 'project') {
                const rerunState = rerunning[entry.projectId];
                return (
                  <li key={entry.id} className={styles.attentionRow} data-severity={entry.severity}>
                    <button
                      type="button"
                      className={styles.attentionMain}
                      data-project={entry.projectId}
                      onClick={() => openProject(entry.projectId, 'overview')}
                    >
                      <span className={styles.attentionTop}>
                        <span className={styles.projectTitle}>{entry.projectName}</span>
                        <Badge size="sm" tone={entry.tagTone}>{entry.tag}</Badge>
                      </span>
                      <span className={styles.reason}>
                        {entry.reason}
                        {rerunState && rerunState !== 'pending' && rerunState !== 'done' ? ` · ${rerunState}` : ''}
                      </span>
                    </button>
                    <div className={styles.attentionActions}>
                      {entry.runId && !offline && (
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={rerunState === 'pending'}
                          disabled={rerunState === 'pending' || rerunState === 'done'}
                          onClick={() => { void triggerRerun(entry.projectId, entry.runId!); }}
                        >
                          <RotateCw size={13} aria-hidden="true" />
                          {rerunState === 'done' ? 'Rerunning' : 'Rerun'}
                        </Button>
                      )}
                      {entry.yardProjectId && entry.fixPrompt && onFixWithAi && !offline && (
                        <Button size="sm" variant="secondary" onClick={() => onFixWithAi(entry.yardProjectId!, entry.fixPrompt!)}>
                          <Wrench size={13} aria-hidden="true" />
                          Fix with AI
                        </Button>
                      )}
                      {safeLink(entry.actionUrl) && entry.actionLabel && (
                        <a className={styles.actionLink} href={safeLink(entry.actionUrl)!} target="_blank" rel="noreferrer noopener">
                          {entry.actionLabel}
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </a>
                      )}
                      <Button size="sm" variant="secondary" onClick={() => openProject(entry.projectId, 'overview')}>
                        Inspect
                      </Button>
                    </div>
                  </li>
                );
              }
              if (entry.kind === 'chat') {
                const openHref = safeLink(entry.chat.openUrl, CHAT_LINK_SCHEMES);
                return (
                  <li key={entry.id} className={styles.attentionRow} data-severity={entry.severity}>
                    <button
                      type="button"
                      className={styles.attentionMain}
                      data-static={!entry.chat.projectId || undefined}
                      onClick={() => entry.chat.projectId && openProject(entry.chat.projectId, 'overview')}
                    >
                      <span className={styles.attentionTop}>
                        <span className={styles.projectTitle}>{entry.projectName ?? CHAT_APP[entry.chat.app]}</span>
                        <Badge size="sm" tone={entry.tagTone}>{entry.tag}</Badge>
                      </span>
                      <span className={styles.reason}>
                        {entry.chat.title}
                        {entry.chat.updatedAt ? ` · ${agoWords(entry.chat.updatedAt, now)}` : ''}
                      </span>
                    </button>
                    <div className={styles.attentionActions}>
                      <CopyButton value={entry.chat.title} label="Copy chat title" iconOnly />
                      {openHref && (
                        <a className={styles.actionLink} href={openHref} target="_blank" rel="noreferrer noopener">
                          Open
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </li>
                );
              }
              const r = entry.renewal;
              return (
                <li key={entry.id} className={styles.attentionRow} data-severity={entry.severity}>
                  <button
                    type="button"
                    className={styles.attentionMain}
                    onClick={() => go({ view: 'subscriptions', project: null, task: null, entry: null, feature: null })}
                  >
                    <span className={styles.attentionTop}>
                      <span className={styles.projectTitle}>{r.name}</span>
                      <Badge size="sm" tone={entry.tagTone}>{entry.tag}</Badge>
                    </span>
                    <span className={styles.reason}>
                      {money(r.amount, r.currency)} · {r.dueInDays < 0 ? dueWords(r.dueInDays) : `due ${dueWords(r.dueInDays)}`}
                    </span>
                  </button>
                  <div className={styles.attentionActions}>
                    <Button size="sm" variant="secondary" onClick={() => go({ view: 'subscriptions', project: null, task: null, entry: null, feature: null })}>
                      Manage
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {totalRunning > 0 && (
        <section id="overview-running" className={styles.section} aria-labelledby="overview-running-h">
          <div className={styles.sectionHead}>
            <h2 id="overview-running-h" className={styles.heading}>
              Running now <span className={styles.count}>{totalRunning}</span>
            </h2>
          </div>
          <ul className={styles.group}>
            {liveChats.map((chat) => {
              const project = chat.projectId ? names.get(chat.projectId) : null;
              const openHref = safeLink(chat.openUrl, CHAT_LINK_SCHEMES);
              return (
                <li key={`${chat.app}:${chat.id}`} className={styles.runRow}>
                  <div className={styles.runMain}>
                    <div className={styles.runTop}>
                      <span className={styles.pulseDot} aria-hidden="true" />
                      <span className={styles.runTitle}>{chat.title}</span>
                    </div>
                    <div className={styles.runMeta}>
                      {project && chat.projectId && (
                        <>
                          <button type="button" className={styles.runProjectBtn} onClick={() => openProject(chat.projectId!, 'overview')}>
                            {project}
                          </button>
                          <span aria-hidden="true">·</span>
                        </>
                      )}
                      <span>{CHAT_APP[chat.app]}</span>
                      {chat.updatedAt && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>active {agoWords(chat.updatedAt, now)}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className={styles.runActions}>
                    <CopyButton value={chat.title} label="Copy chat title" iconOnly />
                    {openHref && (
                      <a className={styles.actionLink} href={openHref} target="_blank" rel="noreferrer noopener">
                        Open
                        <ArrowUpRight size={14} aria-hidden="true" />
                      </a>
                    )}
                  </div>
                </li>
              );
            })}
            {runningTasks.map((task) => {
              const phase = phaseOf(task);
              return (
                <li key={task.id} className={styles.runRow}>
                  <button
                    type="button"
                    className={styles.attentionMain}
                    onClick={() => go({ view: 'overview', task: task.id, entry: null, feature: null, project: null })}
                  >
                    <span className={styles.runTop}>
                      <span className={styles.pulseDot} aria-hidden="true" />
                      <span className={styles.runTitle}>{shortTitle(task.title)}</span>
                    </span>
                    <span className={styles.runMeta}>
                      <span>{LABEL[task.status]}{phase ? ` · ${phase}` : ''}</span>
                      {task.agent && <><span>·</span><span>{task.agent}</span></>}
                      <span>·</span>
                      <span>{elapsed(task.startedAt, now)}</span>
                    </span>
                  </button>
                  <div className={styles.runActions}>
                    <Button size="sm" variant="secondary" onClick={() => go({ view: 'overview', task: task.id, entry: null, feature: null, project: null })}>
                      Details
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section id="overview-projects" className={styles.section} aria-labelledby="overview-projects-h">
        <div className={styles.sectionHead}>
          <h2 id="overview-projects-h" className={styles.heading}>
            Projects <span className={styles.count}>{connectedRows.length}</span>
          </h2>
          <div className={styles.filters} role="group" aria-label="Filter projects">
            <button type="button" className={styles.filter} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
              All ({connectedRows.length})
            </button>
            <button type="button" className={styles.filter} aria-pressed={filter === 'attention'} onClick={() => setFilter('attention')}>
              Needs attention ({connectedRows.length - stats.healthy})
            </button>
            <button type="button" className={styles.filter} aria-pressed={filter === 'healthy'} onClick={() => setFilter('healthy')}>
              On track ({stats.healthy})
            </button>
          </div>
        </div>

        {visibleProjects.length === 0 ? (
          <p className={styles.note}>No projects match this filter.</p>
        ) : (
          <div className={styles.group}>
            <div className={styles.tableHeader} aria-hidden="true">
              <span>Project</span>
              <span>Build</span>
              <span>Deployment</span>
              <span>GitHub</span>
            </div>
            <ul className={styles.projectList}>
              {visibleProjects.map((row) => (
                <li key={row.project.id}>
                  <ProjectTableRow row={row} now={now} uptime={uptimeByProject.get(row.project.id)} />
                </li>
              ))}
            </ul>
          </div>
        )}

        {unconnectedRows.length > 0 && (
          <div className={styles.unconnectedBlock}>
            <button
              type="button"
              className={styles.unconnectedToggle}
              aria-expanded={showUnconnected}
              onClick={() => setShowUnconnected((v) => !v)}
            >
              {showUnconnected ? 'Hide' : 'Show'} {plural(unconnectedRows.length, 'unconnected folder', 'unconnected folders')}
            </button>
            {showUnconnected && (
              <ul className={styles.group}>
                {unconnectedRows.map((row) => (
                  <li key={row.project.id}>
                    <ProjectTableRow row={row} now={now} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function ProjectTableRow({ row, now, uptime }: { row: OverviewRow; now: number; uptime?: DomainUptime }) {
  const buildCell = (() => {
    if (row.build.state === 'error') return { text: 'Error', tone: 'danger' as const };
    if (row.build.state !== 'ready') return { text: '—', tone: undefined };
    if (row.build.tone === 'bad') return { text: 'Failed', tone: 'danger' as const };
    if (row.build.tone === 'good') return { text: 'Passing', tone: 'success' as const };
    if (row.build.label.toLowerCase().includes('running')) return { text: 'Running', tone: 'info' as const };
    return { text: 'No runs', tone: undefined };
  })();

  const deployCell = (() => {
    if (row.deployment.state === 'error') return { text: 'Error', tone: 'danger' as const };
    if (row.deployment.state !== 'ready') return { text: '—', tone: undefined };
    const shown = row.deployment.latestProduction ?? row.deployment.latest;
    if (!shown) return { text: '—', tone: undefined };
    const w = deploymentWords(shown);
    const when = shown.createdAt ? ` · ${agoWords(shown.createdAt, now)}` : '';
    const tone = w.tone === 'danger' ? 'danger' as const : w.tone === 'success' && shown.production ? 'success' as const : undefined;
    return { text: `${w.text}${when}`, tone };
  })();

  const githubCell = (() => {
    if (row.github.state === 'error') return { text: 'GitHub error', tone: 'danger' as const };
    if (row.github.state !== 'ready') return { text: 'Not linked', tone: undefined };
    const parts: string[] = [];
    if (row.github.openPullRequests) parts.push(plural(row.github.openPullRequests, 'PR', 'PRs'));
    if (row.github.openIssues) parts.push(plural(row.github.openIssues, 'issue', 'issues'));
    return { text: parts.length ? parts.join(' · ') : 'Clean', tone: undefined };
  })();

  return (
    <button
      type="button"
      className={styles.projectRowBtn}
      data-project={row.project.id}
      onClick={() => openProject(row.project.id, 'overview')}
    >
      <span className={styles.projectIdentity}>
        <span className={styles.statusDot} data-health={row.health} aria-hidden="true" />
        <span className={styles.projectTitle}>{row.project.name}</span>
        {uptime && (
          <Badge size="sm" tone={uptime.ok ? 'success' : 'danger'}>
            {uptime.ok ? `${uptime.status} · ${uptime.latencyMs ?? 0}ms` : uptime.error || 'Down'}
          </Badge>
        )}
        {row.chats && row.chats.working > 0 && (
          <Badge size="sm" tone="info">{row.chats.working} active</Badge>
        )}
      </span>
      <span className={styles.cell} data-tone={buildCell.tone}>{buildCell.text}</span>
      <span className={styles.cell} data-tone={deployCell.tone}>{deployCell.text}</span>
      <span className={styles.cell} data-tone={githubCell.tone}>{githubCell.text}</span>
    </button>
  );
}
