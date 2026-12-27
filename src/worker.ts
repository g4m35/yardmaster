import { cpus, hostname, loadavg, platform } from 'node:os';
import type { Client } from './api.ts';
import { agentSettings, deepMerge, resolveConfig, type Config, worktreeRootOf } from './config.ts';
import { HubBusy, HubUnreachable } from './machine-channel.ts';
import { patientClient } from './patience.ts';
import { LEASE_MS } from './worker-policy.ts';
import { runAttempt, Semaphore, type Pace, type StopReason } from './runner.ts';
import { currentProcessScopeSignal, withProcessScope } from './proc.ts';
import { memoryHold, sampleMemory, type MemorySampler } from './machine-pressure.ts';
import { WorkerJournal, type JournalArtifact } from './worker-journal.ts';
import { git, isClean, isLinkedWorktreeOf, listWorktrees, revParse } from './git.ts';
import { freeGb, gb } from './disk.ts';
import { worktreeBytes } from './dependency-disk.ts';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineInfo, Project, Task } from './types.ts';
import { VERSION } from './version.ts';

export interface BranchTransport {
  /** Canonical hub identity for channel-local recovery. Wrappers may instead pass WorkerLoop.hub. */
  readonly hub?: string;
  /** Make sure `sha` (the integration head on the hub) exists in the local clone. `claim` is the one it is needed for. */
  fetchBase(project: Project, repoPath: string, sha: string, signal?: AbortSignal, claim?: { taskId: string; generation: number }): Promise<void>;
  /** Send the finished task branch to the hub so it can be merged there. */
  uploadBranch(task: Task, repoPath: string, branch: string, base: string, signal?: AbortSignal): Promise<{ head: string }>;
}

interface Active {
  task: Task;
  agent: string;
  /** Until when the claim surely lasts, by this computer's clock. */
  leaseUntil: number;
  stop?: (reason: StopReason, message: string) => void;
}

/** What the projects of one computer share: its limit on tasks at a time, and a queue for each coding agent. */
export class MachineSlots {
  /** One project at a time looks for work, so two cannot both take the last free place. */
  readonly gate = new Semaphore(1);
  readonly agents = new Map<string, Semaphore>();
  private readonly loops = new Set<WorkerLoop>();

  add(loop: WorkerLoop): void { this.loops.add(loop); }
  remove(loop: WorkerLoop): void { this.loops.delete(loop); }
  get running(): number { return [...this.loops].reduce((n, loop) => n + loop.active.size, 0); }
  get idle(): boolean { return [...this.loops].every((loop) => loop.active.size === 0 && !loop.holdsWork); }
  byAgent(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const loop of this.loops) for (const { agent } of loop.active.values()) counts[agent] = (counts[agent] ?? 0) + 1;
    return counts;
  }
}

/**
 * Pulls work for one machine and runs it. The hub runs one of these for its own machine; every other
 * machine runs `ym worker`, which is the same loop talking to the hub over HTTP.
 */
export class WorkerLoop {
  private readonly slots: MachineSlots;
  private readonly pace: Pace | undefined;
  private readonly partial: boolean;
  onWork: ((what: 'started' | 'ended') => void) | null = null;
  /** How long the hub may go without hearing from this computer, when that is not a few seconds. */
  beatSec: number | undefined;
  readonly active = new Map<string, Active>();
  private readonly client: Client;
  readonly machineId: string;
  private readonly name: string;
  private readonly repos: () => Record<string, string>;
  private readonly agents: () => string[];
  private readonly local: () => Config;
  private readonly transport: BranchTransport | null;
  private readonly verifySlots: Semaphore;
  private readonly journal: WorkerJournal | null;
  private readonly adoptLegacyJournal: boolean;
  private preparing: Promise<void> | null = null;
  private held = new Set<string>();
  private recovering: Promise<void> | null = null;
  private tidying: Promise<void> | null = null;
  private readonly uploading = new Map<string, AbortController>();
  private claiming: Promise<void> | null = null;
  private lookAgain = false;
  private stopped = false;
  private lastResourceWarn = 0;
  private lastDiskWarn = 0;
  private readonly onDiskPressure: (() => Promise<void>) | null;
  private readonly sampleMemory: MemorySampler;
  private readonly loadPerCpu: () => number;

