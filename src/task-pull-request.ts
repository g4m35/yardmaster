import { createGitHub, repoSlugFromUrl, type GitHub } from './ci/github.ts';
import { findToken } from './ci/token.ts';
import { git } from './git.ts';
import { clip } from './text.ts';

interface PullRequest {
  number: number;
  draft: boolean;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

export async function inspectTaskPullRequest(root: string, branch: string, commit: string) {
  const remote = await git(root, ['remote', 'get-url', 'origin'], { allowFail: true, timeoutMs: 5000 });
  const slug = remote.code === 0 ? repoSlugFromUrl(remote.stdout) : null;
  if (!slug || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) return null;
  const github = createGitHub(await findToken(), { base: 'https://api.github.com', timeoutMs: 5000, retries: 0 });
  return readTaskPullRequest(github, slug, branch, commit);
}

export async function readTaskPullRequest(github: GitHub, slug: string, branch: string, commit: string) {
  const repo = `/repos/${slug}`;
  const candidates = await github.get<PullRequest[]>(`${repo}/pulls`, { head: `${slug.split('/')[0]}:${branch}`, state: 'open' });
  const pr = candidates.find(p => p.head.ref === branch && p.head.sha === commit &&
    p.head.repo?.full_name.toLowerCase() === slug.toLowerCase());
  if (!pr) return null;
  const [checks, statuses, reviews, comments] = await Promise.allSettled([
    github.get<{ total_count: number; check_runs: { name: string; status: string; conclusion: string | null; head_sha: string }[] }>(
      `${repo}/commits/${commit}/check-runs`, { per_page: 30, filter: 'latest' }),
    github.get<{ total_count: number; statuses: { context: string; state: string }[] }>(`${repo}/commits/${commit}/status`, { per_page: 30 }),
    github.get<{ state: string; user: { login: string } | null; commit_id: string }[]>(
      `${repo}/pulls/${pr.number}/reviews`, { per_page: 30 }),
    github.get<{ path: string; line: number | null; body: string; commit_id: string; id: number }[]>(
      `${repo}/pulls/${pr.number}/comments`, { per_page: 30, sort: 'updated', direction: 'desc' }),
  ]);
  const decisions = new Map<string, string>();
  if (reviews.status === 'fulfilled') for (const r of reviews.value) {
    if (r.user && r.commit_id === commit && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) {
      decisions.set(r.user.login, r.state);
    }
  }
  return {
    number: pr.number,
    url: `https://github.com/${slug}/pull/${pr.number}`,
    draft: pr.draft,
    checks: [
      ...(checks.status === 'fulfilled' ? checks.value.check_runs.filter(c => c.head_sha === commit)
        .map(c => ({ name: c.name, status: c.conclusion ?? c.status })) : []),
      ...(statuses.status === 'fulfilled' ? statuses.value.statuses.map(s => ({ name: s.context, status: s.state })) : []),
    ],
    changesRequestedBy: [...decisions].filter(([, state]) => state === 'CHANGES_REQUESTED').map(([user]) => user),
    comments: comments.status === 'fulfilled' ? comments.value.filter(c => c.commit_id === commit && c.line !== null)
      .map(c => ({ path: c.path, line: c.line!, text: clip(c.body, 1000), id: c.id })) : [],
    incomplete: [checks, statuses, reviews, comments].some(r => r.status === 'rejected') ||
      (checks.status === 'fulfilled' && checks.value.total_count > checks.value.check_runs.length) ||
      (statuses.status === 'fulfilled' && statuses.value.total_count > statuses.value.statuses.length) ||
      (reviews.status === 'fulfilled' && reviews.value.length === 30) ||
      (comments.status === 'fulfilled' && comments.value.length === 30),
  };
}
