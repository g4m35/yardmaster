import type { TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureCloudConfig } from '../src/cloud-config.ts';
import { loadConfig, resolveConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { fleetClient, joinFleet } from '../src/fleet-client.ts';
import { Hub, type HubOptions } from '../src/hub.ts';
import { parseJoinLink } from '../src/join-link.ts';
import { machineChannel } from '../src/machine-channel.ts';
import type { MachineUse } from '../src/machine-uses.ts';
import { paths } from '../src/paths.ts';
import { RELAY_PACE, Semaphore, type Pace } from '../src/runner.ts';
import { httpTransport } from '../src/transport.ts';
import { MachineSlots, WorkerLoop } from '../src/worker.ts';
import { WorkerHost } from '../src/worker-host.ts';
import { RELAY_ORIGIN, startRelay, type FakeSocket } from './relay-harness.ts';
import { sandbox, sh, until } from './helpers.ts';

/**
 * A hub, its relay and another computer in one process. The hub, its HTTP server, the relay, the encryption and the
 * computer's client are the real ones; only the network between them is in memory.
 */
export async function joinedWorld(t: TestContext, options: HubOptions = {}, config: Record<string, unknown> = {}) {
  const box = sandbox({ maxParallel: 1, review: { mode: 'never' }, worktree: { warmStart: 'off' }, disk: { minFreeGb: 0, maxWorktreesGb: null },
    cleanup: { auto: false, deleteMergedBranches: false }, ...config });
  ensureCloudConfig(RELAY_ORIGIN);
  const native = { WebSocket: globalThis.WebSocket, Response: globalThis.Response };
  const relay = await startRelay();
  const machines: FakeSocket[] = [];
  const net = { onMachine: null as ((ws: WebSocket) => void) | null };
  globalThis.WebSocket = Object.assign(function Socket(url: string) {
    if (url.includes('/relay/hub/')) return relay.openHub(url);
    const ws = relay.openMachine(url);
    net.onMachine?.(ws);
    return ws;
  }, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }) as unknown as typeof WebSocket;
  const hub = new Hub({ db: openDb(join(box.home, 'joined.db')), token: 'fixture-owner-only-token-000000000', machineId: 'm-hub', host: '127.0.0.1', port: 0,
    includeMock: false, tickMs: 150, quiet: true, ...options });
  await hub.start();
  const project = await hub.coord.registerProject(box.repo);
  await until(async () => (await hub.client['cloud.status']({})).machines, Boolean, 5000, 'the hub to reach its relay');
  t.after(async () => { await hub.stop(); hub.coord.db.close(); Object.assign(globalThis, native); });
  const invite = async (projectIds?: string[], may?: MachineUse[]) => {
    const made = await hub.client['fleet.invite']({ projectIds, may });
    if (!made.link) throw new Error(made.linkProblem ?? 'no link');
    return { ...made, ...parseJoinLink(made.link), link: made.link };
  };
  /** The other computer's copy of the project. */
  const clone = (name: string) => {
    const path = join(box.root, name);
    sh(box.root, 'git', ['clone', '-q', '--no-local', box.repo, path]);
    sh(path, 'git', ['config', 'user.name', name]);
    sh(path, 'git', ['config', 'user.email', `${name}@example.test`]);
    return path;
  };
  /** The relay's end of each open connection, where someone running the relay could interfere. */
  const wires = () => relay.hub.sockets.filter((ws) => ws.tags.includes('machine') && ws.readyState === 1);
  const tunnel = () => relay.hub.sockets.find((ws) => ws.tags.includes('hub') && ws.readyState === 1)!;
  /** The hub's connection to the relay goes away, as with a restart or a Wi-Fi change. It comes back by itself. */
  const cut = () => { const { peer } = tunnel(); peer.close(1006); peer.onClose!(1006); };
  /** The same, but the relay's side hears nothing of it and goes on listing the connection. */
  const cutUnnoticed = () => { const end = tunnel(), { peer } = end; end.dead = true; peer.readyState = 3; peer.onClose!(1006); };
  /**
   * A bad network: the hub's connection breaks each time this much went one way, with what was under way. Counts
   * everything that was sent that way, also what got lost.
   */
  const breakEvery = (bytes: number, way: 'to the hub' | 'from the hub') => {
    const seen = { sent: 0, breaks: 0, stop: () => { relay.hub.onAccept = null; const now = tunnel() as FakeSocket | undefined; if (now) watch(now, null); } };
    const watch = (ws: FakeSocket, limit: number | null) => {
      const end = way === 'to the hub' ? ws : ws.peer;
      let here = 0, broken = false;
      end.alter = limit === null ? null : (data) => {
        seen.sent += data.byteLength;
        here += data.byteLength;
        if (here <= limit) return [data];
        if (!broken) { broken = true; seen.breaks++; queueMicrotask(() => { if (ws.readyState === 1) { ws.peer.close(1006); ws.peer.onClose!(1006); } }); }
        return [];
      };
    };
    relay.hub.onAccept = (ws) => { if (ws.tags.includes('hub')) watch(ws, bytes); };
    watch(tunnel(), bytes);
    return seen;
  };
  return { ...box, cut, cutUnnoticed, breakEvery, relay, hub, project, invite, clone, wires, tunnel, net, machines };
}

