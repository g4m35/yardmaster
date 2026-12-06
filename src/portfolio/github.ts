import * as z from 'zod/v4';
import { GitHubError, type GitHub } from '../ci/github.ts';
import type {
  BuildHealth, CheckState, DeploymentSection, DiscoveredRepo, GitHubIssue, GitHubPullRequest, GitHubSection, RecentWorkflowRun,
  ReviewDecision, Section, SectionError, WorkflowRunSummary,
} from '../portfolio-types.ts';
import { mapGitHubDeployment, summarizeDeployments } from './deployments.ts';

/** The page shows the text before "Setting name:" and keeps the setting behind Details (see roots.ts REFUSED). */
export const GITHUB_OFF = 'GitHub is not connected. Run "gh auth login" in Terminal, then restart Yardmaster. Setting name: GH_TOKEN';
const DEPLOYMENTS_REFUSED = 'Your GitHub login is not allowed to read this repository\'s deployments.';
const PR_PAGE = 50;
const PR_PAGES = 2;
const DEPLOYMENT_PAGE = 20;

/** "owner/name" from what the owner typed: the slug itself or a github.com address. */
export function repoName(value: string): string | null {
  const match = value.trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  return match?.[1] && !match[1].split('/').some((x) => x === '.' || x === '..') ? match[1] : null;
}

// ---------------- build health (ported from Project Hub, typed) ----------------

export interface WorkflowRunInput {
  id: number;
  workflow_id?: number | null;
  path?: string | null;
  name?: string | null;
  head_branch?: string | null;
  event?: string | null;
  status?: string | null;
  conclusion?: string | null;
  created_at: string;
  html_url: string;
}

const FAILED = ['failure', 'timed_out', 'action_required', 'startup_failure'];
const RUNNING = ['in_progress', 'queued', 'waiting', 'pending', 'requested'];

/**
 * The latest run of each workflow on the default branch decides. Pull request runs, other branches and superseded
 * failures do not count; a pass is only claimed when every active workflow has a recent successful run.
 */
export function summarizeWorkflowRuns(defaultBranch: string, runs: readonly WorkflowRunInput[],
  activeWorkflowIds: readonly number[] | null = null, workflowListComplete = true): BuildHealth {
  const latest = new Map<string | number, WorkflowRunInput>();
  const relevant = runs
    .filter((run) => (activeWorkflowIds === null || (run.workflow_id != null && activeWorkflowIds.includes(run.workflow_id))) &&
      run.head_branch === defaultBranch && run.event !== 'pull_request' && run.event !== 'pull_request_target')
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  for (const run of relevant) {
    const key = run.workflow_id ?? run.path ?? run.name ?? run.id;
    if (!latest.has(key)) latest.set(key, run);
  }
  const normalized: WorkflowRunSummary[] = [...latest.values()].map((run) => ({
    id: run.id,
    title: run.name ?? 'Workflow',
    state: run.conclusion || run.status || 'unknown',
    branch: run.head_branch ?? null,
    url: run.html_url,
    createdAt: run.created_at,
  }));
  const failed = normalized.some((run) => FAILED.includes(run.state));
  const running = normalized.some((run) => RUNNING.includes(run.state));
  const coverageComplete = workflowListComplete && (activeWorkflowIds === null || activeWorkflowIds.every((id) => latest.has(id)));
  const passed = coverageComplete && normalized.length > 0 && normalized.every((run) => run.state === 'success');
  return {
    branch: defaultBranch,
    coverageComplete,
    runs: normalized,
    tone: failed ? 'bad' : running ? 'neutral' : passed ? 'good' : 'neutral',
    label: failed ? 'Build needs attention'
      : running ? 'Builds running'
      : passed ? 'Recent builds passed'
      : !coverageComplete ? 'Build coverage incomplete'
      : normalized.length ? 'Review build results'
      : 'No recent builds',
  };
}

// ---------------- response shapes ----------------