  constructor(opts: {
    client: Client;
    machineId: string;
    name?: string;
    repos: () => Record<string, string>;
    agents: () => string[];
    localConfig: () => Config;
    transport?: BranchTransport;
    hub?: string;
    adoptLegacyJournal?: boolean;
    verifySlots: Semaphore;
    /** Called when worktrees exceed their disk quota; the hub uses it to run cleanup. */
    onDiskPressure?: () => Promise<void>;
    sampleMemory?: MemorySampler;
    loadPerCpu?: () => number;
    /** Shared by the loops of one computer that serves several projects. */
    slots?: MachineSlots;
    pace?: Pace;
    /** This loop reports for one of the computer's projects. */
    partial?: boolean;
  }) {
    this.slots = opts.slots ?? new MachineSlots();
    this.slots.add(this);
    this.pace = opts.pace;
    this.partial = opts.partial ?? false;
    this.onDiskPressure = opts.onDiskPressure ?? null;
    this.sampleMemory = opts.sampleMemory ?? sampleMemory;
    this.loadPerCpu = opts.loadPerCpu ?? (() => loadavg()[0]! / Math.max(1, cpus().length));
    this.client = opts.client;
    this.machineId = opts.machineId;
    this.name = opts.name ?? hostname();
    this.repos = opts.repos;
    this.agents = opts.agents;
    this.local = opts.localConfig;
    this.transport = opts.transport ?? null;
    this.adoptLegacyJournal = opts.adoptLegacyJournal ?? false;
    if (this.transport && !opts.hub && !this.transport.hub) throw new Error('A remote worker requires its canonical hub identity for recovery.');
    this.journal = this.transport ? new WorkerJournal(this.machineId, { hub: opts.hub ?? this.transport.hub!, projectIds: Object.keys(this.repos()) }) : null;
    this.verifySlots = opts.verifySlots;
  }

  private async prepare(): Promise<void> {
    if (!this.journal) return;
    this.journal.assertScope(Object.keys(this.repos()));
    this.preparing ??= this.journal.acquire(this.client, { adoptLegacy: this.adoptLegacyJournal }).catch(error => { this.preparing = null; throw error; });
    await this.preparing;
  }

  async disk(): Promise<{ freeGb: number; worktreesGb: number }> {
    const cfg = this.local();
    const root = worktreeRootOf(cfg);
    return { freeGb: freeGb(root), worktreesGb: (await worktreeBytes(root, cfg.worktree.shareDirs)) / 1e9 };
  }

  /** Whether earlier work here still needs its process stopped or its result delivered. */
  get holdsWork(): boolean { return this.held.size > 0; }
  get unfinished(): boolean {
    return this.active.size > 0 || this.holdsWork || this.uploading.size > 0 || Object.keys(this.journal?.runs ?? {}).length > 0
      || Object.values(this.journal?.artifacts ?? {}).some((a) => !a.uploaded && !a.retired && a.failures < 6);
  }

  async info(): Promise<MachineInfo> {
    const disk = await this.disk();
    return {
      ...(this.beatSec ? { beatSec: this.beatSec } : {}), ...(this.partial ? { partial: true } : {}),
      holding: this.diskProblem(disk) ?? await this.loadProblem(),
      diskFreeGb: Math.round(disk.freeGb * 10) / 10,
      worktreesGb: Math.round(disk.worktreesGb * 100) / 100,
      agents: this.agents(),
      repos: this.repos(),
      maxParallel: this.local().maxParallel,
      running: this.slots.running,
      loadPerCpu: this.loadPerCpu(),
      freeMemMb: Math.round((await this.sampleMemory()).availableMb),
      platform: platform(),
      version: VERSION,
      reviewFeedback: true,
    };
  }

