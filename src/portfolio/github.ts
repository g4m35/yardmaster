import * as z from 'zod/v4';
import { GitHubError, type GitHub } from '../ci/github.ts';
import type {
  BuildHealth, CheckState, Deployment, DeploymentSection, DiscoveredRepo, GitHubIssue, GitHubPullRequest, GitHubSection, RecentWorkflowRun,
  ReviewDecision, Section, SectionError, StackScan, WorkflowRunSummary,
} from '../portfolio-types.ts';
import { detectStack } from './stack.ts';
import {
  ENVIRONMENTS_CUT_OFF, environmentKey, fullEnvironment, isProduction, joinNotes, mapGitHubDeployment, mergeDeployments, OLDER_PRODUCTION_UNREAD,
  productionCounterpart, skippedByVercel, SOME_RECORDS_UNREAD, summarizeDeployments,
} from './deployments.ts';

/** The page shows the text before "Setting name:" and keeps the setting behind Details (see roots.ts REFUSED). */
export const GITHUB_OFF = 'GitHub is not connected. Run "gh auth login" in Terminal, then restart Yardmaster. Setting name: GH_TOKEN';
const DEPLOYMENTS_REFUSED = 'Your GitHub login is not allowed to read this repository\'s deployments.';
const RECORDS_UNREAD = 'GitHub\'s deployment records could not be read.';
const PR_PAGE = 50;
const PR_PAGES = 2;
const DEPLOYMENT_PAGE = 20;
const ENVIRONMENT_PAGE = 100;
/**
 * How long a refusal to show deployments is remembered, so each read of such a repository costs one query, not two; and
 * how long a production environment with no deployment records is left out of the follow-up query.
 */
export const REFUSAL_MS = 60 * 60_000;
/**
 * Names a production environment commonly has, asked for when the repository has more environments than one page holds,
 * so production may be among those not listed.
 */
const PRODUCTION_GUESSES = ['production', 'Production', 'prod', 'Prod', 'PRODUCTION', 'github-pages'];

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
  latestStatus: z.object({ state: z.string().nullish(), description: z.string().nullish(), environmentUrl: z.string().nullish(), logUrl: z.string().nullish() }).nullish(),
});
const RecordList = z.object({ nodes: z.array(z.unknown()) });
const EnvironmentList = RecordList.extend({ pageInfo: z.object({ hasNextPage: z.boolean() }) });
const EnvironmentNode = z.object({ name: z.string() });
const GraphError = z.object({ type: z.string().optional(), message: z.string(), path: z.array(z.union([z.string(), z.number()])).optional() });
const OlderProductionAnswer = z.object({
  data: z.object({ repository: z.object({ deployments: RecordList.nullable() }).nullable() }).nullable(),
  errors: z.array(GraphError).optional(),
});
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
      // Absent when the query left them out; null alongside GitHub's error saying why. Each record is checked on its own,
      // so one GitHub could not finish (an error inside it) does not cost the others.
      deployments: RecordList.nullish(),
      environments: EnvironmentList.nullish(),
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
const DEPLOYMENT_NODE = `databaseId environment latestEnvironment createdAt state commitOid description ref { name } creator { login }
  commit { messageHeadline } latestStatus { state description environmentUrl logUrl }`;
/** Extra parts of the overview query that GitHub may refuse on their own, as a fine-grained token without access can. */
type Extra = 'deployments' | 'environments';
const ALL_EXTRAS: readonly Extra[] = ['deployments', 'environments'];
const EXTRA_FIELDS: Record<Extra, string> = {
  deployments: `deployments(first: ${DEPLOYMENT_PAGE}, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${DEPLOYMENT_NODE} } }`,
  environments: `environments(first: ${ENVIRONMENT_PAGE}) { pageInfo { hasNextPage } nodes { name } }`,
};
/** Deployments and environments ride along in the same query as issues and pull requests, so they cost no extra request. */
const overviewQuery = (extras: readonly Extra[]) => `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
  nameWithOwner defaultBranchRef { name }
  issues(states: OPEN, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) { totalCount
    nodes { number title url updatedAt labels(first: 10) { nodes { name } } } }
  pullRequests(states: OPEN, first: ${PR_PAGE}, orderBy: { field: UPDATED_AT, direction: DESC }) { ${PULL_FIELDS} }
  ${extras.map((e) => EXTRA_FIELDS[e]).join('\n  ')} } }`;
