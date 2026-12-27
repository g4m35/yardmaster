import { useEffect, useMemo } from 'react';
import { ChevronRight } from 'lucide-react';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import type { WorkLists } from '@/lib/derive';
import { busyChats, orderRows, portfolioOf } from '@/lib/portfolio';
import { isOfProject, type TurnItem } from '@/lib/turn';
import type { OverviewRow } from '../../../src/portfolio-types';
import { useHub, usePortfolio, useStore, useTapSize } from './hub';
import { openProject } from './ProjectParts';
import { projectLine } from './ProjectView';
import styles from './ProjectsView.module.css';

/** One line per project in plain words, the ones that need the owner first. */
export function ProjectsView({ turn, lists, offline, onAdd }: { turn: TurnItem[] | null; lists: WorkLists | null; offline: boolean; onAdd: () => void }) {
  const store = useStore();
  const portfolio = portfolioOf(store);
  useEffect(() => portfolio.retain('page'), [portfolio]);
  const board = useHub((s) => s.board);
  const overview = usePortfolio((s) => s.overview);
  const error = usePortfolio((s) => s.overviewError);
  const oldHub = usePortfolio((s) => s.oldHub);
  const pending = usePortfolio((s) => s.pending);
  const chats = usePortfolio((s) => s.chats);
  const tap = useTapSize();
  const rows = useMemo(() => {
    if (!overview || !board) return null;
    const talking = busyChats(chats);
    return orderRows(overview.rows).map((row) => ({
      row,
      needs: (turn ?? []).filter((item) => isOfProject(item, row, board)).length,
      working: (lists?.working ?? []).filter((t) => !!row.project.yardProjectId && t.projectId === row.project.yardProjectId).length + talking.filter((c) => c.projectId === row.project.id).length,
    })).sort((a, b) => Number(b.needs > 0) - Number(a.needs > 0) || Number(b.working > 0) - Number(a.working > 0));
  }, [overview, board, turn, lists, chats]);

  if (oldHub) return <Alert tone="info" title="Update Yardmaster on the hub to see projects">Your hub runs an older Yardmaster that cannot list projects. Home still works as before.</Alert>;
  // While the hub is not answering, the band at the top of the page says so once; a second notice here would repeat it.
  const failed = error && !offline && (
    <Alert tone="warning" title="Your projects could not be read">
      <span className={styles.alertText}>{error}{overview ? ' Showing what was read last.' : ''}</span>
      <Button size={tap} variant="secondary" loading={pending} disabled={pending} onClick={() => { void portfolio.readOverview(true); }}>Read again</Button>
    </Alert>
  );
  if (!board || !rows) {
    if (offline) return <p className={styles.note}>Your projects show here once Yardmaster answers again.</p>;
    return failed || <div aria-busy="true"><Skeleton lines={5} label="Loading your projects" /></div>;
  }
  if (!rows.length) {
    return <EmptyState title="Add your first project" description="Choose a folder on this computer or a GitHub repository." action={<Button onClick={onAdd} disabled={offline}>Add a project</Button>} />;
  }
  return (
    <div className={styles.projects} aria-busy={pending}>
      {failed}
      <ul className={styles.list}>{rows.map((one) => <ProjectRow key={one.row.project.id} {...one} />)}</ul>
    </div>
  );
}

function ProjectRow({ row, needs, working }: { row: OverviewRow; needs: number; working: number }) {
  return (
    <li>
      <button type="button" className={styles.row} data-project={row.project.id} onClick={() => openProject(row.project.id)}>
        <span className={styles.copy}>
          <span className={styles.name}>{row.project.name}</span>
          <span className={styles.line} data-needs={needs > 0 || undefined}>{projectLine(row, needs, working)}{needs && working ? `, ${working} being worked on` : ''}</span>
        </span>
        <ChevronRight size={18} aria-hidden="true" className={styles.arrow} />
      </button>
    </li>
  );
}