const RunSchema = z.object({
  id: z.number().int(),
  workflow_id: z.number().int().nullish(),
  path: z.string().nullish(),
  name: z.string().nullish(),
  head_branch: z.string().nullish(),
  event: z.string().nullish(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  created_at: z.string(),
  html_url: z.string(),
});
const RunsSchema = z.object({ total_count: z.number().int(), workflow_runs: z.array(RunSchema) });
const WorkflowsSchema = z.object({
  total_count: z.number().int(),
  workflows: z.array(z.object({ id: z.number().int(), state: z.string() })),
});
const ReposSchema = z.array(z.object({ full_name: z.string(), name: z.string(), private: z.boolean(), pushed_at: z.string().nullish() }));

const PullRequestNode = z.object({
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  isDraft: z.boolean(),
  reviewDecision: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']).nullable(),
  reviewRequests: z.object({ totalCount: z.number().int() }).nullable(),
  commits: z.object({
    nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }) }).nullable()),
  }),
});
const PullRequestPage = z.object({
  totalCount: z.number().int(),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  nodes: z.array(PullRequestNode.nullable()),
});
// The state is any string: a state GitHub adds later maps to unknown instead of failing the whole read.
const DeploymentNode = z.object({
  databaseId: z.number().int().nullish(),
  environment: z.string().nullish(),
  latestEnvironment: z.string().nullish(),
  createdAt: z.string(),
  state: z.string().nullish(),
  commitOid: z.string().nullish(),
  description: z.string().nullish(),
  ref: z.object({ name: z.string() }).nullish(),
  creator: z.object({ login: z.string() }).nullish(),
  commit: z.object({ messageHeadline: z.string() }).nullish(),
  latestStatus: z.object({ state: z.string().nullish(), environmentUrl: z.string().nullish(), logUrl: z.string().nullish() }).nullish(),
});
const GraphError = z.object({ type: z.string().optional(), message: z.string(), path: z.array(z.union([z.string(), z.number()])).optional() });
const OverviewAnswer = z.object({
  data: z.object({
    repository: z.object({
      nameWithOwner: z.string(),
      defaultBranchRef: z.object({ name: z.string() }).nullable(),
      issues: z.object({
        totalCount: z.number().int(),
        nodes: z.array(z.object({
          number: z.number().int(), title: z.string(), url: z.string(), updatedAt: z.string(),
          labels: z.object({ nodes: z.array(z.object({ name: z.string() }).nullable()) }).nullable(),
        }).nullable()),
      }),
      pullRequests: PullRequestPage,
      // Absent when the query left it out after GitHub refused it; null alongside GitHub's error saying why.
      deployments: z.object({ nodes: z.array(DeploymentNode.nullable()) }).nullish(),
    }).nullable(),
  }).nullable(),
  errors: z.array(GraphError).optional(),
});
const MorePullRequests = z.object({
  data: z.object({ repository: z.object({ pullRequests: PullRequestPage }).nullable() }).nullable(),
  errors: z.array(GraphError).optional(),
});

const PULL_FIELDS = `totalCount pageInfo { hasNextPage endCursor } nodes { number title url createdAt updatedAt isDraft reviewDecision
  reviewRequests(first: 0) { totalCount } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }`;
const DEPLOYMENT_FIELDS = `deployments(first: ${DEPLOYMENT_PAGE}, orderBy: { field: CREATED_AT, direction: DESC }) { nodes {
  databaseId environment latestEnvironment createdAt state commitOid description ref { name } creator { login }
  commit { messageHeadline } latestStatus { state environmentUrl logUrl } } }`;
/** Deployments ride along in the same query as issues and pull requests, so reading them costs no extra request. */
const overviewQuery = (withDeployments: boolean) => `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
  nameWithOwner defaultBranchRef { name }
  issues(states: OPEN, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) { totalCount
    nodes { number title url updatedAt labels(first: 10) { nodes { name } } } }
  pullRequests(states: OPEN, first: ${PR_PAGE}, orderBy: { field: UPDATED_AT, direction: DESC }) { ${PULL_FIELDS} }
  ${withDeployments ? DEPLOYMENT_FIELDS : ''} } }`;
