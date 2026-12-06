import { useEffect, useRef } from 'react';
import type { WorkLists } from '@/lib/derive';
import { featuresOf } from '@/lib/features';
import { go, type Route } from '@/lib/route';
import { armApproval, isArmed } from './approve';
import { useStore } from './hub';

/** Items in the order the page shows them, for J and K. */
function itemsInOrder(): HTMLElement[] {
  // Items inside a folded list or a hidden panel are skipped.
  return [...document.querySelectorAll<HTMLElement>('[data-item]')].filter((node) => !node.closest('[hidden], [inert], [data-state="closed"], [data-state="inactive"]'));
}

/** Feature rows on the Features view, or project rows on Projects, in page order. */
const rowsInOrder = (attribute: 'data-feature' | 'data-project') =>
  [...document.querySelectorAll<HTMLElement>(`[${attribute}]`)].filter((node) => !node.closest('[hidden], [inert], [data-state="inactive"]'));

/** The open task panel's copy of a control wins over the page's copy behind it. */
const inView = <T extends Element>(selector: string) => document.querySelector<T>(`[role="dialog"] ${selector}`) ?? document.querySelector<T>(selector);

const typingIn = (target: EventTarget | null) => target instanceof HTMLElement && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);

/**
 * Single-key shortcuts. Keys typed into a field, with a modifier, or while composing text are left alone, and an
 * open dialog keeps its keys. A held key repeats; only a fresh press counts, so holding A can never merge.
 */
export function useShortcuts(o: { lists: WorkLists | null; route: Route; openAdd: () => void; openHelp: () => void; blocked: boolean }) {
  const store = useStore();
  const options = useRef(o);
  options.current = o;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { route, openAdd, openHelp, blocked } = options.current;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey || blocked) return;
      if (typingIn(event.target)) return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (key === 'n') { event.preventDefault(); openAdd(); return; }
      if (key === '?') { event.preventDefault(); openHelp(); return; }
      if ((key === 'j' || key === 'k') && route.view === 'features' && route.task) {
        // Like Work with a task open: the open piece moves to the next or previous piece of its feature.
        const pieces = featuresOf(store).getState().list?.features.find((f) => f.pieces.some((p) => p.taskId === route.task))?.pieces ?? [];
        const at = pieces.findIndex((p) => p.taskId === route.task);
        if (at < 0) return;
        event.preventDefault();
        const next = pieces[Math.max(0, Math.min(pieces.length - 1, at + (key === 'j' ? 1 : -1)))]!;
        if (next.taskId !== route.task) go({ ...route, task: next.taskId, entry: null });
        return;
      }
      if ((key === 'j' || key === 'k') && route.view === 'features') {
        if (route.entry) return;
        const rows = rowsInOrder('data-feature');
        if (!rows.length) return;
        event.preventDefault();
        const current = (document.activeElement as HTMLElement | null)?.closest?.('[data-feature]')?.getAttribute('data-feature') ?? route.feature ?? null;
        const at = rows.findIndex((node) => node.getAttribute('data-feature') === current);
        const down = key === 'j';
        const next = rows[at < 0 ? (down ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + (down ? 1 : -1)))]!;
        // With a feature open, moving shows the next one there; otherwise focus moves and Enter opens it.
        if (route.feature) go({ ...route, feature: next.getAttribute('data-feature'), task: null, entry: null });
        else { next.focus(); next.scrollIntoView?.({ block: 'nearest' }); }
        return;
      }
      if ((key === 'j' || key === 'k') && route.view === 'projects') {
        const rows = rowsInOrder('data-project');
        if (!rows.length) return;
        event.preventDefault();
        const current = (document.activeElement as HTMLElement | null)?.closest?.('[data-project]')?.getAttribute('data-project') ?? route.project ?? null;
        const at = rows.findIndex((node) => node.getAttribute('data-project') === current);
        const down = key === 'j';
        const next = rows[at < 0 ? (down ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + (down ? 1 : -1)))]!;
        // With a project open, moving shows the next one there; otherwise focus moves and Enter opens it.
        if (route.project) go({ ...route, project: next.getAttribute('data-project'), task: null, entry: null });
        else { next.focus(); next.scrollIntoView?.({ block: 'nearest' }); }
        return;
      }
      if (key === 'j' || key === 'k') {
        const items = itemsInOrder();
        if (!items.length) return;
        event.preventDefault();
        const current = (document.activeElement as HTMLElement | null)?.closest?.('[data-item]')?.getAttribute('data-item') ?? route.task;
        const at = items.findIndex((node) => node.getAttribute('data-item') === current);
        const down = key === 'j';
        const next = items[at < 0 ? (down ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, at + (down ? 1 : -1)))]!;
        const id = next.getAttribute('data-item')!;
        // With a task open, moving shows the next one there; otherwise focus moves and Enter opens it.
        if (route.task) go({ ...route, task: id, entry: null });
        else { next.focus(); next.scrollIntoView?.({ block: 'nearest' }); }
        return;
      }
      if (key === 'a') {
        if (event.repeat) { event.preventDefault(); return; }
        const focused = (document.activeElement as HTMLElement | null)?.closest?.('[data-approve-for]')?.getAttribute('data-approve-for');
        const id = route.task ?? focused ?? (document.activeElement as HTMLElement | null)?.closest?.('[data-item]')?.getAttribute('data-item') ?? null;
        const button = id ? inView<HTMLButtonElement>(`[data-approve="${CSS.escape(id)}"]`) : null;
        if (!id || !button || button.disabled) return;
        event.preventDefault();
        // Approval merges the change: one press shows the button, the second (or Enter) confirms.
        if (isArmed(id)) { button.click(); return; }
        armApproval(id);
        button.focus();
        return;
      }
      if (key === 'r') {
        const id = route.task;
        const detail = store.getState().detail;
        // A native handoff takes no note or guidance from the page, whatever box an older board row still shows.
        if (!id || detail?.id !== id || !detail.data || detail.data.task.native_handoff) return;
        const box = document.querySelector<HTMLTextAreaElement>(`[role="dialog"] [data-note="${CSS.escape(id)}"]`);
        if (!box) return;
        event.preventDefault();
        box.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [store]);
}
