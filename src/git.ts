import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { run, cleanEnv, startOwnedProcess } from './proc.ts';
import { removeWorktreeFast } from './fastfs.ts';

export class GitError extends Error {
  readonly stderr: string;
  constructor(args: string[], stderr: string) {
    super(`git ${args.join(' ')} failed: ${stderr.trim().split('\n').slice(-3).join(' ')}`);
    this.stderr = stderr;
  }
}

const COMMIT_MAKING = new Set(['commit', 'merge', 'cherry-pick', 'revert', 'am']);

/**
 * Commands that create commits need a name and email. Many people (and every fresh CI machine) never set one;
 * git then refuses, and the whole merge queue stalls. Use the user's identity when it exists, a neutral one if not.
 */
async function identityFor(cwd: string, args: string[]): Promise<string[]> {
  if (!COMMIT_MAKING.has(args[0] ?? '')) return [];
  const env = cleanEnv({ GIT_TERMINAL_PROMPT: '0' });
  const [name, email] = await Promise.all([
    run('git', ['config', 'user.name'], { cwd, env, timeoutMs: 10_000 }),
    run('git', ['config', 'user.email'], { cwd, env, timeoutMs: 10_000 }),
  ]);
  const out: string[] = [];
  if (name.code !== 0 || !name.stdout.trim()) out.push('-c', 'user.name=Yardmaster');
  if (email.code !== 0 || !email.stdout.trim()) out.push('-c', 'user.email=yardmaster@localhost');
  return out;
}

export async function git(cwd: string, args: string[], opts: { allowFail?: boolean; timeoutMs?: number; input?: string } = {}) {
  const full = [...(await identityFor(cwd, args)), ...args];
  const r = await run('git', full, { cwd, env: cleanEnv({ GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' }), timeoutMs: opts.timeoutMs ?? 120_000, input: opts.input });
  if (r.code !== 0 && !opts.allowFail) throw new GitError(args, r.stderr || r.stdout);
  return r;
}

export async function gitOut(cwd: string, args: string[]): Promise<string> {
  return (await git(cwd, args)).stdout.trim();
}

export async function repoRoot(cwd: string): Promise<string | null> {
  const r = await git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (r.code !== 0) return null;
  return r.stdout.trim();
}

/** The main checkout for a path that may itself be a linked worktree. */
export async function mainRepoRoot(cwd: string): Promise<string | null> {
  const r = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFail: true });
  if (r.code !== 0) return null;
  const common = r.stdout.trim();
  return basename(common) === '.git' ? dirname(common) : await repoRoot(cwd);
}

/**
 * Project identity that is the same in every clone on every machine: the first root commit.
 * Falls back to a path hash for repos without commits.
 */
export async function projectIdFor(root: string): Promise<string> {
  const r = await git(root, ['rev-list', '--max-parents=0', 'HEAD'], { allowFail: true });
  const roots = r.stdout.trim().split('\n').filter(Boolean).sort();
  if (r.code === 0 && roots[0]) return `p-${roots[0].slice(0, 12)}`;
  throw new Error(`${root} has no commits yet. Make a first commit, then run this again.`);
}

/**
 * A shallow clone's oldest visible commit is not the project's first one, so it would get an identity no other clone
 * shares: a second project on this hub, or a machine that cannot join.
 */
export async function requireFullHistory(root: string): Promise<void> {
  const r = await git(root, ['rev-parse', '--is-shallow-repository'], { allowFail: true });
  if (r.stdout.trim() !== 'true') return;
  throw new Error(`${root} has only part of its history (a shallow clone), so Yardmaster cannot tell which project it is. Run "git fetch --unshallow" there, then try again.`);
}

export async function currentBranch(cwd: string): Promise<string | null> {
  const r = await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function defaultBranch(root: string): Promise<string> {
  const remoteHead = await git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFail: true });
  if (remoteHead.code === 0 && remoteHead.stdout.trim()) return remoteHead.stdout.trim().replace(/^origin\//, '');
  for (const b of ['main', 'master', 'trunk', 'develop']) {
    if (await branchExists(root, b)) return b;
  }
  return (await currentBranch(root)) ?? 'main';
}

export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  return (await git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true })).code === 0;
}

export async function revParse(cwd: string, ref: string): Promise<string | null> {
  const r = await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  return (await git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], { allowFail: true })).code === 0;
}