/** The newest records of named environments, for production environments too quiet to be among the newest records. */
const OLDER_PRODUCTION_QUERY = `query($owner: String!, $name: String!, $environments: [String!]) { repository(owner: $owner, name: $name) {
  deployments(first: ${DEPLOYMENT_PAGE}, environments: $environments, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${DEPLOYMENT_NODE} } } } }`;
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

type GraphErr = z.infer<typeof GraphError>;

/** Which extra part of the query an error is about, wherever inside it; null for an error about anything else. */
function extraOf(e: GraphErr): Extra | null {
  const [root, field] = e.path ?? [];
  return root === 'repository' && (field === 'deployments' || field === 'environments') ? field : null;
}

/**
 * An error about the records themselves (the list, or one whole record). An error about a field inside a record that
 * may be empty, its creator say, leaves that record read, so it is not counted.
 */
const aboutRecords = (e: GraphErr): boolean => extraOf(e) === 'deployments' && (e.path?.length ?? 0) <= 4;

/** A name until a time, per repository; an entry whose time has passed counts as absent. */
class Expiring {
  private readonly byRepo = new Map<string, Map<string, number>>();

  live(repo: string, now: number): Set<string> {
    return new Set([...this.byRepo.get(repo.toLowerCase()) ?? []].filter(([, until]) => until > now).map(([name]) => name));
  }

  /** Sets and clears names, keeping what was remembered of the others. */
  update(repo: string, set: readonly string[], clear: readonly string[], until: number, now: number): void {
    const key = repo.toLowerCase();
    const kept = new Map([...this.byRepo.get(key) ?? []].filter(([, at]) => at > now));
    for (const name of clear) kept.delete(name);
    for (const name of set) kept.set(name, until);
    if (kept.size) this.byRepo.set(key, kept);
    else this.byRepo.delete(key);
  }

  forget(repo: string): void {
    this.byRepo.delete(repo.toLowerCase());
  }
}

/**
 * What reading a repository's deployments taught, kept in memory for an hour so each read costs as little as it can.
 * Parts GitHub refused to show this login (deployments, environments) are left out of the overview query instead of
 * failing and being asked again on every read. Production environments the follow-up query found no records of (one set
 * up but never deployed to, or a common name guessed for a repository with many environments) are not asked for again.
 * "Read again" forgets both and asks afresh.
 */
export class DeploymentMemory {
  private readonly refused = new Expiring();
  private readonly unused = new Expiring();

  /** The extra parts to ask for this repository now. */
  extras(repo: string, now: number): readonly Extra[] {
    const refused = this.refused.live(repo, now);
    // Environments only serve to find production deployments, so without deployments they are not asked for either.
    if (refused.has('deployments')) return [];
    return ALL_EXTRAS.filter((e) => !refused.has(e));
  }

  /**
   * What GitHub just answered: each part asked for and refused is remembered for an hour, each part asked for and given
   * forgets an earlier refusal, and parts not asked for keep what was remembered.
   */
  record(repo: string, asked: readonly Extra[], refused: readonly Extra[], now: number): void {
    this.refused.update(repo, asked.filter((e) => refused.includes(e)), asked.filter((e) => !refused.includes(e)), now + REFUSAL_MS, now);
  }

  /** Production environments (as environmentKey gives them) with no deployment records when last asked. */
  unusedEnvironments(repo: string, now: number): Set<string> {
    return this.unused.live(repo, now);
  }

  /** What the follow-up query found: names without records are remembered for an hour, names with records forgotten. */
  recordFollowUp(repo: string, unused: readonly string[], used: readonly string[], now: number): void {
    this.unused.update(repo, unused, used, now + REFUSAL_MS, now);
  }

