import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Button } from '@/components/arc/button/button';
import { Input } from '@/components/arc/input/input';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { parsePatch } from '@/lib/diff';
import { listed, outsideFiles } from '@/lib/scope';
import type { HubStore } from '@/lib/store';
import type { TaskDiff, TaskRecord } from '@/lib/types';
import { useAction } from './action';
import { useStore } from './hub';
import styles from './ChangeView.module.css';

// ---------- reading the change ----------

/** A read belongs to one version of a task: its status, saved commit and attempt. */
export const diffKey = (t: TaskRecord) => [t.status, t.head_sha, t.attempts].join(':');

const cache = new Map<string, { key: string; at: number; data: TaskDiff }>();
const pending = new Map<string, string>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

/**
 * Reads the change once per version. An answer for an earlier version is never shown next to a newer one's
 * actions; the newer version is read instead. Live work is read again at most every ten seconds.
 */
async function loadDiff(store: HubStore, t: TaskRecord) {
  if (!t.base_sha) return;
  const key = diffKey(t);
  const cached = cache.get(t.id);
  const live = t.status === 'running' || t.status === 'verifying';
  if (cached && cached.key === key && (!live || Date.now() - cached.at < 10000)) return;
  if (pending.get(t.id) === key) return;
  pending.set(t.id, key);
  let data: TaskDiff;
  try { data = (await store.rpc<TaskDiff | null>('task.diff', { id: t.id })) ?? { source: null, files: [], patch: '', truncated: false, note: null }; }
  catch (e) { data = { source: null, files: [], patch: '', truncated: false, note: 'Could not read the change. ' + (e as Error).message }; }
  if (pending.get(t.id) === key) pending.delete(t.id);
  cache.set(t.id, { key, at: Date.now(), data });
  emit();
}

function useDiff(t: TaskRecord): TaskDiff | null {
  const key = diffKey(t);
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => {
    const cached = cache.get(t.id);
    return cached && cached.key === key ? cached.data : null;
  });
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
  const data = useDiff(t);
  const key = diffKey(t);
  useEffect(() => { if (active) void loadDiff(store, t); }, [store, active, t.id, key]);
  const finished = ['done', 'ready', 'merging'].includes(t.status);
  const editable = ['queued', 'running', 'verifying', 'needs_human', 'failed'].includes(t.status);
  return (
    <div className={styles.change}>
      {editable && <ScopeEditor task={t} />}
      {data ? <Diff data={data} touched={finished ? [] : touched} finished={finished} />
        : t.base_sha ? <><Touched files={finished ? [] : touched} finished={finished} /><Skeleton lines={5} label="Loading the change" /></>
          : <p className={styles.note}>Nothing changed yet. The change appears here once an agent starts.</p>}
    </div>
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

function Diff({ data, touched, finished }: { data: TaskDiff; touched: string[]; finished: boolean }) {
  const heads = useRef<(HTMLHeadingElement | null)[]>([]);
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
            {section.lines.map((line, n) => <div key={n} className={styles[line.kind]}>{line.text || ' '}</div>)}
          </div>
        </section>
      ))}
      {(cut || data.truncated) && <p className={styles.note}>The change is longer than this view shows. Read the rest with the command under Details.</p>}
    </div>
  );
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
export function forgetChanges() { cache.clear(); pending.clear(); scopeDrafts.clear(); }
