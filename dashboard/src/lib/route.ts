import { useSyncExternalStore } from 'react';

export type View = 'work' | 'activity' | 'hub' | 't3';
export interface Route { view: View; task: string | null; entry: string | null }

/** Routes live in the fragment, so reload, back and links work and the hub needs no routes of its own. */
export function parseRoute(hash: string): Route {
  const [view, kind, id] = hash.replace(/^#\/?/, '').split('/');
  const known: View = view === 'activity' || view === 'hub' || view === 't3' ? view : 'work';
  if (known === 't3') return { view: known, task: null, entry: null };
  return { view: known, task: kind === 'task' && id ? decodeURIComponent(id) : null, entry: kind === 'agent' && id ? decodeURIComponent(id) : null };
}

export function routeHash(route: Route): string {
  return '#/' + route.view + (route.task ? '/task/' + encodeURIComponent(route.task) : route.entry ? '/agent/' + encodeURIComponent(route.entry) : '');
}

const subscribe = (onChange: () => void) => { addEventListener('hashchange', onChange); return () => removeEventListener('hashchange', onChange); };

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  return parseRoute(hash);
}

export function go(route: Route) {
  const next = routeHash(route);
  if (location.hash !== next) location.hash = next;
}
