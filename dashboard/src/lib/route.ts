import { useRef, useSyncExternalStore } from 'react';

export type View = 'features' | 'projects' | 'work' | 'activity' | 'hub' | 't3';
/** `feature` is set only on the Features view and `project` only on Projects; older call sites leave them out, which means none. */
export interface Route { view: View; task: string | null; entry: string | null; feature?: string | null; project?: string | null; invalidLink?: string | null }

const VIEWS: readonly View[] = ['features', 'projects', 'work', 'activity', 'hub', 't3'];
const isView = (value: string | undefined): value is View => VIEWS.includes(value as View);

function decodeSegment(raw: string): { ok: true; value: string } | { ok: false } {
  try { return { ok: true, value: decodeURIComponent(raw) }; }
  catch { return { ok: false }; }
}

/**
 * Routes live in the fragment, so reload, back and links work and the hub needs no routes of its own. Features is the
 * home: an empty or unknown address opens it.
 */
export function parseRoute(hash: string): Route {
  const [view, kind, id] = hash.replace(/^#\/?/, '').split('/');
  const known: View = isView(view) ? view : 'features';
  const plain: Route = { view: known, task: null, entry: null, feature: null, project: null, invalidLink: null };
  if (known === 't3') return plain;
  const opens = kind === 'task' || kind === 'agent' || (kind === 'feature' && known === 'features') || (kind === 'project' && known === 'projects');
  if (!opens) return plain;
  if (!id) return { ...plain, invalidLink: hash };
  const decoded = decodeSegment(id);
  if (!decoded.ok) return { ...plain, invalidLink: hash };
  if (kind === 'task') return { ...plain, task: decoded.value };
  if (kind === 'agent') return { ...plain, entry: decoded.value };
  if (kind === 'project') return { ...plain, project: decoded.value };
  return { ...plain, feature: decoded.value };
}

export function routeHash(route: Route): string {
  const open = route.task ? '/task/' + encodeURIComponent(route.task)
    : route.entry ? '/agent/' + encodeURIComponent(route.entry)
      : route.feature && route.view === 'features' ? '/feature/' + encodeURIComponent(route.feature)
        : route.project && route.view === 'projects' ? '/project/' + encodeURIComponent(route.project) : '';
  return '#/' + route.view + open;
}

const subscribe = (onChange: () => void) => { addEventListener('hashchange', onChange); return () => removeEventListener('hashchange', onChange); };

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  const last = useRef<Route>({ view: 'features', task: null, entry: null, feature: null, project: null, invalidLink: null });
  const route = hash === '#main' ? last.current : parseRoute(hash);
  if (hash !== '#main') last.current = route;
  return route;
}

export function go(route: Route) {
  const next = routeHash(route);
  if (location.hash !== next) location.hash = next;
}