const MORE_PULLS_QUERY = `query($owner: String!, $name: String!, $after: String!) { repository(owner: $owner, name: $name) {
  pullRequests(states: OPEN, first: ${PR_PAGE}, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) { ${PULL_FIELDS} } } }`;

/** A GraphQL answer can be HTTP 200 and still carry errors; never mistake that for an empty repository. */
class GraphQLProblem extends Error {
  readonly notFound: boolean;
  readonly rateLimited: boolean;
  readonly forbidden: boolean;
  constructor(errors: z.infer<typeof GraphError>[]) {
    super(errors.map((e) => e.message).join('; ').slice(0, 300));
    this.notFound = errors.some((e) => e.type === 'NOT_FOUND');
    this.rateLimited = errors.some((e) => e.type === 'RATE_LIMITED');
    this.forbidden = errors.some((e) => e.type === 'FORBIDDEN');
  }
}

/**
 * Every error is about the deployments field alone, as when a fine-grained token may read code but not deployments.
 * That must not cost the issues and pull requests: GitHub can drop the whole repository from such an answer, because
 * the field may not be empty, so the repository is then asked for again without it.
 */
function onlyDeploymentsFailed(errors: z.infer<typeof GraphError>[] | undefined): boolean {
  return !!errors?.length && errors.every((e) => e.path !== undefined && e.path[0] === 'repository' && e.path[1] === 'deployments');
}

function reviewDecision(value: z.infer<typeof PullRequestNode>['reviewDecision']): ReviewDecision {
  return value === 'APPROVED' ? 'approved' : value === 'CHANGES_REQUESTED' ? 'changes_requested' : value === 'REVIEW_REQUIRED' ? 'review_required' : 'none';
}

function checkState(node: z.infer<typeof PullRequestNode>): CheckState {
  const state = node.commits.nodes[0]?.commit.statusCheckRollup?.state;
  if (!state) return 'none';
  if (state === 'SUCCESS') return 'passing';
  if (state === 'FAILURE' || state === 'ERROR') return 'failing';
  return 'pending';
}

export function mapPullRequest(node: z.infer<typeof PullRequestNode>): GitHubPullRequest {
  const decision = reviewDecision(node.reviewDecision);
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    draft: node.isDraft,
    reviewDecision: decision,
    checks: checkState(node),
    // Without branch protection GitHub reports no decision; a requested reviewer is then the only sign of waiting.
    waitingForReview: !node.isDraft && (decision === 'review_required' || (decision === 'none' && (node.reviewRequests?.totalCount ?? 0) > 0)),
  };
}

// ---------------- errors ----------------

const LIMITED = "GitHub's request limit is used up.";

/**
 * The rate-limit sentence. The shared GitHub client reads the reset time from GitHub's x-ratelimit-reset header into
 * its error ("rate limit reached; resets 3:04:05 PM"); that time is the only part of GitHub's wording kept.
 */
function limitedMessage(detail: string): string {
  const reset = /resets ([^;)]{1,40})$/.exec(detail)?.[1]?.trim();
  return reset ? `${LIMITED} It resets at ${reset}, and Yardmaster waits until then.` : `${LIMITED} Yardmaster waits a few minutes before asking again.`;
}

/** The section is GitHub's rate-limit answer, so asking again before the reset would only fail again. */
export function githubRateLimited(section: SectionError): boolean {
  return section.message.startsWith(LIMITED);
}

/** The reset time GitHub sent with a rate-limit answer, kept beside the section so the page never sees it twice. */
const resets = new WeakMap<SectionError, number>();
export const githubLimitReset = (section: SectionError): number | null => resets.get(section) ?? null;

