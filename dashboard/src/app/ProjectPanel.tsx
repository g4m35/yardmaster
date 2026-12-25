import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { BottomSheet } from '@/components/arc/bottom-sheet/bottom-sheet';
import { Button } from '@/components/arc/button/button';
import { ConfirmMorph } from '@/components/arc/confirm-morph/confirm-morph';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { Drawer, DrawerContent, useDrawerItem } from '@/components/arc/drawer/drawer';
import { Input } from '@/components/arc/input/input';
import { Select } from '@/components/arc/select/select';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { agoWords, plural } from '@/lib/format';
import {
  CHAT_APP, CHAT_LINK_SCHEMES, CHAT_STATE, CHECKS, dateWords, DEPLOYMENT_SOURCE, deploymentWhere, deploymentWords, dueWords, INTERVAL, money, noProductionWords, portfolioOf,
  refusal, reviewWords, runWords,
} from '@/lib/portfolio';
import { go, type Route } from '@/lib/route';
import type {
  ChatSection, Deployment, DeploymentData, DeploymentSection, GitHubSection, PortfolioChat, PortfolioProject, ProjectDetail, StackKind, VercelProjectChoice,
} from '../../../src/portfolio-types';
import { useAction } from './action';
import { mainRegion, useReturnFocus } from './focus';
import { PHONE, useMedia, useNow, usePortfolio, useStore, useTapSize } from './hub';
import { ExternalLink, HealthBadge, NotReady, OffReason } from './ProjectParts';
import { Term } from './Term';
import styles from './ProjectPanel.module.css';

const closeFrom = (view: 'overview' | 'projects') => go({ view, project: null, task: null, entry: null, feature: null });
const time = (iso: string | null) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : null; };
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** One project beside the page on wide screens and as a sheet on phones. Closing it puts focus back on its row. */
export function ProjectPanel({ route, offline }: { route: Route; offline: boolean }) {
  const store = useStore();
  const phone = useMedia(PHONE);
  const tap = useTapSize();
  const detail = usePortfolio((s) => s.detail);
  const oldHub = usePortfolio((s) => s.oldHub);
  const overview = usePortfolio((s) => s.overview);
  const open = (route.view === 'projects' || route.view === 'overview') && !!route.project;
  const hostView: 'overview' | 'projects' = route.view === 'overview' ? 'overview' : 'projects';
  const close = () => closeFrom(hostView);
  const shown = useDrawerItem(open ? route.project : null);
  useEffect(() => { portfolioOf(store).openProject(open ? route.project ?? null : null); }, [store, open, route.project]);
  const row = () => shown ? document.querySelector<HTMLElement>(`[data-project="${CSS.escape(shown)}"]`) : null;
  // J and K change the project shown while the panel stays open, so the shown project's row wins over the opener.
  useReturnFocus(open, () => row() ?? mainRegion(), row);

  const mine = detail && detail.id === shown ? detail : null;
  const listed = overview?.rows.find((r) => r.project.id === shown)?.project.name;
  const title = mine?.data?.project.name ?? listed ?? 'Project';
  const body = !shown ? <Skeleton lines={4} />
    : oldHub ? <Alert tone="info" title="Update Yardmaster on the hub to see projects">This hub cannot list projects yet.</Alert>
      : mine?.removed ? <Removed name={title} hidden={mine.removed === 'hidden'} onClose={close} />
        : mine?.data ? <ProjectBody key={shown} detail={mine.data} error={mine.error} pending={mine.pending} offline={offline} />
          : mine?.error && offline ? <p className={styles.note}>This project shows here once Yardmaster answers again.</p>
          : mine?.error ? (
            <div className={styles.detail}>
              <p className={styles.problem}>{`This project could not be read. ${mine.error}`}</p>
              <div><Button size={tap} variant="secondary" loading={mine.pending} onClick={() => { void portfolioOf(store).readDetail(shown, true); }}>Read again</Button></div>
            </div>
          )
            : <Skeleton lines={6} label="Loading the project" />;

  if (phone) {
    return (
      <BottomSheet open={open} onOpenChange={(next) => { if (!next) close(); }} title={title} detents={[0.94]} closeLabel="Close project" className={styles.sheet}>
        <div className={styles.body}>{body}</div>
      </BottomSheet>
    );
  }
  return (
    <Drawer open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <DrawerContent title={title} side="right" className={styles.drawer} aria-describedby={undefined}>
        <div className={styles.body}>{body}</div>
      </DrawerContent>
    </Drawer>
  );
}

