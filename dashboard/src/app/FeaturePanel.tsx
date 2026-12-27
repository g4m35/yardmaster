import { useEffect, useState, type FormEvent } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { BottomSheet } from '@/components/arc/bottom-sheet/bottom-sheet';
import { Button } from '@/components/arc/button/button';
import { Drawer, DrawerContent, useDrawerItem } from '@/components/arc/drawer/drawer';
import { Input } from '@/components/arc/input/input';
import { Select } from '@/components/arc/select/select';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { Stepper } from '@/components/arc/stepper/stepper';
import { Textarea } from '@/components/arc/textarea/textarea';
import { featureNeeds, hasNeedAction, type NeedItem } from '@/lib/derive';
import { featureOfTask, featuresOf } from '@/lib/features';
import { plural, usd } from '@/lib/format';
import { go, type Route } from '@/lib/route';
import { FEATURE_NAME_MAX, FEATURE_OUTCOME_MAX, FEATURE_STAGES, STAGE_LABEL, type FeatureList, type FeaturePiece, type FeatureRow } from '../../../src/features-types';
import { useAction } from './action';
import { Pips, piecesText, Screenshot, StageBadges } from './FeatureParts';
import { openFeature, openPiece, takeNameOnOpen } from './FeaturesView';
import { mainRegion, useReturnFocus } from './focus';
import { PHONE, useFeatures, useMedia, useStore, useTapSize } from './hub';
import { NeedRow } from './NeedRow';
import { Term } from './Term';
import styles from './FeaturePanel.module.css';

/** A confirmation that outlives the panel's content when a save moves the owner to another feature. */
let carried: { id: string; text: string } | null = null;
const takeCarried = (id: string) => { const text = carried?.id === id ? carried.text : null; if (text) carried = null; return text; };

/**
 * One feature beside the page on wide screens and as a sheet on phones, like a task. Closing it puts focus back on the
 * row of the feature it shows. Pieces that wait on the owner show their controls at the top, the same rows as Needs
 * you; every piece opens the task panel.
 */
export function FeaturePanel({ route, offline, needs }: { route: Route; offline: boolean; needs: readonly NeedItem[] }) {
  const phone = useMedia(PHONE);
  const list = useFeatures((s) => s.list);
  const oldHub = useFeatures((s) => s.oldHub);
  const error = useFeatures((s) => s.error);
  const open = route.view === 'overview' && !!route.feature;
  // Opened from a link, nothing else on the page reads the features.
  const features = featuresOf(useStore());
  useEffect(() => (open ? features.retain() : undefined), [open, features]);
  const shown = useDrawerItem(open ? route.feature : null);
  const feature = shown ? list?.features.find((f) => f.id === shown) ?? null : null;
  const close = () => go({ view: 'overview', task: null, entry: null, feature: null });
  const row = () => shown ? document.querySelector<HTMLElement>(`[data-feature="${CSS.escape(shown)}"]`) : null;
  // J and K change the feature shown while the panel stays open, so the shown feature's row wins over the opener.
  useReturnFocus(open, () => row() ?? mainRegion(), row);

  const body = !shown ? <Skeleton lines={4} />
    : feature && list ? <FeatureDetail key={shown} feature={feature} list={list} offline={offline} needs={needs} />
      : oldHub ? <Alert tone="info" title="Update Yardmaster on the hub to see features">This hub does not group work into features yet.</Alert>
        : list || error ? <p className={styles.note}>This feature is not in the list any more. Finished features leave the list after {list?.finishedDays ?? 'a few'} days.</p>
          : <Skeleton lines={6} label="Loading the feature" />;
  const title = feature?.name ?? 'Feature';

  if (phone) {
    return (
      <BottomSheet open={open} onOpenChange={(next) => { if (!next) close(); }} title={title} detents={[0.94]} closeLabel="Close feature" className={styles.sheet}>
        <div className={styles.body}>{body}</div>
      </BottomSheet>
    );
  }
  return (
    <Drawer open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <DrawerContent title={title} side="right" className={styles.drawer} aria-describedby={undefined}>
        <div className={styles.body}>{body}</div>
      </DrawerContent>
    </Drawer>
  );
}

