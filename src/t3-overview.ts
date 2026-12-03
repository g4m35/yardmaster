import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { paths } from './paths.ts';
import { T3_OVERVIEW_MAX_AGE_MS, type T3Overview, type T3OverviewSnapshot, type T3Thread } from './t3-overview-types.ts';

export const T3_OVERVIEW_MAX_BYTES = 1024 * 1024;
const MAX_PROJECTS = 48;
const MAX_THREADS = 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._%~-]{0,511}$/);
const title = z.string().trim().min(1).max(400);
const detail = z.string().trim().max(1000);
const date = z.iso.datetime({ offset: true });
const state = z.string().regex(/^[a-z][a-z_-]{0,39}$/i);
const metadata = z.object({
  projectId: id, title, link: z.string().max(2048).nullish(),
  settled: z.boolean(), pinned: z.boolean(), updatedAt: date,
  openPullRequestCount: z.number().int().min(0).max(1000),
});
const thread = metadata.extend({ id, runState: state });
const snapshot = z.object({
  version: z.literal(1),
  generatedAt: date,
  projects: z.array(z.object({ id, title })).max(MAX_PROJECTS),
  threads: z.array(thread).max(MAX_THREADS),
  nextActions: z.array(z.object({
    threadId: id, priority: z.union([z.number().int().min(0).max(999), z.enum(['urgent', 'high', 'medium', 'normal', 'low', 'P0', 'P1', 'P2', 'P3'])]).nullish(),
    goal: detail.nullish(), state: z.enum(['working', 'blocked', 'done', 'follow-up', 'unknown']),
    owner: title.nullish(), nextAction: detail.nullish(), blocker: detail.nullish(), recommendation: detail.nullish(),
    evidence: z.union([detail, z.array(detail).max(8)]).nullish(),
    verifiedAt: date.nullish(),
  })).max(MAX_THREADS),
});

function safeLink(link: string | null | undefined, threadId: string): string | null {
  if (!link) return null;
  const target = /^\[[^\r\n]*\]\(([^()\r\n]+)\)$/.exec(link)?.[1] ?? link;
  // Preserve the URL returned by T3. Paths must identify the same thread, with no query, fragment or credentials.
  const match = /^(?:https:\/\/app\.t3\.codes\/threads\/|t3-thread:\/\/v2\/)[a-zA-Z0-9-]{1,80}\/([a-zA-Z0-9:._%~-]+)$/.exec(target);
  if (!match?.[1]) return null;
  try {
    const decoded = decodeURIComponent(match[1]);
    if (!id.safeParse(decoded).success) return null;
    return (target.startsWith('https:') ? decoded : match[1]) === threadId ? target : null;
  } catch {
    return null;
  }
}

function publicThread(row: z.infer<typeof thread>): T3Thread {
  return { ...row, link: safeLink(row.link, row.id) };
}

const unique = (ids: string[]) => new Set(ids).size === ids.length;

async function readSnapshot(file: string, now: number): Promise<T3OverviewSnapshot | Extract<T3Overview, { state: 'unavailable' }>> {
  try {
    // Nonblocking prevents a named pipe from hanging before the file type check. Never follow a symlink.
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
        return { state: 'unavailable', reason: 'private-file' };
      }
      if (info.size > T3_OVERVIEW_MAX_BYTES) return { state: 'unavailable', reason: 'oversize' };
      const buffer = Buffer.alloc(T3_OVERVIEW_MAX_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > T3_OVERVIEW_MAX_BYTES) return { state: 'unavailable', reason: 'oversize' };
      const data = snapshot.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))));
      const projects = new Set(data.projects.map(p => p.id));
      if (Date.parse(data.generatedAt) > now + MAX_CLOCK_SKEW_MS ||
          projects.size !== data.projects.length || !unique(data.threads.map(t => t.id)) ||
          !unique(data.nextActions.map(a => a.threadId)) || data.threads.some(t => !projects.has(t.projectId))) {
        return { state: 'unavailable', reason: 'invalid' };
      }
      return { ...data, threads: data.threads.map(publicThread) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code === 'ENOENT' ? 'missing' : code === 'ELOOP' || code === 'EACCES' ? 'private-file' : 'invalid';
    return { state: 'unavailable', reason };
  }
}

/** Import only. The T3 CLI falls back to a workspace path when an exact project ID is missing. */
export async function readT3Overview(file = join(paths.home(), 't3-overview.json'), now = Date.now()): Promise<T3Overview> {
  const imported = await readSnapshot(file, now);
  if ('state' in imported) return imported;
  return {
    ...imported,
    state: now - Date.parse(imported.generatedAt) > T3_OVERVIEW_MAX_AGE_MS ? 'stale' : 'ready',
  };
}
