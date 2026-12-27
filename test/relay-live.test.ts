import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { build } from 'esbuild';
import { RELAY_ORIGIN, startRelay, type Relay } from './relay-harness.ts';
import { sandbox } from './helpers.ts';
import { buildMethods, type HubHooks } from '../src/api.ts';
import { ensureCloudConfig } from '../src/cloud-config.ts';
import { Coordinator } from '../src/coordinator.ts';
import { DashboardSessions } from '../src/dashboard-session.ts';
import { openDb } from '../src/db.ts';
import { RelayFeed } from '../src/event-stream.ts';
import { CloudRelayClient } from '../src/relay-client.ts';

/**
 * The whole path of the dashboard link in one process: the real hub client and its database, the real relay, and the
 * page's real store. Only the network and the clock are stand-ins.
 */

const root = fileURLToPath(new URL('..', import.meta.url));

interface PageState {
  auth: string; streamAlive: boolean; offlineCached: boolean; boardError: string | null; problem: string | null; boardAt: number | null;
  device: { deviceId: string; expiresAt: number } | null;
  board: { active: { id: string; lastActivity?: string | null }[] } | null;
  feed: { id: number; message: string }[];
}
interface Page {
  getState(): PageState; start(): void; stop(): void; subscribe(listener: () => void): () => void;
  pairDevice(code: string, label: string): Promise<void>; signOutDevice(): Promise<void>;
}
type PageModule = { HubStore: new (token: null, storage: object, mode: 'device') => Page; linkOf(state: PageState): string };

let bundled: Promise<PageModule> | null = null;
/** The page's own source, which Node cannot load directly: it uses the bundler's import paths. */
const pageModule = () => bundled ??= build({ entryPoints: [join(root, 'dashboard/src/lib/store.ts')], bundle: true, write: false, format: 'esm' })
  .then(async (out) => await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.contents).toString('base64')) as PageModule);

const memory = () => {
  const map = new Map<string, string>();
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); },
    get length() { return map.size; }, key: (i: number) => [...map.keys()][i] ?? null };
};

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve)); };

async function link(t: TestContext) {
  const { HubStore, linkOf } = await pageModule();
  const box = sandbox();
  ensureCloudConfig(RELAY_ORIGIN);
  const native = { fetch: globalThis.fetch, Response: globalThis.Response, WebSocket: globalThis.WebSocket };
  const relay = await startRelay();
  const document = Object.assign(new EventTarget(), { hidden: false });
  Object.assign(globalThis, { document, location: new URL(RELAY_ORIGIN + '/'), window: new EventTarget(),
    fetch: (url: string, init: RequestInit) => {
      if (network.down) return Promise.reject(new TypeError('Failed to fetch'));
      const answer = relay.fetch(url, init);
      // The browser gives up on a request its page no longer wants.
      return new Promise((resolve, reject) => { init.signal?.addEventListener('abort', () => reject(init.signal!.reason)); answer.then(resolve, reject); });
    },
    // The hub client reads the constants of the same class the page constructs.
    WebSocket: Object.assign(function PageSocket(url: string) { return relay.openPage(url); }, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }) });
  const network = { down: false };
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });

  const db = openDb(join(box.home, 'y.db'));
  const coord = new Coordinator(db);
  const sessions = new DashboardSessions(db);
  const methods = buildMethods(coord, {} as HubHooks);
  let client: CloudRelayClient | null = null;
  const startHub = () => {
    client = new CloudRelayClient({ sessions, methods, feed: new RelayFeed(db), openSocket: (url) => relay.openHub(url) });
    client.start();
    return client;
  };
  startHub();
  await settle();
  const storage = memory();
  const pages: Page[] = [];
  const openPage = () => { const page = new HubStore(null, storage, 'device'); pages.push(page); page.start(); return page; };

  /** Moves the clock in small steps, so every timer and answer happens in its own time. */
  const pass = async (ms: number, step = 500) => {
    for (let gone = 0; gone < ms; gone += step) { t.mock.timers.tick(step); await settle(); }
  };
  t.after(() => { for (const page of pages) page.stop(); client?.stop(); db.close(); Object.assign(globalThis, native); });
  return { box, relay, coord, sessions, storage, document, network, linkOf, startHub, openPage, pass, hub: () => client!,
    pair: async (page: Page) => { await page.pairDevice(sessions.invite().code, 'Phone').catch(() => undefined); await settle(); } };
}

/** Pairs a page the way a person does, after the hub told the relay about the code. */
async function pairedPage(l: Awaited<ReturnType<typeof link>>): Promise<Page> {
  const page = l.openPage();
  await settle();
  const { code } = l.sessions.invite();
  l.hub().syncCodes();
  await settle();
  await page.pairDevice(code, 'Phone');
  await settle();
  await l.pass(1000);
  return page;
}

const reads = (relay: Relay) => relay.requests.filter((path) => path.startsWith('/api/'));

