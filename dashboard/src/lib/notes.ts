import { useSyncExternalStore } from 'react';

/**
 * Notes that missed their task. Trying a stopped task again with a note is two calls: the retry, then the note. When the
 * retry works and the note does not, the task leaves Needs you and the row that sent it goes away, so the note and its
 * error are kept here, where the page can show them until the owner sends the note again or dismisses it.
 */
export interface UnsentNote { id: string; title: string; note: string; error: string; sent: boolean }

let notes: UnsentNote[] = [];
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

export function keepUnsentNote(note: Omit<UnsentNote, 'sent'>) {
  notes = [...notes.filter((n) => n.id !== note.id), { ...note, sent: false }];
  emit();
}
export function updateUnsentNote(id: string, patch: Partial<UnsentNote>) {
  notes = notes.map((n) => n.id === id ? { ...n, ...patch } : n);
  emit();
}
export function dropUnsentNote(id: string) {
  notes = notes.filter((n) => n.id !== id);
  emit();
}
export function forgetUnsentNotes() { notes = []; emit(); }

export function useUnsentNotes(): UnsentNote[] {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => notes);
}
