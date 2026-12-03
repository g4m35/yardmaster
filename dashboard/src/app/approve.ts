import { useSyncExternalStore } from 'react';

/** The task whose approval is one key press away, for four seconds after the first press of A. */
let armed: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

export function armApproval(id: string) {
  armed = id;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { armed = null; timer = null; emit(); }, 4000);
  emit();
}
export function disarm() { armed = null; if (timer) clearTimeout(timer); timer = null; emit(); }
export const isArmed = (id: string) => armed === id;

export function useArmed(id: string): boolean {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => armed === id);
}
