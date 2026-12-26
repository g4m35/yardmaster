import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { board, fakeHub, registry, settle } from '@/test/fixtures';
import { LIVE_PING_MS } from './live';
import { HUB_QUIET_MS, HubStore, linkOf, POLL_MS } from './store';

/** What the relay does with one socket, seen from the page. */
class PageSocket extends EventTarget {
  static all: PageSocket[] = [];
  sent: string[] = [];
  closed = false;
  constructor(readonly url: string) { super(); PageSocket.all.push(this); }
  send(text: string) { this.sent.push(text); }
  close() { this.closed = true; }
  say(message: object) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
  drop(code: number) { this.dispatchEvent(Object.assign(new Event('close'), { code })); }
}

const device = { deviceId: 'fixture-device', label: 'My phone', expiresAt: 2_000_000_000_000 };
const hubMachine = { id: 'm-hub', name: 'studio.local (hub)', online: true, isHub: true, agents: [], running: 0, maxParallel: 2 };
let store: HubStore | undefined;

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  PageSocket.all = [];
  vi.stubGlobal('WebSocket', PageSocket);
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});
afterEach(() => { store?.stop(); store = undefined; vi.unstubAllGlobals(); });

async function paired({ live = true } = {}) {
  const hub = fakeHub((m) => m === 'board.status' ? board({ machines: [hubMachine] }) : m === 'events.since' ? [] : registry([]));
  const relay = { session: 200, code: 'hub_offline', expiresAt: device.expiresAt, checks: 0 };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== '/api/dashboard/session') return hub.fetch(url, { signal: init?.signal ?? undefined, body: typeof init?.body === 'string' ? init.body : undefined });
    relay.checks++;
    const headers: Record<string, string> = live ? { 'x-yardmaster-live': 'socket' } : {};
    if (relay.session === 200) return Response.json({ ok: true, result: { ...device, expiresAt: relay.expiresAt } }, { headers });
    return Response.json({ ok: false, code: relay.code, error: 'The relay says so.' }, { status: relay.session, headers });
  }));
  store = new HubStore(null, localStorage, 'device');
  store.start();
  await settle();
  return { hub, relay, store, socket: () => PageSocket.all.at(-1)!, boards: () => hub.calls.filter((c) => c.method === 'board.status').length };
}

test('behind a relay the page listens on a socket, and a relay that stops answering is noticed', async () => {
  const { store, socket } = await paired();
  expect(socket().url).toBe('ws://localhost:3000/api/live');
  expect(linkOf(store.getState())).toBe('stale');
  socket().say({ type: 'hello' }); await settle();
  expect(linkOf(store.getState())).toBe('live');
  await vi.advanceTimersByTimeAsync(LIVE_PING_MS);
  expect(socket().sent).toEqual(['{"type":"ping"}']);
  socket().dispatchEvent(new MessageEvent('message', { data: '{"type":"pong"}' }));
  await vi.advanceTimersByTimeAsync(20_000); await settle();
  expect(linkOf(store.getState())).toBe('live');
  await vi.advanceTimersByTimeAsync(16_000); await settle();
  expect(PageSocket.all[0]!.closed).toBe(true);
  expect(linkOf(store.getState())).toBe('stale');
  await vi.advanceTimersByTimeAsync(5000);
  expect(PageSocket.all.length).toBe(2);
});

test('a device on a private address keeps using the hub\'s own event stream', async () => {
  const { hub } = await paired({ live: false });
  expect(PageSocket.all).toHaveLength(0);
  expect(hub.streams).toHaveLength(1);
});

test('a network that blocks sockets falls back to the event stream', async () => {
  const { hub, socket } = await paired();
  for (let i = 0; i < 3; i++) { socket().drop(1006); await vi.advanceTimersByTimeAsync(25_000); await settle(); }
  expect(PageSocket.all).toHaveLength(3);
  expect(hub.streams).toHaveLength(1);
});

test('a hidden page closes its connection and catches up as soon as it is shown', async () => {
  const { store, socket, hub, boards } = await paired();
  socket().say({ type: 'hello' }); await settle();
  await vi.advanceTimersByTimeAsync(5000);
  setHidden(true); await settle();
  expect(socket().closed).toBe(true);
  const quiet = hub.calls.length, before = boards();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(hub.calls.length).toBe(quiet);
  expect(PageSocket.all).toHaveLength(1);
  setHidden(false); await vi.advanceTimersByTimeAsync(300); await settle();
  expect(PageSocket.all).toHaveLength(2);
  expect(boards()).toBe(before + 1);
  socket().say({ type: 'hello' }); await settle();
  expect(linkOf(store.getState())).toBe('live');
});

