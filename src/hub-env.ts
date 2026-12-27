import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { yardHome } from './paths.ts';

/**
 * Settings for the hub's own environment, one NAME=value per line. The OS service starts the hub without the user's
 * shell profile, so an agent that signs in through a variable such as ANTHROPIC_API_KEY needs it here.
 */
export const hubEnvFile = () => join(yardHome(), 'env');

export function readHubEnv(file = hubEnvFile()): Record<string, string> {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return {};
    if (code === 'ELOOP') throw new Error(`${file} is a link. It holds sign-in secrets, so it must be a regular file.`);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} must be a regular file.`);
    if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
      throw new Error(`${file} holds sign-in secrets, so only you may read it. Run: chmod 600 "${file}"`);
    }
    return parse(readFileSync(fd, 'utf8'), file);
  } finally { closeSync(fd); }
}

function parse(text: string, file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_]\w*)=(.*)$/.exec(line);
    // The line itself may be a secret, so the message names only its number.
    if (!m) throw new Error(`${file}: line ${i + 1} is not NAME=value.`);
    // Everything else in this process already uses the current home.
    if (m[1] === 'YARDMASTER_HOME') throw new Error(`${file}: line ${i + 1} sets YARDMASTER_HOME, which cannot be set here.`);
    out[m[1]!] = /^(["'])(.*)\1$/.exec(m[2]!)?.[2] ?? m[2]!;
  }
  return out;
}

/** Adds the file's settings to the hub's environment. What is already set wins. Returns the names it added. */
export function loadHubEnv(file = hubEnvFile(), env: NodeJS.ProcessEnv = process.env): string[] {
  const added = Object.entries(readHubEnv(file)).filter(([name]) => env[name] === undefined);
  for (const [name, value] of added) env[name] = value;
  return added.map(([name]) => name);
}
