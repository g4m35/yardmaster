/**
 * The one-time code from a pairing link, ADDRESS/#pair=CODE. main.tsx imports this module before any other, so the code
 * is out of the address bar and the browser history before other code runs. It is only offered in the form: a person
 * still has to press the button. The part after # never reaches a server when the page loads.
 */

const ONE_TIME_CODE = /^ymdi_[A-Za-z0-9_-]{32}$/;
const listeners = new Set<() => void>();
let code: string | null = null;

function take() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('pair')) return;
  history.replaceState(null, '', location.pathname + location.search);
  const given = params.get('pair') ?? '';
  // Anything else, a reusable access code included, does not belong in a link.
  code = ONE_TIME_CODE.test(given) ? given : null;
  for (const listener of listeners) listener();
}

take();
// The same link opened again in this tab changes only the part after #, which does not load the page again.
addEventListener('hashchange', take);

export const pairLink = {
  get: () => code,
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  forget() { code = null; for (const listener of listeners) listener(); },
};

/** A name to start from, so on a phone pairing is one press. The person can change it. */
export function suggestedDeviceName(agent = navigator.userAgent, touchPoints = navigator.maxTouchPoints): string {
  if (/iPhone/.test(agent)) return 'iPhone';
  // An iPad asks for desktop pages and calls itself a Mac; no Mac has a touch screen.
  if (/iPad/.test(agent) || (/Macintosh/.test(agent) && touchPoints > 1)) return 'iPad';
  if (/Android/.test(agent)) return /Mobile/.test(agent) ? 'Android phone' : 'Android tablet';
  if (/Macintosh/.test(agent)) return 'Mac';
  if (/Windows/.test(agent)) return 'Windows PC';
  if (/CrOS/.test(agent)) return 'Chromebook';
  return /Linux/.test(agent) ? 'Linux computer' : '';
}
