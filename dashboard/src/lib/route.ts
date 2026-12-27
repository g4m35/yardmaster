import { useRef, useSyncExternalStore } from 'react';

export type View = 'overview' | 'projects' | 'work' | 'subscriptions' | 'connections' | 'system' | 'settings';
/** `project` opens the full ProjectWorkspace on Projects (or legacy Overview links); `feature` is kept for legacy deep links. */
export interface Route { view: View; task: string | null; entry: string | null; feature?: string | null; project?: string | null; invalidLink?: string | null }

const VIEWS: readonly View[] = ['overview', 'projects', 'work', 'subscriptions', 'connections', 'system', 'settings'];
const ALIASES: Record<string, View> = {
  features: 'overview',
  home: 'overview',
  hub: 'system',
  activity: 'system',
  t3: 'system',
};
const resolveView = (value: string | undefined): View => {
  if (!value) return 'overview';
  if (VIEWS.includes(value as View)) return value as View;
  return ALIASES[value] ?? 'overview';
};

function decodeSegment(raw: string): { ok: true; value: string } | { ok: false } {
  try { return { ok: true, value: decodeURIComponent(raw) }; }
  catch { return { ok: false }; }
}

export function parseRoute(hash: string): Route {
  const [rawView, kind, id] = hash.replace(/^#\/?/, '').split('/');
  const known = resolveView(rawView);
  const plain: Route = { view: known, task: null, entry: null, feature: null, project: null, invalidLink: null };
  const opens = kind === 'task'
    || kind === 'agent'
    || (kind === 'feature' && known === 'overview')
    || (kind === 'project' && (known === 'overview' || known === 'projects'));
  if (!opens) return plain;
  if (!id) return { ...plain, invalidLink: hash };
  const decoded = decodeSegment(id);
  if (!decoded.ok) return { ...plain, invalidLink: hash };
  if (kind === 'task') return { ...plain, task: decoded.value };
  if (kind === 'agent') return { ...plain, entry: decoded.value };
  if (kind === 'project') return { ...plain, view: 'projects', project: decoded.value };
  return { ...plain, feature: decoded.value };
}

export function routeHash(route: Route): string {
  const open = route.task ? '/task/' + encodeURIComponent(route.task)
    : route.entry ? '/agent/' + encodeURIComponent(route.entry)
      : route.feature && route.view === 'overview' ? '/feature/' + encodeURIComponent(route.feature)
        : route.project && (route.view === 'overview' || route.view === 'projects') ? '/project/' + encodeURIComponent(route.project) : '';
  return '#/' + route.view + open;
}

const subscribe = (onChange: () => void) => { addEventListener('hashchange', onChange); return () => removeEventListener('hashchange', onChange); };

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  const last = useRef<Route>({ view: 'overview', task: null, entry: null, feature: null, project: null, invalidLink: null });
  const route = hash === '#main' ? last.current : parseRoute(hash);
  if (hash !== '#main') last.current = route;
  return route;
}

export function go(route: Route) {
  const next = routeHash(route);
  if (location.hash !== next) location.hash = next;
}
