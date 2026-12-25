import type { MachineChannel, Nudge } from './machine-channel.ts';
import { AccessEnded } from './fleet-client.ts';
import type { MachineSlots, WorkerLoop } from './worker.ts';

/** Keeps this computer working for its hub: reporting in, looking for work, and stopping cleanly. */

export interface ServedProject { name: string; loop: WorkerLoop }

export interface WorkerHostOptions {
  projects: ServedProject[];
  slots: MachineSlots;
  /** Set when the hub is reached through a relay. */
  channel?: MachineChannel;
  say: (line: string) => void;
  /** The hub ended this computer's access to a project. */
  onEnded?: (project: ServedProject) => void;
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

export class WorkerHost {
  private readonly opts: WorkerHostOptions;
  private projects: ServedProject[];
  private timer: NodeJS.Timeout | null = null;
  private letGo: (() => void) | null = null;
  private beating: Promise<void> | null = null;
  private again = false;
  private beats = 0;
  /** The hub said there is work this computer has not been able to take yet. */
  private workWaits = false;
  /** Look for work with the next report, whether or not there is any. */
  private look = true;
  private lookedAt = 0;
  private tidiedAt = Date.now();
  private stopped = false;
  private lastSaid = '';

  constructor(opts: WorkerHostOptions) {
    this.opts = opts;
    this.projects = [...opts.projects];
  }

  start(): void {
    const { channel } = this.opts;
    if (!channel) {
      this.timer = setInterval(() => void this.directBeat(), DIRECT_BEAT_MS);
      return;
    }
    for (const { loop } of this.projects) loop.onWork = (what) => {
      // The place that is free now may be what another project was waiting for.
      if (what === 'ended' && this.projects.length > 1) this.look = true;
      this.schedule(SOON_MS);
    };
    this.letGo = channel.hold({
      onConnected: () => { this.sayOnce('Connected to your hub.'); this.look = true; this.beatNow(); },
      onLost: (err) => this.sayOnce(err.message),
      onNudge: (nudge: Nudge) => { if (nudge.work) this.workWaits = true; this.beatNow(); },
    });
  }

  async stop(message = 'worker stopping'): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const { loop } of this.projects) loop.stopAll('shutdown', message);
    await Promise.all(this.projects.map(({ loop }) => loop.drain()));
    this.letGo?.();
  }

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

  private get working(): boolean { return this.workWaits || this.projects.some(({ loop }) => loop.unfinished); }

  private async beat(): Promise<void> {
    const now = Date.now();
    const next = this.working ? WORKING_BEAT_MS : IDLE_BEAT_MS;
    for (const { loop } of this.projects) loop.beatSec = next / 1000;
    // Asked together, the reports of all projects travel in one message.
    const reports = await Promise.allSettled(this.projects.map(({ loop }) => loop.heartbeat()));
    const ended = this.projects.filter((_, i) => { const r = reports[i]!; return r.status === 'rejected' && r.reason instanceof AccessEnded; });
    if (ended.length) await this.end(ended);
    const problem = reports.flatMap((r) => (r.status === 'rejected' && !(r.reason instanceof AccessEnded) ? [(r.reason as Error).message] : []))[0];
    if (problem) this.sayOnce(problem);
    const reached = reports.some((r) => r.status === 'fulfilled');
    if (reached && !this.stopped && (this.look || this.working || now - this.lookedAt >= LOOK_ANYWAY_MS)) {
      this.lookedAt = now;
      this.look = false;
      await Promise.allSettled(this.projects.map(({ loop }) => loop.tick()));
      // Held back by a full disk or low memory: look again with each report until that passes.
      this.workWaits &&= (await Promise.all(this.projects.map(({ loop }) => loop.info()))).some((info) => info.holding);
    }
    if (reached && !this.stopped && now - this.tidiedAt >= TIDY_MS) {
      this.tidiedAt = now;
      await Promise.allSettled(this.projects.map(({ loop }) => loop.tidyLocal()));
    }
    this.schedule((this.working ? WORKING_BEAT_MS : IDLE_BEAT_MS) * (0.9 + Math.random() * 0.1));
  }

  private async end(ended: ServedProject[]): Promise<void> {
    this.projects = this.projects.filter((project) => !ended.includes(project));
    for (const project of ended) {
      project.loop.onWork = null;
      project.loop.stopAll('shutdown', 'This computer\'s access to the project ended.');
      this.opts.say(`Your hub ended this computer's access to ${project.name}. Work already done here is kept in its folder. To join again, make a new link on the hub computer with ym pair invite.`);
      await project.loop.drain();
      this.opts.slots.remove(project.loop);
      this.opts.onEnded?.(project);
    }
    if (!this.projects.length) this.opts.onAllEnded?.();
  }
}