  async heartbeat(): Promise<void> {
    if (this.stopped) return;
    await this.prepare();
    const running = new Map([...this.active.values()].map(({ task }) => [task.id, { taskId: task.id, generation: task.generation }]));
    for (const artifact of Object.values(this.journal?.artifacts ?? {})) if (!artifact.uploaded && !artifact.retired && artifact.failures < 6) running.set(artifact.taskId, { taskId: artifact.taskId, generation: artifact.generation });
    const askedAt = Date.now();
    const result = await this.client['machine.heartbeat']({
      id: this.machineId,
      name: this.name,
      info: await this.info(),
      running: [...running.values()],
    });
    for (const control of result.controls) {
      const entry = this.active.get(control.taskId);
      if (entry && control.renewed) entry.leaseUntil = askedAt + LEASE_MS;
      this.applyControl(control.taskId, control);
    }
    // Uploads outlive runAttempt's control poll; inspect their current owner every heartbeat.
    for (const taskId of this.uploading.keys()) {
      const current = await this.client['task.peek']({ id: taskId }).catch(() => null);
      if (current) this.applyControl(taskId, current);
    }
  }

  private async hasCapacity(): Promise<boolean> {
    if (this.slots.running >= this.local().maxParallel) return false;
    if (!(await this.diskOk())) return false;
    const why = await this.loadProblem();
    if (!why) return true;
    if (Date.now() - this.lastResourceWarn > 5 * 60_000) {
      this.lastResourceWarn = Date.now();
      await this.client['task.event']({ projectId: null, taskId: null, level: 'info', kind: 'machine.busy', message: `${this.name} is busy (${why}); holding new work until it frees up.` }).catch(() => undefined);
    }
    return false;
  }

  /**
   * Memory is checked before the first task too, because other programs share this machine and running out of it hurts
   * all of them. Load is not: a load average lags and stays high on busy machines (and macOS counts threads waiting on
   * I/O), so holding the first task on it can stall a machine indefinitely with nothing running. A process held for
   * recovery may still be running, so it counts as running here.
   */
  private async loadProblem(): Promise<string | null> {
    const limits = this.local().resources;
    const load = this.slots.idle ? 0 : this.loadPerCpu();
    return load > limits.maxLoadPerCpu ? `load ${load.toFixed(2)}/cpu` : memoryHold(await this.sampleMemory(), limits);
  }

  private diskProblem(d: { freeGb: number; worktreesGb: number }): string | null {
    const cfg = this.local().disk;
    if (d.freeGb < cfg.minFreeGb) return `only ${d.freeGb.toFixed(1)} GB free on the worktree disk (minimum ${cfg.minFreeGb} GB)`;
    if (cfg.maxWorktreesGb !== null && d.worktreesGb > cfg.maxWorktreesGb) return `worktrees use ${gb(d.worktreesGb * 1e9)}, over the ${cfg.maxWorktreesGb} GB quota`;
    return null;
  }

  /** New worktrees need room: hold work when the disk is nearly full or Yardmaster's quota is used up. */
  private async diskOk(): Promise<boolean> {
    const problem = this.diskProblem(await this.disk());
    if (!problem) return true;
    // Cleaning can take a while; work is held either way, so don't make this check wait for it.
    if (this.onDiskPressure) void this.onDiskPressure().catch(() => undefined);
    if (Date.now() - this.lastDiskWarn > 10 * 60_000) {
      this.lastDiskWarn = Date.now();
      await this.client['task.event']({ projectId: null, taskId: null, level: 'warn', kind: 'machine.disk', message: `${this.name} is holding new work: ${problem}. Finished worktrees and build output are cleaned automatically; run "ym disk" to see what is using space.` }).catch(() => undefined);
    }
    return false;
  }

  /**
   * On machines other than the hub, worktrees of finished tasks are removed once the hub confirms the task is
   * done with the exact accepted commit. Unmerged, detached, locked, dirty or active worktrees are kept.
   */
  async tidyLocal(): Promise<void> {
    if (!this.transport || this.stopped) return;
    if (this.tidying) return this.tidying;
    this.tidying = this.tidyOwned();
    try { await this.tidying; } finally { this.tidying = null; }
  }