/** Another hub process on the same data, once the one before has stopped. */
export async function nextHub(w: World, options: HubOptions = {}): Promise<Hub> {
  const next = new Hub({ db: w.hub.coord.db, token: 'fixture-owner-only-token-000000000', machineId: 'm-hub', host: '127.0.0.1', port: 0, includeMock: false, tickMs: 150, quiet: true, ...options });
  await next.start();
  return next;
}

export type World = Awaited<ReturnType<typeof joinedWorld>>;

/** Another computer that joined and works, as `ym worker` does it. */
export async function joinedComputer(t: TestContext, w: World, opts: { maxParallel?: number; repos?: Record<string, string>; freeGb?: () => number; pace?: Partial<Pace> } = {}) {
  const { hub, code, hubKey } = await w.invite();
  const machineId = 'm-far';
  const { projects: grants } = await joinFleet({ hub, code, hubKey, machineId });
  const repos = opts.repos ?? { [w.project.id]: w.clone('far') };
  const slots = new MachineSlots(), verifySlots = new Semaphore(1);
  const local = () => resolveConfig([loadConfig(), { worktreeRoot: join(w.root, 'far-worktrees'), maxParallel: opts.maxParallel ?? 1, ...(opts.freeGb ? { disk: { minFreeGb: opts.freeGb() } } : {}) }]);
  const said: string[] = [];
  const projects = grants.filter((g) => repos[g.identity.projectId]).map((g) => ({ name: g.name!, loop: new WorkerLoop({
    hub, client: fleetClient(hub, g.token, { hubKey }), machineId, name: 'far', repos: () => ({ [g.identity.projectId]: repos[g.identity.projectId]! }), agents: () => ['mock'],
    localConfig: local, transport: httpTransport(hub, g.token, machineId, hubKey), verifySlots, slots, pace: { ...RELAY_PACE, ...opts.pace }, partial: true,
  }) }));
  // The same connection the clients use, as `ym worker` does.
  const host = new WorkerHost({ projects, slots, channel: machineChannel(hub, hubKey), say: (line) => said.push(line) });
  host.start();
  t.after(() => host.stop());
  await until(() => w.hub.coord.getMachine(machineId), Boolean, 5000, 'the computer to report');
  return { host, projects, slots, said, repos, machineId, grants, hubUrl: hub, hubKey };
}

export const mock = (title: string, prompt: string, files: string[], more: object = {}) => ({ title, prompt, files, agent: 'mock', ...more });

// Large files over a bad network.

export const MB = 1024 * 1024;
export const FINISHED = 'refs/yardmaster/hub/yardmaster/integration';
export const keptFiles = () => (existsSync(paths.transfers()) ? readdirSync(paths.transfers()) : []);
/** The last answer goes out just before the hub tidies up. */
export const nothingKept = () => until(keptFiles, (names) => !names.length, 3_000, 'the kept files to go');
/** Compared as git's own checksum of the content, which reads all of it. */
export const blob = (repo: string, name: string) => sh(repo, 'git', ['rev-parse', name]);

/** Finished work on the hub that no copy has yet. */
export async function finishedFile(w: World, name: string, bytes: number): Promise<string> {
  writeFileSync(join(w.repo, name), randomBytes(bytes));
  sh(w.repo, 'git', ['add', '-A']); sh(w.repo, 'git', ['commit', '-qm', name]);
  await until(() => w.hub.integrator.head(w.project.id), (head) => head === sh(w.repo, 'git', ['rev-parse', 'HEAD']), 20_000, 'the hub to have it');
  return blob(w.repo, `HEAD:${name}`);
}
