import type { MachineChannel, Nudge } from './machine-channel.ts';
import { AccessEnded, type SavedAccess } from './fleet-client.ts';
import type { MachineSlots, WorkerLoop } from './worker.ts';

/** Keeps this computer working for its hub: reporting in, looking for work, and stopping cleanly. */

export interface ServedProject {
  name: string;
  loop: WorkerLoop;
  /** Names are folder names, so two projects can share one. This says which it is. */
  access?: SavedAccess;
}

export interface WorkerHostOptions {
  projects: ServedProject[];
  slots: MachineSlots;
  /** Set when the hub is reached through a relay. */
  channel?: MachineChannel;
  say: (line: string) => void;
  /** Technical details for the log only, not for the status a person reads. */
  note?: (line: string) => void;
  /** Whether the hub answers. Only changes are reported. */
  onReach?: (reached: boolean) => void;
  /** The hub ended this computer's access to a project. False keeps serving it, because it has new access by now. */
  onEnded?: (project: ServedProject) => boolean;
  /** Nothing is left to work for. */
  onAllEnded?: () => void;
}

const DIRECT_BEAT_MS = 3_000;
const DIRECT_TIDY_BEATS = 20;
/** A task's claim lasts 90 seconds without a report, so two reports in a row may be lost. */
const WORKING_BEAT_MS = 25_000;
/** An idle computer has nothing to say. The hub tells it when there is work. */
const IDLE_BEAT_MS = 2 * 60_000;
/** Looks for work without being told this often, in case a message was missed. */
const LOOK_ANYWAY_MS = 10 * 60_000;
const TIDY_MS = 10 * 60_000;
const SOON_MS = 500;

/** A project and what is known about work for it. */
interface Serving extends ServedProject {
  /** The hub said there is work, or a place became free. Taken when a look for work starts, so a later word is not lost. */
  told: boolean;
  /** There was work this computer could not take: it is short of space or memory, or the hub did not answer. */
  waits: boolean;
  looking: boolean;
}

const CONNECTED = 'Connected to your hub.';

export class WorkerHost {
  private readonly opts: WorkerHostOptions;
  private projects: Serving[];
  private timer: NodeJS.Timeout | null = null;
  private dueAt = 0;
  private letGo: (() => void) | null = null;
  private beating: Promise<void> | null = null;
  private again = false;
  private beats = 0;
  private lookedAt = 0;
  private tidiedAt = Date.now();
  private stopped = false;
  private lastSaid = '';
  /** Projects that ended and still save what their agents did. */
  private readonly leaving = new Set<Promise<void>>();

  constructor(opts: WorkerHostOptions) {
    this.opts = opts;
    this.projects = opts.projects.map((project) => ({ ...project, told: true, waits: false, looking: false }));
  }

  start(): void {
    const { channel } = this.opts;
    if (!channel) {
      this.timer = setInterval(() => void this.directBeat(), DIRECT_BEAT_MS);
      return;
    }
    for (const { loop } of this.projects) loop.onWork = (what) => {
      // The place that is free now may be what another project was waiting for.
      if (what === 'ended' && this.projects.length > 1) this.tellAll();
      this.schedule(SOON_MS);
    };
    this.letGo = channel.hold({
      onConnected: () => { this.opts.onReach?.(true); this.sayOnce(CONNECTED); this.tellAll(); this.beatNow(); },
      onLost: (err) => { this.opts.onReach?.(false); this.sayOnce(err.message); },
      onNudge: (nudge: Nudge) => { if (nudge.work) this.tellAll(); this.beatNow(); },
      onBroken: (how) => this.opts.note?.(`Connection lost: ${how}.`),
      working: () => this.projects.some(({ loop }) => loop.active.size > 0),
    });
  }

