import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { allows, endedJoins, joinedByLink } from './fleet-client.ts';
import { paths } from './paths.ts';

/** What a joined computer says where it cannot do something, so that nobody starts a second hub, which would only split the work. */

const NEW_LINK = 'run ym pair invite on the hub computer and use its link here';

/** Why agent tools have no hub for this project here, or null on a computer that never joined one. */
export function joinedNotice(projectId: string | null = null): string | null {
  const joined = joinedByLink();
  const [first] = joined;
  if (!first) {
    return endedJoins().length ? `This computer was joined to a Yardmaster hub, and that access has ended. To join again, ${NEW_LINK}. `
      + 'To use this computer on its own instead, run: ym leave' : null;
  }
  const host = new URL(first.hub).host;
  if (joined.some((j) => j.projectId === projectId && !allows(j, 'agents')) || !joined.some((j) => allows(j, 'agents'))) {
    return `This computer is joined to a Yardmaster hub through ${host} and runs tasks for it, but its agents may not use Yardmaster there. To let them, ${NEW_LINK}.`;
  }
  if (!projectId) return `This computer is joined to a Yardmaster hub through ${host}. Which project do you mean? Run this in its folder, or name the folder.`;
  return `This computer is joined to a Yardmaster hub through ${host}, but not for this project. To add it, run ym start in the project on the hub computer, then ${NEW_LINK}.`;
}

/** For commands that need the hub computer itself. */
export function onlyOnHub(): string | null {
  const first = joinedByLink().find((j) => allows(j, 'agents'));
  if (!first) return joinedNotice();
  return `This computer is joined to a Yardmaster hub through ${new URL(first.hub).host}. Run this command on the hub computer, or use the dashboard. Here you can use ym add, ym status, ym land and ym call.`;
}

/** Lets the hooks of this computer's agents skip every folder that is not a joined project, without starting Node. */
export function writeJoinedRoots(): void {
  const file = paths.managedRoots();
  const own = existsSync(paths.db()) && existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  writeFileSync(file, [...new Set([...own, ...joinedByLink().flatMap((j) => j.repo ?? [])])].join('\n') + '\n');
}
