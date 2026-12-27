import * as z from 'zod/v4';
import type { Coordinator } from './coordinator.ts';
import { routingFor } from './config.ts';
import { fits } from './placement.ts';
import type { Pending } from './machine-gateway.ts';
import { HIDING } from './printable.ts';
import type { Machine, MachineInfo } from './types.ts';

/** What the hub knows about the computers that run its work. */

/** Names and reasons are shown in terminals, where control characters would do things. */
export const Shown = (max: number) => z.string().max(max).regex(/^\P{Cc}*$/u);
/** A computer chooses its own name, and the owner reads it where they decide what may run on which computer. */
export const MachineName = Shown(200).min(1).refine((name) => !HIDING.test(name), 'The name of this computer has characters that do not show. Rename the computer and try again.');
const Count = z.number().int().min(0).max(10_000);
/** Not a number at all when a computer cannot measure it, which JSON writes as null. */
const Measure = z.number().min(0).max(1e12).nullish();
const SEEN = z.record(z.string(), z.number());

const REPORT = {
  agents: z.array(Shown(100)).max(100),
  repos: z.record(z.string().max(200), z.string().max(4096)),
  maxParallel: Count, running: Count,
  loadPerCpu: Measure.transform((n) => n ?? 0), freeMemMb: Measure.transform((n) => n ?? 0),
  diskFreeGb: Measure.transform((n) => n ?? undefined), worktreesGb: Measure.transform((n) => n ?? undefined),
  platform: Shown(50), version: Shown(50),
  holding: Shown(500).nullish(), beatSec: z.number().min(0).max(3600).optional(),
  partial: z.boolean().optional(), reviewFeedback: z.boolean().optional(),
};
const NOTHING = { agents: [], repos: {}, maxParallel: 0, running: 0, platform: '', version: '' };

/** What a computer says about itself. Anything else in it is left out, such as a field from a newer version. */
export const MachineReport = z.object({ ...REPORT, agents: REPORT.agents.default(NOTHING.agents), repos: REPORT.repos.default(NOTHING.repos),
  maxParallel: Count.default(0), running: Count.default(0), platform: REPORT.platform.default(''), version: REPORT.version.default('') });

const lenient = <T extends z.ZodType>(schema: T, fallback: z.output<T>) => schema.catch(fallback as never);
const Saved = z.object({
  agents: lenient(REPORT.agents, NOTHING.agents), repos: lenient(REPORT.repos, NOTHING.repos),
  maxParallel: lenient(Count, 0), running: lenient(Count, 0), loadPerCpu: lenient(REPORT.loadPerCpu, 0), freeMemMb: lenient(REPORT.freeMemMb, 0),
  diskFreeGb: lenient(REPORT.diskFreeGb, undefined), worktreesGb: lenient(REPORT.worktreesGb, undefined),
  platform: lenient(REPORT.platform, ''), version: lenient(REPORT.version, ''),
  holding: lenient(REPORT.holding, null), beatSec: lenient(REPORT.beatSec, undefined),
  partial: lenient(REPORT.partial, undefined), reviewFeedback: lenient(REPORT.reviewFeedback, undefined),
  seen: lenient(SEEN.optional(), undefined),
}).catch({ ...NOTHING, loadPerCpu: 0, freeMemMb: 0 } as never);

/** A saved report, which an earlier version may have kept without checking it. What makes no sense counts as not said. */
export function savedInfo(text: string): MachineInfo {
  let value: unknown = null;
  try { value = JSON.parse(text); } catch { /* Read as a computer that said nothing. */ }
  return Saved.parse(value) as MachineInfo;
}

const ONLINE_MS = 60_000;
/** However rarely a computer says it reports, it counts as offline after this long. */
const ONLINE_MAX_MS = 5 * 60_000;

/** A computer behind a relay reports less often while it is idle, and says how often. */
export function onlineWindowMs(info: Pick<MachineInfo, 'beatSec'>): number {
  const beat = typeof info.beatSec === 'number' && info.beatSec > 0 ? info.beatSec * 1000 : 0;
  return Math.min(ONLINE_MAX_MS, Math.max(ONLINE_MS, beat * 2 + 30_000));
}

export const isOnline = (m: Pick<Machine, 'info' | 'last_seen'>, now = Date.now()): boolean => now - m.last_seen < onlineWindowMs(m.info);

/** A computer that only has agents never reports. Behind a relay they say hello every five minutes. */
const AGENTS_WITHIN_MS = 6 * 60_000;
export const hasAgentsNow = (m: Pick<Machine, 'last_seen'>, now = Date.now()): boolean => now - m.last_seen < AGENTS_WITHIN_MS;

/**
 * A joined computer reports once per project, because each credential opens only one. The other projects it reported
 * lately still count, so the computer does not seem to lose and gain them with every report.
 */
export function mergeInfo(previous: MachineInfo | undefined, info: MachineInfo, now = Date.now()): MachineInfo {
  if (!info.partial) return info;
  const kept = Object.entries(previous?.seen ?? {}).filter(([id, at]) => now - at < onlineWindowMs(info) && previous?.repos[id] !== undefined);
  const mine = Object.keys(info.repos).map((id): [string, number] => [id, now]);
  return { ...info,
    repos: { ...Object.fromEntries(kept.map(([id]) => [id, previous!.repos[id]!])), ...info.repos },
    seen: Object.fromEntries([...kept, ...mine]) };
}

/** Whether version `a` is older than `b`. Versions that are not three numbers are never called old. */
export function isOlder(a: string | undefined, b: string): boolean {
  const numbers = (v: string | undefined) => /^(\d+)\.(\d+)\.(\d+)/.exec(v ?? '')?.slice(1).map(Number);
  const x = numbers(a), y = numbers(b);
  if (!x || !y) return false;
  const differs = x.findIndex((n, i) => n !== y[i]);
  return differs !== -1 && x[differs]! < y[differs]!;
}

/** What a joined computer should look at now: work it could start, and tasks of its own that were stopped or changed. */
export function pendingFor(coord: Coordinator, machineId: string, projectIds: string[], now = Date.now()): Pending {
  return coord.pass(() => {
    const machine = coord.getMachine(machineId);
    if (!machine) return { work: '', control: '' };
    const work = projectIds.flatMap((id) => {
      const config = coord.configFor(id);
      return coord.queuedTasks(id, 50).filter((t) => !t.assignee && !t.native_handoff && fits(coord, t.run_on, machineId)
        && (t.agent ? [t.agent] : routingFor(config, t.tier)).some((agent) => machine.info.agents.includes(agent))
        && !coord.blocker(t, now)).map((t) => `${t.id}:${t.generation}`);
    });
    const control = coord.db.prepare(`SELECT id, status, control, generation FROM tasks WHERE machine_id = ?
      AND (control IS NOT NULL OR status = 'canceled') ORDER BY updated_at DESC, id LIMIT 20`).all(machineId) as { id: string; status: string; control: string | null; generation: number }[];
    return { work: work.join(' '), control: control.map((t) => `${t.id}:${t.generation}:${t.status}:${t.control ?? ''}`).join(' ') };
  });
}
