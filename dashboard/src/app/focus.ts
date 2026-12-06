import { useEffect, useRef } from 'react';

const focused = () => document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;

/**
 * Puts focus back on the control that opened an overlay once it closes. Arc's overlays return focus to their own
 * trigger; these open from state (a button, a key, a link in the address), so the overlay has no trigger and Radix
 * would leave focus on the page body. The opener is read while the overlay renders open for the first time, before
 * it moves focus inside. When the opener is gone (the row was answered and left the list), `fallback` names where
 * focus goes instead.
 */
export function useReturnFocus(open: boolean, fallback: () => HTMLElement | null, prefer?: () => HTMLElement | null) {
  const opener = useRef<HTMLElement | null | undefined>(undefined);
  if (open && opener.current === undefined) opener.current = focused();
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  const preferRef = useRef(prefer);
  preferRef.current = prefer;
  useEffect(() => {
    if (open || opener.current === undefined) return;
    // A panel whose content can change while it stays open (J and K) names the row for what it shows last; when that
    // row is on the page it wins over the control that first opened the panel.
    const preferred = preferRef.current?.() ?? null;
    const target = preferred ?? (opener.current?.isConnected ? opener.current : fallbackRef.current());
    opener.current = undefined;
    // The closing overlay no longer traps focus, so focus can leave it while it animates out.
    target?.focus();
  }, [open]);
}

/** The page's main region, which takes focus when nothing more specific is left to return to. */
export const mainRegion = () => document.getElementById('main');

const ROW_CONTROL = '[data-item], [data-feature]';
const following = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

/**
 * Called while a row that holds focus, or whose control was just used, is leaving its list (approved, answered, sent
 * back), before it is removed. Focus moves to the next row of the same section, else the one before, else the section's
 * heading, else (the section left too) the heading its `data-focus-after` names, so it never falls to the top of the
 * page. The feature row a piece's controls sit under is skipped, since it leaves with them. The choice waits for the page
 * to finish changing, and takes the first candidate still on the page.
 */
export function focusAfterRemoval(row: HTMLElement): void {
  const section = row.closest('section');
  if (!section) return;
  const parentRow = row.parentElement?.closest('li') ?? null;
  const controls = [...section.querySelectorAll<HTMLElement>(ROW_CONTROL)]
    .filter((node) => !row.contains(node) && !(parentRow && node.parentElement === parentRow && node.hasAttribute('data-feature')));
  const after = controls.filter((node) => following(row, node));
  const before = controls.filter((node) => !following(row, node)).reverse();
  const heading = section.querySelector<HTMLElement>('h2, h3');
  const nextId = section.getAttribute('data-focus-after');
  queueMicrotask(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active.isConnected) return;
    const target = [...after, ...before].find((node) => node.isConnected);
    if (target) { target.focus(); return; }
    if (heading?.isConnected) {
      if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
      heading.focus();
      return;
    }
    const next = nextId ? document.getElementById(nextId) : null;
    if (next) { next.focus(); return; }
    mainRegion()?.focus();
  });
}
