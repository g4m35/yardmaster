import { currentBranch, git, revParse } from './git.ts';

export type Landing =
  | { state: 'nothing' | 'up-to-date' }
  | { state: 'landed'; commits: number }
  /** The branch has commits of its own, so a person merges. */
  | { state: 'diverged' };

/**
 * Brings finished work into the branch that is checked out, only by moving it forward. `from` is where the finished work
 * is: the integration branch on the hub computer, or what a joined computer fetched from it. Throws when the user has to
 * do something first.
 */
export async function land(root: string, base: string, from: string): Promise<Landing> {
  if (!(await revParse(root, from))) return { state: 'nothing' };
  const branch = await currentBranch(root);
  if (!(await revParse(root, `refs/heads/${base}`))) throw new Error(`This copy has no branch called ${base}, which finished work goes into. Create it with: git switch ${base}`);
  const ahead = (await git(root, ['rev-list', '--count', `refs/heads/${base}..${from}`])).stdout.trim();
  if (ahead === '0') return { state: 'up-to-date' };
  if (branch !== base) throw new Error(`Switch to ${base} first (you are on ${branch ?? 'a detached HEAD'}).`);
  if ((await git(root, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()) throw new Error('You have uncommitted changes to tracked files. Commit or stash them, then run ym land again.');
  const moved = await git(root, ['merge', '--ff-only', from], { allowFail: true });
  return moved.code === 0 ? { state: 'landed', commits: Number(ahead) } : { state: 'diverged' };
}
