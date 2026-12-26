import { useEffect, useMemo, useState } from 'react';
import {
  CreditCard, Keyboard, LayoutDashboard, ListTodo, Menu, Plug, Plus, RefreshCw, Search, Server, Smartphone, Waypoints, X,
} from 'lucide-react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@/components/arc/popover/popover';
import { Select } from '@/components/arc/select/select';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { ThemeSwitch } from '@/components/arc/theme-switch/theme-switch';
import { hasNeedAction, pauseView, statusSentence, workLists, type NeedItem } from '@/lib/derive';
import { plural, when } from '@/lib/format';
import { homeNeedCounts, orderRows, portfolioOf, projectSentence, sharedRenewals } from '@/lib/portfolio';
import { go, routeHash, useRoute, type View } from '@/lib/route';
import { linkOf } from '@/lib/store';
import { applyTheme, chooseTheme, followSystem, type Theme } from '@/lib/theme';
import { useAction } from './action';
import { ActivityView } from './ActivityView';
import { AddProject } from './AddProject';
import { AddWork } from './AddWork';
import { CapacityPanel, SidebarCapacityPill } from './CapacityPanel';
import { ConnectionsView } from './ConnectionsView';
import { ErrorBoundary } from './ErrorBoundary';
import { FeaturePanel } from './FeaturePanel';
import { Gate } from './Gate';
import { Help } from './Help';
import { HubView } from './HubView';
import { useHub, usePortfolio, useStore, useTapSize } from './hub';
import { useShortcuts } from './keys';
import { OverviewView } from './OverviewView';
import { ProjectsView } from './ProjectsView';
import { ProjectWorkspace } from './ProjectWorkspace';
import { Renewals } from './Renewals';
import { StateBand } from './StateBand';
import { T3OverviewView } from './T3OverviewView';
import { TaskPanel } from './TaskPanel';
import { WorkView } from './WorkView';
import styles from './App.module.css';

const NO_NEEDS: readonly NeedItem[] = [];
const ALL = 'all';

export function App() {
  const auth = useHub((s) => s.auth);
  if (auth !== 'ok') return <Gate auth={auth} />;
  return <Shell />;
}