  forget(repo: string): void {
    this.refused.forget(repo);
    this.unused.forget(repo);
  }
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

function checked<T extends { errors?: GraphErr[] | undefined }>(answer: T): T {
  if (answer.errors?.length) throw new GraphQLProblem(answer.errors);
  return answer;
}

function ask(github: GitHub, query: string, variables: Record<string, string | string[]>): Promise<unknown> {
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

type Repository = NonNullable<NonNullable<z.infer<typeof OverviewAnswer>['data']>['repository']>;
interface OverviewRead { repository: Repository; asked: readonly Extra[]; errors: GraphErr[] }

/**
 * The overview, keeping issues and pull requests when GitHub refuses deployments or environments alone. An error inside
 * those parts leaves the rest of the answer as it is. GitHub can also drop the whole repository over such an error,
 * since those fields may not be empty; the repository is then asked once more without the part that failed.
 */
async function readOverview(github: GitHub, owner: string, name: string, extras: readonly Extra[]): Promise<OverviewRead> {
  const answer = OverviewAnswer.parse(await ask(github, overviewQuery(extras), { owner, name }));
  const errors = answer.errors ?? [];
  if (errors.some((e) => extraOf(e) === null)) throw new GraphQLProblem(errors);
  const repository = answer.data?.repository;
  if (repository) return { repository, asked: extras, errors };
  if (!errors.length) throw new GraphQLProblem([{ type: 'NOT_FOUND', message: 'Repository not found' }]);
  const left = errors.some((e) => extraOf(e) === 'deployments') ? [] : extras.filter((e) => e !== 'environments');
  const again = await readOverview(github, owner, name, left);
  return { ...again, errors: [...errors, ...again.errors] };
}

interface Records {
  deployments: Deployment[];
  /** Every record's full environment name, skipped ones included, as GitHub wrote it. */
  names: string[];
  /** Environments (as environmentKey gives them) with a real deployment among these records. */
  deployed: Set<string>;
  /** Records that had the expected shape, skipped ones included. */
  read: number;
  /** A record was missing or did not have the expected shape, or GitHub reported an error inside the records. */
  troubled: boolean;
}

function records(list: z.infer<typeof RecordList>, repo: string, offset: number, troubled: boolean): Records {
  const out: Records = { deployments: [], names: [], deployed: new Set(), read: 0, troubled };
  list.nodes.forEach((n, i) => {
    const parsed = DeploymentNode.safeParse(n);
    if (!parsed.success) { out.troubled = true; return; }
    out.read++;
    const environment = fullEnvironment(parsed.data);
    if (environment) out.names.push(environment);
    if (skippedByVercel(parsed.data)) return;
    if (environment) out.deployed.add(environmentKey(environment));
    out.deployments.push(mapGitHubDeployment(parsed.data, repo, offset + i));
  });
  return out;
}

/** The repository's production environments, and whether that list is all of them; null when it was not read. */
function productionListed(list: z.infer<typeof EnvironmentList> | null | undefined): { production: string[]; complete: boolean } | null {
  if (!list) return null;
  const names = list.nodes.flatMap((n) => {
    const parsed = EnvironmentNode.safeParse(n);
    return parsed.success ? [parsed.data.name] : [];
  });
  return { production: names.filter(isProduction), complete: !list.pageInfo.hasNextPage };
}

/**
 * The production environments worth one follow-up query. With the whole list, those it names. With a list cut off
 * (GitHub orders environments by name, so a repository with one per pull request can push "production" past the first
 * page), the production set is unknown: the listed ones, common production names, and the production form of each
 * monorepo environment seen among the records ("Production – web" for "Preview – web").
 */
function productionCandidates(listed: { production: string[]; complete: boolean }, seen: readonly string[]): string[] {
  if (listed.complete) return listed.production;
  const paired = seen.flatMap((name) => productionCounterpart(name) ?? []);
  return [...new Set([...listed.production, ...PRODUCTION_GUESSES, ...paired])];
}

/**
 * The parts GitHub refused this login outright: each came back empty with a FORBIDDEN error about it. A refusal inside
 * one record (its creator, say) leaves the part itself readable, so it is not remembered.
 */
function refusedParts(read: OverviewRead): Extra[] {
  return ALL_EXTRAS.filter((extra) => read.errors.some((e) => e.type === 'FORBIDDEN' && extraOf(e) === extra)
    && !(read.asked.includes(extra) && read.repository[extra]));
}

/** Why there are no deployment records: left out for a remembered refusal, or GitHub's own error about them. */
function deploymentsProblem(read: OverviewRead): string {
  const about = read.errors.filter((e) => extraOf(e) === 'deployments');
  if (!about.length) return read.asked.includes('deployments') ? UNEXPECTED : DEPLOYMENTS_REFUSED;
  const problem = new GraphQLProblem(about);
  return problem.forbidden ? DEPLOYMENTS_REFUSED : githubMessage(problem);
}

/** One more query, at most, for production environments with no record among the newest ones. */
async function readOlderProduction(github: GitHub, owner: string, name: string, environments: string[], repo: string): Promise<Records> {
  const answer = OlderProductionAnswer.parse(await ask(github, OLDER_PRODUCTION_QUERY, { owner, name, environments }));
  const list = answer.data?.repository?.deployments;
  if (!list || answer.errors?.some((e) => extraOf(e) === null)) throw new GraphQLProblem(answer.errors ?? []);
  return records(list, repo, DEPLOYMENT_PAGE, Boolean(answer.errors?.some(aboutRecords)));
}

interface FollowUp { deployments: Deployment[]; notes: string[] }

/**
 * The follow-up for production environments missing from the newest records. What it finds no records of is remembered
 * for an hour, but only from a page that was whole and not full: a full page may have left an environment's older
 * records out, and a record that could not be read may have been one of them.
 */
async function followUp(github: GitHub, owner: string, name: string, repo: string, wanted: { missing: string[]; known: string[] },
  memory: { store: DeploymentMemory | undefined; key: string }, now: number): Promise<FollowUp> {
  try {
    const older = await readOlderProduction(github, owner, name, wanted.missing, repo);
    // Real deployments only: a page of Vercel's "Skipped" records finds nothing for its environment.
    const found = older.deployed;
    const asked = [...new Set(wanted.missing.map(environmentKey))];
    const unused = older.read < DEPLOYMENT_PAGE && !older.troubled ? asked.filter((env) => !found.has(env)) : [];
    memory.store?.recordFollowUp(memory.key, unused, asked.filter((env) => found.has(env)), now);
    // A full page can hold one busy environment's records only, leaving a quieter one's latest deployment out of reach.
    const outOfReach = older.read >= DEPLOYMENT_PAGE && wanted.known.some((env) => !found.has(environmentKey(env)));
    return { deployments: older.deployments, notes: [...(older.troubled ? [SOME_RECORDS_UNREAD] : []), ...(outOfReach ? [OLDER_PRODUCTION_UNREAD] : [])] };
  } catch {
    // The newest records still stand; the page says the older ones are missing rather than that there are none.
    return { deployments: [], notes: [OLDER_PRODUCTION_UNREAD] };
  }
}

/**
 * The deployments section from the overview. The 20 newest records come first; a busy repository records a preview per
 * push, so a production environment with no record among them is read with one more query. Records GitHub could not
 * give in full are said in a note when others remain, and as the section's error when none does.
 */
async function readDeployments(github: GitHub, owner: string, name: string, read: OverviewRead, repo: string, now: number,
  memory: { store: DeploymentMemory | undefined; key: string }): Promise<DeploymentSection> {
  const list = read.asked.includes('deployments') ? read.repository.deployments : null;
  if (!list) return { state: 'error', message: deploymentsProblem(read) };
  const newest = records(list, repo, 0, read.errors.some(aboutRecords));
  if (newest.troubled && newest.read === 0) return { state: 'error', message: RECORDS_UNREAD };
  const listed = productionListed(read.asked.includes('environments') ? read.repository.environments : null);
  // An environment remembered as never deployed to has deployed once a record of it shows up, so it is forgotten here:
  // otherwise a failure there would stay hidden once newer records push it out of the newest ones.
  memory.store?.recordFollowUp(memory.key, [], [...newest.deployed], now);
  const unused = memory.store?.unusedEnvironments(memory.key, now) ?? new Set<string>();
  const missing = (listed ? productionCandidates(listed, newest.names) : [])
    .filter((env) => !newest.deployed.has(environmentKey(env)) && !unused.has(environmentKey(env)));
  const known = missing.filter((env) => listed?.production.includes(env));
  const older: FollowUp = missing.length ? await followUp(github, owner, name, repo, { missing, known }, memory, now) : { deployments: [], notes: [] };
  const all = mergeDeployments(newest.deployments, older.deployments);
  const summary = summarizeDeployments('github', all, now, { productionEnvironments: listed?.complete ? listed.production : null });
  const cutOff = listed && !listed.complete && !summary.latestProduction ? ENVIRONMENTS_CUT_OFF : null;
  const notes = [...new Set([...(newest.troubled ? [SOME_RECORDS_UNREAD] : []), ...older.notes])];
  return { state: 'ready', fetchedAt: now, ...summary, note: joinNotes(...notes, cutOff) };
}

export interface ReadGitHubOptions {
  /** What earlier reads learned about deployments, shared across reads. */
  memory?: DeploymentMemory;
  /** Ask afresh, forgetting what was remembered ("Read again"). */
  fresh?: boolean;
}

/**
 * Everything the Projects view shows for one repository. Issues, pull requests and deployments come from one GraphQL
 * query (one more for a second page of pull requests, one for production environments too quiet to be among the newest
 * deployment records, and up to two when GitHub refuses a part and drops the repository); build health and recent runs
 * from the Actions REST API.
 */
export async function readGitHub(github: GitHub | null, repo: string, now = Date.now(), opts: ReadGitHubOptions = {}): Promise<GitHubSection> {
  if (!github) return { state: 'off', reason: GITHUB_OFF };
  const [owner, name] = repo.split('/') as [string, string];
  const { memory } = opts;
  try {
    if (opts.fresh) memory?.forget(repo);
    const extras = memory ? memory.extras(repo, now) : ALL_EXTRAS;
    const read = await readOverview(github, owner, name, extras);
    memory?.record(repo, extras, refusedParts(read), now);
    const { repository } = read;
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
    const [build, recentRuns, deployments] = await Promise.all([
      branch ? readBuild(github, slug, branch, now) : Promise.resolve<Section<BuildHealth>>({ state: 'off', reason: 'This repository has no commits yet, so there is no build to check.' }),
      readRecentRuns(github, slug, now),
      // Links use the name GitHub gives; the memory uses the name as typed, the one "Read again" forgets by.
      readDeployments(github, owner, name, read, slug, now, { store: memory, key: repo }),
    ]);
    const issues: GitHubIssue[] = repository.issues.nodes.filter((n) => n !== null).map((n) => ({
      number: n.number, title: n.title, url: n.url, updatedAt: n.updatedAt,
      labels: (n.labels?.nodes ?? []).flatMap((l) => (l ? [l.name] : [])),
    }));
    return {
      state: 'ready', fetchedAt: now, repo: slug, defaultBranch: branch, build, deployments,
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

const GitHubContentSchema = z.object({
  type: z.string().optional(),
  encoding: z.string().optional(),
  content: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
});

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Best-effort stack detection from a GitHub repository's root `package.json` when the project has no local folder.
 * Returns `{ stack }` for definitive results (including 404 or no recognized deps, so misses are cacheable) and
 * `null` on transient errors.
 */
export async function readGitHubStack(github: GitHub | null, repo: string, now = Date.now()): Promise<{ stack: StackScan | null } | null> {
  if (!github) return null;
  const parts = repo.split('/');
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (!owner || !name) return null;
  try {
    const raw = GitHubContentSchema.parse(
      await github.get<unknown>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/package.json`),
    );
    if (raw.type !== 'file' || raw.encoding !== 'base64' || !raw.content || (raw.size ?? 0) > 512_000 || raw.content.length > 700_000) {
      return { stack: null };
    }
    const parsed = JSON.parse(Buffer.from(raw.content, 'base64').toString('utf8')) as unknown;
    if (!isPlainObject(parsed)) return { stack: null };
    const deps: Record<string, unknown> = {
      ...(isPlainObject(parsed.dependencies) ? parsed.dependencies : {}),
      ...(isPlainObject(parsed.devDependencies) ? parsed.devDependencies : {}),
    };
    const services = detectStack([{ source: 'package.json (GitHub)', dependencies: deps }]);
    if (!services.length) return { stack: null };
    return { stack: { services, files: ['package.json (GitHub)'], scannedAt: now, truncated: false, unreadable: [] } };
  } catch (err) {
    if (err instanceof GitHubError && err.status === 404) return { stack: null };
    if (err instanceof SyntaxError) return { stack: null };
    return null;
  }
}
