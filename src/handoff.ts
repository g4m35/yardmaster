import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfig, worktreeRootOf } from './config.ts';
import type { Coordinator } from './coordinator.ts';
import type { Task } from './types.ts';
import { git, isClean, isLinkedWorktreeOf, revParse } from './git.ts';
import { currentProcessScopeSignal, withProcessScope } from './proc.ts';
import { recordUtility, runUtilityKey } from './utility-records.ts';

/** Stored on the task: one immutable artifact, not an additional job/usage ledger. */
export interface NativeHandoff {
  sessionId: string;
  sessionGeneration: number;
  machineId: string;
  agent: string;
  cwd: string;
  branch: string;
  sha: string | null;
  /** The joined computer it was sent from. Kept here because sessions are forgotten after a while. */
  origin?: string;
}
export function parseHandoff(raw: string | null | undefined): NativeHandoff | null {
  if (!raw) return null;
  const data = JSON.parse(raw) as NativeHandoff;
  if (!data.sessionId?.startsWith('session:') || !Number.isSafeInteger(data.sessionGeneration) || data.sessionGeneration < 1 ||
      !data.cwd || !data.machineId || !data.branch || (data.sha !== null && !/^[a-f0-9]{40,64}$/.test(data.sha))) throw new Error('Invalid durable native handoff; manual recovery required.');
  return data;
}

export const nativeArtifactRef = (taskId: string, generation: number) => `refs/yardmaster/native/${taskId}/${generation}`;

/** Where a commit from a joined computer waits until its session hands it in. The next upload for the task replaces it. */
export const uploadedRef = (taskId: string) => `refs/yardmaster/uploaded/${taskId}`;

/** Hands in work that a session on a joined computer uploaded. The checks, the review and the merge are the usual ones. */
export async function submitUploadedHandoff(coord: Coordinator, hubMachineId: string, p: { sessionId: string; taskId: string; generation?: number; branch: string; head?: string; summary: string; outcome: 'done' | 'failed' }): Promise<Task> {
  if (p.outcome !== 'done') throw new Error('A branch can only be submitted with outcome done. Use plain completion to report failure.');
  const { head } = p, task = coord.getTask(p.taskId);
  if (!task || !head) throw new Error('Update Yardmaster on this computer, then hand the task in again.');
  const already = coord.submittedBefore(p.sessionId, p.taskId, p.generation, p.branch);
  if (already) return already;
  const { generation } = coord.assertTaskOwner(p.taskId, { generation: p.generation, assignee: p.sessionId, statuses: ['running'] });
  const repo = coord.getProject(task.project_id)!.root;
  if (await revParse(repo, uploadedRef(task.id)) !== head) throw new Error('The hub does not have this commit. Call yard_finish_task again to send it.');
  await git(repo, ['update-ref', nativeArtifactRef(task.id, generation), head]);
  const queued = coord.acceptUploadedHandoff({ ...p, head }, hubMachineId);
  await git(repo, ['update-ref', '-d', uploadedRef(task.id), head], { allowFail: true });
  return queued;
}

/** Validate the native source without checking out, committing, resetting or removing the user's work. */
export async function assertNativeSource(repo: string, data: NativeHandoff): Promise<string> {
  if (!(existsSync(data.cwd) && (realpathSync(data.cwd) === realpathSync(repo) || isLinkedWorktreeOf(data.cwd, repo)))) throw new Error('Unsupported remote native handoff: source must be an existing checkout of the hub repository. Native binary export is not implemented.');
  return await ownBranchHead(repo, data.cwd, data.branch);
}

