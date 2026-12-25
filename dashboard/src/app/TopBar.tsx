import { useEffect, useState } from 'react';
import { Keyboard, RefreshCw, Smartphone } from 'lucide-react';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@/components/arc/popover/popover';
import { Select } from '@/components/arc/select/select';
import { ThemeSwitch } from '@/components/arc/theme-switch/theme-switch';
import { roughAgo, when } from '@/lib/format';
import { portfolioOf } from '@/lib/portfolio';
import { linkOf, POLL_MS, type Link } from '@/lib/store';
import { applyTheme, chooseTheme, followSystem, type Theme } from '@/lib/theme';
import { useAction } from './action';
import { useHub, useNow, usePortfolio, useStore, useTapSize } from './hub';
import styles from './TopBar.module.css';

const ALL = 'all';

export function TopBar({
  showProjectFilter,
  showRefresh,
  paused,
  onHelp,
}: {
  showProjectFilter: boolean;
  showRefresh: boolean;
  paused: boolean;
  onHelp: () => void;
}) {
  const store = useStore();
  const board = useHub((s) => s.board);
  const choice = useHub((s) => s.choice);
  const offline = useHub((s) => linkOf(s) === 'offline');
  const pending = usePortfolio((s) => s.pending);
  const projects = board?.projects ?? [];
  const project = store.actionProject;
  const name = projects.find((p) => p.id === project)?.name;

  return (
    <header className={styles.bar}>
      <div className={styles.inner}>
        <div className={styles.identity}>
          <span className={styles.brand}>Yardmaster</span>
          {showProjectFilter && (projects.length > 1
            ? <div className={styles.projectField}><Select className={styles.project} label="Project" value={choice || ALL} onValueChange={(v) => store.setProject(v === ALL ? '' : v)}
                options={[{ value: ALL, label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]} /></div>
            : name ? <span className={styles.projectName} title={name}>{name}</span> : null)}
          <LiveStatus />
        </div>
        <div className={styles.tools}>
          {showRefresh && !offline && (
            <Button
              size="sm"
              variant="ghost"
              aria-label="Refresh status"
              loading={pending}
              disabled={pending}
              onClick={() => { void portfolioOf(store).readAll(true); }}
            >
              <RefreshCw size={15} aria-hidden="true" />
              Refresh
            </Button>
          )}
          {showProjectFilter && board && board.projects.length > 0 && !paused && (
            <PauseControl name={project ? name ?? 'this project' : 'every project'} projectId={project} />
          )}
          <ThemeControl />
          <DeviceControl />
          <Button variant="ghost" size="sm" className={styles.help} aria-label="Keyboard shortcuts" onClick={onHelp}>
            <Keyboard size={16} strokeWidth={1.75} aria-hidden="true" />
          </Button>
        </div>
      </div>
    </header>
  );
}

const LINK_TEXT: Record<Link, string> = { connecting: 'Connecting', live: 'Live', stale: `Checking every ${POLL_MS / 1000} seconds`, offline: 'Offline' };

function DeviceControl() {
  const store = useStore();
  const device = useHub((s) => s.device);
  const [state, run] = useAction();
  if (!device) return null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost" aria-label="Paired device"><Smartphone size={16} aria-hidden="true" /></Button>
      </PopoverTrigger>
      <PopoverContent className={styles.pause} align="end" aria-label="Paired device">
        <p className={styles.pauseTitle}>{device.label}</p>
        <p className={styles.pauseText}>Signing out forgets this device. You need a code to pair it again.</p>
        {state.status === 'error' && <p role="alert" className={styles.pauseError}>{state.error}</p>}
        <Button size="sm" loading={state.status === 'pending'} onClick={() => void run(() => store.signOutDevice())}>Sign out</Button>
      </PopoverContent>
    </Popover>
  );
}

function LiveStatus() {
  const remote = useStore().mode === 'device';
  const link = useHub(linkOf);
  const boardAt = useHub((s) => s.boardAt);
  const now = useNow(1000);
  const detail = link === 'stale' && boardAt !== null ? `Updated ${roughAgo(boardAt, Math.max(now, boardAt))}` : link === 'offline' && boardAt ? `Last updated ${when(boardAt, now)}` : '';
  return (
    <span className={styles.live} role="status" aria-live="polite">
      <Badge size="sm" dot tone={link === 'live' ? 'success' : link === 'stale' ? 'warning' : link === 'offline' ? 'danger' : 'neutral'}>{link === 'stale' && remote ? 'Reconnecting' : LINK_TEXT[link]}</Badge>
      {detail && <span className={styles.age}>{detail}</span>}
    </span>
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
      <PopoverContent className={styles.pause} align="end" aria-label={`Pause ${name}`}>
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
  return <span className={styles.theme}><ThemeSwitch theme={theme} iconOnly onThemeChange={(next) => { chooseTheme(next); setTheme(next); }} /></span>;
}
