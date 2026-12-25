import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { HubStore } from '@/lib/store';
import { board, fakeHub, registry } from '@/test/fixtures';
import { App } from './App';
import { HubContext } from './hub';
import { pairLink, suggestedDeviceName } from '@/lib/pair-link';

const device = { deviceId: 'fixture-device', label: 'My phone', expiresAt: 2_000_000_000_000 };
let store: HubStore | undefined;

afterEach(() => { store?.stop(); store = undefined; vi.unstubAllGlobals(); });

function page(initiallyPaired = false) {
  let authenticated = initiallyPaired;
  const hub = fakeHub();
  const deviceApi = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/dashboard/session') {
      if (init?.method === 'DELETE') { authenticated = false; return Response.json({ ok: true, result: null }); }
      return authenticated ? Response.json({ ok: true, result: device }) : Response.json({ ok: false }, { status: 401 });
    }
    if (url === '/api/dashboard/pair') {
      const input = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      if (input.code !== 'fixture-invite') return Response.json({ ok: false, error: 'Enter a new code.' }, { status: 403 });
      authenticated = true;
      return Response.json({ ok: true, result: device });
    }
    expect(authenticated).toBe(true);
    return hub.fetch(url, { signal: init?.signal ?? undefined, body: typeof init?.body === 'string' ? init.body : undefined });
  });
  vi.stubGlobal('fetch', deviceApi);
  const instance = new HubStore(null, localStorage, 'device');
  store = instance;
  instance.start();
  render(<HubContext.Provider value={instance}><App /></HubContext.Provider>);
  return { hub, deviceApi, instance };
}

