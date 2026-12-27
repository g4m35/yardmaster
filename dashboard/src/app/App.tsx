import { useEffect, useMemo, useState } from 'react';
import { FolderKanban, House, Keyboard, Plus, Settings, Smartphone, Waypoints } from 'lucide-react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@/components/arc/popover/popover';
import { Select } from '@/components/arc/select/select';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { ThemeSwitch } from '@/components/arc/theme-switch/theme-switch';
import { hasNeedAction, pauseView, statusSentence, workLists, type NeedItem } from '@/lib/derive';
import { agoWords, plural, when } from '@/lib/format';
import { busyChats, portfolioOf, sharedRenewals } from '@/lib/portfolio';
import { go, routeHash, useRoute, type View } from '@/lib/route';
import { linkOf } from '@/lib/store';
import { applyTheme, chooseTheme, followSystem, type Theme } from '@/lib/theme';
import { useAction } from './action';
import { ActivityView } from './ActivityView';
import { AddProject } from './AddProject';
import { AddWork } from './AddWork';
import { CapacityPanel } from './CapacityPanel';
import { ConnectionsView } from './ConnectionsView';
import { ErrorBoundary } from './ErrorBoundary';
import { FeaturePanel } from './FeaturePanel';
import { Gate } from './Gate';
import { Help } from './Help';
import { HomeView } from './HomeView';
import { HubView } from './HubView';
import { useHub, useMedia, useNow, usePortfolio, useStore, useTapSize } from './hub';
import { useShortcuts } from './keys';
import { ProjectsView } from './ProjectsView';
import { ProjectView } from './ProjectView';
import { Renewals } from './Renewals';
import { SettingsView } from './SettingsView';
import { StateBand } from './StateBand';
import { T3OverviewView } from './T3OverviewView';
import { TaskPanel } from './TaskPanel';
import { projectRows } from '@/lib/turn';
import { useTurn } from './useTurn';
import { WorkView } from './WorkView';
import styles from './App.module.css';

const NO_NEEDS: readonly NeedItem[] = [];
const ALL = 'all';
/** The three places. Everything else opens from one of them, and is marked as part of it. */
const PLACES = [
  { view: 'overview', name: 'Home', icon: House, holds: ['overview', 'work'] },
  { view: 'projects', name: 'Projects', icon: FolderKanban, holds: ['projects'] },
  { view: 'settings', name: 'Settings', icon: Settings, holds: ['settings', 'subscriptions', 'connections', 'system'] },
] as const satisfies readonly { view: View; name: string; icon: typeof House; holds: readonly View[] }[];
const HEADINGS: Partial<Record<View, string>> = { projects: 'Projects', settings: 'Settings', subscriptions: 'Bills and subscriptions', connections: 'Agents and connections', system: 'Computers, spending and history' };
const SIDEBAR_PROJECTS = 8;

export function App() {
  const auth = useHub((s) => s.auth);
  if (auth !== 'ok') return <Gate auth={auth} />;
  return <Shell />;
}

