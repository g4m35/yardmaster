import { createReadStream, createWriteStream, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { renewed, tokenOf, type Access } from './fleet-client.ts';
import { hubFetch } from './hub-fetch.ts';
import { git, revParse } from './git.ts';
import { paths } from './paths.ts';
import { shortId } from './text.ts';
import { currentProcessScopeSignal, withProcessScope } from './proc.ts';
import type { BranchTransport } from './worker.ts';

/**
 * Moves commits between machines as git bundles over the hub's HTTP API, so machines do not need a
 * shared remote, SSH access to each other, or GitHub credentials.
 */
/** Bundles can be large; this only stops a transfer that has stalled for good. */
const BUNDLE_TIMEOUT_MS = 10 * 60_000;

export function bundleRetryDelay(retryAfter: string | null, attempt: number, now = Date.now(), random = Math.random): number {
  const backoff = Math.min(5000, 250 * 2 ** Math.min(attempt, 5));
  const advertised = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000
    : retryAfter ? Date.parse(retryAfter) - now : 0;
  // Retry-After is a lower bound. The transfer deadline cancels a longer wait instead of retrying early.
  const minimum = Number.isNaN(advertised) ? 0 : Math.max(0, advertised);
  return Math.max(minimum, backoff) + Math.floor(random() * backoff / 4);
}

// Standalone transfers still own their local Git groups. A worker's inherited scope
// supplies the durable token hooks and must never be hidden by a nested scope.
function transferScope<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  return currentProcessScopeSignal() ? work() : withProcessScope({ signal }, work);
}
function transferSignal(signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, currentProcessScopeSignal(), AbortSignal.timeout(BUNDLE_TIMEOUT_MS)].filter((value): value is AbortSignal => !!value));
}

const MAX_KNOWN = 8;
/** Commits here that the hub may have too, so a download holds only what is new even when this clone is ahead. */
async function knownCommits(repoPath: string): Promise<string[]> {
  const hubTips = (await git(repoPath, ['for-each-ref', '--format=%(objectname)', '--sort=-committerdate', 'refs/yardmaster/hub'], { allowFail: true })).stdout.split('\n');
  const upstream = (await git(repoPath, ['merge-base', 'HEAD', 'refs/remotes/origin/HEAD'], { allowFail: true })).stdout;
  return [...new Set([...hubTips, upstream].map((sha) => sha.trim()).filter((sha) => /^[0-9a-f]{40}$/.test(sha)))].slice(0, MAX_KNOWN);
}

/** Brings the hub's finished work, with whatever history this copy lacks, into a private ref. Returns that ref. */
export async function fetchFromHub(hub: { url: string; token: Access; hubKey?: string }, projectId: string, repoPath: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const have = await revParse(repoPath, 'HEAD');
  const known = have ? await knownCommits(repoPath) : [];
  const query = [...(have ? [`have=${have}`] : []), ...(known.length ? [`known=${known.join(',')}`] : [])].join('&');
  let res: Response;
  let retries = 0;
  do {
    const token = tokenOf(hub.token);
    res = await hubFetch(hub.url, `/api/projects/${projectId}/base-bundle${query && `?${query}`}`, { headers: { authorization: `Bearer ${token}` }, signal }, hub.hubKey);
    const again = res.status === 401 && renewed(hub.token, token);
    if (res.status !== 429 && !again) break;
    await res.body?.cancel();
    if (again) continue;
    await delay(Math.min(BUNDLE_TIMEOUT_MS, bundleRetryDelay(res.headers.get('retry-after'), retries++)), undefined, { signal });
  } while (true);
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new Error(`Hub refused the base bundle (${res.status}).`);
  }
  const branch = res.headers.get('x-yardmaster-branch') ?? 'yardmaster/integration';
  const file = join(paths.tmp(), `${shortId('b')}.bundle`);
  try {
    await pipeline(Readable.fromWeb(res.body as WebReadableStream<Uint8Array>), createWriteStream(file), { signal });
    signal.throwIfAborted();
    // Into a private ref namespace: never overwrites the user's local branches.
    await git(repoPath, ['fetch', '--no-tags', file, `+refs/heads/${branch}:refs/yardmaster/hub/${branch}`]);
  } finally {
    rmSync(file, { force: true });
  }
  return `refs/yardmaster/hub/${branch}`;
}

export function httpTransport(baseUrl: string, access: Access, machineId: string, hubKey?: string): BranchTransport {
  const url = baseUrl.replace(/\/$/, '');
  return {
    hub: url,
    fetchBase(project, repoPath, sha, signal) {
      return transferScope(signal, async () => {
        await fetchFromHub({ url, token: access, hubKey }, project.id, repoPath, transferSignal(signal));
        if (!(await revParse(repoPath, sha))) throw new Error(`Commit ${sha.slice(0, 10)} from the hub is still missing after fetching.`);
      });
    },
    uploadBranch(task, repoPath, branch, base, signal) {
      return transferScope(signal, async () => {
        const ownedSignal = transferSignal(signal);
        if (!Number.isSafeInteger(task.generation) || task.generation < 1) throw new Error('Upload requires a valid claim generation. Upgrade the worker and reclaim the task.');
        if (task.assignee !== `machine:${machineId}` || task.status !== 'ready' || !task.head_sha) throw new Error('Upload requires the current ready claim and its accepted commit.');
        ownedSignal.throwIfAborted();
        const file = join(paths.tmp(), `${shortId('u')}.bundle`);
        try {
          const withBase = await git(repoPath, ['bundle', 'create', file, `refs/heads/${branch}`, `^${base}`], { allowFail: true });
          if (withBase.code !== 0) await git(repoPath, ['bundle', 'create', file, `refs/heads/${branch}`]);
          const head = (await revParse(repoPath, `refs/heads/${branch}`)) ?? '';
          if (head !== task.head_sha || branch !== task.branch) throw new Error('Local branch moved since verification; upload refused.');
          const q = new URLSearchParams({ branch, machine: machineId, head, generation: String(task.generation) });
          const send = (token: string) => hubFetch(url, `/api/tasks/${task.id}/bundle?${q}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream', 'content-length': String(statSync(file).size) },
            body: Readable.toWeb(createReadStream(file)) as unknown as BodyInit,
            duplex: 'half',
            signal: ownedSignal,
          } as RequestInit & { duplex: 'half' }, hubKey);
          const token = tokenOf(access);
          let res = await send(token);
          if (res.status === 401 && renewed(access, token)) {
            await res.body?.cancel();
            res = await send(tokenOf(access));
          }
          const body = (await res.json()) as { ok: boolean; error?: string; result?: { head?: string } };
          if (!res.ok || !body.ok) throw new Error(body.error ?? `upload failed (${res.status})`);
          if (body.result?.head !== task.head_sha) throw new Error('Hub did not acknowledge the accepted commit.');
          return { head: body.result.head };
        } finally {
          rmSync(file, { force: true });
        }
      });
    },
  };
}