test('an agent\'s latest activity and new events reach a page behind the relay, without a request for each', async (t) => {
  const l = await link(t);
  const page = await pairedPage(l);
  assert.equal(l.linkOf(page.getState()), 'live');
  const project = await l.coord.registerProject(l.box.repo);
  l.coord.addTasks(project.id, [{ title: 'Fix the login page', prompt: 'Fix it', agent: 'mock' }], 'test');
  const { task } = l.coord.claimNext({ machineId: 'm1', agents: ['mock'], repos: { [project.id]: l.box.repo }, runningByAgent: {} })!;
  const run = l.coord.startRun(task, 'm1', 'mock', null, '/log');
  await l.pass(6000);
  assert.ok(page.getState().board!.active.some((a) => a.id === task.id), 'the new task is on the board');
  assert.ok(page.getState().feed.some((e) => /Fix the login page/.test(e.message)), 'and in the activity feed');

  const before = reads(l.relay).length;
  l.coord.updateRun(run.id, { last_activity: 'edit src/login.ts' });
  await l.pass(2500);
  assert.equal(page.getState().board!.active.find((a) => a.id === task.id)!.lastActivity, 'edit src/login.ts');
  assert.equal(reads(l.relay).length, before, 'the activity arrived with the stream');
});

test('an idle page stays live for an hour with few requests, and a hidden one makes none', async (t) => {
  const l = await link(t);
  const page = await pairedPage(l);
  let flips = 0, was = l.linkOf(page.getState());
  page.subscribe(() => { const now = l.linkOf(page.getState()); if (now !== was) { flips++; was = now; } });
  let from = reads(l.relay).length;
  const woken = l.relay.hub.woken, messages = l.relay.hub.messages;
  for (let minute = 0; minute < 60; minute++) { await l.pass(60_000, 1000); l.relay.hub.sleep(); }
  const perHour = reads(l.relay).length - from;
  t.diagnostic(`idle visible page: ${perHour} requests an hour; relay woken ${l.relay.hub.woken - woken} times, ${l.relay.hub.messages - messages} hub messages`);
  assert.equal(flips, 0, 'the badge never flips');
  assert.equal(l.linkOf(page.getState()), 'live');
  assert.ok(Date.now() - page.getState().boardAt! < 40_000, 'the board is current');
  assert.ok(perHour <= 260, `${perHour} requests an hour`);

  l.document.hidden = true;
  l.document.dispatchEvent(new Event('visibilitychange'));
  await l.pass(5000);
  from = reads(l.relay).length;
  const asleep = l.relay.hub.woken;
  await l.pass(20 * 60_000, 1000);
  assert.equal(reads(l.relay).length, from);
  assert.equal(l.relay.hub.woken, asleep, 'nobody is watching, so the relay sleeps through every ping');
  l.coord.event(null, null, 'info', 'fixture', 'Happened while hidden');
  l.document.hidden = false;
  l.document.dispatchEvent(new Event('visibilitychange'));
  await l.pass(5000);
  assert.equal(l.linkOf(page.getState()), 'live');
  assert.ok(page.getState().feed.some((e) => e.message === 'Happened while hidden'), 'it catches up when shown');
});

test('constant events cost at most one board read every four seconds', async (t) => {
  const l = await link(t);
  await pairedPage(l);
  await l.pass(5000);
  const from = l.relay.requests.length;
  for (let s = 0; s < 60; s++) { l.coord.event(null, null, 'info', 'fixture', `event ${s}`); await l.pass(1000); }
  const boards = l.relay.requests.slice(from).filter((path) => path === '/api/rpc/board.status').length;
  assert.ok(boards >= 12 && boards <= 16, `${boards} board reads in a minute`);
});

test('a revoked device loses its open page within seconds and hears nothing more', async (t) => {
  const l = await link(t);
  const page = await pairedPage(l);
  l.sessions.revoke(page.getState().device!.deviceId);
  l.coord.event(null, null, 'info', 'fixture', 'After the device was removed');
  await l.pass(3000);
  assert.equal(page.getState().auth, 'expired');
  assert.equal(page.getState().board, null);
  const everything = l.relay.hub.sockets.flatMap((s) => s.sent).join('');
  assert.ok(!everything.includes('After the device was removed'));
});

test('the page shows the saved board when the computer is away, says so, and recovers by itself', async (t) => {
  const l = await link(t);
  const first = await pairedPage(l);
  l.hub().stop();
  await settle();
  assert.equal(l.linkOf(first.getState()), 'offline', 'an open page hears at once');
  assert.equal(first.getState().problem, 'hub_disconnected');
  assert.ok(first.getState().board);
  first.stop();

  const page = l.openPage();
  await settle();
  assert.deepEqual([page.getState().auth, page.getState().offlineCached, page.getState().problem], ['ok', true, 'hub_offline']);
  assert.equal(l.linkOf(page.getState()), 'offline');
  assert.ok(page.getState().board, 'the last saved board is shown');
  const res = await l.relay.fetch('/api/dashboard/session');
  const body = await res.json() as Record<string, unknown>;
  assert.equal(res.status, 503);
  assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'ok'], 'the relay tells no details of the hub');

  l.startHub();
  await l.pass(12_000);
  assert.equal(l.linkOf(page.getState()), 'live');
  assert.equal(page.getState().offlineCached, false);
});

