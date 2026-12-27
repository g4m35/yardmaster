import type { ReactNode } from 'react';
import { ChevronRight, CreditCard, MonitorSmartphone, Plug } from 'lucide-react';
import { plural, usd } from '@/lib/format';
import { go, type View } from '@/lib/route';
import { useHub } from './hub';
import styles from './SettingsView.module.css';

/** What is set up once and looked at now and then, each with its state in a few words. */
export function SettingsView({ overdue, controls = [] }: { overdue: number; /** On a phone, what the sidebar holds elsewhere. */ controls?: { name: string; control: ReactNode }[] }) {
  const board = useHub((s) => s.board);
  const online = board?.machines.filter((m) => m.online) ?? [];
  const agents = new Set(online.flatMap((m) => m.agents)).size;
  const rows: { view: View; icon: ReactNode; title: string; text: string }[] = [
    { view: 'connections', icon: <Plug size={18} aria-hidden="true" />, title: 'Agents and connections', text: agents ? `${plural(agents, 'coding agent', 'coding agents')} ready` : 'No coding agents ready' },
    { view: 'subscriptions', icon: <CreditCard size={18} aria-hidden="true" />, title: 'Bills and subscriptions', text: overdue ? `${overdue} overdue` : 'What you pay for, and when' },
    { view: 'system', icon: <MonitorSmartphone size={18} aria-hidden="true" />, title: 'Computers, spending and history', text: board ? `${plural(online.length, 'computer', 'computers')} on, ${usd(board.spentToday)}${board.dailyBudget ? ` of $${board.dailyBudget}` : ''} spent today` : '' },
  ];
  return (
    <div className={styles.settings}>
    <ul className={styles.list}>
      {rows.map((row) => (
        <li key={row.view}>
          <button type="button" className={styles.row} onClick={() => go({ view: row.view, task: null, entry: null })}>
            {row.icon}
            <span className={styles.copy}><span className={styles.title}>{row.title}</span><span className={styles.text}>{row.text}</span></span>
            <ChevronRight size={18} aria-hidden="true" className={styles.arrow} />
          </button>
        </li>
      ))}
    </ul>
    {controls.length > 0 && <dl className={styles.controls}>{controls.map((c) => <div key={c.name}><dt>{c.name}</dt><dd>{c.control}</dd></div>)}</dl>}
    </div>
  );
}
