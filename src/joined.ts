import { endedJoins, joinedByLink } from './fleet-client.ts';

/** What agent tools and commands say on a joined computer, where a second hub would only split the work. Null elsewhere. */
export function joinedNotice(): string | null {
  const [first] = joinedByLink();
  if (!first) {
    return endedJoins().length ? 'This computer was joined to a Yardmaster hub, and that access has ended. To join again, run ym pair invite on the hub computer and use its link here. '
      + 'To use this computer on its own instead, run: ym leave' : null;
  }
  return `This computer is joined to a Yardmaster hub through ${new URL(first.hub).host}, and runs tasks for it in the background. `
    + 'Here, the Yardmaster tools and task commands do not work yet. Add and check tasks on the hub computer or in the dashboard.';
}
