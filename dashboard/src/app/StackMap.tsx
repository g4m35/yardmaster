import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Boxes, Database, GitBranch, Globe, Pause, Play, Plug, RefreshCw, Rocket, Server, X } from 'lucide-react';
import { Button } from '@/components/arc/button/button';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { agoWords, plural } from '@/lib/format';
import { deploymentWords, money, portfolioOf, safeLink } from '@/lib/portfolio';
import type { DomainUptime, PortfolioProject, ProjectDetail, StackKind, StackService } from '../../../src/portfolio-types';
import { useAction } from './action';
import { useNow, useStore } from './hub';
import styles from './StackMap.module.css';

const NODE_W = 210;
const NODE_H = 86;
const COL_X = [16, 268, 520] as const;
const ROW_GAP = 104;
const PAD_Y = 20;

function ServiceIcon({ kind }: { kind: StackKind }) {
  const props = { size: 16, strokeWidth: 1.75, className: styles.nodeIcon, 'aria-hidden': true as const };
  switch (kind) {
    case 'source': return <GitBranch {...props} />;
    case 'deploy': return <Rocket {...props} />;
    case 'app': return <Globe {...props} />;
    case 'api': return <Server {...props} />;
    case 'data': return <Database {...props} />;
    case 'service': return <Plug {...props} />;
    default: return <Boxes {...props} />;
  }
}

interface LiveOverlay {
  text: string;
  tone: 'success' | 'danger' | 'info' | 'neutral';
  tab?: 'issues' | 'deployments' | 'subscriptions';
  url?: string | null;
}

function overlayFor(service: StackService, detail: ProjectDetail | undefined, uptime: readonly DomainUptime[] | undefined, now: number): LiveOverlay | null {
  if (!detail) return null;
  const lower = service.name.toLowerCase();

  if (lower.includes('github') && detail.github.state === 'ready') {
    const b = detail.github.build;
    const prs = detail.github.openPullRequestCount;
    if (b.state === 'ready' && b.tone === 'bad') {
      return { text: `Build failed${prs ? ` · ${plural(prs, 'PR', 'PRs')}` : ''}`, tone: 'danger', tab: 'issues' };
    }
    if (b.state === 'ready' && b.tone === 'good') {
      return { text: `Passing${prs ? ` · ${plural(prs, 'PR', 'PRs')}` : ''}`, tone: 'success', tab: 'issues' };
    }
    if (prs) return { text: plural(prs, 'open PR', 'open PRs'), tone: 'info', tab: 'issues' };
  }

  if ((lower === 'vercel' || lower === 'cloudflare' || lower === 'netlify') && detail.deployments.state === 'ready') {
    const shown = detail.deployments.latestProduction ?? detail.deployments.latest;
    if (shown) {
      const w = deploymentWords(shown);
      const when = shown.createdAt ? ` · ${agoWords(shown.createdAt, now)}` : '';
      return {
        text: `${w.text}${when}`,
        tone: w.tone === 'danger' ? 'danger' : w.tone === 'success' ? 'success' : 'neutral',
        tab: 'deployments',
        url: shown.siteUrl ?? shown.url,
      };
    }
  }

  if ((service.kind === 'app' || service.kind === 'api') && uptime && uptime.length > 0) {
    const first = uptime[0]!;
    return {
      text: first.ok ? `${first.status} OK · ${first.latencyMs ?? 0}ms` : `${first.host} ${first.error || 'down'}`,
      tone: first.ok ? 'success' : 'danger',
      url: first.url,
    };
  }

  return null;
}

function costFor(service: StackService, detail: ProjectDetail | undefined): string | null {
  if (!detail?.renewals.length) return null;
  const needle = service.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (needle.length < 3) return null;
  const match = detail.renewals.find((r) => {
    const n = r.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return n === needle || n.includes(needle) || needle.includes(n);
  });
  if (!match || match.amount <= 0) return null;
  return `${money(match.amount, match.currency)}/${match.interval === 'yearly' ? 'yr' : 'mo'}`;
}

interface PositionedNode {
  id: string;
  col: 0 | 1 | 2;
  x: number;
  y: number;
  service: StackService;
  overlay: LiveOverlay | null;
  cost: string | null;
}

interface Edge {
  id: string;
  from: PositionedNode;
  to: PositionedNode;
}

