import { useRef, useSyncExternalStore } from 'react';

export type View = 'work' | 'activity' | 'hub' | 't3';
export interface Route { view: View; task: string | null; entry: string | null; invalidLink?: string | null }

function decodeSegment(raw: string): { ok: true; value: string } | { ok: false } {
  try { return { ok: true, value: decodeURIComponent(raw) }; }
  catch { return { ok: false }; }
}

/** Routes live in the fragment, so reload, back and links work and the hub needs no routes of its own. */
export function parseRoute(hash: string): Route {
  const [view, kind, id] = hash.replace(/^#\/?/, '').split('/');
  const known: View = view === 'activity' || view === 'hub' || view === 't3' ? view : 'work';
  if (known === 't3') return { view: known, task: null, entry: null, invalidLink: null };
  if (kind === 'task' || kind === 'agent') {
    if (!id) return { view: known, task: null, entry: null, invalidLink: hash };
    const decoded = decodeSegment(id);
    if (!decoded.ok) return { view: known, task: null, entry: null, invalidLink: hash };
    return kind === 'task'
      ? { view: known, task: decoded.value, entry: null, invalidLink: null }
      : { view: known, task: null, entry: decoded.value, invalidLink: null };
  }
  return { view: known, task: null, entry: null, invalidLink: null };
}

export function routeHash(route: Route): string {
  return '#/' + route.view + (route.task ? '/task/' + encodeURIComponent(route.task) : route.entry ? '/agent/' + encodeURIComponent(route.entry) : '');
}

const subscribe = (onChange: () => void) => { addEventListener('hashchange', onChange); return () => removeEventListener('hashchange', onChange); };

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  const last = useRef<Route>({ view: 'work', task: null, entry: null, invalidLink: null });
  const route = hash === '#main' ? last.current : parseRoute(hash);
  if (hash !== '#main') last.current = route;
  return route;
}

export function go(route: Route) {
  const next = routeHash(route);
  if (location.hash !== next) location.hash = next;
}
