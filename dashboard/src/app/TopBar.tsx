import { useEffect, useState } from 'react';
import { Keyboard, Plus } from 'lucide-react';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@/components/arc/popover/popover';
import { Select } from '@/components/arc/select/select';
import { ThemeSwitch } from '@/components/arc/theme-switch/theme-switch';
import { ago, usd, when } from '@/lib/format';
import { linkOf, type Link } from '@/lib/store';
import { applyTheme, chooseTheme, followSystem, type Theme } from '@/lib/theme';
import { useAction } from './action';
import { useHub, useNow, useStore } from './hub';
import styles from './TopBar.module.css';

const ALL = 'all';

export function TopBar({ primaryAdd, paused, onAdd, onHelp }: { primaryAdd: boolean; paused: boolean; onAdd: () => void; onHelp: () => void }) {
  const store = useStore();
  const board = useHub((s) => s.board);
  const choice = useHub((s) => s.choice);
  const projects = board?.projects ?? [];
  const project = store.actionProject;
  const name = projects.find((p) => p.id === project)?.name;

  return (
    <header className={styles.bar}>
      <div className={styles.inner}>
        <div className={styles.identity}>
          <span className={styles.brand}>Yardmaster</span>
          {projects.length > 1
            ? <Select className={styles.project} label="Project" value={choice || ALL} onValueChange={(v) => store.setProject(v === ALL ? '' : v)}
                options={[{ value: ALL, label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]} />
            : name ? <span className={styles.projectName} title={name}>{name}</span> : null}
          <LiveStatus />
        </div>
        <div className={styles.tools}>
          {board && <Spend spent={board.spentToday} budget={board.dailyBudget} />}
          {board && board.projects.length > 0 && !paused && <PauseControl name={project ? name ?? 'this project' : 'every project'} projectId={project} />}
          <ThemeControl />
          <Button variant="ghost" size="sm" className={styles.help} aria-label="Keyboard shortcuts" onClick={onHelp}><Keyboard size={16} strokeWidth={1.75} aria-hidden="true" /></Button>
          <Button variant={primaryAdd ? 'primary' : 'secondary'} onClick={onAdd} aria-keyshortcuts="N"><Plus size={16} strokeWidth={1.75} aria-hidden="true" />Add work</Button>
        </div>
      </div>
    </header>
  );
}

const LINK_TEXT: Record<Link, string> = { connecting: 'Connecting', live: 'Live', stale: 'Not live', offline: 'Offline' };

/** Live only while bytes arrive. Otherwise the age of what is shown, counting up. */
function LiveStatus() {
  const link = useHub(linkOf);
  const boardAt = useHub((s) => s.boardAt);
  const now = useNow(1000);
  const detail = link === 'stale' && boardAt ? `updated ${ago(boardAt, now)}` : link === 'offline' && boardAt ? `since ${when(boardAt, now)}` : '';
  return (
    <span className={styles.live} role="status" aria-live="polite">
      <Badge size="sm" dot tone={link === 'live' ? 'success' : link === 'stale' ? 'warning' : link === 'offline' ? 'danger' : 'neutral'}>{LINK_TEXT[link]}</Badge>
      <span className={styles.age} aria-hidden={!detail}>{detail}</span>
    </span>
  );
}

function Spend({ spent, budget }: { spent: number; budget: number | null }) {
  const over = budget ? spent >= budget : false;
  return (
    <span className={styles.spend} data-over={over || undefined}>
      <span className={styles.spendValue}>{usd(spent)}</span>{budget ? <span className={styles.spendOf}> of ${budget} today</span> : <span className={styles.spendOf}> today</span>}
    </span>
  );
}

/** The confirmation opens beside the button that asked for it. */
function PauseControl({ name, projectId }: { name: string; projectId: string | null }) {
  const store = useStore();
  const offline = useHub((s) => linkOf(s) === 'offline');
  const [open, setOpen] = useState(false);
  const [state, run] = useAction();
  const pause = (stopRunning: boolean) => run(async () => {
    await store.act('fleet.pause', { projectId, stopRunning, by: 'dashboard' });
    setOpen(false);
  });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><Button variant="secondary" disabled={offline}>Pause</Button></PopoverTrigger>
      <PopoverContent className={styles.pause} align="end" aria-label={`Pause ${name}`}>
        <p className={styles.pauseTitle}>Pause new work on {name}?</p>
        <p className={styles.pauseText}>Nothing new starts until you resume. Coding agents can finish what they are doing, or stop now and keep their work for later.</p>
        {state.status === 'error' && <p className={styles.pauseError} role="alert">{state.error}</p>}
        <div className={styles.pauseActions}>
          <Button size="sm" loading={state.status === 'pending'} onClick={() => pause(false)}>Pause, let them finish</Button>
          <Button size="sm" variant="secondary" onClick={() => pause(true)}>Pause and stop coding</Button>
          <PopoverClose asChild><Button size="sm" variant="ghost">Keep going</Button></PopoverClose>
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