const UNEXPECTED = 'GitHub sent an answer Yardmaster did not expect. Update Yardmaster, then try again.';

/** A plain sentence for the page. GitHub's own wording is kept only for the rate limit's reset time. */
export function githubMessage(err: unknown): string {
  if (err instanceof z.ZodError) return UNEXPECTED;
  if (err instanceof GraphQLProblem) {
    if (err.rateLimited) return limitedMessage('');
    return err.notFound ? 'GitHub could not find this repository, or your login cannot see it.' : 'GitHub could not answer this request. Try again in a minute.';
  }
  if (err instanceof GitHubError) {
    if (/rate limit/i.test(err.message)) return limitedMessage(err.message);
    if (err.status === 401) return 'GitHub did not accept your login. Run "gh auth login" in Terminal, then restart Yardmaster.';
    if (err.status === 403) return 'Your GitHub login is not allowed to read this repository.';
    if (err.status === 404) return 'GitHub could not find this repository, or your login cannot see it.';
    return `GitHub had a problem (error ${err.status}). Try again in a minute.`;
  }
  return 'GitHub could not be reached. Check your internet connection, then try again.';
}

function failed(err: unknown): SectionError {
  const section: SectionError = { state: 'error', message: githubMessage(err) };
  if (err instanceof GitHubError && err.resetAt !== null && githubRateLimited(section)) resets.set(section, err.resetAt);
  return section;
}

// ---------------- reads ----------------

function checked<T extends { errors?: z.infer<typeof GraphError>[] | undefined }>(answer: T): T {
  if (answer.errors?.length) throw new GraphQLProblem(answer.errors);
  return answer;
}

function ask(github: GitHub, query: string, variables: Record<string, string>): Promise<unknown> {
  return github.post<unknown>('/graphql', { query, variables });
}

async function readBuild(github: GitHub, repo: string, branch: string, now: number): Promise<Section<BuildHealth>> {
  try {
    const [runs, workflows] = await Promise.all([
      github.get<unknown>(`/repos/${repo}/actions/runs`, { branch, per_page: 100, exclude_pull_requests: 'true' }).then((r) => RunsSchema.parse(r)),
      github.get<unknown>(`/repos/${repo}/actions/workflows`, { per_page: 100 }).then((r) => WorkflowsSchema.parse(r)),
    ]);
    const active = workflows.workflows.filter((w) => w.state === 'active').map((w) => w.id);
    return { state: 'ready', fetchedAt: now, ...summarizeWorkflowRuns(branch, runs.workflow_runs, active, workflows.total_count <= workflows.workflows.length) };
  } catch (err) {
    return failed(err);
  }
}

async function readRecentRuns(github: GitHub, repo: string, now: number): Promise<Section<{ runs: RecentWorkflowRun[] }>> {
  try {
    const answer = RunsSchema.parse(await github.get<unknown>(`/repos/${repo}/actions/runs`, { per_page: 10 }));
    return {
      state: 'ready', fetchedAt: now,
      runs: answer.workflow_runs.slice(0, 10).map((run) => ({
        id: run.id, title: run.name ?? 'Workflow', state: run.conclusion || run.status || 'unknown', branch: run.head_branch ?? null,
        url: run.html_url, createdAt: run.created_at, event: run.event ?? null,
      })),
    };
  } catch (err) {
    return failed(err);
  }
}

type Overview = z.infer<typeof OverviewAnswer>;

/** The overview answer, and the deployments section when GitHub refused that part alone. */
async function readOverview(github: GitHub, owner: string, name: string): Promise<{ answer: Overview; refused: DeploymentSection | null }> {
  const answer = OverviewAnswer.parse(await ask(github, overviewQuery(true), { owner, name }));
  if (!onlyDeploymentsFailed(answer.errors)) return { answer: checked(answer), refused: null };
  const problem = new GraphQLProblem(answer.errors ?? []);
  const refused: DeploymentSection = { state: 'error', message: problem.forbidden ? DEPLOYMENTS_REFUSED : githubMessage(problem) };
  if (answer.data?.repository) return { answer: { data: answer.data }, refused };
  return { answer: checked(OverviewAnswer.parse(await ask(github, overviewQuery(false), { owner, name }))), refused };
}

