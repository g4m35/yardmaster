import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { expandHome } from '../paths.ts';

export const DEFAULT_ROOT_NAMES = ['dev', 'Developer', 'Desktop', 'Documents'] as const;

/** Folders projects may come from: the defaults under the home folder, managed project roots and configured extras. */
export function allowedRoots(extra: readonly string[], managedRoots: readonly string[], home = homedir()): string[] {
  return [...DEFAULT_ROOT_NAMES.map((name) => join(home, name)), ...managedRoots, ...extra.map(expandHome)];
}

export const NOT_ALLOWED = 'Yardmaster is not allowed to read that folder. On a Mac, allow the app that runs Yardmaster to ' +
  'read it in System Settings, Privacy and Security, Files and Folders.';

const codeOf = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
};

/** A failed call to the operating system (a file, a folder, a process), as opposed to Yardmaster refusing something. */
export function isSystemError(err: unknown): boolean {
  return err instanceof Error && codeOf(err) !== '' && typeof (err as { syscall?: unknown }).syscall === 'string';
}

/** No permission to read: macOS privacy settings for Desktop and Documents, or the folder's own mode. */
export const notAllowed = (err: unknown) => ['EACCES', 'EPERM'].includes(codeOf(err));
export const gone = (err: unknown) => ['ENOENT', 'ENOTDIR'].includes(codeOf(err));

/** A plain sentence for a filesystem failure. The system's own text names absolute paths, so it never reaches the page. */
export function folderProblem(err: unknown): Error {
  if (gone(err)) return new Error('That folder is no longer there. Check that it still exists.');
  if (notAllowed(err)) return new Error(NOT_ALLOWED);
  return new Error('A folder could not be read. Check that it still exists and that Yardmaster may read it.');
}

/** "~/Documents" for a folder in the home folder, otherwise only its name, so the page never sees the home path. */
export function folderLabel(path: string, home = homedir()): string {
  const inside = relative(home, path);
  return inside && !inside.startsWith('..') && !inside.startsWith(sep) ? `~/${inside}` : path.split(sep).filter(Boolean).at(-1) ?? 'A folder';
}

/**
 * Plain words first. The page shows the text before "Setting name:" and keeps the setting itself behind a Details
 * disclosure, so the owner reads where projects may come from without a config key in the sentence.
 */
export const REFUSED = 'Choose a folder inside dev, Developer, Desktop or Documents in your home folder, or inside a project Yardmaster manages. ' +
  'You can allow more places in the Yardmaster settings. Setting name: portfolio.roots';

function realRoots(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of roots) {
    try {
      out.push(realpathSync(root));
    } catch (err) {
      // A default folder such as ~/Developer often does not exist, and one Yardmaster may not read has no projects to
      // offer; either simply allows nothing.
      if (!gone(err) && !notAllowed(err)) throw folderProblem(err);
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
  let folder: boolean;
  try {
    folder = statSync(resolved).isDirectory();
  } catch (err) {
    throw folderProblem(err);
  }
  if (!folder) throw new Error('Choose a folder, not a file.');
  return resolved;
}
