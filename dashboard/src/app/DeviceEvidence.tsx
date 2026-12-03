import { Badge, type BadgeTone } from '@/components/arc/badge/badge';
import type { TaskDetail } from '@/lib/types';
import styles from './TaskDetail.module.css';

const WORD: Record<string, string> = { passed: 'passed', failed: 'failed', unknown: 'unknown', 'not-run': 'not run', untested: 'untested' };
const TONE: Record<string, BadgeTone> = { passed: 'success', failed: 'danger' };

/** Three separate answers. A simulator pass is never shown as a physical-device pass. */
export function DeviceEvidenceView({ items }: { items: TaskDetail['devices'] }) {
  if (!items?.length) return null;
  return (
    <section className={styles.block} aria-labelledby="devices-h" id="d-devices">
      <h3 id="devices-h" className={styles.blockTitle}>Device evidence</h3>
      {items.map(({ evidence: e, receiptPath }, i) => {
        const levels: [string, string][] = [['Code', e.status.code === 'passed' ? 'passed' : 'not-run'], ['Simulator', e.status.simulator], ['Physical device', e.status.physical]];
        const facts = ([
          e.device ? ['Device', `${e.device.model} · ${e.device.runtime} · ${e.device.kind}${!e.device.createdByYardmaster ? '' : e.lease?.cleanup === 'released' ? ' (created and removed by Yardmaster)' : ' (created by Yardmaster; removal not confirmed)'}`] : null,
          ['Requirement', e.requirement === 'physical' ? 'Physical device' : 'Simulator'],
          ['Commit', e.commit ? e.commit.slice(0, 12) : 'uncommitted'],
          e.artifact ? ['Artifact', `${e.artifact.path.split('/').pop()} · sha256 ${e.artifact.sha256.slice(0, 12)}` + (e.artifact.source === 'reused' ? ` · reused from ${(e.artifact.builtFromCommit || '').slice(0, 12) || 'an earlier build'}` : '')] : null,
          e.deviceApp ? ['App on device', `${e.deviceApp.name || e.deviceApp.bundleId} ${e.deviceApp.version || '?'} (${e.deviceApp.build || '?'})` + (e.deviceApp.installedByRun ? ' · installed by this run' : e.artifact ? ' · replaced by this run' : ' · already installed, not built from this commit')] : null,
          e.checks.length ? ['Checks', e.checks.map((c) => `${c.name} ${WORD[c.status] || c.status}`).join(' · ')] : null,
          e.omitted?.length ? ['Omitted', e.omitted.map((o) => `${o.path.split('/').pop()} (${o.reason})`).join(' · ')] : null,
          receiptPath ? ['Receipt', receiptPath] : null,
        ] as ([string, string] | null)[]).filter((f): f is [string, string] => !!f);
        return (
          <div key={i} className={styles.device}>
            <ul className={styles.levels} aria-label="Verification levels">
              {levels.map(([k, v]) => <li key={k} data-s={v}><Badge size="sm" tone={TONE[v] ?? 'neutral'}>{`${k} ${WORD[v] || v}`}</Badge></li>)}
            </ul>
            <dl className={styles.facts}>{facts.map(([k, v]) => <div key={k} className={styles.fact}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
            <p className={styles.note}>{e.summary}</p>
          </div>
        );
      })}
    </section>
  );
}
