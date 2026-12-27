import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, createWriteStream } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import * as z from 'zod/v4';
import { openDb, type Db } from './db.ts';
import { Coordinator } from './coordinator.ts';
import { buildMethods, dispatch, localClient, workerEventsSince, type Client, type Methods, type HubHooks } from './api.ts';
import { Integrator } from './integrator.ts';
import { WorkerLoop } from './worker.ts';
import { Semaphore } from './runner.ts';
import { recover, planCleanup, runCleanup, createCleanupSession } from './janitor.ts';
import { Supervisor } from './supervisor.ts';
import { reapLeases } from './leases.ts';
import { hostCleanup } from './simctl.ts';
import { inSea, readAsset } from './assets.ts';
import { planService } from './providers.ts';
import { importGraph } from './imports.ts';
import { loadConfig, newConfigWarnings, verifySlotsFor, worktreeRootOf } from './config.ts';
import { purgeTrash } from './fastfs.ts';
import { detectAgents } from './adapters/index.ts';
import { hubToken, machineId, paths } from './paths.ts';
import { acquireHubLock, holdsHubLock } from './hublock.ts';
import { git, revParse } from './git.ts';
import { loadPlugins, type LoadedPlugins } from './plugins.ts';
import { notify } from './notify.ts';
import { shortId } from './text.ts';
import type { Task, YardEvent } from './types.ts';
import { BUILD, VERSION } from './version.ts';
import { EventStream, RelayFeed } from './event-stream.ts';
import { serviceWorkerSource } from './service-worker.ts';
import { submitSessionHandoff, submitUploadedHandoff, uploadedRef } from './handoff.ts';
import { PairingRefused, PairingStore, authorizeWorkerBaseBundle, authorizeWorkerUpload, type WorkerIdentity } from './pairing.ts';
import { Portfolio } from './portfolio/service.ts';
import { DashboardSessions } from './dashboard-session.ts';
import { Deliveries } from './deliver.ts';
import { allowsDashboardRpc, dashboardCookie, dashboardOrigin, DashboardPairInput, dashboardToken, directDashboardOrigin,
  isLoopbackAddress, isPrivateDashboardRequest, sameDashboardOrigin } from './dashboard-auth.ts';
import { CloudRelayClient, SLEPT_MS } from './relay-client.ts';
import { CHANNEL_HEADER, MachineGateway } from './machine-gateway.ts';
import { MachineName, pendingFor, Shown } from './machines.ts';
import { comesOverRelay, machineIn } from './placement.ts';
import { authorizeMachineRpc, authorizeSessionUpload } from './agent-access.ts';
import { agentMethods, type UploadedHandoff } from './agent-methods.ts';
import { hubKey } from './hub-identity.ts';
import { publicBytes } from './noise.ts';
import { relayAddress } from './join-link.ts';
import { arrivedOf, KEEP_FROM_BYTES, sha256Of, TransferStore, type Transfer, type TransferLimits, type TransferOwner } from './transfers.ts';

/** What a joining computer says about itself. */
const About = z.object({ name: MachineName, platform: Shown(50), version: Shown(50) });

const BRANCH_RE = /^yardmaster\/t-[a-z0-9]+$/;
const MAX_BUNDLE_BYTES = 2e9;

export interface HubOptions {
  host?: string;
  port?: number;
  dashboardOrigin?: string;
  db?: Db;
  token?: string;
  machineId?: string;
  includeMock?: boolean;
  tickMs?: number;
  quiet?: boolean;
  /** Limits for transfers with other computers (tests shorten them). */
  bundleIdleMs?: number;
  renewClaimMs?: number;
  transfers?: Partial<TransferLimits>;
}

/** A transfer in which nothing moved for this long has ended. One that moves may take as long as it needs. */
export const BUNDLE_IDLE_MS = 60_000;
/** A transfer that moves renews the claim it is for this often, well within the claim. */
const RENEW_CLAIM_MS = 20_000;
const REQUEST_IDLE_MS = 60_000;
const REQUEST_WITHIN_MS = 10 * 60_000;
/** Answers that are ready get this long to leave when the hub stops. */
const LAST_ANSWERS_MS = 1_000;
/** How long a stop waits for finished work that is being sent. A slow connection may not hold it up for longer. */
const SENDING_ENDS_WITHIN_MS = 15_000;

/** Work that another computer sends, and what has to be true for it to be taken. */
interface Upload {
  projectId: string; branch: string; head: string;
  owner: TransferOwner;
  /** Names the task or session and its claim. */
  claim: string;
  /** The claim, the commit and the branch, so nothing else can continue it. */
  purpose: string;
  receiving: string;
  /** Throws once the claim or the access has ended. Runs before anything is kept, because both can end during a transfer. */
  guard: () => unknown;
  keep: (root: string) => Promise<unknown>;
  /** Whether this very work was taken already, and only the answer was lost. */
  taken: () => Promise<boolean>;
  renew: () => unknown;
}
interface Refused { status: number; error: string }
/** The part of a file that one request carries. Missing from computers that send it whole each time. */
interface Part { sha256: string; size: number; from: number }

const taskClaim = (taskId: string, generation: number, machine: string): string => `task ${taskId} ${generation} ${machine}`;

function partOf(query: URLSearchParams): Part | null {
  const [sha256, size, from] = [query.get('sha256') ?? '', Number(query.get('size')), Number(query.get('from') ?? 0)];
  if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size < 1 || size > MAX_BUNDLE_BYTES || !Number.isSafeInteger(from) || from < 0 || from > size) return null;
  return { sha256, size, from };
}

function atMostEvery(ms: number, act: () => unknown): () => void {
  let last = 0;
  return () => {
    if (Date.now() - last < ms) return;
    last = Date.now();
    act();
  };
}

export class Hub {
  readonly coord: Coordinator;
  readonly methods: Methods;
  private readonly httpMethods: Methods;
  /** The HTTP table for paired workers: the same methods, with events that only the owner may read left out. */
  private readonly workerMethods: Methods;
  /** The same for those that come through the relay. */
  private readonly relayMethods: Methods;
  /** For agents on joined computers, before src/agent-methods.ts binds it to the computer that asks. */
  private readonly joinedMethods: Methods;
  readonly client: Client;
  readonly integrator: Integrator;
  readonly worker: WorkerLoop;
  readonly token: string;
  readonly machineId: string;
  private readonly pairing: PairingStore;
  private readonly dashboardSessions: DashboardSessions;
  private readonly cloudRelay: CloudRelayClient;
  /** Computers that joined through the relay. */
  private readonly machines: MachineGateway;
  private reviewTimer: NodeJS.Timeout | null = null;
  private readonly privateDashboardOrigin: string | undefined;
  private baseBundles = 0;
  private readonly workerBaseBundles = new Map<string, number>();
  private readonly transfers: TransferStore;
  /** Requests that are not answered yet, and those whose content is still arriving. */
  private readonly requests = new Set<Promise<void>>();
  private readonly arriving = new Set<IncomingMessage>();
  private readonly nativeCaptures = new Map<string, Promise<unknown>>();
  private readonly captureAbort = new AbortController();
  private readonly background = new Set<Promise<unknown>>();
  private server: Server | null = null;
  private readonly eventStream: EventStream;
  private timers: NodeJS.Timeout[] = [];
  private lastNotified = 0;
  private plugins: LoadedPlugins = { adapters: [], notifiers: [], providers: [], errors: [] };
  readonly supervisor: Supervisor;
  private tickedAt = Date.now();
  private looping = false;
  private again = false;
  private kickTimer: NodeJS.Timeout | null = null;
  private lastPressureClean = 0;
  private readonly opts: HubOptions;
  url = '';
  readonly portfolio: Portfolio;
  private readonly deliveries: Deliveries;

