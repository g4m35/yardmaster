import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { yardHome } from '../paths.ts';
import { apiBase } from './github.ts';

interface RepoMeta {
  private: boolean;
  at: number;
}

export function gateApiBase(): string | null {
  const base = apiBase();
  if (/^https:\/\/api\.github\.com(?::443)?$/i.test(base)) return 'https://api.github.com';
  // The loopback override is the test seam. GITHUB_API_URL may identify a different GitHub installation.
  if (process.env.YM_GITHUB_API && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(base)) return base;
  return null;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isRepoMeta(value: unknown): value is RepoMeta {
  return !!value && typeof value === 'object' && 'private' in value && typeof value.private === 'boolean' &&
    'at' in value && typeof value.at === 'number' && Number.isFinite(value.at);
}

function legacyVisibility(file: string, canonicalSlug: string): RepoMeta | undefined {
  const legacy = readJson(file);
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return;
  let publicHit: RepoMeta | undefined;
  for (const [key, entry] of Object.entries(legacy)) {
    if (key.toLowerCase() !== canonicalSlug || !isRepoMeta(entry)) continue;
    if (entry.private) return entry;
    publicHit = entry;
  }
  return publicHit;
}

function saveVisibility(dir: string, file: string, entry: RepoMeta): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temporary, JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    // The live answer still applies when the cache is read-only or unavailable.
    try { rmSync(temporary, { force: true }); } catch { /* best-effort cleanup */ }
  }
}

async function fetchVisibility(base: string, token: string | null, slug: string): Promise<boolean | null> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'yardmaster-ci',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const res = await fetch(`${base}/repos/${slug}`, { headers, redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const meta = (await res.json()) as { private?: unknown } | null;
    return typeof meta?.private === 'boolean' ? meta.private : null;
  } catch {
    return null;
  }
}

export async function repoVisibility(base: string | null, token: string | null, slug: string, revalidate: boolean): Promise<{ isPrivate: boolean | null; current: boolean }> {
  const canonicalSlug = slug.toLowerCase();
  const ci = join(yardHome(), 'ci');
  const dir = join(ci, 'repos');
  const identity = createHash('sha256').update(`github.com/${canonicalSlug}`).digest('hex');
  const file = join(dir, `${identity}.json`);
  const readVisibility = () => {
    const saved = readJson(file);
    return isRepoMeta(saved) ? saved : legacyVisibility(join(ci, 'repos.json'), canonicalSlug);
  };
  const hit = revalidate ? undefined : readVisibility();
  if (hit && Date.now() - hit.at < 7 * 86_400_000) return { isPrivate: hit.private, current: false };

  const current = base ? await fetchVisibility(base, token, slug) : null;
  if (current !== null) {
    saveVisibility(dir, file, { private: current, at: Date.now() });
    return { isPrivate: current, current: true };
  }

  // Another push may have replaced the cache while this request was in flight.
  const fallback = readVisibility();
  return { isPrivate: revalidate && fallback?.private === false ? null : fallback?.private ?? null, current: false };
}
