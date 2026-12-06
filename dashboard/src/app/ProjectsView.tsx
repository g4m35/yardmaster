import { useEffect, useMemo, type ReactNode } from 'react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { CodeBlock } from '@/components/arc/code-block/code-block';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/arc/popover/popover';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { plural, when } from '@/lib/format';
import { dateWords, deploymentSentence, money, orderRows, portfolioOf } from '@/lib/portfolio';
import type { Connection, Connections, Deployment, OverviewRow } from '../../../src/portfolio-types';
import { useHub, useNow, usePortfolio, useStore, useTapSize } from './hub';
import { Details } from './Details';
import { ExternalLink, HealthBadge, openProject } from './ProjectParts';
import { Renewals } from './Renewals';
import { Term } from './Term';
import styles from './ProjectsView.module.css';

/**
 * One row per project, the ones that need the owner first. Each row is a health word with the hub's reason and a short
 * line of signals; everything else is one click away in the project's panel. Below: renewals and connections.
 */
export function ProjectsView({ offline, onAdd }: { offline: boolean; onAdd: () => void }) {
  const store = useStore();
  const portfolio = portfolioOf(store);
  useEffect(() => portfolio.retain('page'), [portfolio]);
  const board = useHub((s) => s.board);
  const overview = usePortfolio((s) => s.overview);
  const error = usePortfolio((s) => s.overviewError);
  const oldHub = usePortfolio((s) => s.oldHub);
  const pending = usePortfolio((s) => s.pending);
  const now = useNow(30_000);
  const tap = useTapSize();
  const rows = useMemo(() => overview ? orderRows(overview.rows) : null, [overview]);

  if (oldHub) {
    return (
      <Alert tone="info" title="Update Yardmaster on the hub to see projects">
        Your <Term word="hub">hub</Term> runs an older Yardmaster that cannot list projects. Work and Features still work as before.
      </Alert>
    );
  }
  if (!board) return <Loading />;
  // While the hub is not answering, the band at the top of the page says so once; a second notice here would repeat it.
  const failed = error && !offline && (
    <Alert tone="warning" title="Your projects could not be read">
      <span className={styles.alertText}>{error}{overview ? ' Showing what was read last.' : ''}</span>
      <Button size={tap} variant="secondary" loading={pending} disabled={pending} onClick={() => { void portfolio.readOverview(true); }}>Read again</Button>
    </Alert>
  );
  if (!overview || !rows) {
    if (offline) return <p className={styles.note}>Your projects show here once Yardmaster answers again.</p>;
    return failed || <Loading />;
  }

  return (
    <div className={styles.projects} aria-busy={pending}>
      {failed}
      {!rows.length ? (
        <EmptyState title="Add a project to watch its build, issues and deployments"
          description="Choose a folder on this computer or a GitHub repository."
          action={<Button variant="secondary" onClick={onAdd} disabled={offline}>Add a project</Button>} />
      ) : (
        <section className={styles.section} aria-labelledby="p-list-h">
          <div className={styles.listHead}>
            <h2 id="p-list-h" className={styles.heading}>Projects <span className={styles.count}>{rows.length}</span></h2>
            <span className={styles.readAt}>
              <span className={styles.note}>Read at {when(overview.generatedAt, now)}</span>
              {!error && <Button size={tap} variant="ghost" loading={pending} disabled={pending} onClick={() => { void portfolio.readOverview(true); }}>Read again</Button>}
            </span>
          </div>
          <ul className={styles.list}>
            {rows.map((row) => <ProjectRow key={row.project.id} row={row} now={now} />)}
          </ul>
        </section>
      )}
      <Renewals offline={offline} projects={rows.map((r) => ({ id: r.project.id, name: r.project.name }))} />
      <ConnectionsSection offline={offline} />
    </div>
  );
}

function Loading() {
  return (
    <div className={styles.projects} aria-busy="true">
      <section className={styles.section}>
        <Skeleton lines={1} className={styles.headingSkeleton} />
        <div className={styles.list}><Skeleton lines={3} label="Loading your projects" className={styles.rowSkeleton} /></div>
      </section>
    </div>
  );
}

// ---------- a row ----------

function ProjectRow({ row, now }: { row: OverviewRow; now: number }) {
  const signals = rowSignals(row, now);
  return (
    <li className={styles.row} data-health={row.health}>
      <button type="button" className={styles.rowButton} data-project={row.project.id} onClick={() => openProject(row.project.id)}>
        <span className={styles.rowHead}>
          <span className={styles.name}>{row.project.name}</span>
          <HealthBadge health={row.health} />
        </span>
        <span className={styles.why}>{row.why}</span>
      </button>
      {signals.length > 0 && <p className={styles.signals}>{signals}</p>}
    </li>
  );
}

/** "Could not read GitHub", with the hub's own words one tap away. */
function Problem({ thing, message }: { thing: string; message: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={styles.problem}>Could not read {thing}</button>
      </PopoverTrigger>
      <PopoverContent aria-label={`Why ${thing} could not be read`}>
        <p className={styles.popoverText}>{message}</p>
      </PopoverContent>
    </Popover>
  );
}

const signal = (key: string, node: ReactNode) => <span key={key} className={styles.signal} data-signal={key}>{node}</span>;

