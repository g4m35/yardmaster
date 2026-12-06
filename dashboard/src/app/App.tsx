import { useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/arc/tabs/tabs';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { featureGroups, featureSentence, firstFeatureNeed, hasNeedAction, needsParts, pauseView, statusSentence, workLists, type NeedItem } from '@/lib/derive';
import { plural, when } from '@/lib/format';
import { featuresOf } from '@/lib/features';
import { go, routeHash, useRoute, type View } from '@/lib/route';
import { homeNeedCounts, projectSentence, sharedRenewals } from '@/lib/portfolio';
import { linkOf } from '@/lib/store';
import { ActivityView } from './ActivityView';
import { AddProject } from './AddProject';
import { AddWork } from './AddWork';
import { ErrorBoundary } from './ErrorBoundary';
import { FeaturePanel } from './FeaturePanel';
import { FeaturesView } from './FeaturesView';
import { Gate } from './Gate';
import { Help } from './Help';
import { HubView } from './HubView';
import { useFeatures, useHub, usePortfolio, useStore } from './hub';
import { useShortcuts } from './keys';
import { ProjectPanel } from './ProjectPanel';
import { ProjectsView } from './ProjectsView';
import { StateBand } from './StateBand';
import { T3OverviewView } from './T3OverviewView';
import { TaskPanel } from './TaskPanel';
import { TopBar } from './TopBar';
import { WorkView } from './WorkView';
import styles from './App.module.css';

const NO_NEEDS: readonly NeedItem[] = [];

export function App() {
  const auth = useHub((s) => s.auth);
  if (auth !== 'ok') return <Gate expired={auth === 'expired'} />;
  return <Shell />;
}

function Shell() {
  const store = useStore();
  const board = useHub((s) => s.board);
  const choice = useHub((s) => s.choice);
  const offline = useHub((s) => linkOf(s) === 'offline');
  const boardAt = useHub((s) => s.boardAt);
  const route = useRoute();
  const overview = route.view === 't3';
  const onFeatures = route.view === 'features';
  const featureList = useFeatures((s) => s.list);
  const retried = useFeatures((s) => s.retried);
  const featureError = useFeatures((s) => s.error);
  const oldHub = useFeatures((s) => s.oldHub);
  const onProjects = route.view === 'projects';
  const projectOverview = usePortfolio((s) => s.overview);
  const projectError = usePortfolio((s) => s.overviewError);
  const projectsOld = usePortfolio((s) => s.oldHub);
  const [adding, setAdding] = useState(false);
  const [addingProject, setAddingProject] = useState(false);
  const [help, setHelp] = useState(false);

  const lists = useMemo(() => board ? workLists(board) : null, [board]);
  const paused = useMemo(() => board ? pauseView(board, store.actionProject) : null, [board, store, choice]);
  const groups = useMemo(() => featureList ? featureGroups(featureList.features, retried) : null, [featureList, retried]);
  // On Features the sentence speaks in features. Until they are read it waits, unless the hub cannot give them.
  const speaksFeatures = onFeatures && !!board?.projects.length && !oldHub;
  // The home also lists projects and shared renewals that need the owner (FeaturesView), so its sentence counts them too.
  const homeCounts = useMemo(() => homeNeedCounts(projectOverview && !projectError && !projectsOld ? projectOverview : null, choice || null), [projectOverview, projectError, projectsOld, choice]);
  const projectNeeds = speaksFeatures ? homeCounts.projects : 0;
  const renewalNeeds = speaksFeatures ? homeCounts.renewals : 0;
  const featureLine = speaksFeatures && groups ? featureSentence(groups, paused, projectNeeds, renewalNeeds) : null;
  const waitingForFeatures = speaksFeatures && !groups && !featureError;
  // On Projects the sentence speaks in projects, the same way; an old hub or a failed first read falls back to tasks.
  const projectLine = onProjects && !projectsOld && projectOverview ? projectSentence(projectOverview.rows, sharedRenewals(projectOverview).overdue.length) : null;
  const waitingForProjects = onProjects && !projectsOld && !projectOverview && !projectError;
  const sentence = board && lists && !waitingForFeatures && !waitingForProjects ? projectLine ?? featureLine ?? statusSentence(board, lists, paused) : null;
  const needs = lists?.needs.length ?? 0;
  const primaryNeed = lists?.needs.find(hasNeedAction)?.id;
  // On Features the first control under Needs you is the page's one primary action.
  const featurePrimary = speaksFeatures && groups && lists ? firstFeatureNeed(groups, lists.needs) : undefined;
  // The one needs-you number on Features: features that need the owner or are stuck, projects that need the owner, and
  // shared renewals that are overdue.
  const homeNeeds = speaksFeatures && groups ? groups.needs.length + projectNeeds + renewalNeeds : null;
  // Features and Projects title the tab with that same number, once the features and the projects have both answered,
  // so it never flashes a task count first. Work and the rest keep the task count.
  const homeView = onFeatures || onProjects;
  const countsFeatures = homeView && !!board?.projects.length && !oldHub;
  useEffect(() => countsFeatures ? featuresOf(store).retain() : undefined, [store, countsFeatures]);
  const portfolioAnswered = !!projectOverview || !!projectError || projectsOld;
  // A first features read that failed leaves no features number, so the tab keeps the task count the heading shows.
  const titleCount = !countsFeatures ? needs : groups && portfolioAnswered ? groups.needs.length + homeCounts.projects + homeCounts.renewals
    : featureError && !groups ? needs : null;
  const canAdd = !overview && !onProjects && !!board?.projects.length;
  const canAddProject = onProjects && !!board && !projectsOld;

  useEffect(() => { document.title = overview ? 'T3 overview | Yardmaster' : titleCount ? `(${titleCount}) Yardmaster` : 'Yardmaster'; }, [titleCount, overview]);
  useEffect(() => { store.openTask(route.task); }, [store, route.task]);
  const openAdd = () => { if (canAdd && !offline) setAdding(true); };
  useShortcuts({ lists, route, openAdd, openHelp: () => setHelp(true), blocked: overview || adding || addingProject || help });
  const openAddProject = () => { if (canAddProject && !offline) setAddingProject(true); };

  const setView = (view: string) => go({ view: view as View, task: null, entry: null });

  return (
    <>
      <a className="skip" href="#main" onClick={(event) => {
        event.preventDefault();
        document.getElementById('main')?.focus();
      }}>{overview ? 'Skip to overview' : 'Skip to work'}</a>
      <TopBar showWork={!overview} paused={!!paused} onHelp={() => setHelp(true)} />
      {/* A drawing error shows a calm message here instead of a blank page; the top bar stays. Moving to another view
          tries drawing again. */}
      <ErrorBoundary className={styles.page} resetKey={routeHash(route)} onReset={() => { setAdding(false); setAddingProject(false); setHelp(false); }}>
        <div className={styles.page}>
          {!overview && <StateBand paused={paused} plain={onFeatures || onProjects} />}
          <main id="main" className={styles.main} tabIndex={-1} aria-busy={!overview && !board}>
            {route.invalidLink && (
              <Alert tone="warning" title="This link could not be opened" onDismiss={() => go({ view: route.view, task: null, entry: null })}>
                That link address is malformed, so Yardmaster kept you here.{' '}
                <Button size="sm" variant="secondary" onClick={() => go({ view: route.view, task: null, entry: null })}>Clear link</Button>
              </Alert>
            )}
            <div className={styles.summary}>
              <div className={styles.summaryCopy}>
                {overview ? <h1 className={styles.sentence}>T3 overview</h1> : !sentence
                  ? <h1 className={styles.sentence}><span className="sr-only">Loading your work</span><Skeleton lines={1} label="Loading your work" className={styles.sentenceSkeleton} /></h1>
                  : offline
                    ? <><h1 className={styles.sentence}>Not connected to your hub</h1><p className={styles.summaryNote}>Last update at {boardAt ? when(boardAt, Date.now()) : 'an unknown time'}. {sentence}.</p></>
                    : <h1 className={styles.sentence}>{sentence}</h1>}
                {canAdd && !offline && route.view === 'work' && <p className={styles.summaryNote}>Tell a coding agent what to do in your repository.</p>}
                {canAdd && !offline && onFeatures && <p className={styles.summaryNote}>Each feature is something you will be able to do. Its pieces are tasks for a coding agent.</p>}
                {canAddProject && !offline && <p className={styles.summaryNote}>See which project needs you. Yardmaster only reads from your projects and never changes them.</p>}
              </div>
              {canAdd && <Button className={styles.newTask} variant={featurePrimary ? 'secondary' : 'primary'} onClick={openAdd} disabled={offline} aria-haspopup="dialog" aria-keyshortcuts="N">
                <Plus size={18} aria-hidden="true" />New AI task
              </Button>}
              {canAddProject && <Button className={styles.newTask} onClick={openAddProject} disabled={offline} aria-haspopup="dialog">
                <Plus size={18} aria-hidden="true" />Add project
              </Button>}
            </div>
            {!overview && <p className="sr-only" role="status">{projectLine ?? (homeNeeds !== null ? (homeNeeds ? needsParts(groups?.needs.length ?? 0, projectNeeds, renewalNeeds).join(' ').replace(/\.$/, '') : 'Nothing needs you')
              : lists ? (needs ? `${plural(needs, 'task needs', 'tasks need')} you` : 'Nothing needs you') : '')}</p>}
            <Tabs value={route.view} onValueChange={setView} className={styles.tabs}>
              <TabsList aria-label="Sections">
                <TabsTrigger className={styles.sectionTab} value="features">Features</TabsTrigger>
                <TabsTrigger className={styles.sectionTab} value="projects">Projects</TabsTrigger>
                <TabsTrigger className={styles.sectionTab} value="work">Work</TabsTrigger>
                <TabsTrigger className={styles.sectionTab} value="activity">Activity</TabsTrigger>
                <TabsTrigger className={styles.sectionTab} value="hub">Hub</TabsTrigger>
                <TabsTrigger className={styles.sectionTab} value="t3">T3 overview</TabsTrigger>
              </TabsList>
              <TabsContent value="features" className={styles.panel}>{onFeatures && <FeaturesView offline={offline} needs={lists?.needs ?? NO_NEEDS} primaryNeed={featurePrimary} />}</TabsContent>
              <TabsContent value="projects" className={styles.panel}>{onProjects && <ProjectsView offline={offline} onAdd={openAddProject} />}</TabsContent>
              <TabsContent value="work" className={styles.panel}><WorkView lists={lists} paused={paused} primaryNeed={primaryNeed} /></TabsContent>
              <TabsContent value="activity" className={styles.panel}><ActivityView /></TabsContent>
              <TabsContent value="hub" className={styles.panel}><HubView /></TabsContent>
              <TabsContent value="t3" className={styles.panel}>{overview && <T3OverviewView />}</TabsContent>
            </Tabs>
          </main>
        </div>
        <TaskPanel route={route} lists={lists} />
        <FeaturePanel route={route} offline={offline} needs={lists?.needs ?? NO_NEEDS} />
        <ProjectPanel route={route} offline={offline} />
        <AddProject open={addingProject} onOpenChange={setAddingProject} offline={offline} />
        <AddWork open={adding} onOpenChange={setAdding} />
        <Help open={help} onOpenChange={setHelp} />
      </ErrorBoundary>
    </>
  );
}