function Shell() {
  const store = useStore();
  const portfolio = portfolioOf(store);
  // Keep portfolio overview and live chats warm across the entire sidebar shell.
  useEffect(() => portfolio.retain('home'), [portfolio]);

  const board = useHub((s) => s.board);
  const choice = useHub((s) => s.choice);
  const link = useHub(linkOf);
  const offline = link === 'offline';
  const boardAt = useHub((s) => s.boardAt);
  const route = useRoute();

  const projectOverview = usePortfolio((s) => s.overview);
  const projectError = usePortfolio((s) => s.overviewError);
  const projectsOld = usePortfolio((s) => s.oldHub);
  const portfolioPending = usePortfolio((s) => s.pending);
  const chatSection = usePortfolio((s) => s.chats);

  const [addingTask, setAddingTask] = useState(false);
  const [taskPrompt, setTaskPrompt] = useState<string | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const [help, setHelp] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showUnconnected, setShowUnconnected] = useState(false);

  const onProjectWorkspace = route.view === 'projects' && !!route.project;
  const onOverview = route.view === 'overview';
  const onProjectsList = route.view === 'projects' && !route.project;
  const onWork = route.view === 'work';
  const onSubscriptions = route.view === 'subscriptions';
  const onConnections = route.view === 'connections';
  const onSystem = route.view === 'system';

  useEffect(() => {
    if (onSubscriptions) void portfolio.readRenewals();
  }, [onSubscriptions, portfolio]);

  const lists = useMemo(() => (board ? workLists(board) : null), [board]);
  const paused = useMemo(() => (board ? pauseView(board, store.actionProject) : null), [board, store, choice]);
  const taskNeeds = lists?.needs.length ?? 0;
  const primaryNeed = lists?.needs.find(hasNeedAction)?.id;

  const orderedRows = useMemo(() => (projectOverview ? orderRows(projectOverview.rows) : []), [projectOverview]);
  const connectedRows = useMemo(() => orderedRows.filter((r) => r.health !== 'unknown'), [orderedRows]);
  const unconnectedRows = useMemo(() => orderedRows.filter((r) => r.health === 'unknown'), [orderedRows]);
  const projectNames = useMemo(() => orderedRows.map((r) => ({ id: r.project.id, name: r.project.name })), [orderedRows]);

  const trimmedQuery = query.trim().toLowerCase();
  const sidebarConnected = useMemo(
    () => (trimmedQuery ? connectedRows.filter((r) => r.project.name.toLowerCase().includes(trimmedQuery) || (r.project.repo ?? '').toLowerCase().includes(trimmedQuery)) : connectedRows),
    [connectedRows, trimmedQuery],
  );
  const sidebarUnconnected = useMemo(
    () => (trimmedQuery ? unconnectedRows.filter((r) => r.project.name.toLowerCase().includes(trimmedQuery)) : unconnectedRows),
    [unconnectedRows, trimmedQuery],
  );

  const homeCounts = useMemo(
    () => homeNeedCounts(projectOverview && !projectError && !projectsOld ? projectOverview : null, null),
    [projectOverview, projectError, projectsOld],
  );
  const waitingChats = useMemo(
    () => (chatSection?.state === 'ready' ? chatSection.chats.filter((c) => c.state === 'needs_you').length : 0),
    [chatSection],
  );
  const overviewNeeds = taskNeeds + homeCounts.projects + homeCounts.renewals + waitingChats;

  const overviewLine = useMemo(() => {
    if (!projectOverview) return null;
    if (overviewNeeds > 0) {
      const parts: string[] = [];
      if (homeCounts.projects) parts.push(plural(homeCounts.projects, 'project needs you', 'projects need you'));
      if (taskNeeds) parts.push(plural(taskNeeds, 'task needs you', 'tasks need you'));
      if (homeCounts.renewals) parts.push(plural(homeCounts.renewals, 'overdue renewal', 'overdue renewals'));
      if (waitingChats && !homeCounts.projects) parts.push(plural(waitingChats, 'chat needs you', 'chats need you'));
      return parts.join(' · ') || `${overviewNeeds} items need you`;
    }
    return connectedRows.length > 0 ? `All clear across ${plural(connectedRows.length, 'project', 'projects')}` : 'No connected projects yet';
  }, [projectOverview, overviewNeeds, homeCounts.projects, homeCounts.renewals, taskNeeds, waitingChats, connectedRows.length]);

  const waitingForPortfolio = (onOverview || onProjectsList) && !projectsOld && !projectOverview && !projectError;
  const pageHeading = onProjectWorkspace
    ? null
    : onSubscriptions
      ? 'Subscriptions'
      : onConnections
        ? 'Connections'
        : onSystem
          ? 'System'
          : board && lists && !waitingForPortfolio
            ? (onOverview
                ? overviewLine
                : onProjectsList && projectOverview
                  ? projectSentence(projectOverview.rows, sharedRenewals(projectOverview).overdue.length)
                  : statusSentence(board, lists, paused))
            : null;

  useEffect(() => {
    const activeProjectName = onProjectWorkspace
      ? orderedRows.find((r) => r.project.id === route.project)?.project.name
      : null;
    if (activeProjectName) document.title = `${activeProjectName} | Yardmaster`;
    else document.title = overviewNeeds ? `(${overviewNeeds}) Yardmaster` : 'Yardmaster';
  }, [onProjectWorkspace, orderedRows, route.project, overviewNeeds]);

  useEffect(() => {
    store.openTask(route.task);
  }, [store, route.task]);

  const canAddProject = !!board && !projectsOld;
  const openAddTask = (yardProjectId?: string, prompt?: string) => {
    if (!board?.projects.length || offline) return;
    if (yardProjectId) store.setProject(yardProjectId);
    setTaskPrompt(prompt ?? null);
    setAddingTask(true);
  };
  const openAddProject = () => {
    if (canAddProject && !offline) {
      setMenuOpen(false);
      setAddingProject(true);
    }
  };
  useShortcuts({ lists, route, openAdd: () => openAddTask(), openHelp: () => setHelp(true), blocked: addingTask || addingProject || help });

  const navigate = (view: View, project: string | null = null) => {
    setMenuOpen(false);
    go({ view, project, task: null, entry: null, feature: null });
  };

  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>
        Skip to content
      </a>

      <div className={styles.mobileBar}>
        <button type="button" className={styles.menuBtn} aria-label="Open navigation" onClick={() => setMenuOpen(true)}>
          <Menu size={18} aria-hidden="true" />
        </button>
        <span className={styles.mobileBrand}>
          <Waypoints size={17} aria-hidden="true" />
          Yardmaster
          <span className={styles.liveDot} data-link={link} title={link} />
        </span>
        <ThemeControl />
      </div>

      <div className={styles.backdrop} data-open={menuOpen || undefined} onClick={() => setMenuOpen(false)} />

      <div className={styles.shell}>
        <aside className={styles.sidebar} data-open={menuOpen || undefined} aria-label="Navigation">
          <div className={styles.brandRow}>
            <button type="button" className={styles.brandLink} onClick={() => navigate('overview')}>
              <Waypoints size={19} strokeWidth={1.85} aria-hidden="true" />
              Yardmaster
            </button>
            <div className={styles.brandRight}>
              <Badge size="sm" dot tone={link === 'live' ? 'success' : link === 'stale' ? 'warning' : link === 'offline' ? 'danger' : 'neutral'}>
                {link === 'live' ? 'Live' : link === 'offline' ? 'Offline' : 'Updating'}
              </Badge>
              {menuOpen && (
                <button type="button" className={styles.menuBtn} aria-label="Close navigation" onClick={() => setMenuOpen(false)}>
                  <X size={16} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          <div className={styles.searchWrap}>
            <div className={styles.searchField}>
              <Search size={14} className={styles.searchIcon} aria-hidden="true" />
              <input
                type="search"
                className={styles.searchInput}
                placeholder="Find a project..."
                aria-label="Find a project"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>

          <nav className={styles.navScroll}>
            <div className={styles.navGroup}>
              <button
                type="button"
                className={styles.navItem}
                data-active={onOverview || undefined}
                onClick={() => navigate('overview')}
              >
                <span className={styles.navLeft}>
                  <LayoutDashboard size={15} aria-hidden="true" />
                  <span className={styles.navText}>Overview</span>
                </span>
                {overviewNeeds > 0 && <span className={styles.navPill} data-tone="danger">{overviewNeeds}</span>}
              </button>
              <button
                type="button"
                className={styles.navItem}
                data-active={onWork || undefined}
                onClick={() => navigate('work')}
              >
                <span className={styles.navLeft}>
                  <ListTodo size={15} aria-hidden="true" />
                  <span className={styles.navText}>AI tasks</span>
                </span>
                {(taskNeeds + (lists?.working.length ?? 0)) > 0 && (
                  <span className={styles.navPill} data-tone={taskNeeds > 0 ? 'danger' : undefined}>
                    {taskNeeds + (lists?.working.length ?? 0)}
                  </span>
                )}
              </button>
              <button
                type="button"
                className={styles.navItem}
                data-active={onSubscriptions || undefined}
                onClick={() => navigate('subscriptions')}
              >
                <span className={styles.navLeft}>
                  <CreditCard size={15} aria-hidden="true" />
                  <span className={styles.navText}>Subscriptions</span>
                </span>
              </button>
            </div>

            <div className={styles.navGroup}>
              <span className={styles.groupLabel}>Projects ({connectedRows.length})</span>
              {sidebarConnected.map((row) => {
                const active = onProjectWorkspace && route.project === row.project.id;
                return (
                  <button
                    key={row.project.id}
                    type="button"
                    className={styles.navItem}
                    data-active={active || undefined}
                    onClick={() => navigate('projects', row.project.id)}
                  >
                    <span className={styles.navLeft}>
                      <span className={styles.healthDot} data-health={row.health} aria-hidden="true" />
                      <span className={styles.navText}>{row.project.name}</span>
                    </span>
                    {row.chats && row.chats.working > 0 && <span className={styles.chatPulse} title="Active agent chat" />}
                  </button>
                );
              })}

              {sidebarUnconnected.length > 0 && (
                <>
                  <button
                    type="button"
                    className={styles.unconnectedBtn}
                    aria-expanded={showUnconnected || !!trimmedQuery}
                    onClick={() => setShowUnconnected((v) => !v)}
                  >
                    {showUnconnected || trimmedQuery ? 'Hide' : 'Show'} {sidebarUnconnected.length} not connected
                  </button>
                  {(showUnconnected || !!trimmedQuery) && sidebarUnconnected.map((row) => {
                    const active = onProjectWorkspace && route.project === row.project.id;
                    return (
                      <button
                        key={row.project.id}
                        type="button"
                        className={styles.navItem}
                        data-active={active || undefined}
                        onClick={() => navigate('projects', row.project.id)}
                      >
                        <span className={styles.navLeft}>
                          <span className={styles.healthDot} data-health="unknown" aria-hidden="true" />
                          <span className={styles.navText}>{row.project.name}</span>
                        </span>
                      </button>
                    );
                  })}
                </>
              )}

              {canAddProject && (
                <button type="button" className={styles.addProjectBtn} disabled={offline} onClick={openAddProject}>
                  <Plus size={14} aria-hidden="true" />
                  Add project
                </button>
              )}
            </div>
          </nav>

          <div className={styles.sidebarFooter}>
            <button
              type="button"
              className={styles.navItem}
              data-active={onConnections || undefined}
              onClick={() => navigate('connections')}
            >
              <span className={styles.navLeft}>
                <Plug size={15} aria-hidden="true" />
                <span className={styles.navText}>Connections</span>
              </span>
            </button>
            <button
              type="button"
              className={styles.navItem}
              data-active={onSystem || undefined}
              onClick={() => navigate('system')}
            >
              <span className={styles.navLeft}>
                <Server size={15} aria-hidden="true" />
                <span className={styles.navText}>System</span>
              </span>
            </button>
            <div className={styles.footerTools}>
              <div className={styles.footerIcons}>
                <ThemeControl />
                <DeviceControl />
                <Button variant="ghost" size="sm" aria-label="Keyboard shortcuts" onClick={() => setHelp(true)}>
                  <Keyboard size={15} aria-hidden="true" />
                </Button>
              </div>
              <SidebarCapacityPill offline={offline} onClick={() => navigate('system')} />
            </div>
          </div>
        </aside>

        <div className={styles.contentWrap}>
          <ErrorBoundary className={styles.page} resetKey={routeHash(route)} onReset={() => { setAddingTask(false); setAddingProject(false); setHelp(false); }}>
            <div className={styles.page}>
              <StateBand paused={paused} plain={!onWork} />
              <main id="main" className={styles.main} tabIndex={-1} aria-busy={!board}>
                {route.invalidLink && (
                  <Alert tone="warning" title="This link could not be opened" onDismiss={() => navigate(route.view)}>
                    That link address is malformed, so Yardmaster kept you here.{' '}
                    <Button size="sm" variant="secondary" onClick={() => navigate(route.view)}>Clear link</Button>
                  </Alert>
                )}

                {!onProjectWorkspace && (
                  <div className={styles.summary}>
                    <div className={styles.summaryCopy}>
                      {!pageHeading
                        ? <h1 className={styles.sentence}><span className="sr-only">Loading</span><Skeleton lines={1} label="Loading" className={styles.sentenceSkeleton} /></h1>
                        : offline
                          ? <><h1 className={styles.sentence}>{store.mode === 'device' ? 'Your hub computer is offline' : 'Your hub has stopped'}</h1><p className={styles.summaryNote}>Last update at {boardAt ? when(boardAt, Date.now()) : 'an unknown time'}. {pageHeading}.</p></>
                          : <h1 className={styles.sentence}>{pageHeading}</h1>}
                    </div>
                    <div className={styles.summaryActions}>
                      {onOverview && !offline && (
                        <Button size="sm" variant="secondary" loading={portfolioPending} disabled={portfolioPending} onClick={() => { void portfolio.readAll(true); }}>
                          <RefreshCw size={14} aria-hidden="true" />
                          Refresh
                        </Button>
                      )}
                      {onOverview && canAddProject && (
                        <Button size="sm" variant="secondary" onClick={openAddProject} disabled={offline}>
                          <Plus size={15} aria-hidden="true" />
                          Add project
                        </Button>
                      )}
                      {onProjectsList && canAddProject && (
                        <Button onClick={openAddProject} disabled={offline}>
                          <Plus size={16} aria-hidden="true" />
                          Add project
                        </Button>
                      )}
                      {onWork && board && board.projects.length > 0 && (
                        <>
                          {board.projects.length > 1 && (
                            <div className={styles.repoFilter}>
                              <Select
                                label="Project"
                                labelHidden
                                value={choice || ALL}
                                onValueChange={(v) => store.setProject(v === ALL ? '' : v)}
                                options={[{ value: ALL, label: 'All projects' }, ...board.projects.map((p) => ({ value: p.id, label: p.name }))]}
                              />
                            </div>
                          )}
                          {!paused && <PauseControl name={store.actionProject ? board.projects.find((p) => p.id === store.actionProject)?.name ?? 'this project' : 'every project'} projectId={store.actionProject} />}
                          <Button variant={primaryNeed ? 'secondary' : 'primary'} onClick={() => openAddTask()} disabled={offline} aria-haspopup="dialog" aria-keyshortcuts="N">
                            <Plus size={16} aria-hidden="true" />
                            New AI task
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                )}

                {onProjectWorkspace && route.project && (
                  <ProjectWorkspace
                    projectId={route.project}
                    offline={offline}
                    onNewTask={(yardProjectId, prompt) => openAddTask(yardProjectId, prompt)}
                  />
                )}
                {onOverview && (
                  <OverviewView
                    offline={offline}
                    lists={lists}
                    primaryNeed={primaryNeed}
                    onAddProject={openAddProject}
                    onFixWithAi={(yardProjectId, prompt) => openAddTask(yardProjectId, prompt)}
                  />
                )}
                {onProjectsList && <ProjectsView offline={offline} onAdd={openAddProject} />}
                {onWork && <WorkView lists={lists} paused={paused} primaryNeed={primaryNeed} />}
                {onSubscriptions && <Renewals offline={offline} projects={projectNames} hideHeading />}
                {onConnections && <ConnectionsView offline={offline} onAddProject={canAddProject ? openAddProject : undefined} />}
                {onSystem && (
                  <div className={styles.systemStack}>
                    <CapacityPanel offline={offline} />
                    <HubView />
                    <Accordion
                      defaultOpen={-1}
                      items={[
                        { title: 'Recent hub activity', content: <ActivityView /> },
                        { title: 'T3 overview', content: <T3OverviewView /> },
                      ]}
                    />
                  </div>
                )}
              </main>
            </div>

            <TaskPanel route={route} lists={lists} />
            <FeaturePanel route={route} offline={offline} needs={lists?.needs ?? NO_NEEDS} />
            <AddProject open={addingProject} onOpenChange={setAddingProject} offline={offline} />
            <AddWork open={addingTask} prefillPrompt={taskPrompt} onOpenChange={(next) => { setAddingTask(next); if (!next) setTaskPrompt(null); }} />
            <Help open={help} onOpenChange={setHelp} />
          </ErrorBoundary>
        </div>
      </div>
    </>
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
        <Button size="sm" variant="ghost" aria-label="Paired device"><Smartphone size={15} aria-hidden="true" /></Button>
      </PopoverTrigger>
      <PopoverContent className={styles.pausePopover} align="start" aria-label="Paired device">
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

function ThemeControl() {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme as Theme) || 'light');
  useEffect(() => followSystem((next) => { applyTheme(next); setTheme(next); }), []);
  return <ThemeSwitch theme={theme} iconOnly onThemeChange={(next) => { chooseTheme(next); setTheme(next); }} />;
}
