import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { HubStore } from '@/lib/store';
import { fakeHub } from '@/test/fixtures';
import { App } from './App';
import { HubContext } from './hub';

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
  const code = screen.getByLabelText<HTMLInputElement>('Pairing code');
  expect(deviceApi.mock.calls.every(([url]) => url === '/api/dashboard/session')).toBe(true);
  fireEvent.change(name, { target: { value: 'My phone' } });
  fireEvent.change(code, { target: { value: 'invalid-invite' } });
  await userEvent.click(screen.getByRole('button', { name: 'Pair device' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Enter a new code.');
  expect(code.value).toBe('');
  fireEvent.change(code, { target: { value: 'fixture-invite' } });
  await userEvent.click(screen.getByRole('button', { name: 'Pair device' }));
  expect(await screen.findByRole('button', { name: 'New AI task' })).toBeTruthy();
  expect(instance.getState().device).toEqual(device);
  const rpc = deviceApi.mock.calls.find(([url]) => url === '/api/rpc/board.status');
  expect(rpc?.[1]).toMatchObject({ credentials: 'same-origin', headers: { 'x-yardmaster-device': device.deviceId } });
  expect(new Headers(rpc?.[1]?.headers).has('authorization')).toBe(false);
  expect(localStorage.getItem('ym-token')).toBeNull();
  expect(JSON.stringify(localStorage)).not.toContain('fixture-invite');

  await userEvent.click(screen.getByRole('button', { name: 'Paired device' }));
  expect(await screen.findByText('My phone')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(await screen.findByRole('heading', { name: 'Pair this device' })).toBeTruthy();
  expect(instance.getState()).toMatchObject({ auth: 'missing', device: null, board: null, registry: null, detail: null, feed: [] });
  expect(deviceApi.mock.calls.some(([url, options]) => url === '/api/dashboard/session' && options?.method === 'DELETE')).toBe(true);
});

test('restored cookie session loses its read state as soon as the event stream revokes it', async () => {
  const { hub, instance } = page(true);
  await screen.findByRole('button', { name: 'New AI task' });
  await waitFor(() => expect(hub.streams).toHaveLength(1));
  act(() => hub.streams[0]!.push('event: session-ended\ndata: {}\n\n'));
  expect(await screen.findByText(/Your device access ended/)).toBeTruthy();
  expect(hub.streams[0]!.aborted).toBe(true);
  expect(instance.getState()).toMatchObject({ auth: 'expired', device: null, board: null, registry: null, streamAlive: false });
});