  constructor(opts: HubOptions = {}) {
    this.opts = opts;
    this.transfers = new TransferStore(() => paths.transfers(), opts.transfers);
    this.coord = new Coordinator(opts.db ?? openDb());
    this.eventStream = new EventStream(this.coord.db);
    this.pairing = new PairingStore(this.coord.db, { ownerId: 'personal' });
    this.dashboardSessions = new DashboardSessions(this.coord.db);
    this.token = opts.token ?? hubToken();
    this.machineId = opts.machineId ?? machineId();
    const cfg = loadConfig();
    this.privateDashboardOrigin = dashboardOrigin(opts.dashboardOrigin ?? cfg.hub.dashboardOrigin);
    const verifySlots = new Semaphore(verifySlotsFor(cfg));
    const claimOf = (t: Task) => taskClaim(t.id, t.generation, machineIn(t.assignee ?? '') ?? '');
    // Merge checks get a slot of their own: a long combined test run must not hold up every finished task's checks.
    this.integrator = new Integrator(this.coord, new Semaphore(1), (t) => {
      this.noticeSleep();
      const reachable = comesOverRelay(this.coord, t) ? this.cloudRelay.reachableSince() : 0;
      return this.transfers.awaited(claimOf(t), Math.max(t.ready_at ?? 0, reachable));
    }, (t) => comesOverRelay(this.coord, t) && !this.cloudRelay.status().enabled && !this.transfers.taking(claimOf(t)));
    this.supervisor = new Supervisor(this.coord);
    const cleanup = createCleanupSession(this.coord);
    this.portfolio = new Portfolio(this.coord);
    this.deliveries = new Deliveries(this.coord, { prove: (projectId) => this.integrator.prove(projectId), locked: (projectId, fn) => this.integrator.withLock(projectId, fn) });
    const hooks: HubHooks = {
      machineId: this.machineId,
      captureNative: (params) => this.capture(params.taskId, () => submitSessionHandoff(this.coord, this.machineId, params, this.captureAbort.signal)),
      supervisor: this.supervisor,
      stopRunning: (projectId) => {
        for (const a of this.worker.active.values()) if ((!projectId || a.task.project_id === projectId) && this.coord.getTask(a.task.id)?.status === 'running') a.stop?.('shutdown', 'Paused by you');
      },
      integrationHead: (projectId) => this.integrator.head(projectId),
      adoptIntegration: (projectId, head, by, note) => this.integrator.adopt(projectId, head, by, note),
      cleanPlan: (projectId) => cleanup.plan(projectId),
      cleanRun: (projectId, planId) => cleanup.run(projectId, planId),
      portfolio: this.portfolio,
      deliveries: this.deliveries,
      cloud: {
        status: () => this.cloudRelay.status(),
        reload: () => this.cloudRelay.reload(),
        setAccessCode: (code) => {
          const res = this.dashboardSessions.setAccessCode(code);
          this.cloudRelay.syncCodes();
          return { updatedAt: res.updatedAt };
        },
        clearAccessCode: () => {
          this.dashboardSessions.clearAccessCode();
          this.cloudRelay.syncCodes();
        },
        invite: (ttlMs) => {
          const inv = this.dashboardSessions.invite(ttlMs ? { ttlMs } : {});
          this.cloudRelay.syncCodes();
          return inv;
        },
        joinAddress: () => {
          const { enabled, connected, machines, url, hubId, lastError } = this.cloudRelay.status();
          if (!enabled || !url || !hubId) return { problem: 'Remote access is off. Turn it on with ym cloud setup, then other computers can join from anywhere.' };
          if (!connected) return { problem: `Your hub has not reached the relay yet. ${lastError ?? 'Try again in a minute.'}` };
          if (!machines) return { problem: 'Your relay is too old to add computers. Update it from your copy of the Yardmaster repository: git pull, npm ci, npm run relay:deploy.' };
          return { hub: relayAddress(url, hubId), hubKey: publicBytes(hubKey()).toString('base64url') };
        },
      },
      credentialRevoked: (id) => { this.machines.revoked(id); this.transfers.revoked(id); },
    };
    this.methods = buildMethods(this.coord, hooks);
    this.httpMethods = buildMethods(this.coord, { ...hooks, externalWorker: true });
    const joined = { ...hooks, externalWorker: true, oneProject: true }, ownEvents = { 'events.since': workerEventsSince(this.coord) };
    this.joinedMethods = buildMethods(this.coord, joined);
    this.workerMethods = { ...this.joinedMethods, ...ownEvents };
    this.relayMethods = { ...buildMethods(this.coord, { ...joined, overRelay: true }), ...ownEvents };
    this.machines = new MachineGateway({
      key: hubKey, version: VERSION, authenticate: (token) => this.pairing.authenticate(token),
      local: (path, init) => fetch(this.url + path, init),
      pending: (machineId, projectIds) => pendingFor(this.coord, machineId, projectIds),
      onLeft: (machineId) => { if (this.coord.db.isOpen) this.coord.machineLeft(machineId); },
    });
    this.cloudRelay = new CloudRelayClient({
      machines: this.machines,
      sessions: this.dashboardSessions,
      methods: this.httpMethods,
      feed: new RelayFeed(this.coord.db),
      onLog: (level, message) => this.coord.event(null, null, level, 'cloud.relay', message),
    });
    this.client = localClient(this.methods);
    const includeMock = opts.includeMock ?? process.env.YARDMASTER_ENABLE_MOCK === '1';
    this.worker = new WorkerLoop({
      client: this.client,
      machineId: this.machineId,
      name: `${hostname()} (hub)`,
      repos: () => Object.fromEntries(this.coord.listProjects().filter((p) => existsSync(p.root)).map((p) => [p.id, p.root])),
      agents: () => detectAgents(loadConfig(), includeMock),
      localConfig: () => loadConfig(),
      verifySlots,
      onDiskPressure: () => {
        if (this.captureAbort.signal.aborted) return Promise.resolve();
        const operation = this.relieveDisk();
        this.trackBackground(operation, 'Disk cleanup error');
        return operation;
      },
    });
  }

  /** One hand-in at a time for each task, and none that outlives the hub. */
  private capture(taskId: string, submit: () => Promise<Task>): Promise<Task> {
    if (this.captureAbort.signal.aborted) return Promise.reject(new Error('The hub is shutting down; native capture was not started.'));
    if (this.nativeCaptures.has(taskId)) return Promise.reject(new Error('Native capture is still in progress; inspect this task before retrying.'));
    const operation = Promise.resolve().then(submit);
    this.nativeCaptures.set(taskId, operation);
    void operation.finally(() => this.nativeCaptures.delete(taskId)).catch(() => undefined);
    return operation;
  }

  private methodsFor(who: WorkerIdentity): Methods {
    return agentMethods(this.joinedMethods, this.coord, who, { supervisor: this.supervisor,
      submitUploaded: (p: UploadedHandoff) => this.capture(p.taskId, () => submitUploadedHandoff(this.coord, this.machineId, p)) });
  }

  private releaseLock: () => void = () => undefined;
  private lockFile = '';

  async start(): Promise<string> {
    // Before anything else: a second hub on this home would treat the first one's agents as orphans.
    this.lockFile = join(paths.home(), 'hub.lock');
    this.releaseLock = await acquireHubLock(this.lockFile);
    try {
      return await this.startLocked();
    } catch (err) {
      // Undo everything a partial start set up, so nothing schedules on behalf of a hub that never ran.
      this.coord.onChange = null;
      this.eventStream.close();
      if (this.kickTimer) clearTimeout(this.kickTimer);
      for (const t of this.timers) clearInterval(t);
      await new Promise<void>((r) => (this.server?.listening ? this.server.close(() => r()) : r()));
      this.server = null;
      this.releaseLock();
      throw err;
    }
  }