test('the pairing gate opens the normal dashboard and sign-out clears the device data', async () => {
  const { deviceApi, instance } = page();
  const name = await screen.findByLabelText('Device name');
  const code = screen.getByLabelText<HTMLInputElement>('Your code');
  expect(deviceApi.mock.calls.every(([url]) => url === '/api/dashboard/session')).toBe(true);
  fireEvent.change(name, { target: { value: 'My phone' } });
  fireEvent.change(code, { target: { value: 'invalid-invite' } });
  await userEvent.click(screen.getByRole('button', { name: 'Pair this device' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Enter a new code.');
  expect([code.selectionStart, code.selectionEnd]).toEqual([0, 'invalid-invite'.length]);
  fireEvent.change(code, { target: { value: 'fixture-invite' } });
  await userEvent.click(screen.getByRole('button', { name: 'Pair this device' }));
  expect(await screen.findByRole('button', { name: 'Overview' })).toBeTruthy();
  expect(instance.getState().device).toEqual(device);
  const rpc = deviceApi.mock.calls.find(([url]) => url === '/api/rpc/board.status');
  expect(rpc?.[1]).toMatchObject({ credentials: 'same-origin', headers: { 'x-yardmaster-device': device.deviceId } });
  expect(new Headers(rpc?.[1]?.headers).has('authorization')).toBe(false);
  expect(localStorage.getItem('ym-token')).toBeNull();
  expect(JSON.stringify(localStorage)).not.toContain('fixture-invite');

  await userEvent.click(screen.getByRole('button', { name: 'Paired device' }));
  expect(await screen.findByText('My phone')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(await screen.findByRole('heading', { name: 'Open your dashboard' })).toBeTruthy();
  expect(instance.getState()).toMatchObject({ auth: 'missing', device: null, board: null, registry: null, detail: null, feed: [] });
  expect(deviceApi.mock.calls.some(([url, options]) => url === '/api/dashboard/session' && options?.method === 'DELETE')).toBe(true);
});

test('restored cookie session loses its read state as soon as the event stream revokes it', async () => {
  const { hub, instance } = page(true);
  await screen.findByRole('button', { name: 'Overview' });
  await waitFor(() => expect(hub.streams).toHaveLength(1));
  act(() => hub.streams[0]!.push('event: session-ended\ndata: {}\n\n'));
  expect(await screen.findByText(/This device’s access has ended/)).toBeTruthy();
  expect(hub.streams[0]!.aborted).toBe(true);
  expect(instance.getState()).toMatchObject({ auth: 'expired', device: null, board: null, registry: null, streamAlive: false });
  expect(Object.keys(localStorage).filter((k) => k.startsWith('ym-offline:v1:'))).toEqual([]);
});

test('offline PWA startup boots from device-scoped storage, queues safe actions, replays on reconnect, and wipes on revocation', async () => {
  localStorage.clear();
  // 1. Pair online so the scoped snapshot is persisted.
  const first = page(true);
  await screen.findByRole('button', { name: 'Overview' });
  await waitFor(() => expect(localStorage.getItem(`ym-offline:v1:device:${device.deviceId}:snapshot`)).toBeTruthy());
  first.instance.stop();

  // 2. Simulate an offline reload: every network request rejects.
  let online = false;
  let revoked = false;
  const hub = fakeHub();
  const calls: string[] = [];
  const offlineApi = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (!online) throw new TypeError('Failed to fetch');
    if (url === '/api/dashboard/session') {
      return revoked ? Response.json({ ok: false }, { status: 401 }) : Response.json({ ok: true, result: device });
    }
    return hub.fetch(url, { signal: init?.signal ?? undefined, body: typeof init?.body === 'string' ? init.body : undefined });
  });
  vi.stubGlobal('fetch', offlineApi);

  const offlineStore = new HubStore(null, localStorage, 'device');
  store = offlineStore;
  offlineStore.start();
  const view = render(<HubContext.Provider value={offlineStore}><App /></HubContext.Provider>);

  // Boots cleanly from device-scoped snapshot instead of blocking on the unavailable gate.
  await waitFor(() => expect(offlineStore.getState()).toMatchObject({ auth: 'ok', offlineCached: true, device }));
  expect(offlineStore.getState().board).toBeTruthy();

  // Unsafe actions (approve / stop) cannot be queued offline; safe actions queue and appear in the UI.
  expect(() => offlineStore.queueAction('task.control', { id: 't-1', action: 'approve' }, 'Approve')).toThrow(/live connection/i);
  expect(() => offlineStore.queueAction('task.control', { id: 't-1', action: 'stop' }, 'Stop')).toThrow(/live connection/i);
  act(() => {
    offlineStore.queueAction('fleet.pause', { projectId: null, stopRunning: false, by: 'dashboard' }, 'Pause every project');
  });
  expect(await screen.findByText(/1 action queued for reconnect/i)).toBeTruthy();
  expect(screen.getByText('Pause every project')).toBeTruthy();
  expect(localStorage.getItem(`ym-offline:v1:device:${device.deviceId}:queue`)).toContain('Pause every project');

  // 3. Reconnect: session re-verifies first, then queued action replays automatically and clears from storage.
  online = true;
  await act(async () => { await offlineStore.refresh(); });
  await waitFor(() => expect(offlineStore.getState()).toMatchObject({ offlineCached: false, queuedActions: [] }));
  expect(calls).toContain('/api/dashboard/session');
  expect(calls).toContain('/api/rpc/fleet.pause');
  expect(localStorage.getItem(`ym-offline:v1:device:${device.deviceId}:queue`)).toBeNull();

  // 4. Revocation on reconnect wipes all device-scoped offline storage.
  view.unmount();
  offlineStore.stop();
  online = false;
  const second = new HubStore(null, localStorage, 'device');
  store = second;
  second.start();
  await waitFor(() => expect(second.getState().offlineCached).toBe(true));
  online = true;
  revoked = true;
  await act(async () => { await second.refresh(); });
  expect(second.getState()).toMatchObject({ auth: 'expired', device: null, offlineCached: false, board: null, queuedActions: [] });
  expect(Object.keys(localStorage).filter((k) => k.startsWith('ym-offline:v1:'))).toEqual([]);
});

const oneTime = 'ymdi_' + 'aB3-_'.repeat(6) + 'xy';
const openLink = (hash: string) => { location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); };

test('a scanned link leaves the address bar at once, fills the form and waits for the person', async () => {
  openLink('#pair=' + oneTime);
  expect(location.hash).toBe('');
  const { deviceApi, instance } = page();
  const code = await screen.findByLabelText<HTMLInputElement>('Your code');
  expect(code.value).toBe(oneTime);
  expect(screen.getByLabelText<HTMLInputElement>('Device name').value).toBe(suggestedDeviceName());
  await waitFor(() => expect(instance.getState().auth).toBe('missing'));
  expect(deviceApi.mock.calls.some(([url]) => url === '/api/dashboard/pair')).toBe(false);
  expect(JSON.stringify(localStorage)).not.toContain(oneTime);
  act(() => pairLink.forget());
});

test('a code from a link stays filled in after a failed try, and pairs once the relay knows it', async () => {
  localStorage.clear();
  const hub = fakeHub();
  let answer = () => Response.json({ ok: false, code: 'hub_offline', error: 'x' }, { status: 503 });
  const pairing = vi.fn(() => answer());
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => url === '/api/dashboard/session' ? Response.json({ ok: false }, { status: 401 })
    : url === '/api/dashboard/pair' ? pairing() : hub.fetch(url, { signal: init?.signal ?? undefined, body: typeof init?.body === 'string' ? init.body : undefined })));
  openLink('#pair=' + oneTime);
  store = new HubStore(null, localStorage, 'device');
  store.start();
  render(<HubContext.Provider value={store}><App /></HubContext.Provider>);
  const code = await screen.findByLabelText<HTMLInputElement>('Your code');
  fireEvent.change(screen.getByLabelText('Device name'), { target: { value: 'Phone' } });
  const press = () => userEvent.click(screen.getByRole('button', { name: 'Pair this device' }));
  await press();
  expect((await screen.findByRole('alert')).textContent).toMatch(/Your hub computer is offline\. It may be asleep/);
  expect(code.value).toBe(oneTime);

  // A code the relay has not heard of yet is refused like a wrong one, and the link is already gone from the address.
  answer = () => Response.json({ ok: false, error: 'That code did not work.' }, { status: 403 });
  await press();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('That code did not work.'));
  expect(code.value).toBe(oneTime);

  answer = () => Response.json({ ok: true, result: device });
  await press();
  await waitFor(() => expect(store!.getState().auth).toBe('ok'));
  expect(pairing).toHaveBeenCalledTimes(3);
  expect(pairLink.get()).toBeNull();
});

