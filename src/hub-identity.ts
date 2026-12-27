import { randomBytes, type KeyObject } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { yardHome } from './paths.ts';
import { generateKey, privateBytes, privateKeyFrom } from './noise.ts';

/**
 * The hub's long-lived key for joined computers. Join links carry its public half, and every joined computer keeps
 * that, so nothing in between can pose as this hub. A new key would lock all of them out, so a damaged file is never
 * replaced.
 */
const keyFile = () => join(yardHome(), 'machine-key');

export function hubKey(): KeyObject {
  const saved = readKey(keyFile());
  if (saved) return saved;
  const temporary = `${keyFile()}.${randomBytes(6).toString('hex')}`;
  writeFileSync(temporary, `${privateBytes(generateKey()).toString('base64url')}\n`, { mode: 0o600, flag: 'wx' });
  // A link fails when the file exists, so two processes that start together agree on the first one's key.
  try { linkSync(temporary, keyFile()); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  finally { rmSync(temporary, { force: true }); }
  return readKey(keyFile())!;
}

function readKey(file: string): KeyObject | null {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
      throw new Error(`Only you may read ${file}, because it proves which hub this is. Run: chmod 600 "${file}"`);
    }
    const text = readFileSync(fd, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(text)) throw new Error(`${file} is damaged. Restore it from a backup, or delete it and join your other computers again.`);
    return privateKeyFrom(Buffer.from(text, 'base64url'));
  } finally { closeSync(fd); }
}
