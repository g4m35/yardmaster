import { useMemo } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { Timeline, type TimelineEvent } from '@/components/arc/timeline/timeline';
import { feedText, roughAgo } from '@/lib/format';
import { go } from '@/lib/route';
import { Button } from '@/components/arc/button/button';
import { linkOf } from '@/lib/store';
import { useHub, useNow } from './hub';

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** What the hub recorded, newest first, in this browser's time zone. */
export function ActivityView() {
  const feed = useHub((s) => s.feed);
  const lastRead = useHub((s) => s.feedAt);
  const error = useHub((s) => s.feedError);
  const link = useHub(linkOf);
  const board = useHub((s) => s.board);
  const now = useNow(30_000);
  const events = useMemo<TimelineEvent[]>(() => feed.map((e) => ({
    id: String(e.id),
    at: e.ts,
    title: feedText(e.message),
    tone: e.level === 'success' ? 'success' : e.level === 'error' ? 'danger' : 'neutral',
    detail: e.task_id ? <Button size="sm" variant="secondary" onClick={() => go({ view: 'activity', task: e.task_id!, entry: null })}>Open task</Button> : undefined,
  })), [feed]);
  if (!board && !feed.length) return <Skeleton lines={6} label="Loading activity" />;
  return <>
    {error && <Alert tone="warning" title="Activity could not refresh">{lastRead ? `Last update ${roughAgo(lastRead, now)}.` : error}</Alert>}
    {!error && link === 'stale' && lastRead !== null && <p>Activity updated {roughAgo(lastRead, now)}</p>}
    {events.length > 0 ? <Timeline events={events} now={now} label="Hub activity" timeZone={zone} headingLevel={2} scrollToNew={false} />
      : !error && <EmptyState title="No activity yet" />}
  </>;
}
