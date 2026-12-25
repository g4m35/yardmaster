import type { TestContext } from 'node:test';
import { join } from 'node:path';
import { ensureCloudConfig } from '../src/cloud-config.ts';
import { openDb } from '../src/db.ts';
import { Hub, type HubOptions } from '../src/hub.ts';
import { parseJoinLink } from '../src/join-link.ts';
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
  const invite = async (projectIds?: string[]) => {
    const made = await hub.client['fleet.invite']({ projectIds });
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
  return { ...box, relay, hub, project, invite, clone, wires, tunnel, net, machines };
}
