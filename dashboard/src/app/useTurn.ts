import { useEffect, useMemo, useState } from 'react';
import type { WorkLists } from '@/lib/derive';
import { portfolioOf } from '@/lib/portfolio';
import { HubError } from '@/lib/store';
import { turnItems, type TurnInput, type TurnItem } from '@/lib/turn';
import type { FinishedWork } from '../../../src/deliver-types';
import { useHub, usePortfolio, useStore } from './hub';

const SENDING_MS = 5000, HOUR = 3600_000;

/** The one list of what waits on the owner. Null until the hub answered once, so no count flashes that then changes. */
export function useTurn(lists: WorkLists | null, offline: boolean): { items: TurnItem[] | null; sending: FinishedWork[] } {
  const store = useStore();
  const board = useHub((s) => s.board);
  const overview = usePortfolio((s) => s.overview);
  const overviewError = usePortfolio((s) => s.overviewError);
  const oldHub = usePortfolio((s) => s.oldHub);
  const chats = usePortfolio((s) => s.chats);
  const finished = useFinished(offline);
  const [uptime, setUptime] = useState<TurnInput['uptime']>([]);
  useEffect(() => {
    if (offline || !overview) return;
    let live = true;
    // Older hubs do not watch sites; then there is nothing to say about them.
    portfolioOf(store).uptime().then((rows) => { if (live && Array.isArray(rows)) setUptime(rows); }, () => undefined);
    return () => { live = false; };
  }, [store, offline, overview]);
  // A chat's error ages out after a day, so a step of an hour is close enough.
  const hour = Math.floor(Date.now() / HOUR) * HOUR;
  const items = useMemo(() => {
    if (!board || !lists || (!overview && !overviewError && !oldHub && !offline)) return null;
    return turnItems({ board, needs: lists.needs, overview, chats: chats?.state === 'ready' ? chats.chats : [], uptime, finished, now: hour });
  }, [board, lists, overview, overviewError, oldHub, offline, chats, uptime, finished, hour]);
  const sending = useMemo(() => finished.filter((work) => work.sending), [finished]);
  return { items, sending };
}

const listeners = new Set<() => void>();
/** Something was sent, or tried: the list says how it went, also when nothing else on the board changed. */
export function readFinishedAgain() { for (const listener of listeners) listener(); }

/** Finished work that is not in its project yet: read when the finished list changes, and while something is being sent. */
function useFinished(offline: boolean): FinishedWork[] {
  const store = useStore();
  const [finished, setFinished] = useState<FinishedWork[]>([]);
  const [known, setKnown] = useState(true);
  const version = useHub((s) => s.board?.recentDone.map((t) => `${t.id}:${t.landedAt ?? ''}`).join() ?? null);
  const sending = finished.some((work) => work.sending);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    const again = () => setAsked((n) => n + 1);
    listeners.add(again);
    return () => { listeners.delete(again); };
  }, []);
  useEffect(() => {
    if (offline || !known || version === null) return;
    let live = true;
    const read = () => store.rpc<FinishedWork[]>('work.finished').then(
      (list) => { if (live) setFinished(Array.isArray(list) ? list : []); },
      // Only a hub that does not know the call is not asked again.
      (err: unknown) => { if (live && err instanceof HubError && /^Unknown method/.test(err.message)) setKnown(false); },
    );
    void read();
    const timer = sending ? setInterval(read, SENDING_MS) : null;
    return () => { live = false; if (timer) clearInterval(timer); };
  }, [store, offline, known, version, sending, asked]);
  return finished;
}