function Shell() {
  const store = useStore();
  const portfolio = portfolioOf(store);
  // Projects and live chats stay read on every page: Home's count shows everywhere.
  useEffect(() => portfolio.retain('home'), [portfolio]);

  const board = useHub((s) => s.board);
  const choice = useHub((s) => s.choice);
  const link = useHub(linkOf);
  const offline = link === 'offline';
  const route = useRoute();
  const overview = usePortfolio((s) => s.overview);
  const projectsOld = usePortfolio((s) => s.oldHub);

  const [adding, setAdding] = useState<{ projectId?: string } | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const [help, setHelp] = useState(false);

  const narrow = useMedia('(max-width: 899px)');
  const onWork = route.view === 'work';
  const projectPage = route.view === 'projects' ? route.project ?? null : null;
  // A project chosen in the list of all work must not hide the other projects on Home.
  useEffect(() => { if (!onWork && choice) store.setProject(''); }, [store, onWork, choice]);

  const lists = useMemo(() => (board ? workLists(board) : null), [board]);
  const paused = useMemo(() => (board ? pauseView(board, store.actionProject) : null), [board, store, choice]);
  const primaryNeed = lists?.needs.find(hasNeedAction)?.id;
  const { items: turn, sending } = useTurn(lists, offline);
  const chats = usePortfolio((s) => s.chats);
  const rows = useMemo(() => (overview && board ? projectRows(overview, board, turn ?? [], lists?.working ?? [], busyChats(chats)).map((one) => one.row) : []), [overview, board, turn, lists, chats]);
  const projectNames = useMemo(() => rows.map((r) => ({ id: r.project.id, name: r.project.name })), [rows]);
  const waiting = turn?.length ?? 0;
  const started = !!board?.projects.length || !!overview?.rows.length;

  useEffect(() => {
    const name = projectPage ? rows.find((r) => r.project.id === projectPage)?.project.name : null;
    document.title = name ? `${name} | Yardmaster` : waiting ? `(${waiting}) Yardmaster` : 'Yardmaster';
  }, [projectPage, rows, waiting]);
  useEffect(() => { if (route.view === 'subscriptions') void portfolio.readRenewals(); }, [route.view, portfolio]);
  useEffect(() => { store.openTask(route.task); }, [store, route.task]);

  const canAddProject = !!board && !projectsOld;
  const canAdd = !!board?.projects.length && !offline;
  const newTask = (projectId?: string) => { if (canAdd) setAdding({ projectId: projectId ?? (onWork ? store.actionProject ?? undefined : undefined) }); };
  const newProject = () => { if (canAddProject && !offline) setAddingProject(true); };
  useShortcuts({ lists, route, openAdd: () => newTask(), openHelp: () => setHelp(true), blocked: !!adding || addingProject || help });
  const open = (view: View, project: string | null = null) => go({ view, project, task: null, entry: null, feature: null });

  const heading = route.view === 'overview' ? (turn ? (waiting ? `${plural(waiting, 'thing needs', 'things need')} you` : started ? 'Nothing needs you' : 'Get started') : null)
    : onWork ? (board && lists ? statusSentence(board, lists, paused) : null)
    : HEADINGS[route.view] ?? null;
  const place = PLACES.find((p) => (p.holds as readonly View[]).includes(route.view)) ?? PLACES[0];
  const inside = !projectPage && route.view !== place.view;

  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>
        Skip to content
      </a>
      <div className={styles.shell}>
        {!narrow && <aside className={styles.sidebar} aria-label="Navigation">
          <button type="button" className={styles.brand} onClick={() => open('overview')}>
            <Waypoints size={19} strokeWidth={1.85} aria-hidden="true" />
            Yardmaster
          </button>
          {(!board || board.projects.length > 0) && <Button variant={primaryNeed || (!onWork && waiting) || route.view === 'overview' || projectPage ? 'secondary' : 'primary'} className={styles.newTask} onClick={() => newTask()} disabled={!canAdd} aria-haspopup="dialog" aria-keyshortcuts="N">
            <Plus size={16} aria-hidden="true" />
            Ask an agent
          </Button>}
          <nav className={styles.places} aria-label="Pages">
            {PLACES.map((p) => <PlaceButton key={p.view} place={p} active={p === place} count={p.view === 'overview' ? waiting : 0} onClick={() => open(p.view)} />)}
          </nav>
          {rows.length > 0 && (
            <nav className={styles.shortcuts} aria-label="Your projects">
              {rows.slice(0, SIDEBAR_PROJECTS).map((row) => (
                <button key={row.project.id} type="button" className={styles.shortcut} data-active={projectPage === row.project.id || undefined}
                  aria-current={projectPage === row.project.id ? 'page' : undefined} onClick={() => open('projects', row.project.id)}>
                  {row.project.name}
                </button>
              ))}
            </nav>
          )}
          <div className={styles.tools}>
            <ThemeControl />
            <DeviceControl />
            <Button variant="ghost" size="sm" aria-label="Keyboard shortcuts" onClick={() => setHelp(true)}><Keyboard size={15} aria-hidden="true" /></Button>
          </div>
        </aside>}

        <ErrorBoundary className={styles.page} resetKey={routeHash(route)} onReset={() => { setAdding(null); setAddingProject(false); setHelp(false); }}>
          <div className={styles.page} data-wide={route.view === 'system' || route.view === 'connections' || route.view === 'subscriptions' || undefined}>
            <StateBand paused={paused} plain={!onWork} />
            <main id="main" className={styles.main} tabIndex={-1} aria-busy={!board}>
              {route.invalidLink && (
                <Alert tone="warning" title="This link could not be opened" onDismiss={() => open(route.view)}>
                  That link address is broken, so Yardmaster kept you here.{' '}
                  <Button size="sm" variant="secondary" onClick={() => open(route.view)}>Clear link</Button>
                </Alert>
              )}
              {!projectPage && (
                <header className={styles.head}>
                  <div className={styles.headCopy}>
                    {inside && <button type="button" className={styles.back} onClick={() => open(place.view)}>Back to {place.name}</button>}
                    <h1 className={styles.sentence}>
                      {offline && (route.view === 'overview' || onWork) ? 'Cannot reach your hub' : heading ?? <><span className="sr-only">Loading</span><Skeleton lines={1} label="Loading" className={styles.sentenceSkeleton} /></>}
                    </h1>
                    {((route.view === 'overview' && started) || onWork) && <Freshness working={lists?.working.length ?? 0} heading={onWork ? heading ?? null : null} />}
                  </div>
                  {route.view === 'projects' && canAddProject && <Button variant="secondary" onClick={newProject} disabled={offline}><Plus size={16} aria-hidden="true" />Add a project</Button>}
                  {onWork && board && board.projects.length > 0 && (
                    <div className={styles.headActions}>
                      {board.projects.length > 1 && (
                        <div className={styles.repoFilter}>
                          <Select label="Project" labelHidden value={choice || ALL} onValueChange={(v) => store.setProject(v === ALL ? '' : v)}
                            options={[{ value: ALL, label: 'All projects' }, ...board.projects.map((p) => ({ value: p.id, label: p.name }))]} />
                        </div>
                      )}
                      {!paused && <PauseControl name={store.actionProject ? board.projects.find((p) => p.id === store.actionProject)?.name ?? 'this project' : 'every project'} projectId={store.actionProject} />}
                    </div>
                  )}
                </header>
              )}
              {route.view === 'overview' && <HomeView items={turn} sending={sending} lists={lists} offline={offline} onNew={() => newTask()} onAddProject={newProject} />}
              {onWork && <WorkView lists={lists} paused={paused} primaryNeed={primaryNeed} />}
              {route.view === 'projects' && (projectPage
                ? <ProjectView key={projectPage} projectId={projectPage} turn={turn} lists={lists} offline={offline} onNewTask={newTask} />
                : <ProjectsView turn={turn} lists={lists} offline={offline} onAdd={newProject} />)}
              {route.view === 'settings' && <SettingsView overdue={sharedRenewals(overview).overdue.length} controls={narrow ? [{ name: 'Light or dark', control: <ThemeControl /> }, ...(store.mode === 'device' ? [{ name: 'This device', control: <DeviceControl /> }] : [])] : []} />}
              {route.view === 'subscriptions' && <Renewals offline={offline} projects={projectNames} hideHeading />}
              {route.view === 'connections' && <ConnectionsView offline={offline} onAddProject={canAddProject ? newProject : undefined} />}
              {route.view === 'system' && (
                <div className={styles.systemStack}>
                  <CapacityPanel offline={offline} />
                  <HubView />
                  <Accordion defaultOpen={-1} items={[{ title: 'Recent hub activity', content: <ActivityView /> }, { title: 'T3 overview', content: <T3OverviewView /> }]} />
                </div>
              )}
            </main>
          </div>
          <TaskPanel route={route} lists={lists} />
          <FeaturePanel route={route} offline={offline} needs={lists?.needs ?? NO_NEEDS} />
          <AddProject open={addingProject} onOpenChange={setAddingProject} offline={offline} />
          <AddWork open={!!adding} projectId={adding?.projectId} onOpenChange={(next) => { if (!next) setAdding(null); }} />
          <Help open={help} onOpenChange={setHelp} />
        </ErrorBoundary>

        {narrow && <nav className={styles.tabBar} aria-label="Pages">
          <PlaceButton place={PLACES[0]} active={place === PLACES[0]} count={waiting} onClick={() => open('overview')} />
          <PlaceButton place={PLACES[1]} active={place === PLACES[1]} count={0} onClick={() => open('projects')} />
          <button type="button" className={styles.place} disabled={!canAdd} onClick={() => newTask()} aria-haspopup="dialog"><Plus size={20} aria-hidden="true" /><span>Ask an agent</span></button>
          <PlaceButton place={PLACES[2]} active={place === PLACES[2]} count={0} onClick={() => open('settings')} />
        </nav>}
      </div>
    </>
  );
}