/** Each signal shows only when its section answered; a failed one says so quietly; one turned off shows nothing. */
export function rowSignals(row: OverviewRow, now: number): ReactNode[] {
  const out: ReactNode[] = [];
  const problems = new Set<string>();
  const problem = (key: string, thing: string, message: string) => {
    if (problems.has(message)) return;
    problems.add(message);
    out.push(signal(key, <Problem thing={thing} message={message} />));
  };
  const { build, github, deployment, chats, nextRenewal } = row;
  if (github.state === 'error') problem('github', 'GitHub', github.message);
  if (build.state === 'ready') {
    out.push(signal('build', build.tone === 'good' ? <><Term word="build">Build</Term> passing</>
      : build.tone === 'bad' ? <><Term word="build">Build</Term> failing</> : build.label));
  } else if (build.state === 'error') problem('build', 'the build', build.message);
  if (github.state === 'ready') {
    out.push(signal('issues', github.openIssues
      ? <>{github.openIssues} open <Term word="issue">{github.openIssues === 1 ? 'issue' : 'issues'}</Term></>
      : <>No open <Term word="issue">issues</Term></>));
    out.push(signal('pulls', github.openPullRequests
      ? <><Term word="pull request">Pull requests</Term>: {github.openPullRequests} open{github.waitingForReview ? `, ${github.waitingForReview} waiting for review` : ''}</>
      : <>No open <Term word="pull request">pull requests</Term></>));
  }
  if (deployment.state === 'ready') {
    // Without a production environment the latest deployment shows, named by its environment; a repository that
    // has never deployed shows nothing here, since many never do.
    const shown = deployment.latestProduction ?? deployment.latest;
    if (shown) out.push(signal('deployment', <DeploymentSignal d={shown} now={now} />));
    else if (deployment.source === 'vercel') out.push(signal('deployment', 'Nothing live yet'));
  } else if (deployment.state === 'error') problem('deployment', 'deployments', deployment.message);
  if (chats && (chats.working || chats.needsYou)) {
    const parts: string[] = [];
    if (chats.working) parts.push(plural(chats.working, 'chat working', 'chats working'));
    if (chats.needsYou) parts.push(parts.length ? `${chats.needsYou} ${chats.needsYou === 1 ? 'needs' : 'need'} you` : plural(chats.needsYou, 'chat needs you', 'chats need you'));
    out.push(signal('chats', parts.join(', ')));
  }
  if (nextRenewal) out.push(signal('renewal', `${nextRenewal.name}: ${money(nextRenewal.amount, nextRenewal.currency)} due ${dateWords(nextRenewal.nextDue, now)}`));
  return out;
}

/** "Live 2 hours ago on Cloudflare (cloudflare-production): Fix the header", the commit linking to its deployment. */
function DeploymentSignal({ d, now }: { d: Deployment; now: number }) {
  return <>{deploymentSentence(d, now)}: <ExternalLink url={d.url}>{d.title}</ExternalLink></>;
}

// ---------- connections ----------

const CONNECTIONS: { key: keyof Pick<Connections, 'github' | 'vercel' | 'chats'>; name: string; on: string; off: string }[] = [
  { key: 'github', name: 'GitHub', on: 'Connected', off: 'Not connected' },
  // Optional: deployments come from GitHub without it, so a missing token is not shown as a gap.
  { key: 'vercel', name: 'Vercel', on: 'Connected', off: 'Optional' },
  { key: 'chats', name: 'Chat reading', on: 'On', off: 'Off' },
];

/** A plain sentence first; the exact command to copy, and the setting's name behind Details, when the hub gives them. */
function ConnectionItem({ name, connection, on, off }: { name: string; connection: Connection; on: string; off: string }) {
  return (
    <li className={styles.connection}>
      <span className={styles.connectionHead}>
        <span className={styles.name}>{name}</span>
        <Badge size="sm" tone={connection.connected ? 'success' : 'neutral'}>{connection.connected ? on : off}</Badge>
      </span>
      <span className={styles.note}>{connection.detail}</span>
      {connection.command && <CodeBlock code={connection.command} filename="Run in Terminal" language="bash" />}
      {connection.setting && <Details><CodeBlock code={connection.setting} filename="Setting" language="text" /></Details>}
    </li>
  );
}

/**
 * Folded unless nothing is connected, when it opens by itself: then it is the next step. While the hub is not answering
 * the band at the top of the page says so, so a failed read here says nothing more.
 */
function ConnectionsSection({ offline }: { offline: boolean }) {
  const connections = usePortfolio((s) => s.connections);
  const error = usePortfolio((s) => s.connectionsError);
  if (!connections) {
    if (offline && error) return null;
    return (
      <section className={styles.section} aria-label="Connections">
        {error ? <p className={styles.note}>{`Connections could not be read. ${error}`}</p> : <Skeleton lines={1} label="Loading connections" />}
      </section>
    );
  }
  const none = CONNECTIONS.every((c) => !connections[c.key].connected);
  const content = (
    <ul className={styles.connections}>
      {CONNECTIONS.map((c) => <ConnectionItem key={c.key} name={c.name} connection={connections[c.key]} on={c.on} off={c.off} />)}
    </ul>
  );
  return (
    <section className={styles.section} aria-label="Connections">
      <Accordion key={none ? 'open' : 'folded'} defaultOpen={none ? 0 : -1}
        items={[{ title: none ? 'Connections: nothing is connected yet' : 'Connections', content }]} />
    </section>
  );
}
