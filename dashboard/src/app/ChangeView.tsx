import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { Input } from '@/components/arc/input/input';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { Textarea } from '@/components/arc/textarea/textarea';
import { parsePatch, type DiffSection } from '@/lib/diff';
import { linkOf } from '@/lib/store';
import { listed, outsideFiles } from '@/lib/scope';
import type { HubStore } from '@/lib/store';
import type { TaskDiff, TaskRecord } from '@/lib/types';
import { useAction } from './action';
import { useHub, useStore } from './hub';
import { PullRequestReview } from './PullRequestReview';
import styles from './ChangeView.module.css';

// ---------- reading the change ----------

/** A read belongs to one version of a task: its status, saved commit and attempt. */
export const diffKey = (t: TaskRecord) => [t.status, t.head_sha, t.attempts].join(':');

const cache = new Map<string, { key: string; at: number; data: TaskDiff }>();
/** Reads that failed, by task. They are shown with a retry and never stand in for the change. */
const failures = new Map<string, { key: string; message: string }>();
/** The latest read asked for each task. Only it may write an answer; an older one that answers later is dropped. */
const pending = new Map<string, { key: string }>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

/** Live work changes as the agent saves; it is read again at most this often while its change is in view. */
export const REREAD_MS = 10_000;
const isLive = (t: TaskRecord) => t.status === 'running' || t.status === 'verifying';

/**
 * Reads the change once per version. An answer for an earlier version is never shown next to a newer one's
 * actions; the newer version is read instead. Live work is read again at most every ten seconds.
 *
 * Every call is for the version now in view, so a read still out for any other version is obsolete from here on,
 * even when this version is served from the cache: a task the merge train returns to ready must keep showing the
 * change already read, not wait for an answer about the merge.
 */
