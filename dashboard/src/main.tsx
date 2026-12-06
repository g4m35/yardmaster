import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/components/arc/foundation.css';
import '@/styles/fonts.css';
import '@/styles/app.css';
import { App } from '@/app/App';
import { HubContext } from '@/app/hub';
import { trackInputModality } from '@/lib/modality';
import { HubStore } from '@/lib/store';
import { applyTheme, initialTheme } from '@/lib/theme';

// The key arrives in the URL fragment (never sent to servers or logs), then lives in this browser's storage.
const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
if (fromHash) {
  localStorage.setItem('ym-token', fromHash);
  history.replaceState(null, '', location.pathname + location.search);
}
applyTheme(initialTheme(location.search));
trackInputModality();

const store = new HubStore(localStorage.getItem('ym-token'), localStorage);
store.start();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <HubContext.Provider value={store}>
      <App />
    </HubContext.Provider>
  </StrictMode>,
);