/** The commit of a branch that may be handed in: the user's own, checked out here, with nothing left to commit. */
export async function ownBranchHead(repo: string, cwd: string, branch: string): Promise<string> {
  if ((await git(repo, ['check-ref-format', '--branch', branch], { allowFail: true })).code !== 0 || branch.startsWith('-')) throw new Error('Submit a local branch name.');
  // Existing cleanup owns this namespace/root. Do not accept a native source another task could reap.
  if (branch.startsWith('yardmaster/')) throw new Error('Native source must use a user-owned branch outside the reserved yardmaster/ namespace. Source preserved.');
  const source = realpathSync(cwd);
  for (const config of [loadConfig(), loadConfig(repo)]) {
    const configured = worktreeRootOf(config);
    const root = existsSync(configured) ? realpathSync(configured) : resolve(configured);
    if (source === root || source.startsWith(root + '/')) throw new Error('Native source must be outside Yardmaster-owned worktree roots so ordinary cleanup cannot delete it. Source preserved.');
  }
  const ref = `refs/heads/${branch}`;
  const sha = await revParse(repo, ref);
  const attached = (await git(cwd, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true })).stdout.trim();
  const clean = (await git(cwd, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'])).stdout.trim() === '';
  if (!sha || attached !== ref || await revParse(cwd, 'HEAD') !== sha || !clean) throw new Error('Native source is dirty, detached, or no longer on the submitted branch. Take this task again by id in your native client, commit the intended work and resubmit; source work is preserved.');
  return sha;
}

/** Bounded capture only; long checks/review run in the existing WorkerLoop after this returns. */
export async function submitSessionHandoff(coord: Coordinator, machineId: string, p: { sessionId: string; taskId: string; generation?: number; branch: string; sourceCwd?: string; summary: string; outcome: 'done' | 'failed' }, signal?: AbortSignal): Promise<Task> {
  if (signal?.aborted) throw new Error('The hub is shutting down; native capture was not started.');
  if (p.outcome !== 'done') throw new Error('A branch can only be submitted with outcome done. Use plain completion to report failure.');
  const { task, run } = coord.beginSessionHandoff(p.sessionId, p.taskId, p.generation, p.branch, machineId, p.summary, p.sourceCwd);
  if (!run) return task; // Replay of this captured session generation, including lost RPC responses.
  const owner = { generation: task.generation, assignee: task.assignee! };
  const key = runUtilityKey(run.id);
  const abort = new AbortController();
  const captureSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  const deadline = setTimeout(() => abort.abort('Native capture deadline (5 seconds) exceeded.'), 5000);
  const poll = setInterval(() => {
    try {
      const current = coord.assertTaskOwner(task.id, owner);
      if (current.control) abort.abort('Native handoff canceled by task control.');
    } catch { abort.abort('Native handoff claim expired or superseded.'); }
  }, 100);
  try {
    const data = parseHandoff(task.native_handoff)!;
    const captured = await withProcessScope({ signal: captureSignal, timeoutMs: 5000,
      beforeSpawn: child => { const t = coord.assertTaskOwner(task.id, owner); if (t.control) throw new Error('Task control pending.'); recordUtility(coord.db, key, { action: 'intent', token: child.token, command: child.command }); },
      onSpawn: (token, child) => recordUtility(coord.db, key, { action: 'spawn', token, pid: child.pid, startedAt: child.startedAt }),
      onExit: (token, result) => recordUtility(coord.db, key, { action: 'exit', token, pid: result.pid, startedAt: result.startedAt, reaped: result.reaped }),
    }, async () => {
      const repo = coord.getProject(task.project_id)!.root;
      const sha = await assertNativeSource(repo, data);
      // Capture is the boundary: later editor changes cannot invalidate this immutable artifact.
      await git(repo, ['update-ref', nativeArtifactRef(task.id, data.sessionGeneration), sha, '0'.repeat(sha.length)]);
      if (currentProcessScopeSignal()?.aborted) throw new Error('Native capture canceled.');
      return { ...data, sha };
    });
    coord.assertTaskOwner(task.id, owner);
    if (captureSignal.aborted || coord.getTask(task.id)!.control) throw new Error('Native capture canceled.');
    coord.updateRun(run.id, { status: 'succeeded', phase: null, ended_at: Date.now() });
    coord.confirmRunExit(run.id, task.id, owner);
    return coord.queueSessionHandoff(task, captured);
  } catch (error) {
    // Exit acknowledgment itself refuses release when a utility is still alive/unknown.
    try { coord.confirmRunExit(run.id, task.id, owner); }
    catch { coord.updateRun(run.id, { status: 'cleanup_failed', stop_reason: 'Native capture utilities require recovery.' }); }
    try { coord.updateTaskIfOwner(task.id, owner, { status: 'needs_human', attention: (error as Error).message, lease_until: null }); } catch { /* stale/canceled state wins */ }
    throw error;
  } finally { clearTimeout(deadline); clearInterval(poll); }
}

/** Only Yardmaster's new verification checkout/ref is created; the user's branch is read-only. */
export async function materializeNativeArtifact(repo: string, task: Task, path: string, branch: string): Promise<NativeHandoff> {
  const data = parseHandoff(task.native_handoff)!;
  if (!data.sha || task.machine_id !== data.machineId) throw new Error('Native handoff has no complete local capture.');
  if (await revParse(repo, nativeArtifactRef(task.id, data.sessionGeneration)) !== data.sha) throw new Error('Native captured ref is missing or changed. Take this task again by id in your native client and resubmit.');
  if (existsSync(path)) throw new Error('Native verification checkout already exists; preserve it and resolve recovery before resubmitting.');
  mkdirSync(dirname(path), { recursive: true });
  // Atomic create: never overwrite a user-created or previous Yardmaster ref.
  await git(repo, ['update-ref', `refs/heads/${branch}`, data.sha, '0'.repeat(data.sha.length)]);
  await git(repo, ['worktree', 'add', path, branch]);
  if (await revParse(path, 'HEAD') !== data.sha || !(await isClean(path))) throw new Error('Native artifact materialization changed the captured SHA.');
  return data;
}
