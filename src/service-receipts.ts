import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { yardHome } from './paths.ts';

export interface ServiceContext {
  sha?: string | null; projectId?: string; taskId?: string; runId?: string;
  /** Set by acceptance when the project's shell checks already passed on this commit. */
  codeChecks?: 'passed';
}

/** Write before dispatch and replace atomically after completion. Request inputs/options/env are not added to metadata. */
export function serviceReceipt(requestId: string, metadata: Record<string, unknown>) {
  const directory = join(yardHome(), 'service-runs', requestId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'result.json');
  const write = (value: Record<string, unknown>) => {
    // The dispatched command knows this folder and can put a link in its place, or a folder at the receipt's name. Either
    // is moved aside: writing through the link would change files elsewhere, and a rename cannot replace a folder.
    const here = lstatSync(directory, { throwIfNoEntry: false });
    if (here && !here.isDirectory()) renameSync(directory, `${directory}-replaced-${randomUUID()}`);
    if (here?.isDirectory()) chmodSync(directory, 0o700); else mkdirSync(directory, { recursive: true, mode: 0o700 });
    const ours = lstatSync(directory);
    const temp = join(directory, `result-${randomUUID()}.tmp`);
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); }
      finally { closeSync(fd); }
      for (let attempt = 1; ; attempt++) {
        try {
          // Checked on every attempt, so a retry never follows a link out of this run's folder.
          const now = lstatSync(directory);
          if (!now.isDirectory() || now.dev !== ours.dev || now.ino !== ours.ino) throw new Error('The receipt folder was replaced while its receipt was being written');
          if (lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) renameSync(file, join(directory, `displaced-${randomUUID()}`));
          renameSync(temp, file);
          break;
        } catch (error) {
          // The running command can add or remove a folder here between the check and the rename. That must not cost the
          // run its result.
          if (attempt === 5 || !['EISDIR', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
    } catch (error) { rmSync(temp, { force: true }); throw error; }
  };
  const startedAt = new Date().toISOString();
  let processIdentity: { pid: number; startedAt: number | null } | undefined;
  write({ ...metadata, requestId, startedAt, state: 'running' });
  return { directory, file,
    spawned: (process: { pid: number; startedAt: number | null }) => { processIdentity = process; write({ ...metadata, requestId, startedAt, state: 'running', process: processIdentity }); },
    finish: (result: Record<string, unknown>) => write({ ...metadata, requestId, startedAt, process: processIdentity,
    completedAt: new Date().toISOString(), state: 'completed', ...result }) };
}
