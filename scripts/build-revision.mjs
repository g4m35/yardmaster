import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

// Only consult Git at build time. An installed CLI usually runs inside someone else's repository.
export function buildRevision(root = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(root)) return 'unknown';
    const head = git('rev-parse', '--verify', 'HEAD');
    if (!/^[a-f0-9]{40}$/.test(head)) return 'unknown';
    // Archive runners create synthetic root commits. A real shallow checkout still has a parent in the raw object.
    if (!/^tree [a-f0-9]{40}\nparent /.test(git('cat-file', 'commit', head))) return 'unknown';
    if (git('status', '--porcelain', '--untracked-files=normal') || git('rev-parse', 'HEAD') !== head) return 'unknown';
    return head;
  } catch {
    return 'unknown'; // Source archives and builds without Git have no verifiable revision.
  }
}

export const revisionModule = () => `export const REVISION = '${buildRevision()}';\n`;
