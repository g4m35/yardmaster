import { GitHubError, type GitHub } from './github.ts';

/**
 * The CI guard Action. "check" decides whether this workflow run can skip its heavy jobs because this exact file
 * tree already passed this exact workflow. "record" (a final step after the jobs pass) writes down which tree passed.
 *
 * Why record instead of trusting run history: a pull request run tests the merge of the PR into its base, not the
 * PR head, so the head's tree says nothing about what passed. The record step stores the tree that was really tested
 * (as a commit status on the PR head). Only a PR event with GitHub's original merge SHA can reuse that record.
 *
 * A status only identifies a candidate. Reuse requires GitHub's completed run and job evidence and a
 * verified commit, base and workflow. Old tree-only statuses cannot establish what the run tested.
 *
 * Opt-in "trust local": a "yardmaster/verified" status posted from a developer machine (by `ym ci signoff` after
 * local checks) also counts, if a login named in `trusted-users` posted it and the tree matches exactly.
 */

export interface GuardContext {
  repo: string;
  sha: string;
  event: string;
  /** The webhook payload (GITHUB_EVENT_PATH). */
  payload: {
    pull_request?: { number?: number; head?: { sha?: string }; base?: { ref?: string; sha?: string } };
    merge_group?: { head_sha?: string; base_ref?: string; base_sha?: string };
    after?: string; head_commit?: { tree_id?: string } | null;
    before?: string;
  };
  /** GITHUB_REF: the branch a push landed on. */
  ref?: string;
  workflowPath: string;
  workflowSha?: string;
  runId: number;
  runAttempt?: number;
  serverUrl: string;
}

export interface GuardInputs {
  trustLocal: boolean;
  trustedUsers: string[];
  waitSeconds: number;
  /** Jobs that may be skipped in a recorded run without voiding it (say, a deploy job that only runs on main). */
  allowSkipped?: string[];
  /** Exact GitHub job names, including each required matrix leg. */
  requiredJobs?: string[];
  recorderJob?: string;
  /** Poll interval while waiting for a local signoff (tests shorten it). */
  pollMs?: number;
}

export interface Decision {
  skip: boolean;
  reason: string;
  tree: string;
  url?: string;
}

interface Status {
  state: string;
  context: string;
  description: string | null;
  target_url: string | null;
  created_at?: string;
  creator?: { login?: string; type?: string } | null;
}

interface Run {
  id: number;
  event: string;
  path?: string;
  status?: string;
  conclusion?: string | null;
  head_sha?: string;
  run_started_at?: string;
  run_attempt?: number;
  html_url: string;
  repository?: { full_name?: string };
  /** The open pull requests GitHub links to this run (empty once they close, and for forks). */
  pull_requests?: { number: number; head?: { sha?: string }; base?: { ref?: string; sha?: string; repo?: { url?: string } } }[];
}

interface Job {
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  run_id?: number;
  head_sha?: string;
  completed_at: string | null;
  steps?: { name: string; status: string; conclusion: string | null }[];
}

/** Events whose GITHUB_SHA is the code under test. Others (pull_request_target, workflow_run, ...) test main's sha. */
export const GUARDED_EVENTS = new Set(['push', 'pull_request', 'merge_group']);
export const VERIFIED_CONTEXT = 'yardmaster/verified';
const ACTIONS_BOT = 'github-actions[bot]';
/** Upper bound on candidates checked against their runs, per kind and decision (each costs one or two API reads). */
const MAX_VALIDATIONS = 3;

export function testedContext(workflowPath: string): string {
  return `yardmaster/tested (${workflowPath.split('/').pop() ?? workflowPath})`;
}

export function treeDescription(tree: string, extra = ''): string {
  return `tree ${tree}${extra ? ` ${extra}` : ''}`.slice(0, 140);
}