  private async startLocked(): Promise<string> {
    const cfg = loadConfig();
    const host = this.opts.host ?? cfg.hub.host;
    const port = this.opts.port ?? cfg.hub.port;
    if (this.privateDashboardOrigin && !isLoopbackAddress(host)) {
      throw new Error('hub.dashboardOrigin requires a loopback listener, such as 127.0.0.1.');
    }
    this.transfers.clear();
    await this.integrator.recoverTransfers();
    this.plugins = await loadPlugins();
    for (const e of this.plugins.errors) this.coord.event(null, null, 'warn', 'plugin.error', `Plugin in ${e.dir} failed to load: ${e.error}`);
    this.lastNotified = this.coord.lastEventId();
    this.coord.writeManagedRoots();
    await this.reportConfig();
    this.server = createServer((req, res) => {
      // A rejected async handler must never become an unhandled rejection that kills the hub.
      const handled: Promise<void> = this.handle(req, res).catch(() => {
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) res.destroy();
        else json(res, 500, { ok: false, error: 'Request failed.' });
      }).finally(() => {
        this.requests.delete(handled);
        // Nobody reads the rest of a request that was refused before all of it came.
        if (!req.complete) setTimeout(() => { if (!req.complete) req.destroy(); }, REQUEST_IDLE_MS).unref();
      });
      this.requests.add(handled);
    });
    // No fixed time for a whole request: it would cut a large branch on a slow connection. A transfer ends when nothing
    // moves, when its access ends and when the hub stops, and every other body has a time limit of its own.
    this.server.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, host, () => resolve());
    });
    // Only once this hub is sure to run: recovery restarts work a previous hub left behind. Scheduling starts after
    // it, so a requeued task never gets a new agent while the old one is still exiting.
    await recover(this.coord, this.machineId, new Set(this.nativeCaptures.keys()), { startup: true });
    // Deletes a previous run didn't get to finish (it was killed, or the machine slept).
    purgeTrash(join(worktreeRootOf(cfg), '.trash'));
    // Device leases left by a crashed holder (this hub's predecessor included); live holders keep theirs. A failure
    // here (no way to read process identity, say) is reported and retried later; it never keeps the hub from starting.
    await this.reapDeviceLeases().catch((err: Error) => this.coord.event(null, null, 'warn', 'device.lease_reap_failed',
      `Device lease cleanup could not run: ${err.message}. Leases stay as they are; it is retried periodically.`));
    this.coord.onChange = () => this.kick();
    const addr = this.server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    // Publish the address actually bound, not the configured name: a hostname (mac.local, a MagicDNS name) is not
    // provably this machine to local clients, while the IP it resolved to is one of this machine's interfaces.
    const bound = typeof addr === 'object' && addr ? addr.address : host;
    const shown = bound === '0.0.0.0' || bound === '::' ? '127.0.0.1' : bound.includes(':') ? `[${bound}]` : bound;
    this.url = `http://${shown}:${actualPort}`;
    await this.heartbeat();
    const tick = this.opts.tickMs ?? 1500;
    let n = 0;
    this.timers.push(
      setInterval(() => {
        n++;
        this.noticeSleep();
        this.trackBackground(this.loop(n), 'Hub loop error');
      }, tick),
    );
    if (!this.opts.quiet) this.coord.event(null, null, 'info', 'hub.started', `Hub started on ${this.url} (${this.worker.machineId})`);
    this.cloudRelay.start();
    return this.url;
  }

  private async reapDeviceLeases(): Promise<void> {
    for (const r of await reapLeases(hostCleanup())) {
      if (r.outcome === 'expired-waiter') continue;
      this.coord.event(null, null, r.outcome === 'cleanup_failed' ? 'warn' : 'info', 'device.lease_reaped',
        r.outcome === 'cleanup_failed' ? `Could not clean up ${r.pool} lease ${r.id} (${r.holder}): ${r.detail}. Its slot stays held; run "ym devices status".`
          : `Freed ${r.pool} lease ${r.id} from ${r.holder}, which stopped without releasing it: ${r.detail}.`, r);
    }
  }

  private async heartbeat() {
    this.coord.heartbeatMachine(this.machineId, `${hostname()} (hub)`, await this.worker.info(), true);
    for (const { task } of this.worker.active.values()) this.coord.renewLease(task.id, this.machineId, task.generation);
  }

  /**
   * React to a change right away (debounced a few ms): start newly runnable work and merge newly verified work.
   * The timer loop stays as a safety net and for periodic jobs.
   */
  kick(): void {
    this.cloudRelay.notifyChange();
    this.reviewMachines();
    if (this.kickTimer || !this.server || this.captureAbort.signal.aborted) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      this.trackBackground(this.react());
    }, 15);
    this.kickTimer.unref();
  }

  /** After this computer had its turn: what is left is for the others. */
  private reviewMachines(): void {
    if (!this.machines.size || this.reviewTimer || this.captureAbort.signal.aborted) return;
    this.reviewTimer = setTimeout(() => { this.reviewTimer = null; this.machines.review(); }, 250);
    this.reviewTimer.unref();
  }

  private async react(): Promise<void> {
    if (this.captureAbort.signal.aborted) return;
    if (this.looping) {
      this.again = true;
      return;
    }
    this.looping = true;
    try {
      await this.worker.tick();
      if (this.captureAbort.signal.aborted) return;
      for (const p of this.coord.listProjects()) if (existsSync(p.root)) void this.integrator.step(p.id);
    } finally {
      this.looping = false;
      if (this.again) {
        this.again = false;
        this.kick();
      }
    }
  }

  /** Config problems (a broken file, unknown settings) as warnings; never a reason not to run. */
  private async reportConfig(): Promise<void> {
    // Provider installation does not require a hub restart. Keep the reported catalog current.
    this.plugins.providers = (await loadPlugins()).providers;
    for (const p of this.coord.listProjects()) {
      if (!existsSync(p.root)) continue;
      try {
        const config = loadConfig(p.root);
        const capabilities = [...new Set([...Object.keys(config.services.routes), ...Object.keys(config.services.local), ...config.services.verify.map(check => check.capability)])];
        const plans = capabilities.map(capability => planService(capability, config.services, this.plugins.providers, p.root, process.env,
          config.services.verify.find(check => check.capability === capability)?.input ?? {}));
        const fingerprint = JSON.stringify(plans);
        if (this.providerPlans.get(p.id) !== fingerprint) {
          this.providerPlans.set(p.id, fingerprint);
          if (plans.length) this.coord.event(p.id, null, plans.every(plan => plan.selected) ? 'info' : 'warn', 'service.availability',
            `Providers on the hub: ${plans.map(plan => `${plan.capability}: ${plan.selected ?? 'unavailable (run ym providers plan)'}`).join('; ')}. Executables and environment checked; account access and quota unverified. Worker availability can differ.`, { machineId: this.machineId, plans });
        }
      } catch (err) {
        const line = `${p.name}: ${(err as Error).message}`;
        if (this.invalidConfigs.has(line)) continue;
        this.invalidConfigs.add(line);
        this.coord.event(p.id, null, 'warn', 'config.invalid', line);
      }
    }
    for (const line of newConfigWarnings()) this.coord.event(null, null, 'warn', 'config.unknown', line);
  }

  private readonly invalidConfigs = new Set<string>();
  private readonly providerPlans = new Map<string, string>();

  /** Also asked before work is called missing, because that can come before the first tick after a sleep. */
  private noticeSleep(): void {
    const now = Date.now();
    if (Math.abs(now - this.tickedAt) > SLEPT_MS) this.transfers.awake(now);
    this.tickedAt = now;
  }

  private async loop(n: number): Promise<void> {
    if (this.captureAbort.signal.aborted) return;
    // Never overlap ticks: a slow git call must not start a second scheduling pass alongside the first.
    if (this.looping) {
      this.again = true;
      return;
    }
    this.looping = true;
    try {
      if (n % 4 === 0 && !holdsHubLock(this.lockFile)) {
        // Another hub took over this home (only possible in a rare three-way start race): two hubs must never run.
        this.coord.event(null, null, 'error', 'hub.lock-lost', 'Another hub took over this Yardmaster home; this one is stopping.');
        void this.stop();
        return;
      }
      if (n % 3 === 0) await this.heartbeat();
      if (n % 20 === 0) await this.reportConfig();
      await this.worker.tick();
      if (this.captureAbort.signal.aborted) return;
      // Merges (and their re-verification) run in the background so a long test run never stalls scheduling.
      for (const p of this.coord.listProjects()) if (existsSync(p.root)) void this.integrator.step(p.id);
      if (n % 4 === 0) await recover(this.coord, this.machineId, new Set([...this.worker.active.keys(), ...this.nativeCaptures.keys()]));
      if (this.captureAbort.signal.aborted) return;
      // Work can also become ready with time alone, such as a retry that waited.
      if (n % 4 === 0) this.reviewMachines();
      if (n % 7 === 0) this.supervisor.check();
      if (n % 20 === 0) this.transfers.sweep();
      if (n % 40 === 0) this.trackBackground(this.reapDeviceLeases(), 'Device lease cleanup error');
      if (n % 20 === 1) this.trackBackground(this.refreshGraphs());
      if (n % 400 === 0 && loadConfig().cleanup.auto) this.cleanInBackground();
      this.dispatchNotifications();
    } finally {
      this.looping = false;
      if (this.again) {
        this.again = false;
        this.kick();
      }
    }
  }

  private cleaning = false;

  /** Join admitted callbacks before shutdown releases the database/lock to its caller or a replacement hub. */
  private trackBackground(operation: Promise<unknown>, label = 'Hub error'): void {
    const completion = operation.catch(err => this.coord.event(null, null, 'error', 'hub.error', `${label}: ${(err as Error).message}`));
    this.background.add(completion);
    void completion.finally(() => this.background.delete(completion));
  }

  /** Routine cleanup never holds up scheduling: it runs beside the loop, one pass at a time, without sizing anything. */
  private cleanInBackground(): void {
    if (this.cleaning) return;
    this.cleaning = true;
    this.trackBackground(planCleanup(this.coord, undefined, { sizes: false })
      .then((plan) => runCleanup(this.coord, plan))
      .catch(() => undefined)
      .finally(() => {
        this.cleaning = false;
      }));
  }

  /** Import graphs feed coupling warnings in briefs and (optionally) scheduling. Rebuilt only when HEAD moves. */
  private async refreshGraphs(): Promise<void> {
    for (const p of this.coord.listProjects()) {
      if (this.captureAbort.signal.aborted) return;
      if (!existsSync(p.root) || this.coord.configFor(p.id).coupling === 'off') continue;
      try {
        this.coord.graphs.set(p.id, await importGraph(p.root));
      } catch {
        // A repo we can't read right now: coupling hints are simply skipped.
      }
    }
  }

  /** Disk is low or over quota: clean what is provably safe, oldest first, at most once a minute. */
  private async relieveDisk(): Promise<void> {
    if (Date.now() - this.lastPressureClean < 60_000) return;
    this.lastPressureClean = Date.now();
    const res = await runCleanup(this.coord, await planCleanup(this.coord));
    const freed = res.removed.reduce((n, i) => n + (i.bytes ?? 0), 0);
    if (freed > 0) this.coord.event(null, null, 'info', 'disk.reclaimed', `Freed ${(freed / 1e9).toFixed(2)} GB of finished worktrees, build output and old logs to make room.`);
  }

  private dispatchNotifications() {
    const events = this.coord.eventsSince(this.lastNotified, null, 200);
    if (!events.length) return;
    this.lastNotified = events[events.length - 1]!.id;
    const cfg = loadConfig();
    for (const e of events) {
      for (const n of this.plugins.notifiers) void Promise.resolve(n.onEvent(e)).catch(() => undefined);
      if (cfg.notify && (e.kind === 'task.needs_human' || e.kind === 'integration.conflict' && e.level === 'error')) notify('Yardmaster needs you', e.message);
    }
    const open = this.coord.listTasks(null, ['queued', 'running', 'verifying', 'ready', 'merging']);
    if (cfg.notify && !open.length && events.some((e: YardEvent) => e.kind === 'task.done')) notify('Yardmaster', 'All queued work is finished.');
  }

  async stop(): Promise<void> {
    this.captureAbort.abort('The hub is shutting down.');
    this.cloudRelay.stop();
    this.eventStream.close();
    this.portfolio.stop();
    for (const t of this.timers) clearInterval(t);
    this.coord.onChange = null;
    if (this.kickTimer) clearTimeout(this.kickTimer);
    if (this.reviewTimer) clearTimeout(this.reviewTimer);
    this.worker.stopAll('shutdown', 'Yardmaster is shutting down');
    await Promise.all([this.worker.drain(), this.integrator.stop(), Promise.allSettled([...this.nativeCaptures.values()]), Promise.allSettled([...this.background]), this.deliveries.settled(SENDING_ENDS_WITHIN_MS)]);
    await this.transfers.close();
    await this.closeServer();
    this.releaseLock();
  }

  /**
   * Answers what was asked, but lets no computer hold this up: a request that is still arriving ends here, and transfers
   * and calls that wait were ended before.
   */
  private async closeServer(): Promise<void> {
    const { server } = this;
    if (!server) return;
    const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
    for (const req of this.arriving) req.destroy();
    await Promise.allSettled([...this.requests]);
    const rest = setTimeout(() => server.closeAllConnections(), LAST_ANSWERS_MS);
    await closed;
    clearTimeout(rest);
    // Ones that came on an open connection meanwhile. They must not outlive the hub either.
    await Promise.allSettled([...this.requests]);
  }

  /** Runs a call that may wait for long. The wait ends when nobody is there for its answer, and when the hub stops. */
  private async whileWanted(res: ServerResponse, call: (gone: AbortSignal) => Promise<unknown>): Promise<unknown> {
    const gone = new AbortController(), hub = this.captureAbort.signal;
    const stopping = () => gone.abort(new Error('Your hub is stopping, so it ended this wait. Ask again when it is back.'));
    res.once('close', () => gone.abort(new Error('Nobody waits for this any more.')));
    if (hub.aborted) stopping();
    hub.addEventListener('abort', stopping);
    try { return await call(gone.signal); } finally { hub.removeEventListener('abort', stopping); }
  }

  // ---------------- HTTP ----------------

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? '';
    const given = Buffer.from(header.replace(/^Bearer\s+/i, ''));
    const want = Buffer.from(this.token);
    return given.length === want.length && timingSafeEqual(given, want);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      const target = req.url ?? '/';
      if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) throw new Error('Invalid request target');
      url = new URL(target, 'http://localhost');
    }
    catch { return json(res, 400, { ok: false, error: 'Invalid request target.' }); }
    res.setHeader('x-content-type-options', 'nosniff');
    const localOrigin = directDashboardOrigin(req);
    const configuredOrigin = this.privateDashboardOrigin;
    const remoteOrigin = configuredOrigin && isPrivateDashboardRequest(req, configuredOrigin) ? configuredOrigin : null;
    const browserOrigin = remoteOrigin ?? localOrigin;
    if (configuredOrigin && !browserOrigin) {
      return json(res, 403, { ok: false, error: 'Use the configured private HTTPS origin or connect directly on loopback.' });
    }
    if (remoteOrigin) res.setHeader('cache-control', 'no-store');
    if (url.pathname.startsWith('/api/') && browserOrigin && !sameDashboardOrigin(req, browserOrigin)) {
      return json(res, 403, { ok: false, error: 'Cross-origin requests are denied.' });
    }
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        if (!browserOrigin) return json(res, 403, { ok: false, error: 'Open the dashboard on loopback or use a configured private HTTPS origin.' });
        return this.serveDashboard(res);
      }
      if (req.method === 'GET' && url.pathname === '/manifest.webmanifest') {
        if (!browserOrigin) return json(res, 403, { ok: false, error: 'Open the dashboard on loopback or use a configured private HTTPS origin.' });
        const site = req.headers['sec-fetch-site'];
        if (site !== undefined && site !== 'same-origin' && site !== 'none') return json(res, 403, { ok: false, error: 'Cross-origin requests are denied.' });
        return this.serveManifest(res);
      }
      if (req.method === 'GET' && url.pathname === '/icon.svg') {
        if (!browserOrigin) return json(res, 403, { ok: false, error: 'Open the dashboard on loopback or use a configured private HTTPS origin.' });
        const site = req.headers['sec-fetch-site'];
        if (site !== undefined && site !== 'same-origin' && site !== 'none') return json(res, 403, { ok: false, error: 'Cross-origin requests are denied.' });
        return this.serveIcon(res);
      }
      if (req.method === 'GET' && url.pathname === '/sw.js') {
        if (!browserOrigin) return json(res, 403, { ok: false, error: 'Open the dashboard on loopback or use a configured private HTTPS origin.' });
        const site = req.headers['sec-fetch-site'];
        if (site !== undefined && site !== 'same-origin' && site !== 'none') return json(res, 403, { ok: false, error: 'Cross-origin requests are denied.' });
        return this.serveServiceWorker(res);
      }
      // Public text, like the page itself: the dashboard links here so its bundled code's notices are one click away.
      if (req.method === 'GET' && url.pathname === '/licenses') {
        const text = readNotices();
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(text);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true, name: 'yardmaster', ...BUILD });
      if (url.pathname === '/api/dashboard/pair' || url.pathname === '/api/dashboard/session') {
        return await this.handleDashboardSession(req, res, url.pathname, remoteOrigin);
      }
      if (req.method === 'POST' && url.pathname === '/api/pair') {
        try {
          const input = JSON.parse((await this.readBody(req, 2048)).toString('utf8')) as { code: string; machineId: string; preview?: unknown; proof?: unknown; about?: unknown };
          if (!onThisComputer(req)) this.pairing.checkMachine(input.code, input.machineId, { hubMachineId: this.machineId, proof: input.proof });
          const result = input.preview === true ? this.pairing.previewInvitation(input.code) : this.pairing.redeemInvitation(input.code, input.machineId);
          if ('identity' in result && !result.identity.may.includes('work')) {
            const about = About.safeParse(input.about);
            this.coord.noteMachine(input.machineId, about.success ? about.data : { name: input.machineId, platform: '', version: '' });
          }
          res.setHeader('cache-control', 'no-store');
          return json(res, 200, { ok: true, result });
        } catch (err) { return json(res, 403, { ok: false, error: err instanceof PairingRefused ? err.message : 'Pairing code is invalid, expired, revoked or already used. Create a new invitation on the owner hub.' }); }
      }
      const isOwner = !remoteOrigin && this.authorized(req);
      const worker = isOwner ? null : this.pairing.authenticate((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
      const device = remoteOrigin && !req.headers.authorization
        ? this.dashboardSessions.authenticate(dashboardToken(req), remoteOrigin) : null;
      if (!isOwner && !worker && !device) return json(res, 401, { ok: false, error: 'Missing, revoked, expired or wrong credential. Pair this machine again or use the owner dashboard link.' });
      if (device && req.headers['x-yardmaster-device'] !== undefined && req.headers['x-yardmaster-device'] !== device.deviceId) {
        return this.dashboardSessionRequired(res);
      }
      if (device && req.method !== 'GET' && req.headers.origin !== remoteOrigin) {
        return json(res, 403, { ok: false, error: 'The request must come from the dashboard origin.' });
      }

      const rpc = url.pathname.match(/^\/api\/rpc\/([\w.]+)$/);
      if (rpc && req.method === 'POST') {
        const method = rpc[1]!;
        if (method === 'local.status' || method === 'local.configure') res.setHeader('cache-control', 'no-store');
        if (method === 'owner.t3Overview') {
          res.setHeader('cache-control', 'no-store');
          if (!isOwner && !device) return json(res, 403, { ok: false, error: 'The T3 overview requires owner access.' });
        }
        if (method.startsWith('portfolio.')) {
          res.setHeader('cache-control', 'no-store');
          if (!isOwner && !device) return json(res, 403, { ok: false, error: 'Projects need owner access.' });
        }
        const body = await this.readBody(req, method === 'owner.t3Overview' ? 1024 : 5 * 1024 * 1024);
        if (device && !this.dashboardSessions.active(device.deviceId)) return this.dashboardSessionRequired(res);
        try {
          const params = body.length ? JSON.parse(body.toString('utf8')) : {};
          if (device && !allowsDashboardRpc(method, params)) {
            return json(res, 403, { ok: false, error: 'This action is unavailable to paired dashboard devices.' });
          }
          if (method === 'fleet.identity') {
            if (worker) authorizeWorkerBaseBundle(this.coord, worker, worker.projectId);
            return json(res, 200, { ok: true, result: worker ? { kind: 'worker', machineId: worker.machineId, projectId: worker.projectId, expiresAt: worker.expiresAt, may: worker.may } : { kind: 'owner' } });
          }
          if (method === 'fleet.leave' && worker) {
            // The one thing a joined computer may end is its own access.
            this.pairing.revokeCredential({ kind: 'owner', ownerId: worker.ownerId }, worker.credentialId);
            this.transfers.revoked(worker.credentialId);
            this.coord.event(worker.projectId, null, 'info', 'machine.left', `${this.coord.getMachine(worker.machineId)?.name ?? worker.machineId} left this hub.`);
            return json(res, 200, { ok: true, result: null });
          }
          const table = !worker ? this.httpMethods : authorizeMachineRpc(this.coord, worker, method, params) === 'agents' ? this.methodsFor(worker)
            : req.headers[CHANNEL_HEADER] === undefined ? this.workerMethods : this.relayMethods;
          const result = await this.whileWanted(res, (gone) => dispatch(table, method, params, gone));
          if (device && !this.dashboardSessions.active(device.deviceId)) return this.dashboardSessionRequired(res);
          return json(res, 200, { ok: true, result: result ?? null });
        } catch (err) {
          return json(res, 200, { ok: false, error: (err as Error).message });
        }
      }
      if (url.pathname === '/api/stream' && req.method === 'GET') {
        if (worker) return json(res, 403, { ok: false, error: 'The dashboard event stream requires owner access.' });
        const after = Number(url.searchParams.get('after') ?? 0);
        if (!Number.isSafeInteger(after) || after < 0) return json(res, 400, { ok: false, error: 'Invalid event cursor.' });
        return this.eventStream.connect(res, after, device ? () => this.dashboardSessions.active(device.deviceId) : undefined);
      }
      if (device) return json(res, 403, { ok: false, error: 'Paired dashboard devices cannot access worker endpoints.' });

      const base = url.pathname.match(/^\/api\/projects\/([\w-]+)\/base-bundle$/);
      if (base && req.method === 'GET') {
        const guard = () => { if (worker) authorizeWorkerBaseBundle(this.coord, worker, base[1]!); };
        guard();
        const owner: TransferOwner = { credential: worker?.credentialId ?? 'owner', computer: worker?.machineId ?? 'owner', projectId: base[1]! };
        const claimed = worker?.may.includes('work') ? this.coord.getTask(`t-${url.searchParams.get('task')}`) : null;
        const moved = this.stillAllowed(guard, () => {
          if (claimed && claimed.project_id === base[1]) this.coord.renewLease(claimed.id, worker!.machineId, Number(url.searchParams.get('generation')));
        });
        const transfer = url.searchParams.get('transfer');
        const known = [url.searchParams.get('have') ?? '', ...(url.searchParams.get('known') ?? '').split(',')];
        const answer = () => (transfer ? this.continueBaseBundle(res, owner, transfer, Number(url.searchParams.get('from') ?? 0), guard, worker?.machineId, moved)
          : this.sendBaseBundle(res, base[1]!, known.filter((sha) => /^[0-9a-f]{7,40}$/.test(sha)).slice(0, 9), guard, worker?.machineId,
            { tellSame: url.searchParams.get('same') === '1', keepFor: url.searchParams.get('resume') === '1' ? owner : undefined, moved }));
        if (!await this.transfers.during(owner.credential, () => res.destroy(), answer)) res.destroy();
        return;
      }

      const up = url.pathname.match(/^\/api\/tasks\/([\w-]+)\/bundle$/), handIn = url.pathname.match(/^\/api\/sessions\/([\w-]+)\/tasks\/([\w-]+)\/bundle$/);
      if ((up || handIn) && (req.method === 'POST' || req.method === 'GET')) {
        if (handIn && !worker) return json(res, 403, { ok: false, error: 'Only a joined computer sends its work here.' });
        const query = url.searchParams, claim = { branch: query.get('branch') ?? '', head: query.get('head') ?? '', generation: Number(query.get('generation')) };
        const upload = up ? this.taskUpload(up[1]!, query.get('machine') ?? '', claim, worker) : await this.sessionUpload(worker!, { sessionId: `session:${handIn![1]}`, taskId: handIn![2]!, ...claim });
        if (req.method === 'GET') return await this.tellUpload(res, upload, partOf(query));
        if ('error' in upload) return json(res, upload.status, { ok: false, error: upload.error });
        if (!await this.transfers.during(upload.owner.credential, () => req.destroy(), () => this.takeBundle(req, res, upload, partOf(query)))) req.destroy();
        return;
      }

      return json(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      return json(res, 500, { ok: false, error: (err as Error).message });
    }
  }

  private async readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    const tooSlow = () => req.destroy(new Error('The request stalled.'));
    const idle = setTimeout(tooSlow, REQUEST_IDLE_MS), whole = setTimeout(tooSlow, REQUEST_WITHIN_MS);
    this.arriving.add(req);
    try {
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > limit) throw new Error('request too large');
        chunks.push(chunk as Buffer);
        idle.refresh();
      }
    } finally { clearTimeout(idle); clearTimeout(whole); this.arriving.delete(req); }
    return Buffer.concat(chunks);
  }

  private dashboardSessionRequired(res: ServerResponse): void {
    return json(res, 401, { ok: false, error: 'Pair this device to open the dashboard.' });
  }

  private async handleDashboardSession(req: IncomingMessage, res: ServerResponse, path: string, origin: string | null): Promise<void> {
    res.setHeader('cache-control', 'no-store');
    if (!origin) return json(res, 403, { ok: false, error: 'Device pairing requires the configured private HTTPS origin.' });
    if (req.headers.authorization || !sameDashboardOrigin(req, origin, req.method !== 'GET')) {
      return json(res, 403, { ok: false, error: 'Use a same-origin dashboard request.' });
    }
    const identity = () => this.dashboardSessions.authenticate(dashboardToken(req), origin);
    if (path === '/api/dashboard/session') {
      if (req.method === 'GET') {
        const token = dashboardToken(req);
        const session = this.dashboardSessions.renew(token, origin);
        if (!session) return this.dashboardSessionRequired(res);
        if (session.maxAge !== null) res.setHeader('set-cookie', dashboardCookie(token, session.maxAge));
        return json(res, 200, { ok: true, result: session.identity });
      }
      if (req.method === 'DELETE') {
        const device = identity();
        if (device && req.headers['x-yardmaster-device'] !== undefined && req.headers['x-yardmaster-device'] !== device.deviceId) {
          return this.dashboardSessionRequired(res);
        }
        if (device) this.dashboardSessions.revoke(device.deviceId);
        res.setHeader('set-cookie', dashboardCookie('', 0));
        return json(res, 200, { ok: true, result: null });
      }
    } else if (req.method === 'POST') {
      if (identity()) return json(res, 409, { ok: false, error: 'This device is already paired. Sign out to pair it again.' });
      if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        return json(res, 415, { ok: false, error: 'Send the pairing code and device name as JSON.' });
      }
      let input: unknown;
      try { input = JSON.parse((await this.readBody(req, 2048)).toString('utf8')); }
      catch { return json(res, 400, { ok: false, error: 'Invalid pairing request.' }); }
      const parsed = DashboardPairInput.safeParse(input);
      if (!parsed.success) return json(res, 400, { ok: false, error: 'Enter the pairing code and a device name of up to 80 characters.' });
      const { code, label } = parsed.data;
      const paired = this.dashboardSessions.redeem(code, label, origin);
      if (!paired) return json(res, 403, { ok: false, error: 'The pairing code is invalid, expired, revoked or already used.' });
      const maxAge = Math.max(0, Math.ceil((paired.identity.expiresAt - Date.now()) / 1000));
      res.setHeader('set-cookie', dashboardCookie(paired.token, maxAge));
      return json(res, 200, { ok: true, result: paired.identity });
    }
    return json(res, 405, { ok: false, error: 'Method not allowed.' });
  }

  private serveDashboard(res: ServerResponse) {
    let html: string;
    try {
      const here = inSea ? '' : fileURLToPath(new URL('.', import.meta.url));
      html = readAsset('dashboard.html', inSea ? [] : [join(here, 'dashboard', 'index.html'), join(here, '..', 'src', 'dashboard', 'index.html')]);
    } catch {
      // Running from a source checkout before the dashboard was built is the usual cause.
      return json(res, 500, { ok: false, error: inSea ? 'dashboard missing from install' : 'The dashboard is not built. Run npm run build in the Yardmaster checkout, then reload.' });
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': dashboardPolicy(html),
      'referrer-policy': 'no-referrer',
    });
    res.end(html);
  }

  private serveManifest(res: ServerResponse) {
    const manifest = JSON.stringify({
      name: 'Yardmaster',
      short_name: 'Yardmaster',
      description: 'Private dashboard for projects, AI features, tasks, and renewals.',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#f7f8fa',
      theme_color: '#202124',
      icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
    });
    res.writeHead(200, {
      'content-type': 'application/manifest+json; charset=utf-8',
      'cache-control': 'no-cache',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
    });
    res.end(manifest);
  }

  private serveIcon(res: ServerResponse) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#202124"/><path d="M10 9l6 8 6-8M16 17v7" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    res.writeHead(200, {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'no-cache',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
    });
    res.end(svg);
  }

  private serveServiceWorker(res: ServerResponse) {
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-cache',
      'content-security-policy': "default-src 'none'; connect-src 'self'",
      'cross-origin-resource-policy': 'same-origin',
      'service-worker-allowed': '/',
      'referrer-policy': 'no-referrer',
    });
    res.end(serviceWorkerSource(VERSION));
  }

  /** For a transfer that moves. Renews the claim it is for only while the access still counts, and throws once it does not. */
  private stillAllowed(guard: () => unknown, renew: () => unknown): () => void {
    return atMostEvery(this.opts.renewClaimMs ?? RENEW_CLAIM_MS, () => { guard(); renew(); });
  }

  /** One download at a time for each computer, and four in all. Null when there is no place. */
  private downloadPlace(workerId: string | undefined): (() => void) | null {
    if (this.baseBundles >= 4 || (workerId && (this.workerBaseBundles.get(workerId) ?? 0) >= 1)) return null;
    this.baseBundles++;
    if (workerId) this.workerBaseBundles.set(workerId, (this.workerBaseBundles.get(workerId) ?? 0) + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.baseBundles--;
      if (!workerId) return;
      const remaining = (this.workerBaseBundles.get(workerId) ?? 1) - 1;
      if (remaining) this.workerBaseBundles.set(workerId, remaining);
      else this.workerBaseBundles.delete(workerId);
    };
  }

  private async sendBaseBundle(res: ServerResponse, projectId: string, known: string[], guard: () => void = () => {}, workerId?: string,
    opts: { tellSame?: boolean; keepFor?: TransferOwner; moved?: () => void } = {}) {
    const project = this.coord.getProject(projectId);
    if (!project) return json(res, 404, { ok: false, error: 'unknown project' });
    const leave = this.downloadPlace(workerId);
    if (!leave) return tooManyDownloads(res);
    let file: string | undefined, same: string | null = null;
    try {
      const branch = this.coord.configFor(projectId).integration.branch;
      const bundleFile = file = join(paths.tmp(), `${shortId('b')}.bundle`);
      await this.integrator.head(projectId);
      // Bundle under the integration lock so an unverified merge is never shipped.
      await this.integrator.withLock(projectId, async () => {
        if (res.destroyed) throw new Error('Base-bundle download disconnected.');
        const args = ['bundle', 'create', bundleFile, `refs/heads/${branch}`], has: string[] = [];
        for (const sha of known) if (await revParse(project.root, sha)) has.push(`^${sha}`);
        args.push(...has);
        // Git makes no empty bundle, and the whole history instead would be a long way to say that nothing is new.
        if (opts.tellSame && has.length && !(await git(project.root, ['rev-list', '-n', '1', `refs/heads/${branch}`, ...has])).stdout.trim()) {
          same = await revParse(project.root, `refs/heads/${branch}`);
          return;
        }
        const r = await git(project.root, args, { allowFail: true });
        if (r.code !== 0 || !existsSync(bundleFile)) await git(project.root, ['bundle', 'create', bundleFile, `refs/heads/${branch}`]);
      });
      const sha256 = opts.keepFor && !same ? await sha256Of(bundleFile) : undefined;
      guard();
      if (res.destroyed) throw new Error('Base-bundle download disconnected.');
      if (same) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 0, 'x-yardmaster-branch': branch, 'x-yardmaster-head': same });
        return void res.end();
      }
      const size = statSync(bundleFile).size;
      const headers = { 'x-yardmaster-branch': branch, ...(sha256 ? { 'x-yardmaster-sha256': sha256, 'x-yardmaster-size': String(size) } : {}) };
      const kept = opts.keepFor && sha256 && size >= KEEP_FROM_BYTES ? this.transfers.keep(opts.keepFor, 'download', size, sha256) : null;
      if (!kept) return await this.streamBundle(res, { file: bundleFile, size, from: 0, headers, moved: opts.moved });
      try { renameSync(bundleFile, kept.file); } catch (err) { this.transfers.drop(kept); throw err; }
      file = undefined;
      if (!await this.sendKept(res, kept, 0, leave, { ...headers, 'x-yardmaster-transfer': kept.id }, opts.moved)) res.destroy();
    } finally {
      // Failed file removal must not retain either download admission slot.
      try { if (file) rmSync(file, { force: true }); } finally { leave(); }
    }
  }

  /** Goes on with a download whose connection broke. Asked for what follows the last byte, it knows that all arrived. */
  private async continueBaseBundle(res: ServerResponse, owner: TransferOwner, id: string, from: number, guard: () => void, workerId: string | undefined, moved: () => void) {
    const kept = this.transfers.find(owner, (t) => t.id === id && t.purpose === 'download');
    const over = () => json(res, 410, { ok: false, error: 'This download is no longer prepared. Start it again.' });
    if (!kept || !Number.isSafeInteger(from) || from < 0 || from > kept.size) return over();
    if (from === kept.size) {
      this.transfers.drop(kept);
      return json(res, 200, { ok: true, result: null });
    }
    // The request before this one may still hang on the connection that broke, and hold this computer's place.
    await this.transfers.quiet(kept);
    const leave = this.downloadPlace(workerId);
    if (!leave) return tooManyDownloads(res);
    try {
      guard();
      if (kept.gone) return over();
      if (!await this.sendKept(res, kept, from, leave, {}, moved)) return over();
    } finally { leave(); }
  }

  private async sendKept(res: ServerResponse, kept: Transfer, from: number, leave: () => void, headers: Record<string, string>, moved?: () => void): Promise<boolean> {
    return await this.transfers.use(kept, () => res.destroy(), async () => {
      try { await this.streamBundle(res, { file: kept.file, size: kept.size, from, headers, moved }); } finally { leave(); }
    });
  }

  private async streamBundle(res: ServerResponse, p: { file: string; size: number; from: number; headers: Record<string, string>; moved?: () => void }): Promise<void> {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': p.size - p.from, ...p.headers });
    // A client that stops reading without closing would hold an admission slot forever: end stalled transfers here.
    res.setTimeout(this.opts.bundleIdleMs ?? BUNDLE_IDLE_MS, () => res.destroy(new Error('Base-bundle download stalled.')));
    const source = createReadStream(p.file, { start: p.from });
    const { moved } = p;
    if (moved) source.on('data', () => { try { moved(); } catch (err) { source.destroy(err as Error); } });
    await pipeline(source, res);
  }

  private taskUpload(taskId: string, machine: string, { branch, head, generation }: { branch: string; head: string; generation: number }, worker: WorkerIdentity | null): Upload | Refused {
    const task = this.coord.getTask(taskId);
    if (!task) return { status: 404, error: 'unknown task' };
    if (!BRANCH_RE.test(branch) || branch !== task.branch) return { status: 400, error: 'branch does not belong to this task' };
    if (!/^[0-9a-f]{40}$/.test(head)) return { status: 409, error: 'commit does not match the verified one' };
    const receipt = `bundle:${taskId}:${generation}`, claim = taskClaim(taskId, generation, machine);
    // Only the machine that owns the current attempt may deliver it, and only the commit it verified.
    const guard = () => {
      this.coord.assertBundleOwner(taskId, machine, generation, head, branch);
      if (worker) authorizeWorkerUpload(this.coord, worker, { taskId, machineId: machine, generation, head, branch });
    };
    return {
      projectId: task.project_id, branch, head, receiving: `refs/yardmaster/receiving/${taskId}/${generation}`,
      owner: { credential: worker?.credentialId ?? 'owner', computer: worker?.machineId ?? machine, projectId: task.project_id },
      claim, purpose: `${claim} ${head} ${branch}`,
      guard,
      keep: async (root) => {
        // Retain an immutable generation-specific ref so garbage collection cannot discard acknowledged work.
        await git(root, ['update-ref', `refs/yardmaster/accepted/${taskId}/${generation}`, head]);
        guard();
        this.coord.setMeta(receipt, JSON.stringify({ head, at: Date.now() }));
        this.coord.event(task.project_id, taskId, 'info', 'task.branch_received', `Received the verified work for "${task.title}" from ${this.coord.getMachine(machine)?.name ?? machine}`);
        return { head, generation };
      },
      // The task can be merging by now, so the claim no longer says it. The receipt does.
      taken: async () => {
        if (worker && (worker.machineId !== machine || worker.projectId !== task.project_id || !worker.may.includes('work'))) return false;
        const saved = this.coord.getMeta(receipt);
        return saved !== null && (JSON.parse(saved) as { head?: string }).head === head;
      },
      renew: () => this.coord.renewLease(taskId, machine, generation),
    };
  }

  /** Work an agent did in its own copy on a joined computer. It is only kept here until that session hands it in. */
  private async sessionUpload(who: WorkerIdentity, p: { sessionId: string; taskId: string; branch: string; head: string; generation: number }): Promise<Upload | Refused> {
    const guard = () => authorizeSessionUpload(this.coord, who, p);
    let task: Task;
    try { task = guard(); }
    catch (err) { return { status: 409, error: (err as Error).message }; }
    const { id: projectId, root } = this.coord.getProject(task.project_id)!, claim = `session ${p.sessionId} ${p.taskId} ${p.generation}`;
    if ((await git(root, ['check-ref-format', '--branch', p.branch], { allowFail: true })).code !== 0) return { status: 400, error: 'That is not a branch name.' };
    return {
      projectId, branch: p.branch, head: p.head, receiving: `refs/yardmaster/receiving/${p.taskId}/${p.generation}`, guard,
      owner: { credential: who.credentialId, computer: who.machineId, projectId },
      claim, purpose: `${claim} ${p.head} ${p.branch}`,
      keep: async (into) => {
        await git(into, ['update-ref', uploadedRef(p.taskId), p.head]);
        return { head: p.head };
      },
      taken: async () => { guard(); return await revParse(root, uploadedRef(p.taskId)) === p.head; },
      renew: () => this.coord.renewSessionLease(p.taskId, p.sessionId, p.generation),
    };
  }

  private partFile(upload: Upload, part: Part | null): Transfer | null {
    return part && this.transfers.find(upload.owner, (t) => t.purpose === upload.purpose && t.sha256 === part.sha256 && t.size === part.size);
  }

  /** How much of this file is here, for a computer that goes on with it. */
  private async tellUpload(res: ServerResponse, upload: Upload | Refused, part: Part | null) {
    if ('error' in upload) return json(res, upload.status, { ok: false, error: upload.error });
    if (!part) return json(res, 400, { ok: false, error: 'Name the size and the SHA-256 of the file.' });
    const file = this.partFile(upload, part);
    // Ends a request that hangs on the broken connection, and waits for one that is already taking the work.
    if (file) await this.transfers.quiet(file);
    try {
      if (await upload.taken()) return json(res, 200, { ok: true, result: { have: part.size, head: upload.head } });
      upload.guard();
    } catch (err) { return json(res, 409, { ok: false, error: (err as Error).message }); }
    return json(res, 200, { ok: true, result: { have: arrivedOf(file) } });
  }

  /** Receives a branch, whole or from where an earlier request stopped, and takes it once all of it is here. */
  private async takeBundle(req: IncomingMessage, res: ServerResponse, upload: Upload, part: Part | null) {
    try { upload.guard(); }
    catch (err) { return json(res, 409, { ok: false, error: (err as Error).message }); }
    const length = Number(req.headers['content-length'] ?? 0);
    if (part ? length !== part.size - part.from : !length || length > MAX_BUNDLE_BYTES) return json(res, 413, { ok: false, error: `bundle must be between 1 byte and ${MAX_BUNDLE_BYTES / 1e9} GB, and as long as announced` });
    const from = part?.from ?? 0, elsewhere = () => json(res, 409, { ok: false, error: 'The hub has another part of this file.', code: 'ask' });
    const place = await this.placeFor(upload, part ?? { sha256: '', size: length, from });
    if (place === 'elsewhere') return elsewhere();
    if (!place) {
      this.transfers.cameNearer(upload.claim);
      return tooManyUploads(res);
    }
    const { file } = place;
    let receiving = true;
    const stillAllowed = this.stillAllowed(upload.guard, upload.renew);
    const receive = async () => {
      if (arrivedOf(place) !== from) return elsewhere();
      try {
        await this.receiveInto(req, file, length, () => { place.movedAt = Date.now(); this.transfers.cameNearer(upload.claim); stillAllowed(); });
        receiving = false;
        if (part && (statSync(file).size !== part.size || await sha256Of(file) !== part.sha256)) return json(res, 422, { ok: false, error: 'The work did not arrive as it was sent.', code: 'damaged' });
        return await this.importBundle(res, upload, file);
      } catch (err) {
        // A hub that stops did not refuse the work. Without an answer its sender tries again, as after any break. Ending
        // the request would not close the connection once all of it was read.
        if (this.captureAbort.signal.aborted) return void res.destroy();
        return json(res, 409, { ok: false, error: (err as Error).message });
      } finally {
        if (!receiving) this.transfers.cameNearer(upload.claim);
        // Without a checksum nothing can go on with it.
        if (!receiving || !part) this.transfers.drop(place);
      }
    };
    // Work that all arrived is taken to the end, whoever asks meanwhile.
    if (!await this.transfers.use(place, () => { if (receiving) req.destroy(); }, receive)) elsewhere();
  }

  /**
   * The file this part belongs at the end of. One for each claim, so sending its work again never takes more space.
   * Null when the hub has no room for it now, or something else for the claim is still arriving: two that replaced each
   * other would both start again and again.
   */
  private async placeFor(upload: Upload, part: Part): Promise<Transfer | 'elsewhere' | null> {
    const forClaim = () => this.transfers.find(upload.owner, (t) => t.purpose.startsWith(`${upload.claim} `));
    for (let earlier = forClaim(); earlier; earlier = forClaim()) {
      const same = part.sha256 !== '' && earlier.purpose === upload.purpose && earlier.sha256 === part.sha256 && earlier.size === part.size;
      // A computer from before this sends the file whole, and does not come back later.
      if (!same && part.sha256 && this.transfers.arriving(earlier)) return null;
      if (earlier.active) await this.transfers.quiet(earlier);
      else if (same) return arrivedOf(earlier) === part.from ? earlier : 'elsewhere';
      else this.transfers.drop(earlier);
    }
    if (part.from) return 'elsewhere';
    return this.transfers.keep(upload.owner, upload.purpose, part.size, part.sha256);
  }

  private async receiveInto(req: IncomingMessage, file: string, length: number, moved: () => void): Promise<void> {
    const idle = setTimeout(() => req.destroy(new Error('The transfer stalled.')), this.opts.bundleIdleMs ?? BUNDLE_IDLE_MS);
    let seen = 0, over = false;
    req.on('data', (c: Buffer) => {
      seen += c.length;
      if (seen > length) return void req.destroy(new Error('bundle too large'));
      if (!over) idle.refresh();
      try { moved(); } catch (err) { req.destroy(err as Error); }
    });
    const out = createWriteStream(file, { flags: 'a', mode: 0o600 });
    // A write may still be under way when the connection breaks, and what is here is counted right after.
    const closed = new Promise<void>((resolve) => { out.once('close', resolve); });
    try { await pipeline(req, out); } finally { over = true; clearTimeout(idle); await closed; }
  }

  private async importBundle(res: ServerResponse, upload: Upload, file: string) {
    const { root } = this.coord.getProject(upload.projectId)!;
    upload.guard();
    // Into a private namespace: never clobbers a branch that is checked out on the hub.
    // Isolate generations and concurrent requests; a stale stream cannot overwrite another delivery.
    const ref = `${upload.receiving}/${shortId('u')}`;
    const refuse = (status: number, error: string) => {
      // Stopping ends Git as well, and that says nothing about the work.
      this.captureAbort.signal.throwIfAborted();
      return json(res, status, { ok: false, error });
    };
    return await this.integrator.withTransfer(upload.projectId, upload.owner.computer, async () => {
      // The access or the claim can end while this waits for its turn.
      upload.guard();
      try {
        const r = await git(root, ['fetch', '--no-tags', file, `+refs/heads/${upload.branch}:${ref}`], { allowFail: true });
        upload.guard();
        if (r.code !== 0) return refuse(200, `Could not import the branch: ${r.stderr.trim().slice(-300)}`);
        if ((await revParse(root, ref)) !== upload.head) return refuse(409, 'bundle does not contain the verified commit');
        upload.guard();
        return json(res, 200, { ok: true, result: await upload.keep(root) });
      } finally { await git(root, ['update-ref', '-d', ref], { allowFail: true }); }
    });
  }
}