  private async tidyOwned(): Promise<void> {
    await this.prepare();
    if (this.stopped) return;
    const cfg = this.local();
    const root = worktreeRootOf(cfg);
    if (!existsSync(root)) return;
    for (const [projectId, repo] of Object.entries(this.repos())) {
      for (const group of readdirSync(root)) {
        if (!group.endsWith(projectId.slice(2, 8))) continue;
        for (const taskId of readdirSync(join(root, group))) {
          if (!taskId.startsWith('t-') || this.active.has(taskId) || this.held.has(taskId) || Object.values(this.journal?.runs ?? {}).some(run => run.taskId === taskId)) continue;
          const path = join(root, group, taskId);
          if (!isLinkedWorktreeOf(path, repo)) continue;
          const t = await this.client['task.peek']({ id: taskId }).catch(() => null);
          // Only the exact commit acknowledged by the hub can be discarded. Detached work, locks,
          // new commits and nonterminal tasks are preserved, including their build/setup artifacts.
          if (!t || t.status !== 'done' || !t.head_sha || t.branch !== `yardmaster/${taskId}`) continue;
          const artifact = this.journal?.accepted(taskId, t.generation);
          const accepted = artifact?.head ?? t.head_sha;
          if (artifact && (artifact.branch !== t.branch || artifact.assignee !== t.assignee)) continue;
          // A merge commit differs from the verified branch tip. Fetch it before proving ancestry.
          if (!(await revParse(repo, t.head_sha))) {
            const project = await this.client['worker.project']({ projectId });
            await this.transport!.fetchBase(project, repo, t.head_sha).catch(() => undefined);
          }
          if ((await git(repo, ['merge-base', '--is-ancestor', accepted, t.head_sha], { allowFail: true })).code !== 0) continue;
          const entry = (await listWorktrees(repo)).find((w) => w.path === path);
          if (!entry || entry.locked || entry.prunable || entry.branch !== t.branch || entry.head !== accepted) continue;
          if (!(await isClean(path))) continue;
          const current = await this.client['task.peek']({ id: taskId }).catch(() => null);
          if (!current || current.status !== 'done' || current.generation !== t.generation || current.assignee !== t.assignee || current.head_sha !== t.head_sha ||
              current.branch !== t.branch || this.active.has(taskId)) continue;
          const latest = (await listWorktrees(repo)).find((w) => w.path === path);
          if (!latest || latest.locked || latest.prunable || latest.branch !== t.branch || latest.head !== accepted ||
              !isLinkedWorktreeOf(path, repo) || !(await isClean(path)) || this.active.has(taskId) || this.stopped) continue;
          // Git's own worktree removal honors locks; bypassing it via the fast path would lose that guard.
          const removed = await git(repo, ['worktree', 'remove', path], { allowFail: true });
          if (removed.code !== 0) continue;
          // Compare-and-delete: a branch advanced during removal must survive.
          await git(repo, ['update-ref', '-d', `refs/heads/${t.branch}`, accepted], { allowFail: true });
          if (this.journal && artifact) { delete this.journal.artifacts[taskId]; this.journal.save(); }
        }
      }
    }
  }

  private applyControl(taskId: string, control: { generation: number; assignee: string | null; status: string; control: string | null }): void {
    const task = this.active.get(taskId)?.task;
    const artifact = this.journal?.artifacts[taskId];
    const generation = task?.generation ?? artifact?.generation;
    const assignee = task?.assignee ?? artifact?.assignee;
    let reason: StopReason | null = null;
    if (control.generation !== generation || control.assignee !== assignee) reason = 'lost';
    else if (control.status === 'canceled') reason = 'canceled';
    else if (control.control === 'stop-pause') reason = 'shutdown';
    else if (control.control === 'redirect') reason = 'redirected';
    else if (control.control || !['running', 'verifying', 'ready'].includes(control.status)) reason = 'stopped';
    if (reason) {
      this.active.get(taskId)?.stop?.(reason, 'Hub stopped this claim.');
      this.uploading.get(taskId)?.abort('Hub stopped this claim.');
    }
  }

  /** Whether finished work that an earlier try left here is on its way now. */
  get delivering(): boolean { return [...this.uploading.keys()].some((id) => !this.active.has(id)); }
  /** The last look for work ended without asking for any: finished work goes first, there was no room, or it failed. */
  owesLook = false;