function mentionsTree(s: Status, tree: string): boolean {
  return (s.description ?? '').split(/\s+/).includes(tree);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The run id in a link to a run of this repo, or null for anything else. */
export function runIdFromUrl(url: string | null | undefined, serverUrl: string, repo: string): number | null {
  const m = (url ?? '').match(new RegExp(`^${escapeRe(serverUrl.replace(/\/+$/, ''))}/${escapeRe(repo)}/actions/runs/(\\d+)$`, 'i'));
  return m ? Number(m[1]) : null;
}

export function contextFromEnv(env: NodeJS.ProcessEnv, payload: GuardContext['payload']): GuardContext {
  const ref = env.GITHUB_WORKFLOW_REF ?? '';
  // "owner/repo/.github/workflows/ci.yml@refs/heads/main"
  const m = ref.match(/^[^/]+\/[^/]+\/(.+?)@/);
  return {
    repo: env.GITHUB_REPOSITORY ?? '',
    sha: env.GITHUB_SHA ?? '',
    event: env.GITHUB_EVENT_NAME ?? '',
    payload,
    workflowPath: m?.[1] ?? env.GITHUB_WORKFLOW ?? 'workflow',
    workflowSha: env.GITHUB_WORKFLOW_SHA,
    runId: Number(env.GITHUB_RUN_ID ?? 0),
    runAttempt: Number(env.GITHUB_RUN_ATTEMPT ?? 0),
    serverUrl: env.GITHUB_SERVER_URL ?? 'https://github.com',
    ref: env.GITHUB_REF,
  };
}

export async function treeFor(gh: GitHub, repo: string, sha: string): Promise<string> {
  return (await gh.get<{ tree: { sha: string } }>(`/repos/${repo}/git/commits/${sha}`)).tree.sha;
}

/** A push's payload already names its tree, which saves a lookup on the most common skip path. */
function knownTree(ctx: GuardContext): string | undefined {
  return ctx.event === 'push' && ctx.payload.after === ctx.sha ? ctx.payload.head_commit?.tree_id || undefined : undefined;
}

async function statusesOf(gh: GitHub, repo: string, sha: string): Promise<Status[]> {
  return gh.paginate<Status>(`/repos/${repo}/commits/${sha}/statuses`, null, {}, 300).catch(() => []);
}

const baseName = (job: string) => job.replace(/ \(.*\)$/, '');

const SHA = /^[a-f0-9]{40}$/;
const validSha = (sha: string | undefined): sha is string => !!sha && SHA.test(sha) && !/^0+$/.test(sha);

function verifiedRun(run: Run, ctx: GuardContext): boolean {
  return Number.isSafeInteger(run.id) && run.id > 0 && run.id !== ctx.runId &&
    run.repository?.full_name?.toLowerCase() === ctx.repo.toLowerCase() &&
    run.path === ctx.workflowPath && run.status === 'completed' && run.conclusion === 'success' &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt! > 0 && validSha(run.head_sha);
}

async function jobsPassed(gh: GitHub, ctx: GuardContext, run: Run, inputs: GuardInputs, posted: number): Promise<boolean> {
  const required = new Set(inputs.requiredJobs);
  if (!required.size || !validSha(ctx.workflowSha)) return false;
  const evidenceStep = `Yardmaster evidence ${ctx.sha} ${ctx.workflowSha} ${run.run_attempt}`;
  const optional = new Set(inputs.allowSkipped);
  const page = await gh.get<{ total_count: number; jobs: Job[] }>(
    `/repos/${ctx.repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, { per_page: 100 },
  ).catch(() => null);
  // A partial listing cannot prove coverage of the whole attempt. Reuse only fully listed workflows.
  if (!Array.isArray(page?.jobs) || page.total_count !== page.jobs.length || !page.jobs.length) return false;
  const seen = new Set<string>();
  for (const job of page.jobs) {
    if (job.run_id !== run.id || job.head_sha !== run.head_sha || job.status !== 'completed') return false;
    if (job.conclusion === 'skipped' && !required.has(job.name) && optional.has(baseName(job.name))) continue;
    const completed = Date.parse(job.completed_at ?? '');
    if (job.conclusion !== 'success' || !Number.isFinite(completed)) return false;
    if (completed > posted && (job.name !== inputs.recorderJob || !required.has(job.name) ||
        !(Date.parse(job.started_at ?? '') <= posted))) return false;
    if (required.has(job.name)) {
      // The PR link can reflect a newer base. Require the workflow's resolved checkout evidence from this attempt.
      const steps = Array.isArray(job.steps) ? job.steps.filter(step => step.name === evidenceStep) : [];
      if (steps.length !== 1 || steps[0]?.status !== 'completed' || steps[0].conclusion !== 'success') return false;
    }
    if (seen.has(job.name)) return false;
    seen.add(job.name);
  }
  return [...required].every(name => seen.has(name));
}

function expectedBase(ctx: GuardContext): { number: number; ref: string; sha: string } | null {
  const pr = ctx.payload.pull_request;
  return ctx.event === 'pull_request' && pr?.number && pr.base?.ref && validSha(pr.base.sha)
    ? { number: pr.number, ref: pr.base.ref, sha: pr.base.sha } : null;
}

interface GitCommit { tree: { sha: string }; parents: { sha: string }[] }
const readCommit = (gh: GitHub, ctx: GuardContext, sha: string) =>
  gh.get<GitCommit>(`/repos/${ctx.repo}/git/commits/${sha}`).catch(() => null);

function linkedBase(run: Run, ctx: GuardContext, base: NonNullable<ReturnType<typeof expectedBase>>, head: string): boolean {
  return (run.pull_requests ?? []).some(pr =>
    pr.number === base.number &&
    pr.head?.sha === head && pr.base?.ref === base.ref && pr.base.sha === base.sha &&
    pr.base.repo?.url?.toLowerCase().endsWith(`/repos/${ctx.repo.toLowerCase()}`));
}

const stamp = /^v2 ([a-f0-9]{40}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([1-9][0-9]*)$/;

/** A PR status identifies a candidate. The completed attempt must also show the same merge in its jobs. */
async function backingRun(gh: GitHub, ctx: GuardContext, status: Status, head: string, tree: string, inputs: GuardInputs): Promise<Run | null> {
  const id = runIdFromUrl(status.target_url, ctx.serverUrl, ctx.repo);
  const posted = Date.parse(status.created_at ?? '');
  const base = expectedBase(ctx);
  const claim = stamp.exec(status.description ?? '');
  if (ctx.event !== 'pull_request' || !id || id === ctx.runId || !base || !claim ||
      claim[1] !== tree || claim[2] !== ctx.sha || claim[3] !== base.sha || !Number.isFinite(posted)) return null;

  const [run, tested] = await Promise.all([
    gh.get<Run>(`/repos/${ctx.repo}/actions/runs/${id}`).catch(() => null),
    readCommit(gh, ctx, claim[2]!),
  ]);
  if (!run || run.id !== id || !verifiedRun(run, ctx) || run.run_attempt !== Number(claim[4]) ||
      run.event !== 'pull_request' || run.head_sha !== head || !(posted >= Date.parse(run.run_started_at ?? '')) ||
      !linkedBase(run, ctx, base, head)) return null;
  if (tested?.tree?.sha !== tree || tested.parents?.length !== 2 || tested.parents[0]?.sha !== base.sha ||
      tested.parents[1]?.sha !== head) return null;
  return (await jobsPassed(gh, ctx, run, inputs, posted)) ? run : null;
}

/** Who may sign off locally: only logins the workflow names. Bots never count; they aren't someone's machine. */
export function makeTrust(trustedUsers: string[]) {
  const listed = new Set(trustedUsers.map((u) => u.toLowerCase()).filter((u) => !u.endsWith('[bot]')));
  return (login: string | undefined): boolean => !!login && !login.toLowerCase().endsWith('[bot]') && listed.has(login.toLowerCase());
}

export async function decide(gh: GitHub, ctx: GuardContext, inputs: GuardInputs): Promise<Decision> {
  const guarded = GUARDED_EVENTS.has(ctx.event);
  const head = ctx.payload.pull_request?.head?.sha;
  const wantsLocal = inputs.trustLocal && inputs.trustedUsers.length > 0;

  // Push and merge queue run history does not record the base that triggered an earlier run.
  const canReuseRun = ctx.event === 'pull_request' && !!inputs.requiredJobs?.length && validSha(ctx.workflowSha);
  const [tree, headTree] = await Promise.all([
    knownTree(ctx) ?? treeFor(gh, ctx.repo, ctx.sha),
    wantsLocal && head ? treeFor(gh, ctx.repo, head).catch(() => '') : '',
  ]);
  if (!guarded) return { skip: false, reason: `${ctx.event || 'this'} runs always run (the guard only skips push, pull_request and merge_group runs)`, tree };

  if (ctx.event !== 'pull_request' && !wantsLocal) return { skip: false, reason: 'no previous event base is available to verify', tree };

  const shas = [...new Set([ctx.sha, ...(head ? [head] : [])])];
  const statusesP = wantsLocal || canReuseRun
    ? Promise.all(shas.map(sha => statusesOf(gh, ctx.repo, sha))) : Promise.resolve([]);
  let statusChecks = 0;
  let rejected = false;

  // Only a PR event provides GitHub's authoritative merge SHA. A status cannot attest one for a push.
  const tested = testedContext(ctx.workflowPath);
  const trust = makeTrust(inputs.trustedUsers);
  const lookup = async (lists: Status[][], local: boolean): Promise<Decision | null> => {
    for (let i = 0; i < lists.length; i++) {
      for (const s of lists[i]!) {
        if (s.state !== 'success') continue;
        if (canReuseRun && s.context === tested && s.creator?.login === ACTIONS_BOT && stamp.exec(s.description ?? '')?.[1] === tree) {
          if (statusChecks++ >= MAX_VALIDATIONS) continue;
          const run = await backingRun(gh, ctx, s, shas[i]!, tree, inputs);
          if (run) return { skip: true, reason: 'this exact file tree already passed this workflow (recorded pass)', tree, url: run.html_url };
          rejected = true;
        }
        if (local && s.context === VERIFIED_CONTEXT && mentionsTree(s, tree) && trust(s.creator?.login)) {
          return { skip: true, reason: `checks passed on ${s.creator?.login}'s machine for this exact file tree (trust-local)`, tree };
        }
      }
    }
    return null;
  };
  const found = await lookup(await statusesP, wantsLocal);
  if (found) return found;

  // 3. Trust-local: the signoff is posted right after the push, so it may land a few seconds after this job starts.
  // A signoff carries its own commit's tree, so wait only on a commit whose tree is the one under test.
  const signable = ctx.event === 'pull_request' ? (head && headTree === tree ? head : null) : ctx.sha;
  if (wantsLocal && signable && inputs.waitSeconds > 0) {
    const deadline = Date.now() + inputs.waitSeconds * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, inputs.pollMs ?? 5000));
      const again = await lookup([await statusesOf(gh, ctx.repo, signable)], true);
      if (again) return again;
    }
  }
  const why = ctx.event !== 'pull_request' ? 'no previous event base is available to verify'
    : rejected ? 'an earlier run lacks exact completed evidence for the required jobs'
    : canReuseRun ? 'no earlier pass with exact commit and base evidence' : 'required job names or workflow SHA are missing';
  const local = inputs.trustLocal && !inputs.trustedUsers.length ? ' (trust-local is on but ignored: it needs trusted-users)' : '';
  return { skip: false, reason: `${why}${local}`, tree };
}