function PlaceButton({ place, active, count, onClick }: { place: (typeof PLACES)[number]; active: boolean; count: number; onClick: () => void }) {
  const Icon = place.icon;
  return (
    <button type="button" className={styles.place} data-active={active || undefined} aria-current={active ? 'page' : undefined}
      aria-label={count ? `${place.name}, ${count} ${count === 1 ? 'needs' : 'need'} you` : undefined} onClick={onClick}>
      <Icon size={20} strokeWidth={1.75} aria-hidden="true" />
      <span>{place.name}</span>
      {count > 0 && <span className={styles.badge}>{count}</span>}
    </button>
  );
}

/** Proof that the quiet is real: how much is being worked on, and whether what you see is live. */
function Freshness({ working, heading }: { working: number; heading: string | null }) {
  const link = useHub(linkOf);
  const boardAt = useHub((s) => s.boardAt);
  const chats = usePortfolio((s) => s.chats);
  const now = useNow(5000);
  if (!boardAt) return null;
  const all = working + busyChats(chats).length;
  return (
    <p className={styles.note}>
      {/* Between live and offline the page reads every few seconds; the time of the last read says it all. */}
      {link !== 'stale' && <Badge size="sm" dot tone={link === 'live' ? 'success' : 'danger'}>{link === 'live' ? 'Live' : 'Offline'}</Badge>}
      {link === 'offline' ? <span>Last update at {when(boardAt, now)}.{heading ? ` ${heading}.` : ''}</span>
        : <span>{heading ? '' : all ? `${all} being worked on. ` : 'Nothing is being worked on. '}Checked {agoWords(Math.min(boardAt, now), now)}.</span>}
    </p>
  );
}