async function loadDiff(store: HubStore, t: TaskRecord, again = false) {
  if (!t.base_sha) return;
  const key = diffKey(t);
  if (pending.has(t.id) && pending.get(t.id)!.key !== key) pending.delete(t.id);
  const cached = cache.get(t.id);
  if (!again && cached && cached.key === key && (!isLive(t) || Date.now() - cached.at < REREAD_MS)) return;
  if (pending.get(t.id)?.key === key) return;
  const request = { key };
  pending.set(t.id, request);
  let data: TaskDiff | null = null;
  let failed: string | null = null;
  try { data = (await store.rpc<TaskDiff | null>('task.diff', { id: t.id })) ?? { source: null, files: [], patch: '', truncated: false, note: null }; }
  catch (e) { failed = (e as Error).message; }
  if (pending.get(t.id) !== request) return;
  pending.delete(t.id);
  if (data) { cache.set(t.id, { key, at: Date.now(), data }); failures.delete(t.id); }
  else failures.set(t.id, { key, message: failed! });
  emit();
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

function useDiff(t: TaskRecord): { data: TaskDiff | null; error: string | null } {
  const key = diffKey(t);
  const data = useSyncExternalStore(subscribe, () => {
    const cached = cache.get(t.id);
    return cached && cached.key === key ? cached.data : null;
  });
  const error = useSyncExternalStore(subscribe, () => {
    const failure = failures.get(t.id);
    return failure && failure.key === key ? failure.message : null;
  });
  return { data, error };
}

/**
 * How many files the change has. The agent's own report counts what it touched while working, which during a conflict
 * fix includes everything merged in; once the change has been read, that count is the truth.
 */
export function changeCount(t: TaskRecord, touched: string[]): number | null {
  const cached = cache.get(t.id);
  if (cached && cached.key === diffKey(t)) return cached.data.files.length || null;
  return t.status === 'running' || t.status === 'verifying' ? touched.length || null : null;
}

/** The count, kept current when the change arrives. */
export function useChangeCount(t: TaskRecord, touched: string[]): number | null {
  useDiff(t);
  return changeCount(t, touched);
}

export function ChangeView({ task: t, touched, active }: { task: TaskRecord; touched: string[]; active: boolean }) {
  const store = useStore();
  const { data, error } = useDiff(t);
  const key = diffKey(t);
  const latest = useRef(t);
  latest.current = t;
  useEffect(() => { if (active) void loadDiff(store, latest.current); }, [store, active, t.id, key]);
  // A working copy changes without a new version. While it is in view it is read again, and the new answer replaces
  // the old one in the same boxes, so nothing jumps and the panel keeps its scroll position.
  const live = isLive(t);
  useEffect(() => {
    if (!active || !live) return;
    const timer = setInterval(() => { if (!document.hidden) void loadDiff(store, latest.current); }, REREAD_MS / 2);
    return () => clearInterval(timer);
  }, [store, active, live, t.id]);
  const finished = ['done', 'ready', 'merging'].includes(t.status);
  const editable = ['queued', 'running', 'verifying', 'needs_human', 'failed'].includes(t.status);
  return (
    <div className={styles.change}>
      {editable && <ScopeEditor task={t} />}
      {active && t.branch && t.head_sha && <PullRequestReview key={t.id + ':' + t.head_sha} id={t.id} commit={t.head_sha} />}
      {/* A failed re-read keeps the change already shown, and says it is the last one read. */}
      {data && error && <p className={styles.error} role="status">This change could not be read again. {error} Showing the last read.</p>}
      {data ? <Diff data={data} touched={finished ? [] : touched} finished={finished}
        review={data.source === 'artifact' && t.status === 'ready' && t.attention && !t.native_handoff && t.head_sha ? t : null} />
        : error ? <ReadFailed message={error} onRetry={() => loadDiff(store, t, true)} />
        : t.base_sha ? <><Touched files={finished ? [] : touched} finished={finished} /><Skeleton lines={5} label="Loading the change" /></>
          : <p className={styles.note}>Nothing changed yet. The change appears here once an agent starts.</p>}
    </div>
  );
}

function ReadFailed({ message, onRetry }: { message: string; onRetry: () => Promise<void> }) {
  const [state, run] = useAction();
  return (
    <Alert tone="danger" title="The change could not be read">
      <span className={styles.failed}>{message}</span>
      <Button size="sm" variant="secondary" loading={state.status === 'pending'} onClick={() => run(onRetry)}>Read the change again</Button>
    </Alert>
  );
}

function Touched({ files, finished }: { files: string[]; finished: boolean }) {
  if (!files.length) return null;
  return (
    <div className={styles.touched}>
      <h3 className={styles.title}>Files changed{finished ? '' : ' so far'} · {files.length}</h3>
      <ul className={styles.fileNames}>{files.slice(0, 40).map((f) => <li key={f}>{f}</li>)}{files.length > 40 && <li>and {files.length - 40} more</li>}</ul>
    </div>
  );
}

function Diff({ data, touched, finished, review }: { data: TaskDiff; touched: string[]; finished: boolean; review: TaskRecord | null }) {
  const heads = useRef<(HTMLHeadingElement | null)[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  if (!data.files.length) return <><Touched files={touched} finished={finished} /><p className={styles.note}>{data.note || 'No differences from where it started.'}</p></>;
  const { sections, cut } = parsePatch(data.patch, data.files);
  const added = data.files.reduce((n, f) => n + (f.added || 0), 0);
  const removed = data.files.reduce((n, f) => n + (f.removed || 0), 0);
  return (
    <div className={styles.diff}>
      {data.source === 'working copy' && <p className={styles.note}>Live from its working copy; it can still change. New files appear once the agent saves its work.</p>}
      <div className={styles.summary}>
        <p className={styles.sum}>{data.files.length} file{data.files.length === 1 ? '' : 's'} · <span className={styles.plus}>+{added}</span> <span className={styles.minus}>−{removed}</span></p>
        <ul className={styles.files} aria-label="Changed files">
          {data.files.map((f, i) => (
            <li key={f.path + i}>
              <button type="button" className={styles.file} title={f.path} onClick={() => heads.current[i]?.scrollIntoView({ block: 'start' })}>
                <span className={styles.path}>{f.path}</span>
                <span className={styles.counts}>{f.added === null ? 'binary' : <>{f.added ? <span className={styles.plus}>+{f.added}</span> : null}{f.added && f.removed ? ' ' : null}{f.removed ? <span className={styles.minus}>−{f.removed}</span> : null}</>}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      {sections.map((section, i) => (
        <section key={section.path + i} className={styles.section} aria-label={section.path}>
          <h3 className={styles.fileHead} ref={(node) => { heads.current[i] = node; }}>{section.path}</h3>
          {/* Long lines scroll sideways inside the file; the panel itself only scrolls down. */}
          <div className={styles.lines} tabIndex={0} role="group" aria-label={`Lines changed in ${section.path}`}>
            {section.lines.map((line, n) => <div key={n} className={styles[line.kind]}>
              {line.number !== undefined && <span className={styles.lineNumber}>{line.number}</span>}{line.text || ' '}
            </div>)}
          </div>
          {review && section.lines.some(line => line.kind === 'add' && line.number !== undefined) &&
            (editing === section.path
              ? <ChangeRequest key={review.head_sha + ':' + section.path} task={review} section={section} close={() => setEditing(null)} />
              : <div className={styles.reviewControls}><Button size="sm" variant="ghost" onClick={() => setEditing(section.path)}>
                Request changes
              </Button></div>)}
        </section>
      ))}
      {(cut || data.truncated) && <p className={styles.note}>The change is longer than this view shows. Read the rest with the command under Details.</p>}
    </div>
  );
}

function ChangeRequest({ task, section, close }: { task: TaskRecord; section: DiffSection; close: () => void }) {
  const store = useStore();
  const offline = useHub(s => linkOf(s) === 'offline');
  const numbers = section.lines.flatMap(line => line.kind === 'add' && line.number !== undefined ? [line.number] : []);
  const [line, setLine] = useState(String(numbers[0] ?? ''));
  const [note, setNote] = useState('');
  const [state, run] = useAction();
  const valid = numbers.includes(Number(line));
  const submit = () => run(async () => {
    await store.act('task.requestChanges', { id: task.id, commit: task.head_sha, path: section.path, line: Number(line), note: note.trim() });
    close();
  });
  return <form className={styles.review} onSubmit={e => { e.preventDefault(); if (!offline && state.status !== 'pending' && valid && note.trim()) void submit(); }}>
    <Input label="Added line number" type="number" min={1} value={line} onChange={e => setLine(e.target.value)} />
    <Textarea label="What should change?" rows={3} maxLength={3000} value={note} onChange={e => setNote(e.target.value)} />
    {state.status === 'error' && <Alert tone="danger" title="Could not request changes">{state.error}</Alert>}
    <div className={styles.reviewControls}>
      <Button type="submit" size="sm" loading={state.status === 'pending'} disabled={offline || !valid || !note.trim()}>Send to agent</Button>
      <Button type="button" size="sm" variant="secondary" onClick={close}>Close</Button>
    </div>
  </form>;
}

/** The files a task may change, editable while the task can still use the list. */
function ScopeEditor({ task: t }: { task: TaskRecord }) {
  const store = useStore();
  const { files: outside, more } = outsideFiles(t.last_error, t.scope);
  const saved = t.scope.join(', ');
  const [, redraw] = useState(0);
  // A saved draft becomes the list itself once the hub reports it.
  if (scopeDrafts.get(t.id) === saved) scopeDrafts.delete(t.id);
  const value = scopeDrafts.get(t.id) ?? saved;
  const [state, run] = useAction();
  // A list put back to what is saved is no longer a draft, so the next update cannot bring the old draft back.
  const change = (next: string) => { if (next === saved) scopeDrafts.delete(t.id); else scopeDrafts.set(t.id, next); redraw((n) => n + 1); };
  const save = () => run(async () => { await store.act('task.setScope', { id: t.id, scope: listed(value), by: 'dashboard' }); });
  const after = t.status === 'queued' ? 'Saved for when it starts.' : t.status === 'running' || t.status === 'verifying' ? 'Saved. The current attempt keeps its old list; this applies from the next attempt.' : 'Saved. Choose Try again to run it with this list.';
  return (
    <Accordion defaultOpen={outside.length ? 0 : -1} items={[{
      title: outside.length ? `Files it may change (${outside.length} outside the list)` : 'Files it may change',
      content: (
        <div className={styles.scope}>
          {outside.length > 0 && (
            <p className={styles.outside}>It was stopped for changing {outside.length === 1 ? 'a file' : outside.length + ' files'} outside this list{more ? ' (more were not listed)' : ''}: {outside.join(', ')}</p>
          )}
          <Input label="Files this task may change" value={value} autoComplete="off" spellCheck={false}
            description="Separate with commas, for example src/settings/**, README.md. Leave empty for no declared list."
            onChange={(e) => change(e.target.value)} />
          {state.status === 'error' && <p className={styles.error} role="alert">{state.error}</p>}
          {state.status === 'done' && <p className={styles.note} role="status">{after}</p>}
          <div className={styles.actions}>
            {outside.length > 0 && <Button variant="secondary" onClick={() => change(listed([value, ...outside].join(', ')).join(', '))}>{outside.length === 1 ? 'Add it to the list' : 'Add them to the list'}</Button>}
            <Button variant="secondary" disabled={value === saved} loading={state.status === 'pending'} onClick={save}>Save allowed files</Button>
          </div>
        </div>
      ),
    }]} />
  );
}

const scopeDrafts = new Map<string, string>();

/** Forgets every read change and unsaved list; a fresh page starts with none. */
export function forgetChanges() { cache.clear(); failures.clear(); pending.clear(); scopeDrafts.clear(); }