test('activity changes a task in place, and an answered question is no longer asked', async () => {
  const { store, socket, hub } = await paired();
  hub.respond((m) => m === 'board.status' ? board({ active: [{ id: 't-1', title: 'Work', status: 'running', lastActivity: 'says Which one?', asking: 'Which one?' }] }) : m === 'events.since' ? [] : registry([]));
  socket().say({ type: 'hello' }); await vi.advanceTimersByTimeAsync(5000); await settle();
  const calls = hub.calls.length;
  socket().say({ type: 'events', events: [], activity: [{ id: 't-1', text: 'edit src/a.ts' }, { id: 't-gone', text: 'edit' }], refresh: false }); await settle();
  expect(store.getState().board?.active[0]).toMatchObject({ lastActivity: 'edit src/a.ts', asking: null });
  socket().dispatchEvent(new MessageEvent('message', { data: 'not json' }));
  socket().say({ type: 'events', events: 'no', activity: [{ id: 1 }] }); await settle();
  expect(store.getState().board?.active).toHaveLength(1);
  expect(hub.calls.length).toBe(calls);
});

test('when nothing is heard from the hub the page asks for the board, and says which computer is away', async () => {
  const { store, socket, hub } = await paired();
  socket().say({ type: 'hello' }); await vi.advanceTimersByTimeAsync(5000); await settle();
  hub.respond(() => ({ httpStatus: 503 }));
  for (let gone = 0; gone < HUB_QUIET_MS; gone += 5000) {
    socket().dispatchEvent(new MessageEvent('message', { data: '{"type":"pong"}' }));
    await vi.advanceTimersByTimeAsync(5000);
  }
  await settle();
  expect(linkOf(store.getState())).toBe('offline');
  expect(store.getState().boardError).toMatch(/^studio\.local is not answering/);
  expect(store.getState().board).not.toBeNull();
});

test('while the hub stays away the page asks less and less, and one answer brings everything back', async () => {
  const { store, socket, hub } = await paired();
  socket().say({ type: 'hello' }); await vi.advanceTimersByTimeAsync(5000); await settle();
  hub.respond(() => ({ httpStatus: 503 }));
  socket().say({ type: 'hub', online: false }); await settle();
  expect(store.getState()).toMatchObject({ problem: 'hub_disconnected' });
  expect(store.getState().boardError).toMatch(/studio\.local is offline\. It may be asleep/);
  const from = hub.calls.length;
  const minute = async () => { for (let i = 0; i < 6; i++) {
    await vi.advanceTimersByTimeAsync(10_000);
    socket().dispatchEvent(new MessageEvent('message', { data: '{"type":"pong"}' }));
  } };
  await minute();
  expect(hub.calls.length - from).toBe(6);
  await minute();
  expect(hub.calls.length - from).toBe(8);
  hub.respond((m) => m === 'board.status' ? board() : m === 'events.since' ? [] : registry([]));
  socket().say({ type: 'hub', online: true }); await settle();
  expect(linkOf(store.getState())).toBe('live');
});

test('a first visit while the computer is away keeps trying, and opens by itself', async () => {
  const hub = await paired();
  hub.store.stop();
  localStorage.clear();
  hub.relay.session = 503;
  const page = store = new HubStore(null, localStorage, 'device');
  page.start(); await settle();
  expect(page.getState()).toMatchObject({ auth: 'unavailable', problem: 'hub_offline' });
  const seen = new Set<string>();
  page.subscribe(() => seen.add(page.getState().auth));
  await vi.advanceTimersByTimeAsync(POLL_MS); await settle();
  expect([...seen], 'the message does not blink while it tries').toEqual(['unavailable']);
  hub.relay.session = 200;
  await vi.advanceTimersByTimeAsync(POLL_MS); await settle();
  expect(page.getState().auth).toBe('ok');
});

test('a page left open asks for its session once a day and keeps the later end', async () => {
  const { store, socket, relay } = await paired();
  relay.expiresAt = device.expiresAt + 1000;
  const beat = async (ms: number) => { for (let gone = 0; gone < ms; gone += 10_000) {
    socket().say({ type: 'events', events: [], activity: [], refresh: gone % 60_000 === 0 });
    await vi.advanceTimersByTimeAsync(10_000);
  } };
  socket().say({ type: 'hello' });
  await beat(3600_000);
  expect(relay.checks).toBe(1);
  vi.setSystemTime(Date.now() + 24 * 3600_000);
  await beat(3600_000);
  expect(relay.checks).toBe(2);
  expect(store.getState().device?.expiresAt).toBe(device.expiresAt + 1000);
  expect(localStorage.getItem('ym-offline:v1:last-device')).toContain(String(device.expiresAt + 1000));
});
