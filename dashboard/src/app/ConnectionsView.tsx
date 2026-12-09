import { useEffect } from 'react';
import { Badge } from '@/components/arc/badge/badge';
import { CodeBlock } from '@/components/arc/code-block/code-block';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { portfolioOf } from '@/lib/portfolio';
import type { Connections } from '../../../src/portfolio-types';
import { Details } from './Details';
import { usePortfolio, useStore } from './hub';
import styles from './ProjectsView.module.css';

const ITEMS: { key: keyof Pick<Connections, 'github' | 'vercel' | 'chats' | 'unmatchedChats'>; name: string; on: string; off: string }[] = [
  { key: 'github', name: 'GitHub', on: 'Connected', off: 'Not connected' },
  { key: 'vercel', name: 'Vercel', on: 'Connected', off: 'Optional' },
  { key: 'chats', name: 'T3 Code & Codex chats', on: 'On', off: 'Off' },
  { key: 'unmatchedChats', name: 'Unmatched chats', on: 'Shown', off: 'Hidden' },
];

export function ConnectionsView({ offline }: { offline: boolean }) {
  const store = useStore();
  const portfolio = portfolioOf(store);
  useEffect(() => portfolio.retain('page'), [portfolio]);
  const connections = usePortfolio((s) => s.connections);
  const error = usePortfolio((s) => s.connectionsError);

  if (!connections) {
    if (offline && error) return <p className={styles.note}>Connections show once Yardmaster answers again.</p>;
    return error
      ? <p className={styles.note}>Connections could not be read. {error}</p>
      : <Skeleton lines={4} label="Loading connections" />;
  }

  return (
    <ul className={styles.connections}>
      {ITEMS.map((item) => {
        const c = connections[item.key];
        return (
          <li key={item.key} className={styles.connection}>
            <span className={styles.connectionHead}>
              <span className={styles.name}>{item.name}</span>
              <Badge size="sm" tone={c.connected ? 'success' : 'neutral'}>{c.connected ? item.on : item.off}</Badge>
            </span>
            <span className={styles.note}>{c.detail}</span>
            {c.command && <CodeBlock code={c.command} filename="Run in Terminal" language="bash" />}
            {c.setting && <Details><CodeBlock code={c.setting} filename="Setting" language="text" /></Details>}
          </li>
        );
      })}
    </ul>
  );
}