function tooManyDownloads(res: ServerResponse) {
  res.setHeader('retry-after', '5');
  return json(res, 429, { ok: false, error: 'Too many outstanding base-bundle downloads. Retry after the current download finishes.' });
}

function tooManyUploads(res: ServerResponse) {
  res.setHeader('retry-after', '5');
  return json(res, 429, { ok: false, error: 'The hub has no room for this work now, because other work is still arriving. Try again when that is done.' });
}

/** Whoever is on this computer can read the hub's own files anyway. Nothing that came through a relay or a proxy counts. */
function onThisComputer(req: IncomingMessage): boolean {
  const { remoteAddress, localAddress } = req.socket;
  const passedOn = Object.keys(req.headers).some((name) => name === CHANNEL_HEADER || name === 'forwarded' || name.startsWith('x-forwarded-') || name.startsWith('tailscale-'));
  return !passedOn && (isLoopbackAddress(remoteAddress) || (remoteAddress !== undefined && remoteAddress === localAddress));
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function writeHubInfo(url: string): void {
  writeFileSync(paths.hubInfo(), JSON.stringify({ url, pid: process.pid, startedAt: Date.now() }, null, 2));
}

export function readHubInfo(): { url: string; pid: number; startedAt: number } | null {
  if (!existsSync(paths.hubInfo())) return null;
  try {
    return JSON.parse(readFileSync(paths.hubInfo(), 'utf8')) as { url: string; pid: number; startedAt: number };
  } catch {
    return null;
  }
}

/**
 * The third-party notices for the code and fonts bundled into the dashboard. Their licenses ask for the copyright and
 * permission notices to travel with every copy, and the built page strips them, so the hub serves this file and
 * `ym licenses` prints it, from the package, the binary or a source checkout.
 */
export function readNotices(): string {
  const here = inSea ? '' : fileURLToPath(new URL('.', import.meta.url));
  return readAsset('THIRD_PARTY_NOTICES.md', inSea ? [] : [join(here, '..', 'THIRD_PARTY_NOTICES.md')]);
}

export function clearHubInfo(): void {
  rmSync(paths.hubInfo(), { force: true });
}


/**
 * The dashboard's Content-Security-Policy. It is one self-contained document: its scripts run only if their bytes
 * hash to what this hub serves, so no inline script can be injected beside them. Styles stay inline-capable because
 * the overlays add a style element at runtime to lock page scrolling. Fonts are inlined as data URIs. Requests go
 * only to this hub.
 */
export function dashboardPolicy(html: string): string {
  const hashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter((m) => !/\bsrc\s*=/.test(m[1]!))
    .map((m) => `'sha256-${createHash('sha256').update(m[2]!, 'utf8').digest('base64')}'`);
  return [
    "default-src 'self'",
    `script-src ${hashes.length ? hashes.join(' ') : "'none'"}`,
    "style-src 'self' 'unsafe-inline'",
    "font-src data:",
    "img-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}
