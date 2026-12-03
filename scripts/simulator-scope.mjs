import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

// Standalone Markdown, outside the npm package, site generator and runtime inputs.
const standaloneDocs = new Set(['docs/DASHBOARD.md', 'docs/PERFORMANCE.md', 'docs/RESEARCH.md']);
const sha = /^[0-9a-f]{40}$/;

function docsOnly(base, head) {
  if (!sha.test(base) || !sha.test(head)) return false;
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd();
  if (git('rev-parse', 'HEAD') !== head || git('rev-parse', 'HEAD^1') !== base) return false;
  const entries = git('diff', '--raw', '-z', '--no-renames', base, head).split('\0');
  if (entries.pop() !== '' || !entries.length || entries.length % 2) return false;
  for (let i = 0; i < entries.length; i += 2) {
    // Only edits of existing regular files. Moves, executable bits, symlinks and deletions run the simulator.
    if (!/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/.test(entries[i]) || !standaloneDocs.has(entries[i + 1])) return false;
  }
  return true;
}

let skip = false;
try { skip = docsOnly(...process.argv.slice(2, 4)); } catch { /* Missing history: run the simulator. */ }
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `docs-only=${skip}\n`);
console.log(skip ? 'Only standalone documentation changed.' : 'Run the simulator.');