function DeviceControl() {
  const store = useStore();
  const device = useHub((s) => s.device);
  const [state, run] = useAction();
  if (!device) return null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost" aria-label="This device"><Smartphone size={15} aria-hidden="true" /></Button>
      </PopoverTrigger>
      <PopoverContent className={styles.pausePopover} align="start" aria-label="This device">
        <p className={styles.pauseTitle}>{device.label}</p>
        <p className={styles.pauseText}>Signing out removes this device. You will need your access code or a new one-time code to open your dashboard here again.</p>
        {state.status === 'error' && <p role="alert" className={styles.pauseError}>{state.error}</p>}
        <Button size="sm" loading={state.status === 'pending'} onClick={() => void run(() => store.signOutDevice())}>Sign out</Button>
      </PopoverContent>
    </Popover>
  );
}

function PauseControl({ name, projectId }: { name: string; projectId: string | null }) {
  const store = useStore();
  const offline = useHub((s) => linkOf(s) === 'offline');
  const [open, setOpen] = useState(false);
  const [state, run] = useAction();
  const tap = useTapSize();
  const pause = (stopRunning: boolean) => run(async () => {
    await store.act('fleet.pause', { projectId, stopRunning, by: 'dashboard' });
    setOpen(false);
  });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><Button size={tap} variant="secondary" disabled={offline}>Pause</Button></PopoverTrigger>
      <PopoverContent className={styles.pausePopover} align="end" aria-label={`Pause ${name}`}>
        <p className={styles.pauseTitle}>Pause new work on {name}?</p>
        <p className={styles.pauseText}>Nothing new starts until you resume. Coding agents can finish what they are doing, or stop now and keep their work for later.</p>
        {state.status === 'error' && <p className={styles.pauseError} role="alert">{state.error}</p>}
        <div className={styles.pauseActions}>
          <Button size={tap} loading={state.status === 'pending'} onClick={() => pause(false)}>Pause, let them finish</Button>
          <Button size={tap} variant="secondary" onClick={() => pause(true)}>Pause and stop coding</Button>
          <PopoverClose asChild><Button size={tap} variant="ghost">Keep going</Button></PopoverClose>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ThemeControl() {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme as Theme) || 'light');
  useEffect(() => followSystem((next) => { applyTheme(next); setTheme(next); }), []);
  return <ThemeSwitch theme={theme} iconOnly onThemeChange={(next) => { chooseTheme(next); setTheme(next); }} />;
}
