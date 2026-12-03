import { useCallback, useSyncExternalStore } from 'react';

/**
 * Text the owner has typed but not sent, by box. It lives outside the components so a live update, a switch between
 * the side panel and the phone sheet, or closing and reopening a task never loses it. The row on the page and the
 * same task's detail both show one box's text, so every surface sees and sends the latest edit.
 *
 * Each edit is a new revision. Sending takes the text with its revision, and a send that finishes clears the box only
 * when it still holds that revision: the box stays editable while the send is out, and words typed meanwhile are kept.
 */
const drafts = new Map<string, { text: string; revision: number }>();
const listeners = new Map<string, Set<() => void>>();
let revisions = 0;

export interface Sent { key: string; text: string; revision: number }

export const draft = (key: string) => drafts.get(key)?.text ?? '';
const notify = (key: string) => { for (const listener of listeners.get(key) ?? []) listener(); };

export function setDraft(key: string, value: string) {
  if (value === draft(key)) return;
  if (value) drafts.set(key, { text: value, revision: ++revisions }); else drafts.delete(key);
  notify(key);
}

/** The box's text as it is sent, to hand back to clearSent once the send worked. */
export const takeDraft = (key: string): Sent => ({ key, text: draft(key), revision: drafts.get(key)?.revision ?? 0 });

/** Empties the box if it still holds what was sent. An empty box that was typed into since keeps the new words. */
export function clearSent(sent: Sent) {
  if ((drafts.get(sent.key)?.revision ?? 0) !== sent.revision) return;
  drafts.delete(sent.key);
  notify(sent.key);
}

export function clearDrafts() {
  const keys = [...drafts.keys()];
  drafts.clear();
  for (const key of keys) notify(key);
}

/** One box's text and its setter, kept in step with every other box that shows the same key. */
export function useDraft(key: string): [string, (value: string) => void] {
  const subscribe = useCallback((listener: () => void) => {
    const set = listeners.get(key) ?? new Set();
    set.add(listener);
    listeners.set(key, set);
    return () => { set.delete(listener); if (!set.size) listeners.delete(key); };
  }, [key]);
  const value = useSyncExternalStore(subscribe, () => draft(key));
  return [value, useCallback((next: string) => setDraft(key, next), [key])];
}
