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