export function StackMap({
  project,
  offline,
  detail,
  uptime,
  onJumpTab,
}: {
  project: PortfolioProject;
  offline: boolean;
  detail?: ProjectDetail;
  uptime?: readonly DomainUptime[];
  onJumpTab?: (tab: 'issues' | 'deployments' | 'subscriptions') => void;
}) {
  const store = useStore();
  const now = useNow(60_000);
  const [motion, setMotion] = useState(() => {
    try { return localStorage.getItem('ym-stack-motion') !== 'paused'; } catch { return true; }
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [scan, runScan, resetScan] = useAction();
  // A background scan that worked since replaces the owner's failed one, so its error must not stay.
  const scannedAt = project.stack?.scannedAt;
  useEffect(() => { resetScan(); }, [scannedAt, resetScan]);

  const stack = project.stack;
  const services = stack?.services ?? [];

  const { nodes, edges, width, height } = useMemo(() => {
    const col0 = services.filter((s) => s.kind === 'source' || s.kind === 'deploy');
    const col1 = services.filter((s) => s.kind === 'app' || s.kind === 'api');
    const col2 = services.filter((s) => s.kind === 'data' || s.kind === 'service');
    const cols: [StackService[], StackService[], StackService[]] = [col0, col1, col2];
    const maxRows = Math.max(1, col0.length, col1.length, col2.length);
    const totalHeight = Math.max(250, maxRows * ROW_GAP + PAD_Y * 2 - 18);

    const positioned: PositionedNode[] = [];
    cols.forEach((group, colIdx) => {
      const colHeight = group.length * ROW_GAP - (ROW_GAP - NODE_H);
      const startY = Math.max(PAD_Y, Math.round((totalHeight - colHeight) / 2));
      group.forEach((service, rowIdx) => {
        positioned.push({
          id: `${colIdx}:${service.name}:${service.role}`,
          col: colIdx as 0 | 1 | 2,
          x: COL_X[colIdx]!,
          y: startY + rowIdx * ROW_GAP,
          service,
          overlay: overlayFor(service, detail, uptime, now),
          cost: costFor(service, detail),
        });
      });
    });

    const core = positioned.find((n) => n.col === 1) ?? positioned.find((n) => n.col === 0) ?? null;
    const builtEdges: Edge[] = [];
    if (core) {
      for (const n of positioned) {
        if (n.id === core.id) continue;
        if (n.col < core.col) builtEdges.push({ id: `${n.id}->${core.id}`, from: n, to: core });
        else if (n.col > core.col) builtEdges.push({ id: `${core.id}->${n.id}`, from: core, to: n });
        else builtEdges.push({ id: `${core.id}->${n.id}`, from: core, to: n });
      }
    }

    return { nodes: positioned, edges: builtEdges, width: COL_X[2] + NODE_W + 24, height: totalHeight };
  }, [services, detail, uptime, now]);

  const activeId = hoveredId ?? selectedId;
  const selectedNode = nodes.find((n) => n.id === selectedId) ?? null;

  const toggleMotion = () => {
    setMotion((prev) => {
      const next = !prev;
      try { localStorage.setItem('ym-stack-motion', next ? 'playing' : 'paused'); } catch { /* ignore */ }
      return next;
    });
  };

  if (!services.length) {
    // The latest scan's own error first, then why the first background scan did not work.
    const problem = scan.status === 'error' ? scan.error : project.path ? project.stackProblem : undefined;
    return (
      <EmptyState
        title={problem ? 'This folder could not be scanned' : 'No stack detected yet'}
        description={problem ?? (project.path
          ? (stack ? 'No recognized project manifests were found in this folder.' : 'Scan this folder to map its frameworks, databases, hosting, and services.')
          : 'Add a local folder or link a GitHub repository to map this project’s stack.')}
        action={project.path ? (
          <Button variant="secondary" loading={scan.status === 'pending'} disabled={offline} onClick={() => { void runScan(() => portfolioOf(store).rescan(project.id)); }}>
            <RefreshCw size={15} aria-hidden="true" />
            Scan folder
          </Button>
        ) : undefined}
      />
    );
  }

  return (
    <div className={styles.wrap}>
      {scan.status === 'error' && <p className={styles.problem} role="alert">The folder could not be scanned again. {scan.error}</p>}
      <div className={styles.canvas} data-motion={motion ? 'on' : 'off'} aria-label={`Architecture stack map for ${project.name}`}>
        <div className={styles.toolbar}>
          {project.path && (
            <button
              type="button"
              className={styles.motionBtn}
              disabled={offline || scan.status === 'pending'}
              onClick={() => { void runScan(() => portfolioOf(store).rescan(project.id)); }}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {scan.status === 'pending' ? 'Scanning…' : 'Rescan'}
            </button>
          )}
          <button type="button" className={styles.motionBtn} onClick={toggleMotion}>
            {motion ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
            {motion ? 'Pause motion' : 'Resume motion'}
          </button>
        </div>

        <div className={styles.stage} style={{ width, height }}>
          <svg className={styles.edges} width={width} height={height} aria-hidden="true">
            {edges.map((e) => {
              const sameCol = e.from.col === e.to.col;
              const x1 = sameCol ? e.from.x + NODE_W / 2 : e.from.x + NODE_W;
              const y1 = sameCol ? e.from.y + NODE_H : e.from.y + NODE_H / 2;
              const x2 = sameCol ? e.to.x + NODE_W / 2 : e.to.x;
              const y2 = sameCol ? e.to.y : e.to.y + NODE_H / 2;
              const d = sameCol
                ? `M ${x1} ${y1} L ${x2} ${y2}`
                : `M ${x1} ${y1} C ${x1 + (x2 - x1) * 0.5} ${y1}, ${x1 + (x2 - x1) * 0.5} ${y2}, ${x2} ${y2}`;
              const connected = activeId ? (e.from.id === activeId || e.to.id === activeId) : false;
              const dim = !!activeId && !connected;
              return <path key={e.id} d={d} className={styles.edge} data-active={connected || undefined} data-dim={dim || undefined} />;
            })}
          </svg>

          {nodes.map((n) => (
            <button
              key={n.id}
              type="button"
              className={styles.node}
              data-kind={n.service.kind}
              data-status={n.overlay?.tone === 'danger' ? 'danger' : n.overlay?.tone === 'success' ? 'success' : undefined}
              data-selected={selectedId === n.id || undefined}
              style={{ left: n.x, top: n.y }}
              onClick={() => setSelectedId((cur) => (cur === n.id ? null : n.id))}
              onMouseEnter={() => setHoveredId(n.id)}
              onMouseLeave={() => setHoveredId(null)}
            >
              {n.col > 0 && <span className={`${styles.port} ${styles.portLeft}`} aria-hidden="true" />}
              <span className={styles.nodeHead}>
                <ServiceIcon kind={n.service.kind} />
                <span className={styles.nodeName}>{n.service.name}</span>
                {n.cost && <span className={styles.nodeCost}>{n.cost}</span>}
              </span>
              <span className={styles.nodeRole}>{n.service.role}</span>
              {n.overlay && (
                <span className={styles.nodeStatus} data-tone={n.overlay.tone}>
                  {n.overlay.text}
                </span>
              )}
              {n.col < 2 && <span className={`${styles.port} ${styles.portRight}`} aria-hidden="true" />}
            </button>
          ))}
        </div>
      </div>

      <ul className={styles.mobileList} aria-label={`Stack services for ${project.name}`}>
        {nodes.map((n) => (
          <li key={n.id}>
            <button type="button" className={styles.mobileRow} onClick={() => setSelectedId((cur) => (cur === n.id ? null : n.id))}>
              <ServiceIcon kind={n.service.kind} />
              <span className={styles.mobileCopy}>
                <span className={styles.mobileName}>
                  {n.service.name}{n.cost ? ` · ${n.cost}` : ''}
                </span>
                <span className={styles.mobileMeta}>
                  {n.overlay ? `${n.service.role} · ${n.overlay.text}` : n.service.role}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>

      {selectedNode && (
        <div className={styles.inspector} role="region" aria-label={`Details for ${selectedNode.service.name}`}>
          <div className={styles.inspectorMain}>
            <ServiceIcon kind={selectedNode.service.kind} />
            <strong>{selectedNode.service.name}</strong>
            <span>{selectedNode.service.role}</span>
            {selectedNode.overlay && <span>· {selectedNode.overlay.text}</span>}
            {selectedNode.service.evidence.length > 0 && (
              <span className={styles.evidence}>Found in: {selectedNode.service.evidence.join(', ')}</span>
            )}
          </div>
          <div className={styles.inspectorActions}>
            {selectedNode.overlay?.tab && onJumpTab && (
              <Button size="sm" variant="secondary" onClick={() => onJumpTab(selectedNode.overlay!.tab!)}>
                Open {selectedNode.overlay.tab === 'issues' ? 'Issues & PRs' : selectedNode.overlay.tab === 'deployments' ? 'Deployments' : 'Subscriptions'}
              </Button>
            )}
            {safeLink(selectedNode.overlay?.url) && (
              <a
                href={safeLink(selectedNode.overlay?.url)!}
                target="_blank"
                rel="noreferrer noopener"
                className={styles.inspectorLink}
              >
                Open <ArrowUpRight size={12} aria-hidden="true" />
              </a>
            )}
            <Button size="sm" variant="ghost" aria-label="Close service details" onClick={() => setSelectedId(null)}>
              <X size={15} aria-hidden="true" />
            </Button>
          </div>
        </div>
      )}

      <div className={styles.caption}>
        <span>{services.length} detected services · live status overlays active · click any node for details</span>
        {stack?.scannedAt && <span>Scanned {agoWords(stack.scannedAt, now)}</span>}
      </div>
    </div>
  );
}