function deploymentsOf(nodes: { nodes: (z.infer<typeof DeploymentNode> | null)[] } | null | undefined, repo: string, now: number): DeploymentSection {
  if (!nodes) return { state: 'error', message: UNEXPECTED };
  const list = nodes.nodes.flatMap((n, i) => (n ? [mapGitHubDeployment(n, repo, i)] : []));
  return { state: 'ready', fetchedAt: now, ...summarizeDeployments('github', list, now) };
}

/**
 * Everything the Projects view shows for one repository. Issues, pull requests and deployments come from one GraphQL
 * query; build health and recent runs from the Actions REST API.
 */
export async function readGitHub(github: GitHub | null, repo: string, now = Date.now()): Promise<GitHubSection> {
  if (!github) return { state: 'off', reason: GITHUB_OFF };
  const [owner, name] = repo.split('/') as [string, string];
  try {
    const { answer: first, refused } = await readOverview(github, owner, name);
    const repository = first.data?.repository;
    if (!repository) throw new GraphQLProblem([{ type: 'NOT_FOUND', message: 'Repository not found' }]);
    const pulls = repository.pullRequests.nodes.filter((n) => n !== null);
    let page = repository.pullRequests.pageInfo;
    for (let i = 1; i < PR_PAGES && page.hasNextPage && page.endCursor; i++) {
      const more = checked(MorePullRequests.parse(await ask(github, MORE_PULLS_QUERY, { owner, name, after: page.endCursor }))).data?.repository;
      if (!more) throw new GraphQLProblem([{ type: 'NOT_FOUND', message: 'Repository not found' }]);
      pulls.push(...more.pullRequests.nodes.filter((n) => n !== null));
      page = more.pullRequests.pageInfo;
    }
    const slug = repository.nameWithOwner;
    const branch = repository.defaultBranchRef?.name ?? null;
    const [build, recentRuns] = await Promise.all([
      branch ? readBuild(github, slug, branch, now) : Promise.resolve<Section<BuildHealth>>({ state: 'off', reason: 'This repository has no commits yet, so there is no build to check.' }),
      readRecentRuns(github, slug, now),
    ]);
    const issues: GitHubIssue[] = repository.issues.nodes.filter((n) => n !== null).map((n) => ({
      number: n.number, title: n.title, url: n.url, updatedAt: n.updatedAt,
      labels: (n.labels?.nodes ?? []).flatMap((l) => (l ? [l.name] : [])),
    }));
    return {
      state: 'ready', fetchedAt: now, repo: slug, defaultBranch: branch, build,
      deployments: refused ?? deploymentsOf(repository.deployments, slug, now),
      openIssueCount: repository.issues.totalCount, issues,
      openPullRequestCount: repository.pullRequests.totalCount, pullRequests: pulls.map(mapPullRequest),
      pullRequestsTruncated: repository.pullRequests.totalCount > pulls.length,
      recentRuns,
    };
  } catch (err) {
    return failed(err);
  }
}

/** The owner's repositories, most recently pushed first, for adding a project by repository. */
export async function readRecentRepos(github: GitHub | null, now = Date.now()): Promise<Section<{ repos: DiscoveredRepo[] }>> {
  if (!github) return { state: 'off', reason: GITHUB_OFF };
  try {
    const repos = ReposSchema.parse(await github.get<unknown>('/user/repos', { sort: 'pushed', per_page: 50 }));
    return { state: 'ready', fetchedAt: now, repos: repos.map((r) => ({ repo: r.full_name, name: r.name, private: r.private, pushedAt: r.pushed_at ?? null })) };
  } catch (err) {
    return failed(err);
  }
}
