import { useEffect, useMemo, useState } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/arc/tabs/tabs';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { pauseView, statusSentence, workLists } from '@/lib/derive';
import { plural, when } from '@/lib/format';
import { go, useRoute, type View } from '@/lib/route';
import { restoreUnsentNotes, retireNotes, useUnsentNotes } from '@/lib/notes';
import { linkOf } from '@/lib/store';
import { ActivityView } from './ActivityView';
import { AddWork } from './AddWork';
import { Gate } from './Gate';
import { Help } from './Help';
import { HubView } from './HubView';
import { useHub, useStore } from './hub';
import { useShortcuts } from './keys';
import { StateBand } from './StateBand';
import { TaskPanel } from './TaskPanel';
import { TopBar } from './TopBar';
import { WorkView } from './WorkView';
import styles from './App.module.css';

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
  const notes = useUnsentNotes();
  const route = useRoute();
  const [adding, setAdding] = useState(false);
  const [help, setHelp] = useState(false);

  const lists = useMemo(() => board ? workLists(board) : null, [board]);
  const paused = useMemo(() => board ? pauseView(board, store.actionProject) : null, [board, store, choice]);
  const sentence = board && lists ? statusSentence(board, lists, paused) : null;
  const needs = lists?.needs.length ?? 0;

  useEffect(() => { document.title = needs ? `(${needs}) Yardmaster` : 'Yardmaster'; }, [needs]);
  useEffect(() => { store.openTask(route.task); }, [store, route.task]);
  // Notes that missed their task come back after a reload, and leave once the board shows they can no longer apply.
  useEffect(() => { restoreUnsentNotes(); }, []);
  useEffect(() => { if (board && boardAt) retireNotes(choice, board, boardAt); }, [board, boardAt, choice, notes]);
  useShortcuts({ lists, route, openAdd: () => setAdding(true), openHelp: () => setHelp(true), blocked: adding || help });

  const setView = (view: string) => go({ view: view as View, task: null, entry: null });

  return (
    <>
      <a className="skip" href="#main">Skip to work</a>
      <TopBar primaryAdd={!needs} paused={!!paused} onAdd={() => setAdding(true)} onHelp={() => setHelp(true)} />
      <div className={styles.page}>
        <StateBand paused={paused} />
        <main id="main" className={styles.main} tabIndex={-1} aria-busy={!board}>
          {!sentence
            ? <h1 className={styles.sentence}><span className="sr-only">Loading your work</span><Skeleton lines={1} label="Loading your work" className={styles.sentenceSkeleton} /></h1>
            : offline
              ? <><h1 className={styles.sentence}>Not connected to your hub</h1><p className={styles.lastKnown}>Last update at {boardAt ? when(boardAt, Date.now()) : 'an unknown time'}: {sentence}.</p></>
              : <h1 className={styles.sentence}>{sentence}</h1>}
          <p className="sr-only" role="status">{lists ? (needs ? `${plural(needs, 'task needs', 'tasks need')} you` : 'Nothing needs you') : ''}</p>
          <Tabs value={route.view} onValueChange={setView} className={styles.tabs}>
            <TabsList aria-label="Sections">
              <TabsTrigger value="work">Work</TabsTrigger>
              <TabsTrigger value="activity">Activity</TabsTrigger>
              <TabsTrigger value="hub">Hub</TabsTrigger>
            </TabsList>
            <TabsContent value="work" className={styles.panel}><WorkView lists={lists} paused={paused} /></TabsContent>
            <TabsContent value="activity" className={styles.panel}><ActivityView /></TabsContent>
            <TabsContent value="hub" className={styles.panel}><HubView /></TabsContent>
          </Tabs>
        </main>
      </div>
      <TaskPanel route={route} lists={lists} />
      <AddWork open={adding} onOpenChange={setAdding} />
      <Help open={help} onOpenChange={setHelp} />
    </>
  );
}