function FeatureDetail({ feature: f, list, offline, needs }: { feature: FeatureRow; list: FeatureList; offline: boolean; needs: readonly NeedItem[] }) {
  const counted = f.pieces.filter((p) => p.stage !== 'dropped');
  const waiting = featureNeeds(f, needs);
  const lead = waiting.find(hasNeedAction)?.id;
  const shots = new Set(f.pieces.filter((p) => p.hasScreenshot).map((p) => p.taskId));
  /** The feature the last piece moved to, while its confirmation shows. */
  const [moved, setMoved] = useState<string | null>(null);
  // The move form starts fresh whenever the pieces or the places they can go change, so no choice points at a piece
  // or a feature that left the list.
  const moveKey = [...counted.map((p) => p.taskId), '|', ...list.features.filter((o) => o.projectId === f.projectId && o.named).map((o) => o.id)].join(' ');
  const at = FEATURE_STAGES.indexOf(f.stage);
  const current = f.stage === 'finished' ? FEATURE_STAGES.length : at;
  const stuck = f.flags.includes('stuck');
  const steps = FEATURE_STAGES.map((stage, i) => ({ id: stage, label: STAGE_LABEL[stage], ...(stuck && i === current ? { error: f.why ?? 'Stuck' } : {}) }));
  return (
    <div className={styles.detail}>
      <div className={styles.status}>
        <StageBadges stage={f.stage} flags={f.flags} />
        <span className={styles.pieces}><Pips done={f.piecesDone} total={f.piecesTotal} /><span>{piecesText(f)}</span></span>
        {f.cost > 0 && <span className={styles.num}>{usd(f.cost)}</span>}
      </div>
      {f.flags.length > 0 && f.why && !stuck && <p className={styles.why}>{f.why}</p>}
      {waiting.length > 0 && (
        <section className={styles.block} aria-labelledby="f-needs-h">
          <h3 id="f-needs-h" className={styles.blockTitle}>Needs you</h3>
          <ul className={styles.needs}>
            {waiting.map((item) => <NeedRow key={item.id} item={item} primary={item.id === lead} disabled={offline} plain screenshot={shots.has(item.id)} />)}
          </ul>
        </section>
      )}
      {offline && <p className={styles.note}>Reconnect to the hub to rename this feature or move its pieces.</p>}
      {/* Only the latest confirmation shows: a move clears the one beside Rename, and a rename clears the move's. */}
      {f.named ? <Rename feature={f} offline={offline} moved={moved !== null} onSaved={() => setMoved(null)} /> : <NameIt feature={f} list={list} offline={offline} />}
      {f.screenshotTaskId && <Screenshot key={f.screenshotTaskId} taskId={f.screenshotTaskId} large alt={`Screenshot of ${f.name}`} />}
      <section className={styles.block} aria-labelledby="f-stages-h">
        <h3 id="f-stages-h" className={styles.blockTitle}>Stages</h3>
        <Stepper orientation="vertical" steps={steps} current={current} label="Stages" completeLabel="Finished" />
        <p className={styles.note}>
          Being checked: Yardmaster runs your project&apos;s <Term word="checks">checks</Term> and a <Term word="review">review</Term>.
          Ready for your OK: the work waits for you before it is <Term word="merge">merged</Term> into your project.
        </p>
      </section>
      <section className={styles.block} aria-labelledby="f-pieces-h">
        <h3 id="f-pieces-h" className={styles.blockTitle}>Pieces <span className={styles.count}>{f.piecesTotal}</span></h3>
        <ul className={styles.pieceList}>{f.pieces.map((p) => <PieceItem key={p.taskId} piece={p} />)}</ul>
        {f.piecesOmitted ? <p className={styles.note}>And {plural(f.piecesOmitted, 'earlier finished piece', 'earlier finished pieces')}.</p> : null}
      </section>
      {counted.length > 0 && <MovePiece key={moveKey} feature={f} list={list} offline={offline} moved={moved} onMoved={setMoved} />}
    </div>
  );
}

/** A stopped piece says what happened, not only that it stopped; its own reason follows in the hub's words. */
const WAIT_LABEL: Record<NonNullable<FeaturePiece['wait']>, { label: string; tone: 'warning' | 'danger' }> = {
  approval: { label: 'Needs your OK', tone: 'warning' },
  question: { label: 'Has a question', tone: 'warning' },
  scope: { label: 'Needs you', tone: 'warning' },
  place: { label: 'Asks where to run', tone: 'warning' },
  other: { label: 'Stopped and needs a look', tone: 'danger' },
  stuck: { label: 'Stopped making progress', tone: 'danger' },
  failure: { label: 'Stopped after a problem', tone: 'danger' },
};
const STOPPED = new Set<FeaturePiece['wait']>(['failure', 'stuck', 'other']);