test('only a one-time code is taken from a link', () => {
  for (const hash of ['#pair=my-own-access-code', '#pair=', '#pair=' + oneTime + 'x']) {
    openLink(hash);
    expect(location.hash).toBe('');
    expect(pairLink.get()).toBeNull();
  }
  openLink('#/work');
  expect(location.hash).toBe('#/work');
  location.hash = '';
});

test('the page suggests a name for the device it runs on', () => {
  expect(suggestedDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Mobile/15E148 Safari', 5)).toBe('iPhone');
  expect(suggestedDeviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari', 5)).toBe('iPad');
  expect(suggestedDeviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari', 0)).toBe('Mac');
  expect(suggestedDeviceName('Mozilla/5.0 (Linux; Android 16; Pixel 10) Mobile Safari', 5)).toBe('Android phone');
  expect(suggestedDeviceName('Something else', 0)).toBe('');
});

test('nothing runs before the pairing code is out of the address', async () => {
  const sources = import.meta.glob<string>('../main.tsx', { query: '?raw', import: 'default', eager: true });
  expect(/^import .*$/m.exec(Object.values(sources)[0]!)?.[0]).toBe("import { pairLink } from '@/lib/pair-link';");
});

test('while the computer is away the page shows the saved board, its time and the computer\'s name', async () => {
  localStorage.clear();
  const first = page(true);
  first.hub.respond((m) => m === 'board.status' ? board({ machines: [{ name: 'studio.local (hub)', isHub: true, online: true, agents: [], running: 0, maxParallel: 1 }] }) : []);
  await act(async () => { await first.instance.refresh(); });
  await waitFor(() => expect(localStorage.getItem(`ym-offline:v1:device:${device.deviceId}:snapshot`)).toContain('studio.local'));
  first.instance.stop();
  document.body.innerHTML = '';
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false, code: 'hub_offline', error: 'x' }, { status: 503 })));
  store = new HubStore(null, localStorage, 'device');
  store.start();
  render(<HubContext.Provider value={store}><App /></HubContext.Provider>);
  expect(await screen.findByText('studio.local is offline')).toBeTruthy();
  expect(screen.getByText(/Not live: this is your board as of \d/)).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/this computer|ym doctor|private network/);
});

test('a paired device cannot add a machine; it says where to do that', async () => {
  location.hash = '#/system';
  const { hub } = page(true);
  hub.respond((m) => m === 'board.status' ? board() : m === 'events.since' ? [] : m === 'registry.list' ? registry([]) : { hubError: 'Unknown method' });
  try {
    const heading = await screen.findByRole('heading', { name: 'Add a machine' });
    expect(heading.parentElement!.textContent).toMatch(/Only the hub computer can add machines.*ym pair invite/);
    expect(screen.queryByRole('button', { name: 'Create join link' })).toBeNull();
    expect(hub.calls.some((c) => c.method === 'fleet.invite')).toBe(false);
  } finally { location.hash = ''; }
});