export async function isClean(cwd: string): Promise<boolean> {
  return (await gitOut(cwd, ['status', '--porcelain', '--untracked-files=all'])) === '';
}

export async function changedFiles(cwd: string, base: string): Promise<string[]> {
  const names = async (args: string[]) => (await git(cwd, args)).stdout.split('\0').filter(Boolean);
  const committed = await names(['diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`]);
  // Uncommitted edits count only where they differ from the base. While a merge brings in newer work, every
  // merged-in file is staged against HEAD but identical to the base: those files are not this task's changes,
  // and counting them made one reconciling task reserve the whole upstream diff.
  // Both lists are read whole and intersected here: passing the dirty paths to Git as arguments can exceed the
  // operating system's argument limit when a merge brings in thousands of files.
  const dirty = new Set(await names(['diff', '--name-only', '--no-renames', '-z', 'HEAD']));
  const working = dirty.size ? (await names(['diff', '--name-only', '--no-renames', '-z', base])).filter(path => dirty.has(path)) : [];
  const untracked = await names(['ls-files', '--others', '--exclude-standard', '-z']);
  return [...new Set([...committed, ...working, ...untracked])].sort();
}

export interface WorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
}

export async function listWorktrees(root: string): Promise<WorktreeEntry[]> {
  const out = await gitOut(root, ['worktree', 'list', '--porcelain']);
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { path: line.slice(9), head: null, branch: null, locked: false, prunable: false };
    } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '');
    else if (cur && line.startsWith('locked')) cur.locked = true;
    else if (cur && line.startsWith('prunable')) cur.prunable = true;
  }
  if (cur) entries.push(cur);
  return entries;
}

export async function addWorktree(root: string, path: string, branch: string, startPoint: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const exists = await branchExists(root, branch);
  const args = exists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, startPoint];
  // `git worktree add` takes a lock on the shared config; concurrent adds can collide, so retry briefly.
  for (let attempt = 0; ; attempt++) {
    const r = await git(root, args, { allowFail: true });
    if (r.code === 0) return;
    if (attempt < 4 && /lock|could not lock|File exists/i.test(r.stderr)) {
      await new Promise((res) => setTimeout(res, 300 * (attempt + 1)));
      continue;
    }
    throw new GitError(args, r.stderr);
  }
}

/**
 * Remove a clean linked worktree. The fast path moves it to the worktree root's trash and deletes it in the
 * background (a big node_modules takes seconds to delete); anything unusual falls back to `git worktree remove`.
 */
export async function removeWorktree(root: string, path: string, opts: { expectedHead?: string; expectedBranch?: string | null; guard?: () => void } = {}): Promise<void> {
  if (!(await isClean(path))) throw new GitError(['worktree', 'remove', path], `${path} has uncommitted changes`);
  // A failed identity/lock check must not fall through to a less guarded deletion.
  removeWorktreeFast(root, path, join(dirname(dirname(path)), '.trash'), opts);
}

/** Confirms a directory is a linked worktree of `root` (and not, say, the user's main checkout). */
export function isLinkedWorktreeOf(path: string, root: string): boolean {
  const dotGit = join(path, '.git');
  if (!existsSync(dotGit)) return false;
  try {
    const content = readFileSync(dotGit, 'utf8');
    const m = content.match(/^gitdir:\s*(.+)$/m);
    if (!m) return false;
    return resolve(path, m[1]!.trim()).startsWith(resolve(root, '.git', 'worktrees') + '/');
  } catch {
    return false;
  }
}

export async function commitAll(cwd: string, message: string): Promise<boolean> {
  await git(cwd, ['add', '-A']);
  // A merge resolved in favor of our side leaves no diff against HEAD but must still be concluded,
  // otherwise the same conflict reappears on the next integration attempt.
  const merging = (await git(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true })).code === 0;
  const staged = await git(cwd, ['diff', '--cached', '--quiet'], { allowFail: true });
  if (staged.code === 0 && !merging) return false;
  // Repo commit hooks still run: they are often the owner's only enforcement that every agent goes through.
  await git(cwd, ['commit', '-q', '-m', message]);
  return true;
}

export async function conflictedFiles(cwd: string): Promise<string[]> {
  const out = await gitOut(cwd, ['diff', '--name-only', '--diff-filter=U']);
  return out.split('\n').filter(Boolean);
}

