import { BottomSheet } from '@/components/arc/bottom-sheet/bottom-sheet';
import { Drawer, DrawerContent, useDrawerItem } from '@/components/arc/drawer/drawer';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import type { WorkLists } from '@/lib/derive';
import { shortTitle, unknown } from '@/lib/format';
import { go, type Route } from '@/lib/route';
import { EntryDetail } from './EntryDetail';
import { mainRegion, useReturnFocus } from './focus';
import { useHub, useMedia } from './hub';
import { TaskDetailView } from './TaskDetail';
import styles from './TaskPanel.module.css';

/**
 * One task, or one agent record, beside the page on wide screens and as a sheet on phones. Which surface shows it
 * follows the width; the open task, its drafts and its chosen panel stay when the width crosses the line.
 */
export function TaskPanel({ route, lists }: { route: Route; lists: WorkLists | null }) {
  const phone = useMedia('(max-width: 639px)');
  const detail = useHub((s) => s.detail);
  const registry = useHub((s) => s.registry);
  const board = useHub((s) => s.board);
  const open = !!(route.task || route.entry);
  // The panel keeps showing what it showed while it slides out.
  const key = useDrawerItem(route.task ? 'task:' + route.task : route.entry ? 'entry:' + route.entry : null);
  const shown = key ? { kind: key.startsWith('task:') ? 'task' as const : 'entry' as const, id: key.slice(key.indexOf(':') + 1) } : null;
  const close = () => go({ ...route, task: null, entry: null });
  // Back to the row or button that opened it; if that left the page, to the row of the task last shown, or on
  // Features to the feature that task is a piece of.
  useReturnFocus(open, () => (shown?.kind === 'task'
    ? document.querySelector<HTMLElement>(`[data-item="${CSS.escape(shown.id)}"]`) ?? document.querySelector<HTMLElement>(`[data-pieces~="${CSS.escape(shown.id)}"]`)
    : null) ?? mainRegion());

  let title = 'Task';
  if (shown?.kind === 'task') {
    const known = detail?.id === shown.id ? detail.data?.task.title : [...(board?.active ?? []), ...(board?.attention ?? []), ...(board?.recentDone ?? []), ...(board?.recentCanceled ?? [])].find((t) => t.id === shown.id)?.title;
    title = known ? shortTitle(known, 120) : 'Task';
  } else if (shown?.kind === 'entry') {
    const entry = registry?.entries.find((e) => e.id === shown.id);
    title = entry ? `${unknown(entry.agent)}, ${entry.state}` : 'Record no longer reported';
  }

  // Keyed by what is shown, so an action still out for one task or record never reports on the next one opened.
  const body = !shown ? <Skeleton lines={4} />
    : shown.kind === 'task' ? <TaskDetailView key={key} id={shown.id} lists={lists} />
      : <EntryDetail key={key} id={shown.id} />;

  if (phone) {
    return (
      <BottomSheet open={open} onOpenChange={(next) => { if (!next) close(); }} title={title} detents={[0.94]} closeLabel="Close details" className={styles.sheet}>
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

