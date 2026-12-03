import { useCallback, useSyncExternalStore } from 'react';

/**
 * Text the owner has typed but not sent, by box. It lives outside the components so a live update, a switch between
 * the side panel and the phone sheet, or closing and reopening a task never loses it. The row on the page and the
 * same task's detail both show one box's text, so every surface sees and sends the latest edit.
 */
const drafts = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();

export const draft = (key: string) => drafts.get(key) ?? '';
export function setDraft(key: string, value: string) {
  if (value === draft(key)) return;
  if (value) drafts.set(key, value); else drafts.delete(key);
  for (const listener of listeners.get(key) ?? []) listener();
}
export function clearDrafts() {
  const keys = [...drafts.keys()];
  drafts.clear();
  for (const key of keys) for (const listener of listeners.get(key) ?? []) listener();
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
