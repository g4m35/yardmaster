import { useSyncExternalStore } from 'react';
import type { Board, TaskStatus } from './types';

/**
 * Notes that missed their task. Trying a stopped task again with a note is two calls: the retry, then the note. When the
 * retry works and the note does not, the task leaves Needs you and the row that sent it goes away, so the note and its
 * error are kept here, where the page can show them until the owner sends the note again or discards it.
 *
 * Each kept note has its own key. A send started for one note may only mark that note, so a slow send of an older note
 * never reports a newer one as delivered. A note is kept only while it can still apply: a newer note for the task
 * replaces it, a newer note that reaches the task retires it, and so does the task being canceled or finished.
 *
 * Unsent notes survive a reload in sessionStorage, which the browser keeps per hub origin. They are stored per project
 * view, as text only: the task, its title, the note and the reason it missed.
 */
export interface UnsentNote {
  key: string;
  taskId: string;
  /** The project view the note was kept in: a project id, or '' for every project. */
  scope: string;
  title: string;
  note: string;
  error: string;
  sent: boolean;
  /** When it was kept, on the same count as noteAttempt(), so "newer" means started later. */
  order: number;
  /** A board read before this time may predate the note; 0 for notes restored after a reload. */
  keptAt: number;
}

const PREFIX = 'ym-unsent-notes:';
const storageKey = (scope: string) => PREFIX + (scope || '*');

let notes: UnsentNote[] = [];
let order = 0;
const listeners = new Set<() => void>();

function commit(next: UnsentNote[]) {
  if (next.length === notes.length && next.every((n, i) => n === notes[i])) return;
  notes = next;
  save();
  for (const l of listeners) l();
}

function save() {
  const byScope = new Map<string, Pick<UnsentNote, 'taskId' | 'title' | 'note' | 'error'>[]>();
  for (const n of notes) {
    if (n.sent) continue;
    byScope.set(n.scope, [...byScope.get(n.scope) ?? [], { taskId: n.taskId, title: n.title, note: n.note, error: n.error }]);
  }
  for (const key of storedKeys()) if (![...byScope.keys()].some((scope) => storageKey(scope) === key)) sessionStorage.removeItem(key);
  for (const [scope, list] of byScope) sessionStorage.setItem(storageKey(scope), JSON.stringify(list));
}

function storedKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < sessionStorage.length; i++) { const key = sessionStorage.key(i); if (key?.startsWith(PREFIX)) keys.push(key); }
  return keys;
}

/** Marks the start of an attempt to reach a task, for noteReached. */
export const noteAttempt = () => ++order;

/** Keeps a note that missed its task, in place of any earlier note for that task. Returns its key. */
export function keepUnsentNote(n: Pick<UnsentNote, 'taskId' | 'scope' | 'title' | 'note' | 'error'>): string {
  const note: UnsentNote = { ...n, key: 'note-' + ++order, order, sent: false, keptAt: Date.now() };
  commit([...notes.filter((x) => x.taskId !== n.taskId), note]);
  return note.key;
}

/** That note reached its task. Does nothing when the note has since been replaced or discarded. */
export function noteSent(key: string) {
  commit(notes.map((n) => n.key === key ? { ...n, sent: true } : n));
}

/** That note missed again, for a new reason. */
export function noteMissed(key: string, error: string) {
  commit(notes.map((n) => n.key === key ? { ...n, error } : n));
}

export function discardNote(key: string) {
  commit(notes.filter((n) => n.key !== key));
}

/** A note started at `attempt` reached the task: notes kept for it before then no longer apply. */
export function noteReached(taskId: string, attempt: number) {
  commit(notes.filter((n) => n.sent || n.taskId !== taskId || n.order > attempt));
}

/** Where the board shows a task, or null when it does not show it. A board lists every task that is not finished. */
export function taskStatus(board: Board, taskId: string): TaskStatus | null {
  return board.active.find((t) => t.id === taskId)?.status ?? board.attention.find((t) => t.id === taskId)?.status
    ?? (board.recentDone.some((t) => t.id === taskId) ? 'done' : null);
}

/** States in which the hub still uses a note: it is read when the task next starts, or restarts the running agent. */
export const TAKES_NOTES: TaskStatus[] = ['queued', 'running', 'verifying', 'needs_human'];

/**
 * Drops the notes this board proves can no longer apply: their task is canceled or finished, or no longer exists.
 * Only notes kept in the board's own project view, and only from a board read after the note was kept.
 */
export function retireNotes(scope: string, board: Board, boardAt: number) {
  commit(notes.filter((n) => {
    if (n.scope !== scope || boardAt < n.keptAt) return true;
    const status = taskStatus(board, n.taskId);
    return status !== null && status !== 'done' && status !== 'canceled';
  }));
}

/** Brings back the notes kept before a reload. Notes already in view stay as they are. */
export function restoreUnsentNotes() {
  const restored: UnsentNote[] = [];
  for (const key of storedKeys()) {
    const scope = key.slice(PREFIX.length);
    const list: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    if (!Array.isArray(list)) continue;
    for (const item of list as Record<string, unknown>[]) {
      const { taskId, title, note, error } = item ?? {};
      if (typeof taskId !== 'string' || typeof title !== 'string' || typeof note !== 'string' || typeof error !== 'string') continue;
      const view = scope === '*' ? '' : scope;
      if (notes.some((n) => n.taskId === taskId) || restored.some((n) => n.taskId === taskId)) continue;
      restored.push({ key: 'note-' + ++order, taskId, scope: view, title, note, error, sent: false, order, keptAt: 0 });
    }
  }
  if (restored.length) commit([...restored, ...notes]);
}

export function forgetUnsentNotes() {
  notes = [];
  for (const l of listeners) l();
}

export function useUnsentNotes(): UnsentNote[] {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => notes);
}
