import { render } from '@testing-library/react';
import { App } from '@/app/App';
import { HubContext } from '@/app/hub';
import { HubStore } from '@/lib/store';

/** Renders the whole page against the pretend hub from fakeHub(). */
export function renderApp(options: { token?: string | null; project?: string } = {}) {
  if (options.token !== null) localStorage.setItem('ym-token', options.token ?? 'disposable-test-token');
  if (options.project) localStorage.setItem('ym-project', options.project);
  const store = new HubStore(localStorage.getItem('ym-token'), localStorage);
  store.start();
  const view = render(<HubContext.Provider value={store}><App /></HubContext.Provider>);
  return { ...view, store, unmount: () => { view.unmount(); store.stop(); } };
}
