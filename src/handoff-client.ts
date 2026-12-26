import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from './api.ts';
import { SavedAccess, type SavedWorkerCredential } from './fleet-client.ts';
import { git, isAncestor, mainRepoRoot, revParse } from './git.ts';
import { ownBranchHead } from './handoff.ts';
import { HubUnreachable } from './machine-channel.ts';
import { paths } from './paths.ts';
import { shortId } from './text.ts';
import { fetchFromHub, sendBundle } from './transport.ts';
import type { Task } from './types.ts';

export interface HandIn { sessionId: string; taskId: string; generation: number; branch: string; summary: string; outcome: 'done' | 'failed'; checkout: string }

/** Some agents stop waiting for a tool after a minute, and most of the call is over by now. */
const ANSWER_WITHIN_MS = 30_000;

/** What is being handed in now. An agent that stopped waiting calls again, while its first call is still sending. */
const underWay = new Map<string, Promise<Task>>();

/**
 * Hands in a task from an agent's own copy on a joined computer: the branch is checked here, sent as a bundle with only
 * its new commits, and then submitted. The branch and the copy are never changed.
 */
export async function handInFromHere(joined: SavedWorkerCredential, client: Client, p: HandIn): Promise<Task> {
  if (p.outcome !== 'done') throw new Error('A branch can only be submitted with outcome done. To report that it failed, leave branch out.');
  const repo = await mainRepoRoot(p.checkout);
  if (!repo) throw new Error(`${p.checkout} is no longer a copy of this project.`);
  const head = await ownBranchHead(repo, p.checkout, p.branch);
  const work = JSON.stringify([joined.hub, p.sessionId, p.taskId, p.generation, p.branch, head]);
  let handing = underWay.get(work);
  if (!handing) {
    handing = sendAndSubmit(joined, client, p, repo, head).finally(() => { underWay.delete(work); });
    underWay.set(work, handing);
  }
  return await handing;
}

async function sendAndSubmit(joined: SavedWorkerCredential, client: Client, p: HandIn, repo: string, head: string): Promise<Task> {
  const { signal } = new AbortController();
  const hub = { url: joined.hub, token: new SavedAccess(joined), hubKey: joined.hubKey };
  const finished = await fetchFromHub(hub, joined.projectId, repo, signal);
  // The hub would refuse it after the checks were waited for, so say it now.
  if (!(await isAncestor(repo, finished, head))) throw new Error(`Other work was finished since you started. In ${p.checkout}, run: git merge ${finished}. Solve any conflicts, run the checks, commit, and call yard_finish_task again.`);
  if (await revParse(repo, finished) === head) throw new Error('This branch has no commits of its own to hand in. Commit your work to it first. For a task without changes, leave branch out.');
  const file = join(paths.tmp(), `${shortId('h')}.bundle`);
  try {
    await git(repo, ['bundle', 'create', file, `refs/heads/${p.branch}`, `^${finished}`]);
    const q = new URLSearchParams({ branch: p.branch, head, generation: String(p.generation) });
    if (await sendBundle(hub, `/api/sessions/${p.sessionId.replace(/^session:/, '')}/tasks/${p.taskId}/bundle?${q}`, file, signal) !== head) throw new Error('The hub did not confirm the commit. Call yard_finish_task again.');
  } finally { rmSync(file, { force: true }); }
  const submit = () => client['session.finish']({ sessionId: p.sessionId, taskId: p.taskId, generation: p.generation, summary: p.summary, outcome: p.outcome, branch: p.branch, head });
  // Submitting the same work again only answers how it is now, which is what a lost answer needs.
  for (const giveUp = Date.now() + ANSWER_WITHIN_MS; ;) {
    try { return await submit(); }
    catch (err) { if (!(err instanceof HubUnreachable) || err.away || Date.now() >= giveUp) throw err; }
    await delay(1_000);
  }
}
