import { useEffect, useState } from 'react';
import { Cpu, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { portfolioOf } from '@/lib/portfolio';
import type { CapacitySnapshot, MachineCapacity } from '../../../src/portfolio-types';
import { useStore } from './hub';
import styles from './CapacityPanel.module.css';

function toneFor(pct: number | null): 'danger' | 'warning' | 'success' | 'neutral' {
  if (pct === null) return 'neutral';
  if (pct >= 95) return 'danger';
  if (pct >= 80) return 'warning';
  return 'success';
}

export function CapacityPanel({ offline }: { offline: boolean }) {
  const store = useStore();
  const [snap, setSnap] = useState<CapacitySnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  const read = async (refresh = false) => {
    if (offline) return;
    setLoading(true);
    try {
      const next = await portfolioOf(store).capacity(refresh);
      if (next && Array.isArray(next.machines)) setSnap(next);
    } catch { /* ignore on older hubs */ }
    finally { setLoading(false); }
  };

  useEffect(() => {
    void read(false);
    const id = setInterval(() => { if (!document.hidden) void read(false); }, 30_000);
    return () => clearInterval(id);
  }, [offline]);

  if (!snap) return null;

  return (
    <section aria-labelledby="cap-h" className={styles.section}>
      <div className={styles.head}>
        <h2 id="cap-h" className={styles.heading}>
          <Cpu size={17} aria-hidden="true" />
          Machine load (pauses new work at 95%)
        </h2>
        <Button size="sm" variant="ghost" loading={loading} disabled={offline || loading} onClick={() => { void read(true); }}>
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </Button>
      </div>
      <div className={styles.grid}>
        {snap.machines.map((m) => <MachineCard key={m.id} m={m} />)}
      </div>
    </section>
  );
}

function MachineCard({ m }: { m: MachineCapacity }) {
  return (
    <div className={styles.card}>
      <div className={styles.cardHead}>
        <strong className={styles.cardName}>{m.name}</strong>
        <Badge size="sm" dot tone={!m.online ? 'neutral' : m.atLimit ? 'danger' : 'success'}>
          {!m.online ? 'Offline' : m.atLimit ? 'At 95% limit' : 'Ready'}
        </Badge>
      </div>
      {m.online && (
        <div className={styles.metrics}>
          <Badge size="sm" tone={toneFor(m.cpuPct)}>CPU {m.cpuPct ?? '—'}%</Badge>
          <Badge size="sm" tone={toneFor(m.memPct)}>RAM {m.memPct ?? '—'}%</Badge>
          {m.activeJobs !== null && <Badge size="sm" tone={m.activeJobs > 0 ? 'info' : 'neutral'}>{m.activeJobs} CI jobs</Badge>}
        </div>
      )}
      <span className={styles.meta}>
        {m.online
          ? `${m.cores ?? '?'} cores · load ${m.load1 ?? '—'}${m.note ? ` · ${m.note}` : ''}`
          : m.note || 'Unreachable'}
      </span>
    </div>
  );
}

/** Compact live pill for the sidebar footer: shows local CPU/RAM at a glance. */
export function SidebarCapacityPill({ offline, onClick }: { offline: boolean; onClick: () => void }) {
  const store = useStore();
  const [local, setLocal] = useState<MachineCapacity | null>(null);
  useEffect(() => {
    if (offline) return;
    let alive = true;
    const load = () => {
      portfolioOf(store).capacity(false).then((s) => {
        if (alive) setLocal(s?.machines?.find((m) => m.id === 'local') ?? null);
      }).catch(() => { /* ignore */ });
    };
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, [store, offline]);

  if (!local || !local.online || local.cpuPct === null || local.memPct === null) return null;
  const worst = Math.max(local.cpuPct, local.memPct);
  const tone = worst >= 95 ? 'danger' : worst >= 80 ? 'warning' : undefined;
  return (
    <button type="button" onClick={onClick} title="View machine capacity" className={styles.pill} data-tone={tone}>
      CPU {local.cpuPct}% · RAM {local.memPct}%
    </button>
  );
}
