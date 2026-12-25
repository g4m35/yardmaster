import { joinedByLink } from './fleet-client.ts';

/** What agent tools and commands say on a joined computer, where a second hub would only split the work. Null elsewhere. */
export function joinedNotice(): string | null {
  const [first] = joinedByLink();
  if (!first) return null;
  return `This computer is joined to a Yardmaster hub through ${new URL(first.hub).host}, and runs tasks for it in the background. `
    + 'Here, the Yardmaster tools and task commands do not work yet. Add and check tasks on the hub computer or in the dashboard.';
}
