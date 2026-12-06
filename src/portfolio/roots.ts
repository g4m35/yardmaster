import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { expandHome } from '../paths.ts';

export const DEFAULT_ROOT_NAMES = ['dev', 'Developer', 'Desktop', 'Documents'] as const;

/** Folders projects may come from: the defaults under the home folder, managed project roots and configured extras. */
export function allowedRoots(extra: readonly string[], managedRoots: readonly string[], home = homedir()): string[] {
  return [...DEFAULT_ROOT_NAMES.map((name) => join(home, name)), ...managedRoots, ...extra.map(expandHome)];
}

const REFUSED = 'Choose a folder inside one of your project folders (dev, Developer, Desktop or Documents in your home folder, ' +
  'a project Yardmaster manages, or a folder listed under portfolio.roots in the Yardmaster config).';

function realRoots(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of roots) {
    try {
      out.push(realpathSync(root));
    } catch (err) {
      // A default folder such as ~/Developer often does not exist; it simply allows nothing.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return out;
}

export function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * The real location of a folder the page asked for, or an error that never repeats the path. Symlinks are resolved
 * before the check, so a link inside an allowed folder cannot point somewhere else.
 */
export function safeProjectPath(value: string, roots: readonly string[]): string {
  let resolved: string;
  try {
    resolved = realpathSync(expandHome(value.trim()));
  } catch {
    throw new Error('That folder is not available. Check that it still exists.');
  }
  if (!realRoots(roots).some((root) => isInside(root, resolved))) throw new Error(REFUSED);
  if (!statSync(resolved).isDirectory()) throw new Error('Choose a folder, not a file.');
  return resolved;
}
