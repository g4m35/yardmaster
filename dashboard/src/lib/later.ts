import { useSyncExternalStore } from 'react';

/**
 * Runs an action after a few seconds, so it can be undone instead of asked about twice. Leaving the page runs what
 * still waits at once: a press is never lost because the phone was put away.
 */
export const UNDO_MS = 5000;

interface Waiting { run: () => void; timer: ReturnType<typeof setTimeout> }
const waiting = new Map<string, Waiting>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

function finish(key: string) {
  const one = waiting.get(key);
  if (!one) return;
  waiting.delete(key);
  clearTimeout(one.timer);
  one.run();
  changed();
}

export function runLater(key: string, run: () => void, after = UNDO_MS) {
  if (waiting.has(key)) return;
  waiting.set(key, { run, timer: setTimeout(() => finish(key), after) });
  changed();
}

/** True when it was still waiting, so nothing happened. */
export function undo(key: string): boolean {
  const one = waiting.get(key);
  if (!one) return false;
  clearTimeout(one.timer);
  waiting.delete(key);
  changed();
  return true;
}

export function useWaiting(key: string): boolean {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => waiting.has(key));
}

/** True while the page goes away: requests made then must outlive it. A page that navigates away is not hidden yet. */
let leaving = false;
export const isLeaving = () => leaving || (typeof document !== 'undefined' && document.hidden);

export function runAllNow() { for (const key of [...waiting.keys()]) finish(key); }

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => { if (document.hidden) runAllNow(); });
  addEventListener('pagehide', () => { leaving = true; runAllNow(); });
  addEventListener('pageshow', () => { leaving = false; });
}