  /**
   * Recovery precedes admission and is shared by overlapping timer calls. It starts the uploads that are due and does not
   * wait for them: the hub calls work missing of which it hears nothing for long, so one that failed must be tried again
   * while a long one is still under way.
   */
  async recoverLocal(): Promise<void> {
    if (!this.journal || this.stopped) return;
    if (this.recovering) return this.recovering;
    this.recovering = (async () => {
      await this.prepare();
      if (this.stopped) return;
      // The run of an upload under way belongs to a live process here, not to one that an earlier controller left.
      this.held = await this.journal!.recover(this.client, new Set([...this.active.keys(), ...this.uploading.keys()]));
      for (const a of Object.values(this.journal!.artifacts)) {
        if (a.uploaded || a.retired || a.failures >= 6 || a.retryAt > Date.now() || this.held.has(a.taskId) || this.active.has(a.taskId) || this.uploading.has(a.taskId)) continue;
        void this.retryUpload(a).catch((err: Error) => console.error(`Could not send finished work: ${err.message}`)).finally(() => this.onWork?.('ended'));
      }
    })();
    try { await this.recovering; } finally { this.recovering = null; }
  }

  private async retryUpload(artifact: JournalArtifact): Promise<void> {
    if (!this.transport || !this.journal || this.stopped || this.uploading.has(artifact.taskId)) return;
    const abort = new AbortController();
    this.uploading.set(artifact.taskId, abort);
    try {
      const detail = await this.client['task.get']({ id: artifact.taskId });
      let fresh = detail.task;
      // Never adopt a replacement claim or upload a later local commit.
      if (fresh.generation !== artifact.generation || fresh.assignee !== artifact.assignee || !['running', 'verifying', 'ready'].includes(fresh.status) || fresh.control) {
        artifact.retired = true; this.journal.save(); return;
      }
      const recorded = detail.runs.filter(run => run.role === 'implement' && run.generation === artifact.generation && run.machine_id === this.machineId).at(-1);
      if (!recorded || ['running', 'lost', 'cleanup_failed'].includes(recorded.status) || recorded.pid !== null || recorded.phase?.endsWith(':spawning')) throw new Error('Upload held: no stopped implementation process belongs to this claim.');
      const owner = { generation: artifact.generation, assignee: artifact.assignee };
      if (fresh.head_sha === artifact.head && fresh.branch === artifact.branch && fresh.status !== 'ready') fresh = await this.reportReady(artifact, recorded) ?? fresh;
      if (fresh.status !== 'ready' || fresh.head_sha !== artifact.head || fresh.branch !== artifact.branch) {
        // The hub never accepted this work, so holding on to its claim would keep the task from everyone.
        artifact.retired = true; this.journal.save(); return;
      }
      // Coding has already acknowledged run.exit. Reopen only its durable utility journal,
      // never a model attempt or budget reservation, before doing any local bundle work.
      if (this.journal.runs[recorded.id]) throw new Error('Upload held: the implementation run still requires recovery.');
      this.journal.runs[recorded.id] = { runId: recorded.id, taskId: artifact.taskId, owner, worktree: fresh.worktree, pid: null, startedAt: null, phase: 'upload', idlePhase: 'upload' };
      this.journal.save();
      const api = this.journal.wrap(this.client);
      try {
        await api['run.update']({ runId: recorded.id, owner, patch: { phase: 'upload' } });
        const accepted = await withProcessScope({ signal: abort.signal, hookTimeoutMs: this.pace?.hookMs,
          beforeSpawn: child => api['run.utility']({ runId: recorded.id, taskId: artifact.taskId, owner, operation: { action: 'intent', token: child.token, command: child.command } }),
          onSpawn: (token, child) => api['run.utility']({ runId: recorded.id, taskId: artifact.taskId, owner, operation: { action: 'spawn', token, pid: child.pid, startedAt: child.startedAt } }),
          onExit: (token, result) => api['run.utility']({ runId: recorded.id, taskId: artifact.taskId, owner, operation: { action: 'exit', token, pid: result.pid, startedAt: result.startedAt, reaped: result.reaped } }),
        }, async () => {
          if (this.repos()[fresh.project_id] !== artifact.repo || await revParse(artifact.repo, `refs/heads/${artifact.branch}`) !== artifact.head) throw new Error('Local accepted branch moved; upload held.');
          return this.transport!.uploadBranch(fresh, artifact.repo, artifact.branch, artifact.base, currentProcessScopeSignal());
        });
        if (accepted.head !== artifact.head) throw new Error('Hub did not acknowledge the accepted commit.');
      } finally {
        // The wrapper replays every token before acknowledging and deleting the local row.
        await api['run.exit']({ runId: recorded.id, taskId: artifact.taskId, owner, reaped: true, noLaunchPhase: 'upload' });
      }
      artifact.uploaded = true; delete artifact.error; this.journal.save();
    } catch (err) {
      if (abort.signal.aborted || this.stopped) return;
      if (err instanceof HubUnreachable || err instanceof HubBusy) {
        // A hub that sleeps or has no place says nothing about this work, so waiting for it does not use up the tries. The
        // next look for work comes only once the hub answers again, and each wait for a place lasts minutes.
        artifact.retryAt = 0; artifact.error = err.message; this.journal.save();
        return;
      }
      artifact.failures++; artifact.retryAt = Date.now() + Math.min(60_000, 1000 * 2 ** (artifact.failures - 1)); artifact.error = (err as Error).message;
      this.journal.save();
      if (artifact.failures >= 6) await this.client['task.update']({ id: artifact.taskId, owner: { generation: artifact.generation, assignee: artifact.assignee, statuses: ['ready'] }, patch: { status: 'needs_human', attention: `Branch upload failed after 6 tries: ${artifact.error}. The accepted local branch is preserved.`, lease_until: null } }).catch(() => undefined);
    } finally { this.uploading.delete(artifact.taskId); }
  }

