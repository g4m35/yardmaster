import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { ArrowUpRight, CircleAlert, CreditCard, GitMerge, MessageSquare, Plus, RefreshCw, Rocket, RotateCw, Settings, Waypoints, Wrench } from 'lucide-react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { ConfirmMorph } from '@/components/arc/confirm-morph/confirm-morph';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { Input } from '@/components/arc/input/input';
import { Select } from '@/components/arc/select/select';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/arc/tabs/tabs';
import { agoWords, plural } from '@/lib/format';
import {
  CHAT_APP, CHAT_LINK_SCHEMES, CHAT_STATE, CHECKS, DEPLOYMENT_SOURCE, deploymentWhere, deploymentWords, noProductionWords,
  portfolioOf, refusal, reviewWords, runWords, safeLink,
} from '@/lib/portfolio';
import { go } from '@/lib/route';
import type {
  ChatSection, Deployment, DeploymentData, DeploymentSection, DomainUptime, GitHubSection, PortfolioChat, PortfolioProject,
  ProjectDetail, VercelProjectChoice,
} from '../../../src/portfolio-types';
import { useAction } from './action';
import { useHub, useNow, usePortfolio, useStore, useTapSize } from './hub';
import { ExternalLink, HealthBadge, NotReady, OffReason } from './ProjectParts';
import { Renewals } from './Renewals';
import { StackMap } from './StackMap';
import styles from './ProjectWorkspace.module.css';

type ProjectTab = 'stack' | 'issues' | 'deployments' | 'chats' | 'subscriptions' | 'settings';
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const time = (iso: string | null) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : null; };

/**
 * Full-screen Project Hub workspace for one project: Stack map, Issues & PRs, Deployments,
 * Chats & Tasks, Subscriptions, and Settings — right in the main canvas.
 */
export function ProjectWorkspace({
  projectId,
  offline,
  embedded = false,
  onNewTask,
}: {
  projectId: string;
  offline: boolean;
  /** Under a page that already names the project and says how it is. */
  embedded?: boolean;
  onNewTask: (yardProjectId: string, prompt?: string) => void;
}) {
  const store = useStore();
  const portfolio = portfolioOf(store);
  const detailState = usePortfolio((s) => s.detail);
  const overview = usePortfolio((s) => s.overview);
  const tap = useTapSize();
  const [tab, setTab] = useState<ProjectTab>('stack');
  const [uptime, setUptime] = useState<DomainUptime[]>([]);

  useEffect(() => {
    setTab('stack');
    setUptime([]);
    portfolio.openProject(projectId);
    void portfolio.readRenewals();
    let alive = true;
    portfolio.uptime(projectId).then((rows) => {
      if (alive && Array.isArray(rows)) setUptime(rows.map((r) => r.check));
    }).catch(() => { /* ignore on older hubs */ });
    return () => { alive = false; portfolio.openProject(null); };
  }, [portfolio, projectId]);

  const mine = detailState && detailState.id === projectId ? detailState : null;
  const overviewRow = overview?.rows.find((r) => r.project.id === projectId) ?? null;
  const fallbackName = overviewRow?.project.name ?? 'Project';

  if (mine?.removed) {
    return (
      <div className={styles.workspace}>
        <Alert tone="success" title={`${fallbackName} was removed`}>
          {mine.removed === 'hidden'
            ? 'Hidden from the list. Add its folder again to bring it back. Its subscriptions stay with it.'
            : 'Removed from the list. Its subscriptions stay as shared.'}
        </Alert>
        <div>
          <Button variant="secondary" onClick={() => go({ view: 'overview', project: null, task: null, entry: null, feature: null })}>
            Back to overview
          </Button>
        </div>
      </div>
    );
  }

  if (!mine?.data) {
    if (mine?.error && !offline) {
      return (
        <div className={styles.workspace}>
          <Alert tone="warning" title={`Could not load ${fallbackName}`}>
            <p className={styles.note}>{mine.error}</p>
            <Button size={tap} variant="secondary" onClick={() => { void portfolio.readDetail(projectId, true); }}>Try again</Button>
          </Alert>
        </div>
      );
    }
    return (
      <div className={styles.workspace} aria-busy="true">
        <Skeleton lines={2} label={`Loading ${fallbackName}`} className={styles.skeleton} />
        <Skeleton lines={6} className={styles.skeleton} />
      </div>
    );
  }

  return (
    <WorkspaceBody
      detail={mine.data}
      uptime={uptime}
      error={mine.error}
      pending={mine.pending}
      offline={offline}
      embedded={embedded}
      tab={tab}
      onTabChange={setTab}
      onRefresh={() => {
        void portfolio.readDetail(projectId, true);
        portfolio.uptime(projectId, true).then((rows) => { if (Array.isArray(rows)) setUptime(rows.map((r) => r.check)); }).catch(() => { /* ignore */ });
      }}
      onNewTask={onNewTask}
    />
  );
}