export async function hasConflictMarkers(cwd: string, files: string[]): Promise<string[]> {
  const bad: string[] = [];
  for (const f of files) {
    const p = join(cwd, f);
    if (!existsSync(p)) continue;
    try {
      const text = readFileSync(p, 'utf8');
      if (/^<{7} |^>{7} /m.test(text)) bad.push(f);
    } catch {
      // binary or unreadable; git diff --check covers text files
    }
  }
  return bad;
}

export interface ChangeFile { path: string; added: number | null; removed: number | null }
export interface Change { files: ChangeFile[]; patch: string; truncated: boolean }

/**
 * What a task changed, for reading before approval. With `head`, the committed artifact; without it,
 * the working copy at `cwd` against `base` (tracked files only: untracked files have no diff until saved).
 */
export async function changeSince(cwd: string, base: string, head: string | null, maxBytes = 400_000): Promise<Change> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Patch byte limit must be a positive safe integer.');
  // Workers can write these fields. Anything but a full commit id could be read by Git as an option.
  for (const sha of [base, head]) if (sha !== null && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) throw new Error(`Not a commit id: ${sha.slice(0, 80)}`);
  const range = head ? [base, head] : [base];
  const opts = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--find-renames'];
  const stat = (await git(cwd, [...opts, '--numstat', '-z', ...range, '--'], { timeoutMs: 30_000 })).stdout;
  const files: ChangeFile[] = [];
  const parts = stat.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]!);
    if (!m) continue;
    // A rename lists an empty path, then the old and new paths as the next two fields.
    const path = m[3] ? m[3] : (i += 2, parts[i]!);
    files.push({ path, added: m[1] === '-' ? null : Number(m[1]), removed: m[2] === '-' ? null : Number(m[2]) });
  }
  const { patch, truncated } = await boundedPatch(cwd, [...opts, ...range, '--'], maxBytes);
  return { files, patch, truncated };
}

async function boundedPatch(cwd: string, args: string[], maxBytes: number): Promise<{ patch: string; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let bytes = 0, stderr = '', truncated = false;
  const child = startOwnedProcess('git', args, {
    cwd, env: cleanEnv({ GIT_TERMINAL_PROMPT: '0' }), timeoutMs: 30_000,
    onStdout: chunk => {
      if (truncated) return;
      const remaining = maxBytes - bytes;
      chunks.push(chunk.subarray(0, remaining));
      bytes += Math.min(remaining, chunk.length);
      if (chunk.length > remaining) {
        truncated = true;
        child.stop('Patch byte limit reached.');
      }
    },
    onStderr: chunk => { if (stderr.length < 4000) stderr += chunk.toString('utf8').slice(0, 4000 - stderr.length); },
  });
  const result = await child.done;
  if (!result.reaped || (result.end !== 'exit' && !(truncated && result.end === 'stopped')) || (!truncated && result.code !== 0)) {
    throw new GitError(args, result.error || stderr || 'Patch process did not finish safely.');
  }
  const buffer = Buffer.concat(chunks, bytes);
  // Do not emit a partial character when the byte cap bisects UTF-8.
  const decoder = new TextDecoder('utf-8');
  const full = decoder.decode(buffer, { stream: truncated });
  if (!truncated) return { patch: full, truncated: false };
  const cut = full.lastIndexOf('\n');
  return { patch: full.slice(0, cut > 0 ? cut : full.length), truncated: true };
}

/** Immutable artifact results only; working copies and failed reads must always be retried. */
export class ArtifactDiffCache {
  private readonly entries = new Map<string, { change: Change; bytes: number }>();
  private bytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(maxEntries = 32, maxBytes = 4 * 1024 * 1024) { this.maxEntries = maxEntries; this.maxBytes = maxBytes; }

  async read(cwd: string, base: string, head: string, limit = 400_000): Promise<Change> {
    const key = JSON.stringify([resolve(cwd), base, head, limit]);
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return structuredClone(hit.change);
    }
    const change = await changeSince(cwd, base, head, limit);
    const bytes = Buffer.byteLength(JSON.stringify(change));
    if (bytes <= this.maxBytes && this.maxEntries > 0) {
      // Concurrent misses may complete for the same key; account for just one retained result.
      const old = this.entries.get(key);
      if (old) { this.bytes -= old.bytes; this.entries.delete(key); }
      while (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
        const first = this.entries.keys().next().value!;
        this.bytes -= this.entries.get(first)!.bytes;
        this.entries.delete(first);
      }
      this.entries.set(key, { change: structuredClone(change), bytes });
      this.bytes += bytes;
    }
    return change;
  }
}
