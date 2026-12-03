import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { board, detail, entry, fakeHub, registry, settle } from '@/test/fixtures';
import { HubStore, linkOf, POLL_MS, RECONNECT_MS, STALE_AFTER_MS } from './store';

function memory(token: string | null = 'disposable-test-token') {
  const map = new Map<string, string>(token ? [['ym-token', token]] : []);
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); } };
}

let stores: HubStore[] = [];
const make = (storage = memory()) => { const s = new HubStore(storage.getItem('ym-token'), storage); stores.push(s); return s; };
beforeEach(() => { vi.useFakeTimers(); Object.defineProperty(document, 'hidden', { configurable: true, value: false }); });
afterEach(() => { for (const s of stores) s.stop(); stores = []; vi.unstubAllGlobals(); });

describe('snapshots', () => {
  test('a burst of events reads one snapshot pair, with one trailing pair after it', async () => {
    let release!: (v: unknown) => void;
    const hub = fakeHub((m) => m === 'board.status' ? new Promise((r) => { release = r; }) : registry());
    const store = make();
    const first = store.refresh();
    for (let i = 0; i < 50; i++) { store.scheduleRefresh(); void store.refresh(); }
    expect(hub.calls.filter((c) => c.method === 'registry.list')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(250);
    release(board()); await first;
    hub.respond((m) => m === 'board.status' ? board() : registry());
    await vi.advanceTimersByTimeAsync(250);
    expect(hub.calls.filter((c) => c.method === 'board.status')).toHaveLength(2);
    expect(hub.calls.filter((c) => c.method === 'registry.list')).toHaveLength(2);
  });

  test('a snapshot for a project the owner has left is dropped, and every-project reads omit the registry scope', async () => {
    let release!: (v: unknown) => void;
    const hub = fakeHub((m) => m === 'board.status' ? new Promise((r) => { release = r; }) : m === 'events.since' ? [] : registry());
    const store = make();
    const first = store.refresh();
    store.setProject('p-two');
    release(board()); await first;
    expect(store.getState().board).toBeNull();
    hub.respond((m) => m === 'board.status' ? board({ projects: [{ id: 'p-two', name: 'Other' }] }) : m === 'events.since' ? [] : registry([]));
    await vi.advanceTimersByTimeAsync(250); await settle();
    const reads = hub.calls.filter((c) => c.method === 'registry.list').map((c) => c.params);
    expect(reads[0]).toEqual({});
    expect(reads.at(-1)).toEqual({ projectId: 'p-two' });
    expect(store.getState().board?.projects[0]?.id).toBe('p-two');
  });

  test('a registry failure keeps the last list and says so; the board still updates', async () => {
    const hub = fakeHub((m) => m === 'board.status' ? board() : registry([entry()]));
    const store = make();
    await store.refresh();
    hub.respond((m) => { if (m === 'registry.list') throw new Error('Fixture offline'); return board({ spentToday: 2 }); });
    await store.refresh();
    expect(store.getState().registry?.entries).toHaveLength(1);
    expect(store.getState().registryError).toMatch(/Cannot reach your hub/);
    expect(store.getState().board?.spentToday).toBe(2);
  });

  test('changing project cancels a task that was still opening', async () => {
    let finish!: (v: unknown) => void;
    fakeHub((m) => m === 'task.get' ? new Promise((r) => { finish = r; }) : m === 'events.since' ? [] : board());
    const store = make();
    store.openTask('t-one');
    store.setProject('p-two');
    finish(detail()); await settle();
    expect(store.getState().detail).toBeNull();
  });

  test('a late answer for a task the owner moved away from never replaces the newer one', async () => {
    let old!: (v: unknown) => void;
    fakeHub((m, p) => m === 'task.get' && p.id === 't-old' ? new Promise((r) => { old = r; }) : m === 'task.get' ? detail(String(p.id)) : board());
    const store = make();
    store.openTask('t-old');
    store.openTask('t-new');
    await settle();
    old(detail('t-old')); await settle();
    expect(store.getState().detail?.id).toBe('t-new');
    expect(store.getState().detail?.data?.task.id).toBe('t-new');
  });
});

describe('access', () => {
  test('an expired key is forgotten and the page stops asking, without a reload loop', async () => {
    const hub = fakeHub(() => ({ httpStatus: 401 }));
    const storage = memory();
    const store = make(storage);
    await store.refresh();
    expect(storage.map.has('ym-token')).toBe(false);
    expect(store.getState().auth).toBe('expired');
    const calls = hub.calls.length;
    await store.refresh();
    expect(hub.calls.length).toBe(calls);
  });

  test('without a key nothing is requested', async () => {
    const hub = fakeHub();
    const store = make(memory(null));
    store.start();
    await settle();
    expect(store.getState().auth).toBe('missing');
    expect(hub.fetch).not.toHaveBeenCalled();
  });
});

describe('live, stale and offline', () => {
  test('an event missed by the stream appears after one poll and is not duplicated on reconnect', async () => {
    const event = (id: number) => ({ id, ts: Date.now(), project_id: 'p-one', task_id: 't-test',
      level: 'info', kind: 'task.created', message: 'Queued task ' + id, data: null });
    const events = [event(1)];
    const hub = fakeHub((method, params) => method === 'events.since'
      ? events.filter((e) => e.id > Number(params.after))
      : method === 'board.status' ? board() : registry([]));
    const store = make();
    store.start();
    await settle();
    events.push(event(2));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await settle();
    expect(hub.calls.filter((c) => c.method === 'events.since').at(-1)?.params.after).toBe(1);
    expect(store.getState().feed.map((e) => e.id)).toEqual([2, 1]);
    expect(store.getState().feedAt).not.toBeNull();
    hub.streams[0]!.push('data: ' + JSON.stringify([events[1]]) + '\n\n');
    await settle();
    expect(store.getState().feed.map((e) => e.id)).toEqual([2, 1]);
  });

  test('live only once bytes arrive; silence turns it stale, polling resumes, and the stream reconnects', async () => {
    const hub = fakeHub();
    const store = make();
    store.start();
    await settle();
    // Headers alone are not live.
    expect(hub.streams).toHaveLength(1);
    expect(linkOf(store.getState())).not.toBe('live');
    hub.streams[0]!.push('event: hello\ndata: {"last":0}\n\n');
    await settle();
    expect(linkOf(store.getState())).toBe('live');
    // Keepalives keep it live.
    for (let i = 0; i < 10; i++) { await vi.advanceTimersByTimeAsync(700); hub.streams[0]!.push(': keepalive\n\n'); await settle(); }
    expect(linkOf(store.getState())).toBe('live');
    // A buffering proxy: no bytes for five seconds.
    const before = hub.calls.filter((c) => c.method === 'board.status').length;
    await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + 1000); await settle();
    expect(store.getState().streamAlive).toBe(false);
    expect(linkOf(store.getState())).toBe('stale');
    expect(hub.streams[0]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(RECONNECT_MS); await settle();
    expect(hub.streams).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(POLL_MS); await settle();
    expect(hub.calls.filter((c) => c.method === 'board.status').length).toBeGreaterThan(before);
  });

  test('a stopped hub reads as offline within seconds, and recovers when it answers again', async () => {
    const hub = fakeHub();
    const store = make();
    store.start();
    await settle();
    hub.streams[0]!.push('event: hello\ndata: {}\n\n'); await settle();
    expect(linkOf(store.getState())).toBe('live');
    hub.respond(() => new Error('down'));
    hub.setStream(503);
    hub.streams[0]!.fail(); await settle();
    expect(linkOf(store.getState())).toBe('offline');
    expect(store.getState().boardError).toMatch(/Cannot reach your hub/);
    // Still showing the last board, marked by the offline link.
    expect(store.getState().board).not.toBeNull();
    hub.respond((m) => m === 'board.status' ? board() : registry([]));
    hub.setStream(200);
    await vi.advanceTimersByTimeAsync(RECONNECT_MS); await settle();
    hub.streams.at(-1)!.push(': keepalive\n\n'); await settle();
    await vi.advanceTimersByTimeAsync(250); await settle();
    expect(linkOf(store.getState())).toBe('live');
    expect(store.getState().boardError).toBeNull();
  });

  test('fallback polling stops while live, resumes when the stream drops, and pauses while the page is hidden', async () => {
    const hub = fakeHub();
    const store = make();
    store.start(); await settle();
    hub.streams[0]!.push(': keepalive\n\n'); await settle();
    // Invalidation events from the hub refresh machine and session changes.
    const calls = hub.calls.length;
    hub.streams[0]!.push('event: refresh\ndata: {}\n\n'); await settle();
    await vi.advanceTimersByTimeAsync(250); await settle();
    expect(hub.calls.length).toBe(calls + 2);
    hub.streams[0]!.end(); await settle();
    const fallback = hub.calls.filter((c) => c.method === 'board.status').length;
    // Reconnect attempts never postpone the ten-second read.
    hub.setStream(503);
    await vi.advanceTimersByTimeAsync(POLL_MS + 50); await settle();
    expect(hub.calls.filter((c) => c.method === 'board.status').length).toBeGreaterThan(fallback);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    const snapshots = () => hub.calls.filter((c) => c.method === 'board.status').length;
    const hidden = hub.calls.length;
    const whileHidden = snapshots();
    store.scheduleRefresh();
    await vi.advanceTimersByTimeAsync(POLL_MS * 2); await settle();
    expect(snapshots()).toBe(whileHidden);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(250); await settle();
    expect(hub.calls.length).toBeGreaterThan(hidden);
  });

  test('events arrive newest first, only for the project in view', async () => {
    const hub = fakeHub((m) => m === 'events.since' ? [{ id: 1, ts: 1, level: 'info', message: 'Old', project_id: 'p-one' }] : board());
    const storage = memory(); storage.setItem('ym-project', 'p-one');
    const store = make(storage);
    store.start(); await settle();
    hub.streams[0]!.push('data: ' + JSON.stringify([{ id: 2, ts: 2, level: 'info', message: 'Mine', project_id: 'p-one' }, { id: 3, ts: 3, level: 'info', message: 'Other', project_id: 'p-two' }, { id: 4, ts: 4, level: 'info', message: 'Hub', project_id: null }]) + '\n\n');
    await settle();
    expect(store.getState().feed.map((e) => e.message)).toEqual(['Hub', 'Mine', 'Old']);
    // The next connection resumes after the last event it saw.
    hub.streams[0]!.end(); await settle();
    await vi.advanceTimersByTimeAsync(RECONNECT_MS); await settle();
    expect(hub.fetch.mock.calls.at(-1)![0]).toBe('/api/stream?after=4');
  });
});

describe('the activity feed', () => {
  test('a reconnect hello still catches up after the prior stream ended mid-UTF-8', async () => {
    const hub = fakeHub((m) => m === 'events.since' ? [] : m === 'board.status' ? board() : registry([]));
    const store = make();
    const encode = new TextEncoder();
    const event = { id: 1, ts: 1, level: 'info', kind: 'task.created', message: 'Résumé task', project_id: 'p-one' };
    store.start(); await settle();
    hub.streams[0]!.push(encode.encode('data: [{"message":"é').slice(0, -1));
    await settle();
    hub.streams[0]!.end();
    await settle();
    hub.respond((m) => m === 'events.since' ? [event] : m === 'board.status' ? board() : registry([]));
    await vi.advanceTimersByTimeAsync(RECONNECT_MS);
    await settle();
    const stream = hub.streams[1]!;
    stream.push(encode.encode('event: hello\ndata: {"last":1}\n\n'));
    await settle();
    expect(store.getState().feed).toEqual([event]);
    stream.push(encode.encode('data: ' + JSON.stringify([event]) + '\n\n'));
    await settle();
    expect(store.getState().feed).toEqual([event]);
  });

  test('an event written after empty history and before the stream hello is fetched', async () => {
    const hub = fakeHub((m) => m === 'events.since' ? [] : m === 'board.status' ? board() : registry([]));
    const store = make();
    store.start(); await settle();
    const event = { id: 1, ts: 1, level: 'info', kind: 'task.created', message: 'New task', project_id: 'p-one' };
    hub.respond((m) => m === 'events.since' ? [event] : m === 'board.status' ? board() : registry([]));
    hub.streams[0]!.push('event: hello\ndata: {"last":1}\n\n');
    await settle();
    expect(linkOf(store.getState())).toBe('live');
    expect(store.getState().feed).toEqual([event]);
  });

  test('a failed history catch-up retries even while the stream receives new events', async () => {
    const hub = fakeHub((m) => m === 'events.since' ? [] : m === 'board.status' ? board() : registry([]));
    const store = make();
    store.start(); await settle();
    const event = { id: 1, ts: 1, level: 'info', kind: 'task.created', message: 'Missed task', project_id: 'p-one' };
    hub.respond((m) => m === 'events.since' ? { httpStatus: 500 } : m === 'board.status' ? board() : registry([]));
    hub.streams[0]!.push('event: hello\ndata: {"last":1}\n\n');
    await settle();
    expect(store.getState().feedError).toMatch(/HTTP 500/);
    const newer = { ...event, id: 2, message: 'Live task' };
    hub.streams[0]!.push('data: ' + JSON.stringify([newer]) + '\n\n');
    await settle();
    expect(store.getState().feedError).not.toBeNull();
    hub.respond((m) => m === 'events.since' ? [event, newer] : m === 'board.status' ? board() : registry([]));
    for (let elapsed = 0; elapsed < POLL_MS; elapsed += 1000) {
      hub.streams[0]!.push(': keepalive\n\n');
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(linkOf(store.getState())).toBe('live');
    expect(store.getState().feed).toEqual([newer, event]);
    expect(store.getState().feedError).toBeNull();
  });

  test('only the latest feed read answers, and events the stream delivered while it was out are kept', async () => {
    const reads: ((v: unknown) => void)[] = [];
    const hub = fakeHub((m) => m === 'events.since' ? new Promise((r) => reads.push(r)) : board());
    const storage = memory(); storage.setItem('ym-project', 'p-one');
    const store = make(storage);
    const ev = (id: number, message: string) => ({ id, ts: id, level: 'info', message, project_id: 'p-one' });
    const messages = () => store.getState().feed.map((e) => e.message);
    store.start(); await settle();
    // Away and back while the first read is still out: the first and the second are both older than the third.
    store.setProject('p-two');
    store.setProject('p-one');
    expect(reads).toHaveLength(3);
    reads[2]!([ev(1, 'Old'), ev(2, 'Newer')]); await settle();
    expect(messages()).toEqual(['Newer', 'Old']);
    reads[1]!([{ ...ev(9, 'Other project'), project_id: 'p-two' }]); await settle();
    reads[0]!([ev(1, 'Old')]); await settle();
    expect(messages()).toEqual(['Newer', 'Old']);
    // Once the stream is open, an event can arrive before the read that the project change started.
    await vi.advanceTimersByTimeAsync(0); await settle();
    store.setProject('p-two');
    store.setProject('p-one');
    hub.streams[0]!.push('data: ' + JSON.stringify([ev(3, 'Live')]) + '\n\n'); await settle();
    reads[4]!([ev(1, 'Old'), ev(2, 'Newer')]); await settle();
    expect(messages()).toEqual(['Live', 'Newer', 'Old']);
  });
});

describe('owner actions', () => {
  test('a stop is checked again at the moment of the click and refused for a record that went stale', async () => {
    const hub = fakeHub((m) => m === 'registry.list' ? registry([entry({ state: 'stale', capabilities: { inspect: true, requestStop: false } })]) : board());
    const store = make();
    await expect(store.requestStop('t-one')).rejects.toThrow(/no longer available/);
    expect(hub.controls()).toEqual([]);
    hub.respond((m) => m === 'registry.list' ? registry() : m === 'task.control' ? {} : board());
    await store.requestStop('t-one');
    expect(hub.controls()).toEqual([['t-one', 'stop']]);
  });

  test('the action project is the chosen one, or the only one', async () => {
    fakeHub((m) => m === 'board.status' ? board({ projects: [{ id: 'p-one', name: 'One' }] }) : registry([]));
    const store = make();
    await store.refresh();
    expect(store.actionProject).toBe('p-one');
    expect(store.scope).toBeNull();
  });
});