function WorkspaceBody({
  detail,
  uptime,
  error,
  pending,
  offline,
  embedded,
  tab,
  onTabChange,
  onRefresh,
  onNewTask,
}: {
  detail: ProjectDetail;
  uptime: DomainUptime[];
  error: string | null;
  pending: boolean;
  offline: boolean;
  embedded: boolean;
  tab: ProjectTab;
  onTabChange: (tab: ProjectTab) => void;
  onRefresh: () => void;
  onNewTask: (yardProjectId: string, prompt?: string) => void;
}) {
  const store = useStore();
  const now = useNow(30_000);
  const overview = usePortfolio((s) => s.overview);
  const board = useHub((s) => s.board);
  const choice = useHub((s) => s.choice);
  const [rerunState, runRerun] = useAction();
  const [enableState, runEnable] = useAction();
  const { project, github, deployments, chats } = detail;
  const projectNames = useMemo(() => (overview?.rows ?? []).map((r) => ({ id: r.project.id, name: r.project.name })), [overview]);

  const openPrs = github.state === 'ready' ? github.openPullRequestCount : 0;
  const openIssues = github.state === 'ready' ? github.openIssueCount : 0;
  const issuesTotal = openPrs + openIssues;
  const chatCount = chats.state === 'ready' ? chats.chats.length : 0;
  const ownRenewals = detail.renewals.filter((r) => r.projectId === project.id);

  const failedBuildRun = useMemo(() => {
    if (github.state !== 'ready' || github.build.state !== 'ready' || github.build.tone !== 'bad') return null;
    return github.build.runs.find((r) => ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(r.state)) ?? null;
  }, [github]);

  // Best direct action link if this project needs attention
  const calloutAction = useMemo(() => {
    const prod = deployments.state === 'ready' ? deployments.latestProduction : null;
    if (prod?.state === 'failed' && safeLink(prod.url)) return { label: 'View deploy', url: safeLink(prod.url)! };
    if (failedBuildRun && safeLink(failedBuildRun.url)) return { label: `View ${failedBuildRun.title}`, url: safeLink(failedBuildRun.url)! };
    if (project.repo && REPO.test(project.repo)) return { label: 'Open GitHub', url: `https://github.com/${project.repo}` };
    return null;
  }, [deployments, failedBuildRun, project.repo]);

  // Match tasks by explicit projectId when provided by the hub, falling back to current scope for older hubs.
  const projectTasks = useMemo(() => {
    if (!project.yardProjectId || !board) return [];
    const scoped = choice === project.yardProjectId || board.projects.length === 1;
    const seen = new Set<string>();
    const out: { id: string; title: string; status: string }[] = [];
    for (const item of [...board.attention, ...board.active]) {
      const belongs = item.projectId ? item.projectId === project.yardProjectId : scoped;
      if (!belongs || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push({ id: item.id, title: item.title, status: item.status });
    }
    return out;
  }, [board, choice, project.yardProjectId]);

  const enableAiTasks = () => {
    if (!project.path || offline) return;
    void runEnable(async () => {
      await store.rpc('onboarding.initProject', { path: project.path!, writeConfig: false });
      await Promise.all([store.refresh(), portfolioOf(store).readAll(true), portfolioOf(store).readDetail(project.id, true)]);
    });
  };

  return (
    <div className={styles.workspace} aria-busy={pending}>
      <header className={styles.head}>
        <div className={styles.headCopy}>
          <div className={styles.titleRow}>
            {embedded ? <h2 className={styles.sectionTitle}>Technical details</h2> : <><h1 className={styles.title}>{project.name}</h1><HealthBadge health={detail.health} /></>}
          </div>
          <div className={styles.metaRow}>
            {project.repo && REPO.test(project.repo) && (
              <ExternalLink url={`https://github.com/${project.repo}`}>{project.repo}</ExternalLink>
            )}
            {project.pathLabel && <span>{project.pathLabel}</span>}
            {uptime.map((u) => (
              <Badge key={u.host} size="sm" dot tone={u.ok ? (u.sslDaysLeft !== null && u.sslDaysLeft <= 14 ? 'warning' : 'success') : 'danger'}>
                {u.host} · {u.ok ? `${u.status} · ${u.latencyMs ?? 0}ms` : u.error || 'Down'}
                {u.sslDaysLeft !== null ? ` · SSL ${u.sslDaysLeft}d` : ''}
              </Badge>
            ))}
          </div>
        </div>
        <div className={styles.headActions}>
          <Button size="sm" variant="secondary" loading={pending} disabled={offline || pending} onClick={onRefresh}>
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </Button>
          {project.yardProjectId ? (
            <Button size="sm" variant="primary" disabled={offline} onClick={() => onNewTask(project.yardProjectId!)}>
              <Plus size={15} aria-hidden="true" />
              Ask an agent
            </Button>
          ) : project.path ? (
            <Button size="sm" variant="secondary" loading={enableState.status === 'pending'} disabled={offline} onClick={enableAiTasks}>
              <Plus size={15} aria-hidden="true" />
              Enable AI tasks
            </Button>
          ) : null}
        </div>
      </header>

      {error && !offline && (
        <Alert tone="warning" title="Could not refresh this project">
          <span className={styles.note}>{error} Showing the last read.</span>
        </Alert>
      )}

      {(detail.health === 'needs_you' || detail.health === 'at_risk') && (
        <div className={styles.callout} data-tone={detail.health === 'at_risk' ? 'warning' : 'danger'}>
          <span className={styles.calloutText}>
            {detail.why}
            {rerunState.status === 'error' ? ` · ${rerunState.error}` : ''}
          </span>
          <div className={styles.actions}>
            {failedBuildRun && !offline && (
              <Button
                size="sm"
                variant="secondary"
                loading={rerunState.status === 'pending'}
                disabled={rerunState.status === 'pending' || rerunState.status === 'done'}
                onClick={() => { void runRerun(() => portfolioOf(store).rerunWorkflow(project.id, failedBuildRun.id)); }}
              >
                <RotateCw size={13} aria-hidden="true" />
                {rerunState.status === 'done' ? 'Rerunning' : 'Rerun failed'}
              </Button>
            )}
            {project.yardProjectId && failedBuildRun && !offline && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onNewTask(project.yardProjectId!, `Fix the failing "${failedBuildRun.title}" workflow on ${failedBuildRun.branch || 'main'} for ${project.name} (${failedBuildRun.url}).`)}
              >
                <Wrench size={13} aria-hidden="true" />
                Fix with AI
              </Button>
            )}
            {calloutAction && safeLink(calloutAction.url) && (
              <a className={styles.actionLink} href={safeLink(calloutAction.url)!} target="_blank" rel="noreferrer noopener">
                {calloutAction.label}
                <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            )}
          </div>
        </div>
      )}

      <Tabs value={tab} onValueChange={(v) => onTabChange(v as ProjectTab)} className={styles.tabs}>
        <TabsList aria-label={`${project.name} sections`}>
          <TabsTrigger value="stack">
            <span className={styles.tabLabel}><Waypoints size={15} aria-hidden="true" />Stack map</span>
          </TabsTrigger>
          <TabsTrigger value="issues">
            <span className={styles.tabLabel}>
              <CircleAlert size={15} aria-hidden="true" />Issues & PRs
              {issuesTotal > 0 && <span className={styles.tabCount}>{issuesTotal}</span>}
            </span>
          </TabsTrigger>
          <TabsTrigger value="deployments">
            <span className={styles.tabLabel}><Rocket size={15} aria-hidden="true" />Deployments</span>
          </TabsTrigger>
          <TabsTrigger value="chats">
            <span className={styles.tabLabel}>
              <MessageSquare size={15} aria-hidden="true" />Chats & Tasks
              {(chatCount + projectTasks.length) > 0 && <span className={styles.tabCount}>{chatCount + projectTasks.length}</span>}
            </span>
          </TabsTrigger>
          <TabsTrigger value="subscriptions">
            <span className={styles.tabLabel}>
              <CreditCard size={15} aria-hidden="true" />Subscriptions
              {ownRenewals.length > 0 && <span className={styles.tabCount}>{ownRenewals.length}</span>}
            </span>
          </TabsTrigger>
          <TabsTrigger value="settings">
            <span className={styles.tabLabel}><Settings size={15} aria-hidden="true" />Settings</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="stack" className={styles.panel}>
          <StackMap project={project} offline={offline} detail={detail} uptime={uptime} onJumpTab={(t) => onTabChange(t)} />
          <div className={styles.twoCol}>
            <div className={styles.card}>
              <div className={styles.cardHead}>
                <h2 className={styles.cardTitle}>Current work</h2>
                <button type="button" className={styles.textLink} onClick={() => onTabChange('issues')}>View all</button>
              </div>
              {github.state !== 'ready' ? <NotReady section={github} what="GitHub" /> : (
                <>
                  <div className={styles.meta}>
                    {github.build.state === 'ready' && (
                      <Badge size="sm" tone={github.build.tone === 'good' ? 'success' : github.build.tone === 'bad' ? 'danger' : 'neutral'}>
                        {github.build.tone === 'good' ? 'Build passing' : github.build.tone === 'bad' ? 'Build failing' : github.build.label}
                      </Badge>
                    )}
                    <span>{plural(github.openPullRequestCount, 'open PR', 'open PRs')}</span>
                    <span>·</span>
                    <span>{plural(github.openIssueCount, 'open issue', 'open issues')}</span>
                  </div>
                  {github.pullRequests.length > 0 ? (
                    <ul className={styles.list}>
                      {github.pullRequests.slice(0, 4).map((pr) => {
                        const checks = CHECKS[pr.checks];
                        return (
                          <li key={pr.number} className={styles.item}>
                            <span className={styles.itemHead}>
                              <ExternalLink url={pr.url}>#{pr.number} {pr.title}</ExternalLink>
                              {checks && <Badge size="sm" tone={checks.tone}>{checks.text}</Badge>}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : github.issues.length > 0 ? (
                    <ul className={styles.list}>
                      {github.issues.slice(0, 4).map((issue) => (
                        <li key={issue.number} className={styles.item}>
                          <ExternalLink url={issue.url}>#{issue.number} {issue.title}</ExternalLink>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className={styles.note}>No open pull requests or issues.</p>
                  )}
                </>
              )}
            </div>

            <div className={styles.card}>
              <div className={styles.cardHead}>
                <h2 className={styles.cardTitle}>Recent chats</h2>
                <button type="button" className={styles.textLink} onClick={() => onTabChange('chats')}>All chats</button>
              </div>
              {chats.state === 'loading' ? <Skeleton lines={2} label="Reading chats" /> : chats.state !== 'ready' ? (
                <NotReady section={chats} what="chats" />
              ) : !chats.chats.length ? (
                <p className={styles.note}>No T3 Code or Codex chats matched to {project.name} yet.</p>
              ) : (
                <ul className={styles.list}>
                  {chats.chats.slice(0, 4).map((c) => <CompactChatRow key={`${c.app}:${c.id}`} chat={c} now={now} />)}
                </ul>
              )}
            </div>
          </div>
        </TabsContent>

        <TabsContent value="issues" className={styles.panel}>
          <BuildSection github={github} now={now} />
          <PullRequestsSection projectId={project.id} offline={offline} github={github} now={now} />
          <IssuesSection github={github} now={now} />
        </TabsContent>

        <TabsContent value="deployments" className={styles.panel}>
          <DeploymentsSection deployments={deployments} now={now} />
        </TabsContent>

        <TabsContent value="chats" className={styles.panel}>
          {project.yardProjectId ? (
            <section className={styles.section}>
              <div className={styles.cardHead}>
                <h2 className={styles.sectionTitle}>Yardmaster tasks <span className={styles.tabCount}>{projectTasks.length}</span></h2>
                <div className={styles.actions}>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      store.setProject(project.yardProjectId!);
                      go({ view: 'work', task: null, entry: null, feature: null, project: null });
                    }}
                  >
                    View all tasks
                  </Button>
                  <Button size="sm" variant="secondary" disabled={offline} onClick={() => onNewTask(project.yardProjectId!)}>
                    <Plus size={14} aria-hidden="true" />Ask an agent
                  </Button>
                </div>
              </div>
              {!projectTasks.length ? (
                <p className={styles.note}>No active Yardmaster tasks for {project.name}.</p>
              ) : (
                <ul className={styles.list}>
                  {projectTasks.map((t) => (
                    <li key={t.id} className={styles.item}>
                      <span className={styles.itemHead}>
                        <button
                          type="button"
                          className={styles.textLink}
                          onClick={() => go({ view: 'work', task: t.id, entry: null, feature: null, project: null })}
                        >
                          {t.title}
                        </button>
                        <Badge size="sm">{t.status}</Badge>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : project.path ? (
            <div className={styles.card}>
              <div className={styles.cardHead}>
                <h2 className={styles.cardTitle}>AI tasks not enabled for {project.name}</h2>
                <Button size="sm" variant="secondary" loading={enableState.status === 'pending'} disabled={offline} onClick={enableAiTasks}>
                  <Plus size={14} aria-hidden="true" />
                  Enable AI tasks
                </Button>
              </div>
              <p className={styles.note}>Add this project to your hub so coding agents can run tasks in their own copy of your code. Your own files are not changed.</p>
              {enableState.status === 'error' && <p className={styles.problem} role="alert">{enableState.error}</p>}
            </div>
          ) : null}
          <ChatsSection chats={chats} now={now} />
        </TabsContent>

        <TabsContent value="subscriptions" className={styles.panel}>
          <Renewals offline={offline} projects={projectNames} filterProjectId={project.id} />
        </TabsContent>

        <TabsContent value="settings" className={styles.panel}>
          <ProjectSettings project={project} offline={offline} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

// ---------- sub-sections ----------

function CompactChatRow({ chat, now }: { chat: PortfolioChat; now: number }) {
  const state = CHAT_STATE[chat.state];
  return (
    <li className={styles.item}>
      <span className={styles.itemHead}>
        <span className={styles.itemTitle}>{chat.title}</span>
        <Badge size="sm" tone={state.tone}>{state.label}</Badge>
      </span>
      <span className={styles.meta}>
        <span>{CHAT_APP[chat.app]}</span>
        {chat.updatedAt && <span>active {agoWords(chat.updatedAt, now)}</span>}
        {chat.openUrl && <ExternalLink url={chat.openUrl} schemes={CHAT_LINK_SCHEMES}>Open</ExternalLink>}
      </span>
    </li>
  );
}

function BuildSection({ github, now }: { github: GitHubSection; now: number }) {
  return (
    <section className={styles.section}>
      <h2 className={styles.sectionTitle}>Build status</h2>
      {github.state !== 'ready' ? <NotReady section={github} what="GitHub" /> : (
        <>
          {github.build.state !== 'ready' ? <NotReady section={github.build} what="the build" /> : (
            <div className={styles.meta}>
              <Badge size="sm" tone={github.build.tone === 'good' ? 'success' : github.build.tone === 'bad' ? 'danger' : 'neutral'}>
                {github.build.tone === 'good' ? 'Passing' : github.build.tone === 'bad' ? 'Failing' : github.build.label}
              </Badge>
              <span>Branch: {github.build.branch}</span>
            </div>
          )}
          {github.recentRuns.state === 'ready' && github.recentRuns.runs.length > 0 && (
            <ul className={styles.list}>
              {github.recentRuns.runs.map((run) => {
                const res = runWords(run.state);
                const at = time(run.createdAt);
                return (
                  <li key={run.id} className={styles.item}>
                    <span className={styles.itemHead}>
                      <ExternalLink url={run.url}>{run.title}</ExternalLink>
                      <Badge size="sm" tone={res.tone}>{res.text}</Badge>
                    </span>
                    <span className={styles.meta}>
                      {run.branch && <span>{run.branch}</span>}
                      {at && <span>{agoWords(at, now)}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function PullRequestsSection({ projectId, offline, github, now }: { projectId: string; offline: boolean; github: GitHubSection; now: number }) {
  const store = useStore();
  const [mergeError, setMergeError] = useState<string | null>(null);
  return (
    <section className={styles.section}>
      <h2 className={styles.sectionTitle}>
        Pull requests {github.state === 'ready' && <span className={styles.tabCount}>{github.openPullRequestCount}</span>}
      </h2>
      {mergeError && <p className={styles.problem} role="alert">{mergeError}</p>}
      {github.state !== 'ready' ? <NotReady section={github} what="GitHub" />
        : !github.pullRequests.length ? <p className={styles.note}>No open pull requests.</p> : (
          <ul className={styles.list}>
            {github.pullRequests.map((pr) => {
              const review = reviewWords(pr);
              const checks = CHECKS[pr.checks];
              const at = time(pr.createdAt);
              const canMerge = !offline && !pr.draft && pr.checks !== 'failing' && pr.reviewDecision !== 'changes_requested';
              return (
                <li key={pr.number} className={styles.item}>
                  <span className={styles.itemHead}>
                    <ExternalLink url={pr.url}>#{pr.number} {pr.title}</ExternalLink>
                    {canMerge && (
                      <ConfirmMorph
                        label="Squash & merge"
                        prompt={`Squash & merge PR #${pr.number}?`}
                        confirmLabel="Merge"
                        cancelLabel="Cancel"
                        pendingLabel="Merging"
                        doneLabel="Merged"
                        onConfirm={async () => {
                          setMergeError(null);
                          try { await portfolioOf(store).mergePullRequest(projectId, pr.number, 'squash'); }
                          catch (e) { setMergeError((e as Error).message); throw e; }
                        }}
                      />
                    )}
                  </span>
                  <span className={styles.meta}>
                    {pr.draft && <Badge size="sm">Draft</Badge>}
                    {review && <Badge size="sm" tone={review === 'Approved' ? 'success' : review === 'Changes requested' ? 'warning' : 'info'}>{review}</Badge>}
                    {checks && <Badge size="sm" tone={checks.tone}>{checks.text}</Badge>}
                    {at && <span>Opened {agoWords(at, now)}</span>}
                    {canMerge && <span className={styles.readyLabel}><GitMerge size={12} aria-hidden="true" />Ready to merge</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
    </section>
  );
}

function IssuesSection({ github, now }: { github: GitHubSection; now: number }) {
  return (
    <section className={styles.section}>
      <h2 className={styles.sectionTitle}>
        Issues {github.state === 'ready' && <span className={styles.tabCount}>{github.openIssueCount}</span>}
      </h2>
      {github.state !== 'ready' ? <NotReady section={github} what="GitHub" />
        : !github.issues.length ? <p className={styles.note}>No open issues.</p> : (
          <ul className={styles.list}>
            {github.issues.map((issue) => {
              const at = time(issue.updatedAt);
              return (
                <li key={issue.number} className={styles.item}>
                  <span className={styles.itemHead}>
                    <ExternalLink url={issue.url}>#{issue.number} {issue.title}</ExternalLink>
                  </span>
                  <span className={styles.meta}>
                    {issue.labels.map((label) => <Badge key={label} size="sm">{label}</Badge>)}
                    {at && <span>Updated {agoWords(at, now)}</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
    </section>
  );
}

function DeploymentItem({ d, now }: { d: Deployment; now: number }) {
  const words = deploymentWords(d);
  const where = deploymentWhere(d);
  return (
    <li className={styles.item}>
      <span className={styles.itemHead}>
        <ExternalLink url={d.url}>{d.title}</ExternalLink>
        <Badge size="sm" tone={words.tone}>{words.text}</Badge>
      </span>
      <span className={styles.meta}>
        {where && <span>{where}</span>}
        {d.branch && <span>{d.branch}</span>}
        {d.createdAt !== null && <span>{agoWords(d.createdAt, now)}</span>}
        {d.siteUrl && <ExternalLink url={d.siteUrl}>Open site</ExternalLink>}
      </span>
    </li>
  );
}

function DeploymentsSection({ deployments, now }: { deployments: DeploymentSection; now: number }) {
  if (deployments.state !== 'ready') return <NotReady section={deployments} what="deployments" />;
  const data: DeploymentData = deployments;
  const shown = data.latestProduction ?? data.latest;
  return (
    <div className={styles.section}>
      {!shown ? (
        <p className={styles.note}>No deployments recorded for this project yet.</p>
      ) : (
        <div className={styles.card}>
          <div className={styles.itemHead}>
            <span className={styles.itemTitle}>{shown.title}</span>
            <Badge size="sm" tone={deploymentWords(shown).tone}>{deploymentWords(shown).text}</Badge>
          </div>
          <div className={styles.meta}>
            {deploymentWhere(shown) && <span>{deploymentWhere(shown)}</span>}
            {shown.createdAt !== null && <span>{agoWords(shown.createdAt, now)}</span>}
            {shown.siteUrl && <ExternalLink url={shown.siteUrl}>Open live site</ExternalLink>}
            {shown.url && <ExternalLink url={shown.url}>View deployment</ExternalLink>}
          </div>
          {!data.latestProduction && <p className={styles.note}>{noProductionWords(data)}</p>}
        </div>
      )}
      {data.deployments.length > 0 && (
        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>Recent deployments</h2>
          <ul className={styles.list}>
            {data.deployments.map((d) => <DeploymentItem key={d.id} d={d} now={now} />)}
          </ul>
        </section>
      )}
      {data.note && <OffReason text={data.note} />}
      <p className={styles.note}>{DEPLOYMENT_SOURCE[data.source]}</p>
    </div>
  );
}

function ChatsSection({ chats, now }: { chats: ChatSection; now: number }) {
  return (
    <section className={styles.section}>
      <h2 className={styles.sectionTitle}>
        Agent chats {chats.state === 'ready' && <span className={styles.tabCount}>{chats.chats.length}</span>}
      </h2>
      {chats.state === 'loading' ? <Skeleton lines={2} label="Reading chats" />
        : chats.state !== 'ready' ? <NotReady section={chats} what="chats" />
          : !chats.chats.length ? <p className={styles.note}>No T3 Code or Codex chats matched to this project.</p> : (
            <ul className={styles.list}>
              {chats.chats.map((c) => {
                const state = CHAT_STATE[c.state];
                return (
                  <li key={`${c.app}:${c.id}`} className={styles.item}>
                    <span className={styles.itemHead}>
                      <span className={styles.itemTitle}>{c.title}</span>
                      <span className={styles.actions}>
                        <Badge size="sm" tone={state.tone}>{state.label}</Badge>
                        <CopyButton value={c.title} label="Copy chat title" iconOnly />
                      </span>
                    </span>
                    <span className={styles.meta}>
                      <span>{CHAT_APP[c.app]}</span>
                      {c.updatedAt && <span>Active {agoWords(c.updatedAt, now)}</span>}
                      {c.openUrl && <ExternalLink url={c.openUrl} schemes={CHAT_LINK_SCHEMES}>Open</ExternalLink>}
                    </span>
                    {c.goal && <span className={styles.note}>Goal: {c.goal}</span>}
                    {c.nextAction && <span className={styles.note}>Next: {c.nextAction}</span>}
                  </li>
                );
              })}
            </ul>
          )}
    </section>
  );
}

// ---------- project settings ----------

function ProjectSettings({ project, offline }: { project: PortfolioProject; offline: boolean }) {
  const portfolio = portfolioOf(useStore());
  const tap = useTapSize();
  const [name, setName] = useState(project.name);
  const [nameSave, runName, resetName] = useAction();
  const [repo, setRepo] = useState(project.repo ?? '');
  const [repoSave, runRepo, resetRepo] = useAction();
  const [repoDone, setRepoDone] = useState('');
  const [removeError, setRemoveError] = useState<string | null>(null);

  const saveName = async (e: FormEvent) => {
    e.preventDefault();
    if (offline || nameSave.status === 'pending') return;
    await runName(() => portfolio.updateProject(project.id, { name: name.trim() }));
  };
  const saveRepo = async (e: FormEvent) => {
    e.preventDefault();
    if (offline || repoSave.status === 'pending') return;
    const next = repo.trim();
    if (await runRepo(() => portfolio.updateProject(project.id, { repo: next || null }))) {
      setRepoDone(next ? 'Repository saved' : 'Repository unlinked');
    }
  };

  return (
    <div className={styles.formGrid}>
      <form className={styles.form} onSubmit={saveName} noValidate>
        <Input label="Project name" value={name} maxLength={100} error={nameSave.status === 'error' ? refusal(nameSave.error).text : undefined}
          onChange={(e) => { setName(e.target.value); resetName(); }} />
        <div className={styles.actions}>
          <Button type="submit" size={tap} variant="secondary" loading={nameSave.status === 'pending'} disabled={offline || name.trim() === project.name}>Save name</Button>
          <span className={styles.success} role="status">{nameSave.status === 'done' ? 'Saved' : ''}</span>
        </div>
      </form>

      <form className={styles.form} onSubmit={saveRepo} noValidate>
        <Input label="GitHub repository" description="owner/name or github.com URL" value={repo} maxLength={300} placeholder="owner/name"
          error={repoSave.status === 'error' ? refusal(repoSave.error).text : undefined}
          onChange={(e) => { setRepo(e.target.value); resetRepo(); setRepoDone(''); }} />
        <div className={styles.actions}>
          <Button type="submit" size={tap} variant="secondary" loading={repoSave.status === 'pending'} disabled={offline || repo.trim() === (project.repo ?? '')}>Save repository</Button>
          <span className={styles.success} role="status">{repoSave.status === 'done' ? repoDone : ''}</span>
        </div>
      </form>

      <VercelLinkControl project={project} offline={offline} />

      <div className={styles.form}>
        <ConfirmMorph
          label="Remove project"
          prompt={`Remove ${project.name}?`}
          confirmLabel="Remove"
          cancelLabel="Keep it"
          pendingLabel="Removing"
          doneLabel="Removed"
          disabled={offline}
          onConfirm={async () => {
            setRemoveError(null);
            try { await portfolio.removeProject(project.id); } catch (e) { setRemoveError((e as Error).message); throw e; }
          }}
        />
        {removeError && <p className={styles.problem} role="alert">{removeError}</p>}
        <p className={styles.note}>Removing only takes this project off Yardmaster. Nothing changes on GitHub, Vercel, or your computer.</p>
      </div>
    </div>
  );
}

const NO_VERCEL = '__none';

function VercelLinkControl({ project, offline }: { project: PortfolioProject; offline: boolean }) {
  const portfolio = portfolioOf(useStore());
  const tap = useTapSize();
  const [choices, setChoices] = useState<{ state: 'loading' } | { state: 'ready'; projects: VercelProjectChoice[] } | { state: 'off' | 'error'; text: string }>({ state: 'loading' });
  const [chosen, setChosen] = useState(project.vercel?.projectId ?? NO_VERCEL);
  const [save, run, reset] = useAction();
  const [done, setDone] = useState('');

  useEffect(() => {
    let live = true;
    portfolio.vercelProjects().then((section) => {
      if (!live) return;
      setChoices(section.state === 'ready' ? { state: 'ready', projects: section.projects }
        : section.state === 'off' ? { state: 'off', text: section.reason } : { state: 'error', text: section.message });
    }, (e: unknown) => { if (live) setChoices({ state: 'error', text: (e as Error).message }); });
    return () => { live = false; };
  }, [portfolio]);

  const options = choices.state === 'ready' ? choices.projects : [];
  const linked = project.vercel && !options.some((o) => o.id === project.vercel?.projectId)
    ? [{ id: project.vercel.projectId, name: project.vercel.name, teamId: project.vercel.teamId, repo: null }] : [];
  const all = [...linked, ...options];
  const value = chosen === NO_VERCEL || all.some((o) => o.id === chosen) ? chosen : NO_VERCEL;
  const current = project.vercel?.projectId ?? NO_VERCEL;

  const saveLink = async () => {
    if (offline || save.status === 'pending') return;
    const target = all.find((o) => o.id === value);
    if (await run(() => portfolio.updateProject(project.id, { vercel: target ? { projectId: target.id, teamId: target.teamId, name: target.name } : null }))) {
      setDone(target ? 'Vercel linked' : 'Vercel unlinked');
    }
  };

  if (choices.state === 'loading') return <Skeleton lines={1} label="Loading Vercel projects" />;
  if (choices.state !== 'ready' && !linked.length) return <OffReason text={choices.text} />;
  return (
    <div className={styles.form}>
      <Select label="Vercel project" value={value} onValueChange={(v) => { setChosen(v); reset(); setDone(''); }}
        options={[{ value: NO_VERCEL, label: 'Not linked' }, ...all.map((o) => ({ value: o.id, label: o.repo ? `${o.name} (${o.repo})` : o.name }))]} />
      <div className={styles.actions}>
        <Button size={tap} variant="secondary" loading={save.status === 'pending'} disabled={offline || value === current} onClick={() => { void saveLink(); }}>
          {value === NO_VERCEL ? 'Unlink Vercel' : 'Link Vercel'}
        </Button>
        <span className={styles.success} role="status">{save.status === 'done' ? done : ''}</span>
      </div>
    </div>
  );
}
