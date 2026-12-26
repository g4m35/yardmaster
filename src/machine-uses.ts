// What an invitation lets another computer do. No imports, so the dashboard can bundle it.

/** `work`: it runs queued tasks. `agents`: coding agents on it use Yardmaster as they would on the hub computer. */
export type MachineUse = 'work' | 'agents';
export const MACHINE_USES: readonly MachineUse[] = ['work', 'agents'];

/** As saved. Access from before this existed only ran tasks, and anything unknown gives nothing. */
export function savedUses(text: string | null | undefined): MachineUse[] {
  if (text === null || text === undefined) return ['work'];
  return MACHINE_USES.filter((use) => text.split(',').includes(use));
}

export function describeUses(uses: readonly MachineUse[]): string {
  const words = { work: 'run queued work', agents: 'let its agents use Yardmaster' };
  return MACHINE_USES.filter((use) => uses.includes(use)).map((use) => words[use]).join(' and ') || 'nothing';
}

/** Where the hub keeps that the owner lets agents on this computer use the others without asking. */
export const elsewhereKey = (machineId: string): string => `agents_elsewhere:${machineId}`;