test('a page left open while the hub restarts is live again without asking over and over', async (t) => {
  const l = await link(t);
  const page = await pairedPage(l);
  l.hub().stop();
  await l.pass(3000);
  const from = l.relay.requests.length;
  l.startHub();
  await l.pass(500);
  assert.equal(page.getState().boardError, null, 'the relay announces the hub');
  assert.ok(l.relay.requests.length - from <= 4);
  l.coord.event(null, null, 'info', 'fixture', 'After the restart');
  await l.pass(3000);
  assert.ok(page.getState().feed.some((e) => e.message === 'After the restart'));
});

test('a connection that dies without a word is replaced, and the page stays live', async (t) => {
  const l = await link(t);
  const page = await pairedPage(l);
  const tunnel = l.relay.hub.sockets.find((s) => s.tags.includes('hub'))!;
  // The connection drops without a word on both ends.
  tunnel.dead = tunnel.peer.dead = true;
  await l.pass(20_000);
  assert.equal(l.hub().status().connected, true);
  await l.pass(100_000, 1000);
  assert.equal(l.hub().status().connected, true, 'the hub noticed the missing answer and connected again');
  assert.equal(l.linkOf(page.getState()), 'live');
  assert.equal(l.relay.hub.sockets.filter((s) => s.tags.includes('hub') && !s.dead).length, 1);
});

test('a computer that falls asleep shows as offline within two minutes, and as soon as it is asked for', async (t) => {
  const l = await link(t);
  const page = await pairedPage(l);
  const tunnel = l.relay.hub.sockets.find((s) => s.tags.includes('hub'))!;
  tunnel.dead = tunnel.peer.dead = true;
  l.hub().stop();
  await l.pass(110_000, 1000);
  assert.equal(l.linkOf(page.getState()), 'offline');
  const answer = await l.relay.fetch('/api/rpc/board.status', { method: 'POST', body: '{}' });
  assert.equal(answer.status, 503, 'at once: nothing waits for a computer that is asleep');
  assert.equal((await answer.json() as { code: string }).code, 'hub_offline');
  l.startHub();
  await l.pass(35_000, 1000);
  assert.equal(l.linkOf(page.getState()), 'live');
});

test('a woken computer connects again at once instead of waiting for its old connection', async (t) => {
  const l = await link(t);
  await pairedPage(l);
  const tunnels = () => l.relay.hub.sockets.filter((s) => s.tags.includes('hub'));
  const [old] = tunnels();
  old!.dead = old!.peer.dead = true;
  t.mock.timers.setTime(Date.now() + 8 * 3600_000);
  await l.pass(2500);
  assert.equal(l.hub().status().connected, true);
  assert.ok(tunnels().some((s) => s !== old));
});

test('a paired phone in daily use stays paired past 30 days, with its cookie renewed', async (t) => {
  const l = await link(t);
  const page = await pairedPage(l);
  const cookie = l.relay.cookie, paired = page.getState().device!.expiresAt;
  page.stop();
  for (let day = 5; day <= 40; day += 5) {
    t.mock.timers.setTime(1_800_000_000_000 + day * 86_400_000);
    await l.pass(3000);
    const res = await l.relay.fetch('/api/dashboard/session');
    assert.equal(res.status, 200, `day ${day}`);
    assert.match(res.headers.get('set-cookie')!, /; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  }
  assert.equal(l.relay.cookie, cookie, 'the token stays the same');
  const again = l.openPage();
  await l.pass(1000);
  assert.ok(again.getState().device!.expiresAt > paired);
});

test('signing out while the computer is away says so and keeps the device paired; it works once the computer is back', async (t) => {
  const l = await link(t);
  const page = await pairedPage(l);
  const { deviceId } = page.getState().device!;
  l.hub().stop();
  await settle();
  const cookie = l.relay.cookie;
  await assert.rejects(page.signOutDevice(), /while your hub computer is away.*ym dashboard revoke/);
  assert.equal(l.relay.cookie, cookie, 'the browser keeps the session, so signing out can be tried again');
  assert.equal(page.getState().auth, 'ok');
  assert.equal(l.sessions.active(deviceId), true);

  l.startHub();
  await l.pass(3000);
  await page.signOutDevice();
  assert.equal(l.sessions.active(deviceId), false);
  assert.equal(l.relay.cookie, '');
  assert.equal(page.getState().auth, 'missing');
});

test('a code the relay has not heard of yet works on the next try', async (t) => {
  const l = await link(t);
  const page = l.openPage();
  await settle();
  const { code } = l.sessions.invite();
  await assert.rejects(page.pairDevice(code, 'Phone'), /That code did not work\. If you just made it, try again in a minute\./);
  l.hub().syncCodes();
  await settle();
  await page.pairDevice(code, 'Phone');
  assert.equal(page.getState().auth, 'ok');
});
