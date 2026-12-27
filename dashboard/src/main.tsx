// First: it takes a pairing code out of the address before anything else can read it.
import { pairLink } from '@/lib/pair-link';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/components/arc/foundation.css';
import '@/styles/fonts.css';
import '@/styles/app.css';
import { App } from '@/app/App';
import { disarm } from '@/app/approve';
import { forgetChanges } from '@/app/ChangeView';
import { HubContext } from '@/app/hub';
import { clearDrafts } from '@/lib/drafts';
import { forgetScreenshots } from '@/lib/features';
import { trackInputModality } from '@/lib/modality';
import { forgetPanels } from '@/lib/panels';
import { HubStore } from '@/lib/store';
import { applyTheme, initialTheme } from '@/lib/theme';

const local = location.hostname === 'localhost' || location.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(location.hostname);
// The legacy owner link is only consumed on the loopback dashboard.
if (local) {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
  if (fromHash) localStorage.setItem('ym-token', fromHash);
  pairLink.forget();
} else {
  localStorage.removeItem('ym-token');
}
if (/(?:^#|&)token=/.test(location.hash)) {
  history.replaceState(null, '', location.pathname + location.search);
}
applyTheme(initialTheme(location.search));
trackInputModality();

const store = new HubStore(local ? localStorage.getItem('ym-token') : null, localStorage, local ? 'local' : 'device');
if (!local) {
  let deviceId: string | undefined;
  store.subscribe(() => {
    const next = store.getState().device?.deviceId;
    if (deviceId && next !== deviceId) {
      disarm();
      clearDrafts();
      forgetChanges();
      forgetPanels();
      forgetScreenshots();
      history.replaceState(null, '', location.pathname + location.search);
    }
    deviceId = next;
  });
}
store.start();

if ('serviceWorker' in navigator && typeof navigator.serviceWorker?.register === 'function') {
  void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <HubContext.Provider value={store}>
      <App />
    </HubContext.Provider>
  </StrictMode>,
);