export interface RecordResult {
  posted: boolean;
  sha: string;
  reason: string;
}

/** Record only a verifiable PR merge. */
export async function record(gh: GitHub, ctx: GuardContext): Promise<RecordResult> {
  const target = ctx.payload.pull_request?.head?.sha ?? ctx.sha;
  const base = expectedBase(ctx);
  if (ctx.event !== 'pull_request' || !base || !validSha(target) || !validSha(ctx.sha) ||
      !Number.isSafeInteger(ctx.runAttempt) || !ctx.runAttempt || ctx.runAttempt < 1) {
    return { posted: false, sha: target, reason: 'no exact pull request merge and base to record' };
  }
  const tested = await readCommit(gh, ctx, ctx.sha);
  const tree = tested?.tree?.sha;
  if (!validSha(tree) || tested?.parents?.length !== 2 || tested.parents[0]?.sha !== base.sha || tested.parents[1]?.sha !== target) {
    return { posted: false, sha: target, reason: 'the tested commit does not match the pull request merge and base' };
  }
  try {
    await gh.post(`/repos/${ctx.repo}/statuses/${target}`, {
      state: 'success',
      context: testedContext(ctx.workflowPath),
      description: `v2 ${tree} ${ctx.sha} ${base.sha} ${ctx.runAttempt}`,
      target_url: `${ctx.serverUrl}/${ctx.repo}/actions/runs/${ctx.runId}`,
    });
    return { posted: true, sha: target, reason: `recorded the tested merge tree ${tree.slice(0, 12)}` };
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) {
      return { posted: false, sha: target, reason: 'the job token cannot write commit statuses' };
    }
    throw err;
  }
}