  /** The work passed its checks, but the connection was lost before the hub heard it. */
  private async reportReady(artifact: JournalArtifact, run: { status: string }): Promise<Task | null> {
    if (!artifact.ready || run.status !== 'succeeded') return null;
    return await this.client['task.update']({ id: artifact.taskId, owner: { generation: artifact.generation, assignee: artifact.assignee }, patch: artifact.ready });
  }

  /** Asked while it already looks, it looks once more: what it was told may be newer than what the hub answered. */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.lookAgain = true;
    return this.claiming ??= this.lookForWork();
  }

  private async lookForWork(): Promise<void> {
    try {
      while (this.lookAgain && !this.stopped) {
        this.lookAgain = false;
        let asked = false;
        try {
          await this.prepare();
          await this.recoverLocal();
          // Finished work goes first, so that it cannot pile up here. The next look after it went is for new work.
          if (this.delivering) continue;
          const release = await this.slots.gate.acquire();
          try { asked = await this.claimWork(); } finally { release(); }
        } finally { this.owesLook = !asked; }
      }
    } finally { this.claiming = null; }
  }

  /** Whether it asked the hub for work. */
  private async claimWork(): Promise<boolean> {
    let asked = false;
    while (!this.stopped && (await this.hasCapacity())) {
      const runningByAgent = this.slots.byAgent();
      const askedAt = Date.now();
      const claim = await this.client['worker.claim']({ machineId: this.machineId, agents: this.agents(), repos: this.repos(), runningByAgent, reviewFeedback: true,
        activeTaskIds: [...new Set([...this.active.keys(), ...this.held, ...Object.values(this.journal?.artifacts ?? {}).filter(a => !a.uploaded && !a.retired && a.failures < 6).map(a => a.taskId)])] });
      asked = true;
      if (!claim) break;
      if (this.stopped) {
        // A shutdown may have happened while the hub was handing us this claim, before an active entry existed.
        await this.client['task.update']({ id: claim.task.id,
          owner: { generation: claim.task.generation, attempt: claim.task.attempts, assignee: claim.task.assignee ?? '', statuses: ['running'] },
          patch: { status: 'queued', attempts: Math.max(0, claim.task.attempts - 1), assignee: null, machine_id: null, lease_until: null },
        });
        break;
      }
      this.launch(claim, askedAt + LEASE_MS);
    }
    return asked;
  }

  private launch(claim: NonNullable<Awaited<ReturnType<Client['worker.claim']>>>, leaseUntil: number): void {
    const { task, project, route } = claim;
    const entry: Active = { task, agent: route.agent, leaseUntil };
    let pendingStop: { reason: StopReason; message: string } | null = null;
    entry.stop = (reason, message) => { pendingStop = { reason, message }; };
    this.active.set(task.id, entry);
    this.onWork?.('started');
    const local = this.local();
    const config = resolveConfig([claim.config, { agents: deepMerge(claim.config.agents, local.agents), worktreeRoot: local.worktreeRoot, effortRouting: local.effortRouting }]);
    const repoPath = this.repos()[project.id]!;
    void (async () => {
      try {
        if (!claim.startPoint) throw new Error('The hub could not provide a starting commit.');
        const outcome = await runAttempt({
          api: this.journal?.wrap(patientClient(this.client, () => (this.stopped ? 0 : entry.leaseUntil)), { repo: repoPath, branch: task.branch ?? `yardmaster/${task.id}`, base: claim.startPoint }) ?? this.client, machineId: this.machineId, task, project, repoPath, agent: route.agent, model: route.model, config,
          prepareBase: this.transport ? async (signal) => {
            if (!(await revParse(repoPath, claim.startPoint!))) await this.transport!.fetchBase(project, repoPath, claim.startPoint!, signal, { taskId: task.id, generation: task.generation });
          } : undefined,
          startPoint: claim.startPoint, pace: this.pace, verifySlots: this.verifySlots, onSpawn: (stop) => {
            entry.stop = stop;
            if (pendingStop) stop(pendingStop.reason, pendingStop.message);
          }, installed: this.agents(), reserveAgent: (agent, signal) => {
            let slots = this.slots.agents.get(agent);
            if (!slots) { slots = new Semaphore(agentSettings(config, agent).maxParallel); this.slots.agents.set(agent, slots); }
            return slots.acquire(signal);
          },
        });
        if (outcome.status === 'ready' && this.transport) {
          if (!this.journal!.accepted(task.id, task.generation)) throw new Error('Ready artifact missing from recovery journal.');
          await this.retryUpload(this.journal!.artifacts[task.id]!);
        }
      } catch (err) {
        // The hub was away longer than the claim lasted. What happened here is in the journal, which settles it with the
        // hub once it is back; saying something went wrong with the work would not be true.
        if (err instanceof HubUnreachable) return;
        // Fenced: if the task was taken over elsewhere meanwhile, this stale error must not overwrite it.
        await this.client['task.update']({ id: task.id, owner: { generation: task.generation, attempt: task.attempts, assignee: task.assignee ?? '', statuses: ['running', 'verifying', 'ready'] }, patch: { status: 'needs_human', attention: `This machine (${this.name}) hit an error: ${(err as Error).message}`, lease_until: null } }).catch(() => undefined);
        await this.client['task.event']({ projectId: task.project_id, taskId: task.id, owner: { generation: task.generation, assignee: task.assignee ?? '' }, level: 'error', kind: 'worker.error', message: `${this.name}: ${(err as Error).message}` }).catch(() => undefined);
      } finally {
        this.active.delete(task.id);
        this.onWork?.('ended');
        // A hub that cannot be reached now is asked again with the next report.
        void this.tick().catch(() => undefined);
      }
    })();
  }

  stopAll(reason: StopReason, message: string): void {
    this.stopped = true;
    for (const a of this.active.values()) a.stop?.(reason, message);
    for (const abort of this.uploading.values()) abort.abort(message);
  }

  async drain(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    await this.preparing?.catch(() => undefined);
    while ((this.active.size || this.uploading.size || this.recovering || this.tidying || this.claiming) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    if (this.stopped && !this.active.size && !this.uploading.size && !this.recovering && !this.tidying && !this.claiming) this.journal?.release();
  }
}