function PieceItem({ piece: p }: { piece: FeaturePiece }) {
  const wait = p.wait ? WAIT_LABEL[p.wait] : null;
  const reason = STOPPED.has(p.wait) && p.why ? p.why : null;
  return (
    <li>
      <button type="button" className={styles.piece} data-piece={p.taskId} onClick={() => openPiece(p.taskId)}>
        <span className={styles.pieceMain}>
          <span className={styles.pieceTitle}>{p.title}</span>
          <span className={styles.pieceFacts}>
            <StageBadges stage={p.stage} flags={[]} />
            {wait && <Badge size="sm" tone={wait.tone}>{wait.label}</Badge>}
            {p.step && <span>{p.step}</span>}
          </span>
          {reason && <span className={styles.pieceWhy}>{reason}</span>}
        </span>
        {p.cost > 0 && <span className={styles.num}>{usd(p.cost)}</span>}
      </button>
    </li>
  );
}

const trimmed = (s: string) => s.replace(/\s+/g, ' ').trim();
/** The hub keeps names of at least three characters; say so before the round trip. */
export function nameProblem(raw: string): string | null {
  const name = trimmed(raw);
  return !name ? 'Give the feature a name.' : name.length < 3 ? 'A feature name needs at least 3 characters.' : null;
}

/** The name and the outcome, edited together and saved in place. */
function Rename({ feature: f, offline, moved, onSaved }: { feature: FeatureRow; offline: boolean; moved: boolean; onSaved: () => void }) {
  const store = useStore();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(f.name);
  const [outcome, setOutcome] = useState(f.outcome ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const [save, run, reset] = useAction();
  const [saved, setSaved] = useState(() => takeCarried(f.id));
  const tap = useTapSize();
  useEffect(() => { if (moved) setSaved(null); }, [moved]);
  const begin = () => { setName(f.name); setOutcome(f.outcome ?? ''); setProblem(null); reset(); setSaved(null); setEditing(true); };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (offline || save.status === 'pending') return;
    if (nameProblem(name)) { setProblem(nameProblem(name)); return; }
    const ok = await run(() => featuresOf(store).rename(f.id, trimmed(name), trimmed(outcome)));
    if (ok) { setEditing(false); setSaved('Name saved'); onSaved(); }
  };
  if (!editing) {
    return (
      <div className={styles.block}>
        <p className={f.outcome ? styles.outcome : styles.note}>{f.outcome ?? 'No sentence yet about what you will be able to do.'}</p>
        <div className={styles.actions}>
          <Button size={tap} variant="secondary" onClick={begin} disabled={offline}>Rename</Button>
          <span className={styles.success} role="status">{saved ?? ''}</span>
        </div>
      </div>
    );
  }
  return (
    <form className={styles.form} onSubmit={submit} noValidate aria-label="Rename this feature">
      <Input label="Feature name" value={name} maxLength={FEATURE_NAME_MAX} autoFocus autoComplete="off"
        error={problem ?? undefined} onChange={(e) => { setName(e.target.value); setProblem(null); }} />
      <Textarea label="What you will be able to do" value={outcome} rows={2} maxLength={FEATURE_OUTCOME_MAX}
        description="One sentence, for example: Switch the app to dark mode from Settings." onChange={(e) => setOutcome(e.target.value)} />
      {save.status === 'error' && <p className={styles.error} role="alert">{`The name was not saved. ${save.error}`}</p>}
      <div className={styles.actions}>
        <Button type="submit" size={tap} loading={save.status === 'pending'} disabled={offline}>Save name</Button>
        <Button type="button" size={tap} variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </form>
  );
}

/** A task that belongs to no feature yet becomes one: the task is its first piece. */
function NameIt({ feature: f, list, offline }: { feature: FeatureRow; list: FeatureList; offline: boolean }) {
  const store = useStore();
  const [editing, setEditing] = useState(() => takeNameOnOpen(f.id));
  const [name, setName] = useState('');
  const [outcome, setOutcome] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [save, run] = useAction();
  const tap = useTapSize();
  const taskId = f.pieces[0]?.taskId;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (offline || !taskId || save.status === 'pending') return;
    if (nameProblem(name)) { setProblem(nameProblem(name)); return; }
    const feature = trimmed(outcome) ? { name: trimmed(name), outcome: trimmed(outcome) } : { name: trimmed(name) };
    const ok = await run(() => featuresOf(store).assign([taskId], feature));
    if (!ok) return;
    const now = featureOfTask(featuresOf(store).getState().list ?? list, taskId, null);
    if (now && now.id !== f.id) { carried = { id: now.id, text: 'Feature named' }; openFeature(now.id); }
    else setEditing(false);
  };
  if (!editing) {
    return (
      <div className={styles.block}>
        <p className={styles.note}>This is one task that is not part of a named feature yet.</p>
        <div className={styles.actions}>
          <Button size={tap} variant="secondary" disabled={offline} onClick={() => setEditing(true)}>Name this feature</Button>
          <span className={styles.success} role="status">{save.status === 'done' ? 'Feature named' : ''}</span>
        </div>
      </div>
    );
  }
  return (
    <form className={styles.form} onSubmit={submit} noValidate aria-label="Name this feature">
      <Input label="Feature name" value={name} maxLength={FEATURE_NAME_MAX} autoFocus autoComplete="off" placeholder="For example: Dark mode"
        error={problem ?? undefined} onChange={(e) => { setName(e.target.value); setProblem(null); }} />
      <Textarea label="What you will be able to do" value={outcome} rows={2} maxLength={FEATURE_OUTCOME_MAX}
        description="Optional. One sentence, for example: Switch the app to dark mode from Settings." onChange={(e) => setOutcome(e.target.value)} />
      {save.status === 'error' && <p className={styles.error} role="alert">{`The feature was not named. ${save.error}`}</p>}
      <div className={styles.actions}>
        <Button type="submit" size={tap} loading={save.status === 'pending'} disabled={offline}>Save name</Button>
        <Button type="button" size={tap} variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </form>
  );
}