/** A project Yardmaster manages is only hidden, and its renewals keep it; any other project is gone and its renewals become shared. */
function Removed({ name, hidden, onClose }: { name: string; hidden: boolean; onClose: () => void }) {
  return (
    <div className={styles.detail}>
      <Alert tone="success" title={`${name} was removed from Projects`}>
        {hidden ? 'Hidden. Add its folder again to bring it back. Its renewals stay with it.'
          : 'Its renewals stay, marked as shared. Add its folder or repository again to bring it back.'}
      </Alert>
      <div><Button variant="secondary" onClick={onClose}>Back</Button></div>
    </div>
  );
}

function Block({ id, title, count, children }: { id: string; title: ReactNode; count?: number; children: ReactNode }) {
  return (
    <section className={styles.block} aria-labelledby={id}>
      <h3 id={id} className={styles.blockTitle}>{title}{count !== undefined && <span className={styles.count}>{' '}{count}</span>}</h3>
      {children}
    </section>
  );
}

function ProjectBody({ detail, error, pending, offline }: { detail: ProjectDetail; error: string | null; pending: boolean; offline: boolean }) {
  const store = useStore();
  const tap = useTapSize();
  const now = useNow(30_000);
  const { project, github, deployments, chats } = detail;
  const own = detail.renewals.filter((r) => r.projectId === project.id);
  const jumpTo = (view: 'work') => {
    if (!project.yardProjectId) return;
    store.setProject(project.yardProjectId);
    go({ view, task: null, entry: null, feature: null, project: null });
  };
  return (
    <div className={styles.detail} aria-busy={pending}>
      <div className={styles.status}>
        <div className={styles.statusHead}><HealthBadge health={detail.health} /></div>
        <p className={styles.why}>{detail.why}</p>
        <p className={styles.facts}>
          {project.repo && REPO.test(project.repo) && <span><Term word="repository">Repository</Term>{' '}<ExternalLink url={`https://github.com/${project.repo}`}>{project.repo}</ExternalLink></span>}
          {project.pathLabel && <span className={styles.path}>Folder {project.pathLabel}</span>}
        </p>
        {project.yardProjectId && (
          <div className={styles.actions}>
            <Button size={tap} variant="secondary" disabled={offline && project.yardProjectId !== store.getState().choice} onClick={() => jumpTo('work')}>Open tasks</Button>
          </div>
        )}
        {/* While the hub is not answering, the band at the top of the page says so once. */}
        {error && !offline && <p className={styles.problem}>{`This project could not be read again. ${error} Showing what was read last.`}</p>}
      </div>
      <BuildBlock github={github} now={now} />
      <PullRequestsBlock github={github} now={now} />
      <IssuesBlock github={github} now={now} />
      <DeploymentsBlock deployments={deployments} now={now} />
      <ChatsBlock chats={chats} now={now} />
      <StackBlock project={project} offline={offline} />
      <Block id="pp-renewals-h" title={<Term word="renewal" standalone>Renewals</Term>} count={own.length}>
        {!own.length ? <p className={styles.note}>No renewals for this project. Add one under Renewals on the Projects page.</p> : (
          <ul className={styles.list}>
            {own.map((r) => (
              <li key={r.id} className={styles.item}>
                <span className={styles.itemHead}><span className={styles.itemTitle}>{r.name}</span><span className={styles.num}>{money(r.amount, r.currency)}</span></span>
                <span className={styles.meta}>
                  <span>{INTERVAL[r.interval]}</span>
                  {r.dueInDays < 0
                    ? <><Badge size="sm" tone="danger">Overdue</Badge><span>{`Was due ${dateWords(r.nextDue, now)}, ${dueWords(r.dueInDays)}`}</span></>
                    : <span>{`Next ${dateWords(r.nextDue, now)}, ${dueWords(r.dueInDays)}`}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Block>
      <Manage project={project} offline={offline} />
    </div>
  );
}

// ---------- GitHub ----------

function BuildBlock({ github, now }: { github: GitHubSection; now: number }) {
  return (
    <Block id="pp-build-h" title={<Term word="build" standalone>Build</Term>}>
      {github.state !== 'ready' ? <NotReady section={github} what="GitHub" /> : (
        <>
          {github.build.state !== 'ready' ? <NotReady section={github.build} what="the build" /> : (
            <div className={styles.buildHead}>
              <Badge size="sm" tone={github.build.tone === 'good' ? 'success' : github.build.tone === 'bad' ? 'danger' : 'neutral'}>
                {github.build.tone === 'good' ? 'Build passing' : github.build.tone === 'bad' ? 'Build failing' : 'Build not confirmed'}
              </Badge>
              <span className={styles.note}>{`${github.build.label} on the ${github.build.branch} branch.`}</span>
              {!github.build.coverageComplete && <span className={styles.note}>Some workflows have no recent run on this branch, so a pass cannot be claimed.</span>}
            </div>
          )}
          {github.recentRuns.state !== 'ready' ? <NotReady section={github.recentRuns} what="recent runs" />
            : !github.recentRuns.runs.length ? <p className={styles.note}>No recent runs.</p> : (
              <ul className={styles.list} aria-label="Recent runs">
                {github.recentRuns.runs.map((run) => {
                  const result = runWords(run.state);
                  const at = time(run.createdAt);
                  return (
                    <li key={run.id} className={styles.item}>
                      <span className={styles.itemHead}><ExternalLink url={run.url}>{run.title}</ExternalLink><Badge size="sm" tone={result.tone}>{result.text}</Badge></span>
                      <span className={styles.meta}>{run.branch && <span>{run.branch}</span>}{at && <span>{agoWords(at, now)}</span>}</span>
                    </li>
                  );
                })}
              </ul>
            )}
        </>
      )}
    </Block>
  );
}

function PullRequestsBlock({ github, now }: { github: GitHubSection; now: number }) {
  return (
    <Block id="pp-pulls-h" title={<Term word="pull request" standalone>Pull requests</Term>} count={github.state === 'ready' ? github.openPullRequestCount : undefined}>
      {github.state !== 'ready' ? <NotReady section={github} what="GitHub" />
        : !github.pullRequests.length ? <p className={styles.note}>No open pull requests.</p> : (
          <>
            <ul className={styles.list}>
              {github.pullRequests.map((pr) => {
                const review = reviewWords(pr);
                const checks = CHECKS[pr.checks];
                const at = time(pr.createdAt);
                return (
                  <li key={pr.number} className={styles.item}>
                    <span className={styles.itemHead}><ExternalLink url={pr.url}>{pr.title}</ExternalLink></span>
                    <span className={styles.meta}>
                      {pr.draft && <Badge size="sm">Draft</Badge>}
                      {review && <Badge size="sm" tone={review === 'Approved' ? 'success' : review === 'Changes requested' ? 'warning' : 'info'}>{review}</Badge>}
                      {checks && <Badge size="sm" tone={checks.tone}>{checks.text}</Badge>}
                      {at && <span>{`Opened ${agoWords(at, now)}`}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
            {github.pullRequestsTruncated && <p className={styles.note}>{`Showing the ${github.pullRequests.length} with the newest activity.`}</p>}
          </>
        )}
    </Block>
  );
}

function IssuesBlock({ github, now }: { github: GitHubSection; now: number }) {
  return (
    <Block id="pp-issues-h" title={<Term word="issue" standalone>Issues</Term>} count={github.state === 'ready' ? github.openIssueCount : undefined}>
      {github.state !== 'ready' ? <NotReady section={github} what="GitHub" />
        : !github.issues.length ? <p className={styles.note}>No open issues.</p> : (
          <>
            <ul className={styles.list}>
              {github.issues.map((issue) => {
                const at = time(issue.updatedAt);
                return (
                  <li key={issue.number} className={styles.item}>
                    <span className={styles.itemHead}><ExternalLink url={issue.url}>{issue.title}</ExternalLink></span>
                    <span className={styles.meta}>
                      {issue.labels.map((label) => <Badge key={label} size="sm">{label}</Badge>)}
                      {at && <span>{`Updated ${agoWords(at, now)}`}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
            {github.openIssueCount > github.issues.length && <p className={styles.note}>{`Showing the ${github.issues.length} most recently updated.`}</p>}
          </>
        )}
    </Block>
  );
}

// ---------- deployments ----------

function DeploymentMeta({ d, now, shownAbove = false }: { d: Deployment; now: number; shownAbove?: boolean }) {
  const where = deploymentWhere(d);
  return (
    <span className={styles.meta}>
      {where && <span>{where}</span>}
      {d.branch && <span>{d.branch}</span>}
      {d.createdAt !== null && <span>{agoWords(d.createdAt, now)}</span>}
      {shownAbove && <span>Shown above</span>}
    </span>
  );
}

function DeploymentLine({ d, now, shownAbove }: { d: Deployment; now: number; shownAbove?: boolean }) {
  const words = deploymentWords(d);
  return (
    <li className={styles.item}>
      <span className={styles.itemHead}><ExternalLink url={d.url}>{d.title}</ExternalLink><Badge size="sm" tone={words.tone}>{words.text}</Badge></span>
      <DeploymentMeta d={d} now={now} shownAbove={shownAbove} />
    </li>
  );
}

/** A list under its own visible heading, one level below the region's, which also names the list. */
function DeploymentList({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <div className={styles.subBlock}>
      <h4 id={id} className={styles.subTitle}>{title}</h4>
      <ul className={styles.list} aria-labelledby={id}>{children}</ul>
    </div>
  );
}

/**
 * The deployment that decides health once, at the top (or the latest one when nothing went to production). Other
 * production environments are listed only when there are several, and Recent deployments is the whole history, the
 * one at the top marked rather than left out.
 */
function DeploymentsReady({ data, now }: { data: DeploymentData; now: number }) {
  const shown = data.latestProduction ?? data.latest;
  const words = shown ? deploymentWords(shown) : null;
  const otherProduction = data.production.length > 1 ? data.production.filter((d) => d.id !== shown?.id) : [];
  return (
    <div className={styles.deployments}>
      {!shown || !words ? (
        <p className={styles.note}>{data.source === 'github' ? 'No deployments are recorded on GitHub for this project.' : 'No deployments are recorded on Vercel for this project.'}</p>
      ) : (
        <div className={styles.status}>
          <div className={styles.buildHead}>
            <Badge size="sm" tone={words.tone}>{words.text}</Badge>
            <ExternalLink url={shown.url}>{shown.title}</ExternalLink>
          </div>
          <DeploymentMeta d={shown} now={now} />
          {shown.siteUrl && <span className={styles.links}><ExternalLink url={shown.siteUrl}>Open the site</ExternalLink></span>}
          {!data.latestProduction && <p className={styles.note}>{noProductionWords(data)}</p>}
        </div>
      )}
      {otherProduction.length > 0 && (
        <DeploymentList id="pp-deploys-other-h" title="Other production environments">
          {otherProduction.map((d) => <DeploymentLine key={d.id} d={d} now={now} />)}
        </DeploymentList>
      )}
      {data.deployments.some((d) => d.id !== shown?.id) && (
        <DeploymentList id="pp-deploys-recent-h" title="Recent deployments">
          {data.deployments.map((d) => <DeploymentLine key={d.id} d={d} now={now} shownAbove={d.id === shown?.id} />)}
        </DeploymentList>
      )}
      {data.note && <OffReason text={data.note} />}
      <p className={styles.note}>{DEPLOYMENT_SOURCE[data.source]}</p>
    </div>
  );
}

function DeploymentsBlock({ deployments, now }: { deployments: DeploymentSection; now: number }) {
  return (
    <Block id="pp-deploys-h" title={<Term word="deployment" standalone>Deployments</Term>}>
      {deployments.state !== 'ready' ? <NotReady section={deployments} what="deployments" /> : <DeploymentsReady data={deployments} now={now} />}
    </Block>
  );
}

// ---------- chats ----------

function ChatItem({ chat, now }: { chat: PortfolioChat; now: number }) {
  const state = CHAT_STATE[chat.state];
  return (
    <li className={styles.item}>
      <span className={styles.itemHead}>
        <span className={styles.itemTitle}>{chat.title}</span>
        <span className={styles.actions}>
          <Badge size="sm" tone={state.tone}>{state.label}</Badge>
          <CopyButton value={chat.title} label="Copy chat title" iconOnly />
        </span>
      </span>
      <span className={styles.meta}>
        <span>{CHAT_APP[chat.app]}</span>
        {chat.updatedAt && <span>{`Active ${agoWords(chat.updatedAt, now)}`}</span>}
        {chat.matchedBy && <span>{chat.matchedBy === 'repo' ? 'Matched by repository' : 'Matched by folder'}</span>}
        {chat.openUrl && <ExternalLink url={chat.openUrl} schemes={CHAT_LINK_SCHEMES}>Open</ExternalLink>}
      </span>
      {chat.goal && <span className={styles.line}>{`Goal: ${chat.goal}`}</span>}
      {chat.nextAction && <span className={styles.line}>{`Next step: ${chat.nextAction}`}</span>}
      {chat.blocker && <span className={styles.line}>{`Blocked by: ${chat.blocker}`}</span>}
    </li>
  );
}

function ChatsBlock({ chats, now }: { chats: ChatSection; now: number }) {
  return (
    <Block id="pp-chats-h" title="Chats" count={chats.state === 'ready' ? chats.chats.length : undefined}>
      {chats.state === 'loading' ? <Skeleton lines={2} label="Reading chats" />
        : chats.state !== 'ready' ? <NotReady section={chats} what="chats" />
          : !chats.chats.length ? <p className={styles.note}>No Codex or T3 Code chats match this project.</p> : (
            <>
              <p className={styles.note}>Working means active recently.</p>
              <ul className={styles.list}>{chats.chats.map((c) => <ChatItem key={`${c.app}:${c.id}`} chat={c} now={now} />)}</ul>
            </>
          )}
    </Block>
  );
}

// ---------- stack ----------

const STACK_LAYERS: readonly { kind: StackKind; label: string }[] = [
  { kind: 'app', label: 'Apps' },
  { kind: 'api', label: 'APIs' },
  { kind: 'data', label: 'Data' },
  { kind: 'service', label: 'Services' },
  { kind: 'deploy', label: 'Hosting & CI' },
  { kind: 'source', label: 'Source' },
];

/**
 * What the project is built with, read from its folder or GitHub manifest. Services are grouped by layer (Apps, APIs,
 * Data, Services) when multiple layers are detected.
 */
function StackBlock({ project, offline }: { project: PortfolioProject; offline: boolean }) {
  const stack = project.stack;
  const services = stack?.services ?? [];
  const grouped = STACK_LAYERS.map((layer) => ({ ...layer, items: services.filter((s) => s.kind === layer.kind) })).filter((g) => g.items.length > 0);
  const showLayers = grouped.length > 1;
  return (
    <Block id="pp-stack-h" title={<Term word="stack" standalone>Stack</Term>} count={stack?.services.length}>
      {!services.length && !project.path ? <p className={styles.note}>The stack is read from a project folder. This project was added by its GitHub repository only.</p>
        : !services.length ? <p className={styles.note}>{stack ? 'Nothing was detected in this folder.' : project.stackProblem ?? 'This folder has not been scanned yet.'}</p>
        : showLayers ? (
          <div className={styles.deployments}>
            {grouped.map((group) => (
              <div key={group.kind} className={styles.subBlock}>
                <h4 className={styles.subTitle}>{group.label}</h4>
                <ul className={styles.list}>
                  {group.items.map((s) => (
                    <li key={`${s.name}:${s.role}`} className={styles.item}>
                      <span className={styles.itemHead}><span className={styles.itemTitle}>{s.name}</span><span className={styles.note}>{s.role}</span></span>
                      {s.evidence.length > 0 && <span className={styles.meta}>{`Found in ${s.evidence.join(', ')}`}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        ) : (
          <ul className={styles.list}>
            {services.map((s) => (
              <li key={`${s.name}:${s.role}`} className={styles.item}>
                <span className={styles.itemHead}><span className={styles.itemTitle}>{s.name}</span><span className={styles.note}>{s.role}</span></span>
                {s.evidence.length > 0 && <span className={styles.meta}>{`Found in ${s.evidence.join(', ')}`}</span>}
              </li>
            ))}
          </ul>
        )}
      {stack?.truncated && <p className={styles.note}>The folder is large, so deeper parts were not looked at.</p>}
      {stack && stack.unreadable.length > 0 && <p className={styles.note}>{`Could not read ${plural(stack.unreadable.length, 'file or folder', 'files or folders')}: ${stack.unreadable.slice(0, 5).join(', ')}${stack.unreadable.length > 5 ? ', and more' : ''}.`}</p>}
      {project.path && <Rescan project={project} offline={offline} />}
    </Block>
  );
}

// ---------- manage ----------

function Manage({ project, offline }: { project: PortfolioProject; offline: boolean }) {
  const store = useStore();
  const portfolio = portfolioOf(store);
  const [removeError, setRemoveError] = useState<string | null>(null);
  return (
    <Block id="pp-manage-h" title="Manage">
      {offline && <p className={styles.note}>Reconnect to the hub to change this project.</p>}
      <Rename project={project} offline={offline} />
      <RepoField project={project} offline={offline} />
      <VercelField project={project} offline={offline} />
      <div className={styles.actions}>
        <ConfirmMorph className={styles.remove} label="Remove project" prompt={`Remove ${project.name}?`} confirmLabel="Remove" cancelLabel="Keep it"
          pendingLabel="Removing" doneLabel="Removed" disabled={offline}
          onConfirm={async () => {
            setRemoveError(null);
            try { await portfolio.removeProject(project.id); } catch (e) { setRemoveError((e as Error).message); throw e; }
          }} />
      </div>
      {removeError && <p className={styles.problem} role="alert">{`The project was not removed. ${removeError}`}</p>}
      <p className={styles.note}>Removing only takes it off this list. Nothing changes on GitHub, Vercel or your computer.</p>
    </Block>
  );
}

function Rename({ project, offline }: { project: PortfolioProject; offline: boolean }) {
  const portfolio = portfolioOf(useStore());
  const tap = useTapSize();
  const [name, setName] = useState(project.name);
  const [save, run, reset] = useAction();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (offline || save.status === 'pending') return;
    await run(() => portfolio.updateProject(project.id, { name: name.trim() }));
  };
  return (
    <form className={styles.form} onSubmit={submit} noValidate aria-label="Rename this project">
      <Input label="Project name" value={name} maxLength={100} autoComplete="off"
        error={save.status === 'error' ? refusal(save.error).text : undefined} onChange={(e) => { setName(e.target.value); reset(); }} />
      <div className={styles.actions}>
        <Button type="submit" size={tap} variant="secondary" loading={save.status === 'pending'} disabled={offline || name.trim() === project.name}>Save name</Button>
        <span className={styles.success} role="status">{save.status === 'done' ? 'Name saved' : ''}</span>
      </div>
    </form>
  );
}

function RepoField({ project, offline }: { project: PortfolioProject; offline: boolean }) {
  const portfolio = portfolioOf(useStore());
  const tap = useTapSize();
  const [repo, setRepo] = useState(project.repo ?? '');
  const [save, run, reset] = useAction();
  const [done, setDone] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (offline || save.status === 'pending') return;
    const next = repo.trim();
    const ok = await run(() => portfolio.updateProject(project.id, { repo: next || null }));
    if (ok) setDone(next ? 'Repository saved' : 'Repository link cleared');
  };
  const clear = async () => {
    if (offline || save.status === 'pending') return;
    setRepo('');
    if (await run(() => portfolio.updateProject(project.id, { repo: null }))) setDone('Repository link cleared');
  };
  return (
    <form className={styles.form} onSubmit={submit} noValidate aria-label="GitHub repository">
      <Input label="GitHub repository" description="As owner/name, or paste its github.com address." value={repo} maxLength={300} autoComplete="off"
        placeholder="owner/name" error={save.status === 'error' ? refusal(save.error).text : undefined} onChange={(e) => { setRepo(e.target.value); reset(); setDone(''); }} />
      <div className={styles.actions}>
        <Button type="submit" size={tap} variant="secondary" loading={save.status === 'pending'} disabled={offline || repo.trim() === (project.repo ?? '')}>Save repository</Button>
        {project.repo && <Button type="button" size={tap} variant="ghost" disabled={offline || save.status === 'pending'} onClick={() => { void clear(); }}>Clear repository link</Button>}
        <span className={styles.success} role="status">{save.status === 'done' ? done : ''}</span>
      </div>
    </form>
  );
}

const NO_VERCEL = '__none';

function VercelField({ project, offline }: { project: PortfolioProject; offline: boolean }) {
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
        : section.state === 'off' ? { state: 'off', text: section.reason } : { state: 'error', text: `Could not read your Vercel projects. ${section.message}` });
    }, (e: unknown) => { if (live) setChoices({ state: 'error', text: `Could not read your Vercel projects. ${(e as Error).message}` }); });
    return () => { live = false; };
  }, [portfolio]);

  const options = choices.state === 'ready' ? choices.projects : [];
  // The linked project stays choosable even when the token no longer lists it.
  const linked = project.vercel && !options.some((o) => o.id === project.vercel?.projectId)
    ? [{ id: project.vercel.projectId, name: project.vercel.name, teamId: project.vercel.teamId, repo: null }] : [];
  const all = [...linked, ...options];
  const value = chosen === NO_VERCEL || all.some((o) => o.id === chosen) ? chosen : NO_VERCEL;
  const current = project.vercel?.projectId ?? NO_VERCEL;
  const link = async () => {
    if (offline || save.status === 'pending') return;
    const target = all.find((o) => o.id === value);
    const ok = await run(() => portfolio.updateProject(project.id, { vercel: target ? { projectId: target.id, teamId: target.teamId, name: target.name } : null }));
    if (ok) setDone(target ? 'Vercel project linked' : 'Vercel project unlinked');
  };
  return (
    <div className={styles.form}>
      {choices.state === 'loading' ? <Skeleton lines={1} label="Loading your Vercel projects" />
        : choices.state !== 'ready' && !linked.length ? <OffReason text={choices.text} /> : (
          <>
            <Select label="Vercel project" value={value} onValueChange={(v) => { setChosen(v); reset(); setDone(''); }}
              options={[{ value: NO_VERCEL, label: 'Not linked' }, ...all.map((o) => ({ value: o.id, label: o.repo ? `${o.name} (${o.repo})` : o.name }))]} />
            {choices.state !== 'ready' && <OffReason text={choices.text} />}
            {save.status === 'error' && <p className={styles.problem} role="alert">{`The link was not saved. ${refusal(save.error).text}`}</p>}
            <div className={styles.actions}>
              <Button size={tap} variant="secondary" loading={save.status === 'pending'} disabled={offline || value === current} onClick={() => { void link(); }}>
                {value === NO_VERCEL ? 'Unlink Vercel project' : 'Link Vercel project'}
              </Button>
              <span className={styles.success} role="status">{save.status === 'done' ? done : ''}</span>
            </div>
          </>
        )}
    </div>
  );
}

function Rescan({ project, offline }: { project: PortfolioProject; offline: boolean }) {
  const portfolio = portfolioOf(useStore());
  const tap = useTapSize();
  const [scan, run] = useAction();
  return (
    <div className={styles.form}>
      <div className={styles.actions}>
        <Button size={tap} variant="secondary" loading={scan.status === 'pending'} disabled={offline} onClick={() => { void run(() => portfolio.rescan(project.id)); }}>Scan again</Button>
        <span className={styles.success} role="status">{scan.status === 'done' ? 'Folder scanned' : ''}</span>
      </div>
      {scan.status === 'error' && <p className={styles.problem} role="alert">{`The folder was not scanned. ${scan.error}`}</p>}
      <p className={styles.note}>Reads the folder again after big changes to the project.</p>
    </div>
  );
}
