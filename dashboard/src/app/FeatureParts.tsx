import { useEffect, useRef, useState } from 'react';
import { Badge, type BadgeTone } from '@/components/arc/badge/badge';
import { cachedScreenshot, loadScreenshot } from '@/lib/features';
import { plural } from '@/lib/format';
import { FLAG_LABEL, STAGE_LABEL, type FeatureFlag, type FeatureRow, type FeatureScreenshot, type FeatureStage } from '../../../src/features-types';
import { useStore } from './hub';
import styles from './FeatureParts.module.css';

export const STAGE_TONE: Record<FeatureStage, BadgeTone> = { planned: 'neutral', building: 'info', checking: 'info', ready: 'info', finished: 'success' };
export const FLAG_TONE: Record<FeatureFlag, BadgeTone> = { needs_you: 'warning', stuck: 'danger', slow: 'warning', paused: 'neutral' };

/** The stage, then each flag on top of it, so a stage name never hides that something is wrong. */
export function StageBadges({ stage, flags }: { stage: FeatureStage | 'dropped'; flags: readonly FeatureFlag[] }) {
  return (
    <span className={styles.badges}>
      <Badge size="sm" tone={stage === 'dropped' ? 'neutral' : STAGE_TONE[stage]}>{stage === 'dropped' ? 'Dropped' : STAGE_LABEL[stage]}</Badge>
      {flags.map((flag) => <Badge key={flag} size="sm" tone={FLAG_TONE[flag]}>{FLAG_LABEL[flag]}</Badge>)}
    </span>
  );
}

export function piecesText(f: Pick<FeatureRow, 'piecesDone' | 'piecesTotal'>): string {
  if (!f.piecesTotal) return 'No pieces left';
  return `${f.piecesDone} of ${plural(f.piecesTotal, 'piece', 'pieces')} done`;
}

/** Above this many pieces the dots stop helping and only the words show. */
export const PIP_CAP = 12;

/** One dot per piece, filled when that piece is finished. The words beside it say the same for screen readers. */
export function Pips({ done, total }: { done: number; total: number }) {
  if (!total || total > PIP_CAP) return null;
  return (
    <span className={styles.pips} aria-hidden="true" data-testid="pips">
      {Array.from({ length: total }, (_, i) => <span key={i} className={styles.pip} data-done={i < done || undefined} />)}
    </span>
  );
}

type Shown = FeatureScreenshot | null | 'waiting';
const showable = (shot: Shown): shot is Extract<FeatureScreenshot, { state: 'ready' }> =>
  shot !== null && shot !== 'waiting' && shot.state === 'ready' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(shot.dataUri);

/**
 * A feature's screenshot, read only once its place is on screen. Rows far down a long list never ask for theirs.
 * Without IntersectionObserver (an old browser, a test page) it reads at once. Unavailable shows nothing.
 */
export function Screenshot({ taskId, large = false, alt = '' }: { taskId: string; large?: boolean; alt?: string }) {
  const store = useStore();
  const place = useRef<HTMLSpanElement>(null);
  const [shot, setShot] = useState<Shown>(() => cachedScreenshot(taskId) ?? 'waiting');
  useEffect(() => {
    if (shot !== 'waiting') return;
    const node = place.current;
    let alive = true;
    const load = () => { void loadScreenshot(store, taskId).then((next) => { if (alive) setShot(next); }); };
    if (large || !node || typeof IntersectionObserver === 'undefined') { load(); return () => { alive = false; }; }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      observer.disconnect();
      load();
    }, { rootMargin: '200px' });
    observer.observe(node);
    return () => { alive = false; observer.disconnect(); };
  }, [store, taskId, shot, large]);
  if (shot !== 'waiting' && !showable(shot)) return null;
  return (
    <span ref={place} className={large ? styles.shotLarge : styles.thumb} data-state={shot === 'waiting' ? 'loading' : 'ready'}>
      {showable(shot) && <img className={styles.image} src={shot.dataUri} alt={alt} loading="lazy" decoding="async" />}
    </span>
  );
}
