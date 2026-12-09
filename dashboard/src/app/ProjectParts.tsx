import type { ReactNode } from 'react';
import { Badge } from '@/components/arc/badge/badge';
import { CodeBlock } from '@/components/arc/code-block/code-block';
import { HEALTH, safeLink, splitSetting } from '@/lib/portfolio';
import { go } from '@/lib/route';
import type { ProjectHealth, SectionError, SectionOff } from '../../../src/portfolio-types';
import { Details } from './Details';
import styles from './ProjectParts.module.css';

export const openProject = (id: string, _view: 'overview' | 'projects' = 'projects') => go({ view: 'projects', project: id, task: null, entry: null, feature: null });

export function HealthBadge({ health }: { health: ProjectHealth }) {
  const h = HEALTH[health];
  return <Badge size="sm" tone={h.tone} dot={health !== 'unknown'}>{h.label}</Badge>;
}

/**
 * A link to GitHub, Vercel or a chat app, opened in a new tab. An address the page does not expect is shown as plain
 * text, never as a link.
 */
export function ExternalLink({ url, children, schemes }: { url: string | null | undefined; children: ReactNode; schemes?: readonly string[] }) {
  const href = safeLink(url, schemes);
  if (!href) return <span className={styles.plain}>{children}</span>;
  return <a className={styles.link} href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
}

/** A provider section that is turned off says how to turn it on; one that failed says why, in the hub's words. */
export function NotReady({ section, what }: { section: SectionOff | SectionError; what: string }) {
  if (section.state === 'off') return <OffReason text={section.reason} />;
  return <p className={styles.problem}>{`Could not read ${what}. ${section.message}`}</p>;
}

/** How to turn something on, in plain words; the setting's name the hub adds is kept behind Details, as Connections does. */
export function OffReason({ text }: { text: string }) {
  const { text: sentence, setting } = splitSetting(text);
  return (
    <>
      <p className={styles.note}>{sentence}</p>
      {setting && <Details><CodeBlock code={setting} filename="Setting" language="text" /></Details>}
    </>
  );
}
