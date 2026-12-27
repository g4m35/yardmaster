/** Finished work and its way into the project, shared by the hub and the dashboard. No imports: the page bundles this file. */

export interface FinishedWork {
  projectId: string;
  name: string;
  /** One pull request on GitHub, or the project's own branch on the hub computer moves forward. */
  way: 'pull_request' | 'branch';
  /** The branch it goes into, without the remote's name. */
  branch: string;
  /** Finished tasks that are not in the project yet. `tasks` holds the newest of them. */
  count: number;
  tasks: { id: string; title: string }[];
  sending: boolean;
  /** Why the last try did not work, as a sentence. */
  problem: string | null;
}

export interface DeliverResult {
  /** `sending`: it goes on after this answer; the list says how it ended. */
  state: 'delivered' | 'nothing' | 'sending';
  way: FinishedWork['way'] | null;
  count: number;
  url: string | null;
}