  async stop(message = 'worker stopping'): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const { loop } of this.projects) loop.stopAll('shutdown', message);
    await Promise.all([...this.leaving, ...this.projects.map(({ loop }) => loop.drain())]);
    this.letGo?.();
  }

  private tellAll(): void { for (const project of this.projects) project.told = true; }

  /** One line for each change, not for each try. */
  private sayOnce(line: string): void {
    if (line === this.lastSaid) return;
    this.lastSaid = line;
    this.opts.say(line);
  }

  private async directBeat(): Promise<void> {
    const tidy = ++this.beats % DIRECT_TIDY_BEATS === 0;
    await Promise.all(this.projects.map(({ loop }) => loop.heartbeat().then(() => loop.tick()).then(() => (tidy ? loop.tidyLocal() : undefined))
      .catch((err: Error) => this.opts.say(`hub request failed: ${err.message}`))));
  }

  private schedule(afterMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.dueAt = Date.now() + afterMs;
    this.timer = setTimeout(() => this.beatNow(), afterMs);
  }

  private beatNow(): void {
    if (this.stopped) return;
    if (this.beating) { this.again = true; return; }
    this.beating = this.beat().finally(() => {
      this.beating = null;
      if (!this.again) return;
      this.again = false;
      this.beatNow();
    });
  }

  private get working(): boolean { return this.projects.some(({ loop, told, waits }) => told || waits || loop.owesLook || loop.unfinished); }

  /** Only reports. Everything that can take long runs beside it, because the claims on running tasks live from reports. */
  private async beat(): Promise<void> {
    const now = Date.now();
    const next = this.working ? WORKING_BEAT_MS : IDLE_BEAT_MS;
    for (const { loop } of this.projects) loop.beatSec = next / 1000;
    // Asked together, the reports of all projects travel in one message.
    const reports = await Promise.allSettled(this.projects.map(({ loop }) => loop.heartbeat()));
    const ended = this.projects.filter((_, i) => { const r = reports[i]!; return r.status === 'rejected' && r.reason instanceof AccessEnded; });
    const problem = reports.flatMap((r) => (r.status === 'rejected' && !(r.reason instanceof AccessEnded) ? [(r.reason as Error).message] : []))[0];
    const reached = reports.some((r) => r.status === 'fulfilled');
    if (problem) this.sayOnce(problem);
    else if (reached) this.sayOnce(CONNECTED);
    this.end(ended);
    if (this.stopped) return;
    if (reached) this.workAt(now);
    // The hub was told how soon to expect the next one, so it must not come later than that.
    this.schedule((this.working ? WORKING_BEAT_MS : next) * (0.9 + Math.random() * 0.1));
  }

  private workAt(now: number): void {
    const anyway = now - this.lookedAt >= LOOK_ANYWAY_MS, tidy = now - this.tidiedAt >= TIDY_MS;
    if (anyway) this.lookedAt = now;
    if (tidy) this.tidiedAt = now;
    for (const project of this.projects) {
      if (anyway) project.told = true;
      if (project.told || project.waits || project.loop.owesLook || project.loop.unfinished) void this.lookForWork(project).then(() => (tidy ? project.loop.tidyLocal() : undefined)).catch(() => undefined);
      else if (tidy) void project.loop.tidyLocal().catch(() => undefined);
    }
  }

  /** Starts to deliver finished work, which can take many minutes, or takes new work when there is none to deliver. */
  private async lookForWork(project: Serving): Promise<void> {
    if (project.looking) return;
    project.looking = true;
    try {
      do {
        const wanted = project.told || project.waits || project.loop.owesLook;
        project.told = false;
        // A hub that could not answer, or a computer without room, is tried again with the next report.
        project.waits = await project.loop.tick().then(async () => wanted && Boolean((await project.loop.info()).holding), () => wanted);
      } while (project.told && !this.stopped);
    } finally { project.looking = false; }
    // The next report was planned before this was known. Never later than planned.
    if ((project.waits || project.loop.owesLook) && this.dueAt > Date.now() + WORKING_BEAT_MS) this.schedule(WORKING_BEAT_MS);
  }

  private end(ended: Serving[]): void {
    for (const project of ended) {
      if (this.opts.onEnded?.(project) === false) continue;
      this.projects = this.projects.filter((other) => other !== project);
      project.loop.onWork = null;
      project.loop.stopAll('shutdown', 'This computer\'s access to the project ended.');
      this.opts.say(`Your hub ended this computer's access to ${project.name}. Work already done here is kept in its folder. To join again, make a new link on the hub computer with ym pair invite.`);
      // Not awaited: the other projects still need their reports.
      const left: Promise<void> = project.loop.drain().then(() => { this.opts.slots.remove(project.loop); this.leaving.delete(left); });
      this.leaving.add(left);
    }
    if (ended.length && !this.projects.length) this.opts.onAllEnded?.();
  }
}