const NEW = '__new';

/**
 * Moves one piece to another feature of the same project, or to a new one. The panel keys this form on the feature's
 * pieces and the project's features, so after a move it starts again from choices that exist; a choice that is not
 * among the options is never kept or sent.
 */
function MovePiece({ feature: f, list, offline, moved, onMoved }: { feature: FeatureRow; list: FeatureList; offline: boolean; moved: string | null; onMoved: (to: string | null) => void }) {
  const store = useStore();
  const tap = useTapSize();
  const pieces = f.pieces.filter((p) => p.stage !== 'dropped');
  const targets = list.features.filter((o) => o.projectId === f.projectId && o.named && o.id !== f.id && o.stage !== 'finished');
  const [pieceId, setPieceId] = useState(pieces[0]?.taskId ?? '');
  const [target, setTarget] = useState(targets[0]?.id ?? NEW);
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [move, run, reset] = useAction();
  const piece = pieces.some((p) => p.taskId === pieceId) ? pieceId : pieces[0]?.taskId ?? '';
  const chosen = target === NEW || targets.some((o) => o.id === target) ? target : NEW;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (offline || !piece || move.status === 'pending') return;
    if (chosen === NEW && nameProblem(name)) { setProblem(nameProblem(name)); return; }
    const destination = chosen === NEW ? { name: trimmed(name) } : { id: chosen };
    const to = chosen === NEW ? trimmed(name) : targets.find((o) => o.id === chosen)?.name ?? '';
    onMoved(null);
    const ok = await run(() => featuresOf(store).assign([piece], destination));
    if (!ok) return;
    // The panel keeps the confirmation, since this form has usually started fresh by now.
    onMoved(to);
    const after = featuresOf(store).getState().list;
    // When the last piece leaves, this feature is gone; follow the piece to where it went.
    if (after && !after.features.some((o) => o.id === f.id)) {
      const home = featureOfTask(after, piece, null);
      if (home) { carried = { id: home.id, text: 'Piece moved here' }; openFeature(home.id); }
    }
  };
  // A select inside a form can report an empty choice while its options change; that is never the owner's choice.
  const choosePiece = (v: string) => { if (v) { setPieceId(v); reset(); onMoved(null); } };
  const chooseTarget = (v: string) => { if (v) { setTarget(v); setProblem(null); reset(); onMoved(null); } };
  const done = moved !== null && move.status !== 'pending' && move.status !== 'error';
  return (
    <section className={styles.block} aria-labelledby="f-move-h">
      <h3 id="f-move-h" className={styles.blockTitle}>Move a piece to another feature</h3>
      <form className={styles.form} onSubmit={submit} noValidate>
        {pieces.length > 1 && <Select label="Piece" value={piece} onValueChange={choosePiece}
          options={pieces.map((p) => ({ value: p.taskId, label: p.title }))} />}
        <Select label="Move to" value={chosen} onValueChange={chooseTarget}
          options={[...targets.map((o) => ({ value: o.id, label: o.name })), { value: NEW, label: 'A new feature' }]} />
        {chosen === NEW && <Input label="New feature name" value={name} maxLength={FEATURE_NAME_MAX} autoComplete="off"
          error={problem ?? undefined} onChange={(e) => { setName(e.target.value); setProblem(null); reset(); onMoved(null); }} />}
        {move.status === 'error' && <p className={styles.error} role="alert">{`The piece was not moved. ${move.error}`}</p>}
        <div className={styles.actions}>
          <Button type="submit" size={tap} variant="secondary" loading={move.status === 'pending'} disabled={offline || !piece}>Move piece</Button>
          <span className={styles.success} role="status">{done ? (moved ? `Piece moved to ${moved}` : 'Piece moved') : ''}</span>
        </div>
      </form>
    </section>
  );
}
