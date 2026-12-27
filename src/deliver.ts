import type { Coordinator } from './coordinator.ts';
import { githubClient } from './ci/token.ts';
import { repoSlugFromUrl, type GitHub } from './ci/github.ts';
import { ship } from './ci/ship.ts';
import { recordLanded } from './features.ts';
import { git, revParse } from './git.ts';
import { land } from './land.ts';
import { clip, taskTitle } from './text.ts';
import type { Project } from './types.ts';
import type { DeliverResult, FinishedWork } from './deliver-types.ts';

/** How long a call waits before it says that sending goes on. A phone's request through the relay ends after that. */
const ANSWER_WITHIN_MS = 15_000;
const LISTED = 20;

interface Sending { startedAt: number; done: Promise<DeliverResult>; problem: string | null }

/**
 * Takes finished work out of the branch where it collects and into the owner's project, without a terminal: one pull
 * request when the project is on GitHub, else the project's own branch moves forward. Nothing is ever forced, and the
 * owner's uncommitted files are never touched.
 */
export class Deliveries {
  private readonly coord: Coordinator;
  private readonly github: () => Promise<GitHub>;
  private readonly answerWithin: number;
  private readonly prove: ((projectId: string) => Promise<void>) | undefined;
  private readonly locked: <T>(projectId: string, fn: () => Promise<T>) => Promise<T>;
  private readonly sending = new Map<string, Sending>();

  constructor(coord: Coordinator, opts: {
    github?: () => Promise<GitHub>; answerWithinMs?: number;
    /** Runs the checks on the branch when it holds commits that no check has seen. Throws when they fail. */
    prove?: (projectId: string) => Promise<void>;
    /** Holds the merge queue still while the checked commit is read. Never held while it is sent, which can last. */
    locked?: <T>(projectId: string, fn: () => Promise<T>) => Promise<T>;
  } = {}) {
    this.coord = coord;
    this.github = opts.github ?? (() => githubClient());
    this.answerWithin = opts.answerWithinMs ?? ANSWER_WITHIN_MS;
    this.prove = opts.prove;
    this.locked = opts.locked ?? ((_, fn) => fn());
  }

  /** Projects with finished work that is not in them yet, the one that waited longest first. */
  async list(): Promise<FinishedWork[]> {
    const rows = this.coord.db.prepare(`SELECT id, title, project_id, finished_at FROM tasks
      WHERE status = 'done' AND landed_at IS NULL ORDER BY finished_at`).all() as unknown as { id: string; title: string; project_id: string; finished_at: number | null }[];
    const byProject = new Map<string, typeof rows>();
    for (const row of rows) byProject.set(row.project_id, [...(byProject.get(row.project_id) ?? []), row]);
    const found = await Promise.all([...byProject].map(async ([id, tasks]): Promise<FinishedWork | null> => {
      const project = this.coord.getProject(id);
      if (!project) return null;
      const job = this.sending.get(id);
      const one: FinishedWork = {
        projectId: id, name: project.name, way: 'branch', branch: project.base_branch, count: tasks.length,
        tasks: tasks.slice(-LISTED).reverse().map((t) => ({ id: t.id, title: taskTitle(t.title) })),
        sending: !!job && !job.problem, problem: job?.problem ?? null,
      };
      try {
        const branch = this.target(project);
        return await this.ahead(project, this.coord.configFor(id).integration.branch) ? { ...one, way: await this.way(project), branch } : null;
      } catch (err) {
        // One project whose folder is gone must not hide the others.
        return { ...one, problem: `Could not open ${project.name} on your main computer. ${clip((err as Error).message, 200)}` };
      }
    }));
    return found.filter((one) => one !== null);
  }

  /** Starts sending, or joins what is already being sent. Work that finishes meanwhile stays for the next time. */
  async deliver(projectId: string): Promise<DeliverResult> {
    const project = this.coord.getProject(projectId);
    if (!project) throw new Error(`Unknown project ${projectId}`);
    const running = this.sending.get(projectId);
    const job = running && !running.problem ? running : this.start(project);
    let timer: NodeJS.Timeout | undefined;
    const later = new Promise<DeliverResult>((resolve) => {
      timer = setTimeout(() => resolve({ state: 'sending', way: null, count: 0, url: null }), this.answerWithin);
    });
    try { return await Promise.race([job.done, later]); } finally { clearTimeout(timer); }
  }

  /** Waits for everything still being sent, or for so long. */
  async settled(atMost?: number): Promise<void> {
    const all = Promise.allSettled([...this.sending.values()].map((job) => job.done));
    if (atMost === undefined) { await all; return; }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, atMost); })]);
    clearTimeout(timer);
  }

  private start(project: Project): Sending {
    const job: Sending = { startedAt: Date.now(), problem: null, done: this.send(project) };
    this.sending.set(project.id, job);
    job.done.then(() => this.sending.delete(project.id), (err: Error) => {
      job.problem = clip(err.message, 400);
      this.coord.event(project.id, null, 'warn', 'work.not_sent', `Finished work could not be added to ${project.name}. ${job.problem}`);
    });
    return job;
  }

  /**
   * The last commit whose checks passed, and which tasks it holds. An interrupted or held merge leaves an unchecked one on
   * the branch, so nothing goes out until that is settled.
   */
  private async checked(project: Project): Promise<{ commit: string | null; finishedBefore: number }> {
    await this.prove?.(project.id);
    return this.locked(project.id, async () => {
      const commit = await revParse(project.root, this.coord.configFor(project.id).integration.branch);
      const known = !this.prove || commit === this.coord.getMeta(`integration_checked:${project.id}`) || commit === await revParse(project.root, project.base_branch);
      if (!known || this.coord.getMeta(`integrating:${project.id}`) || this.coord.getMeta(`integration_process:${project.id}`)) {
        throw new Error(`Yardmaster is still checking another change in ${project.name}. Nothing was sent. Try again in a few minutes.`);
      }
      return { commit, finishedBefore: Date.now() };
    });
  }

  private async send(project: Project): Promise<DeliverResult> {
    const nothing: DeliverResult = { state: 'nothing', way: null, count: 0, url: null };
    const { commit, finishedBefore } = await this.checked(project);
    if (!commit || !(await this.ahead(project, commit))) return nothing;
    if (await this.way(project) === 'pull_request') {
      const sent = await ship({ root: project.root, config: this.coord.configFor(project.id), gh: await this.github(), remote: 'origin', base: this.base(project), commit });
      const { landed } = recordLanded(this.coord, { projectId: project.id, finishedBefore }, 'sent to GitHub in one pull request', sent.url);
      return { state: 'delivered', way: 'pull_request', count: landed, url: sent.url };
    }
    const moved = await land(project.root, this.target(project), commit);
    if (moved.state === 'diverged') throw new Error(`${this.target(project)} has newer changes of its own. Ask a coding agent to combine them with the finished work.`);
    if (moved.state !== 'landed') return nothing;
    const { landed } = recordLanded(this.coord, { projectId: project.id, finishedBefore });
    return { state: 'delivered', way: 'branch', count: landed, url: null };
  }

  private base(project: Project): string {
    return this.coord.configFor(project.id).baseBranch ?? project.base_branch;
  }

  /** The branch's own name. A project can start its work from GitHub's copy, which git calls origin/main. */
  private target(project: Project): string {
    return this.base(project).replace(/^origin\//, '');
  }

  private async way(project: Project): Promise<FinishedWork['way']> {
    const url = await git(project.root, ['remote', 'get-url', 'origin'], { allowFail: true });
    if (url.code !== 0 || !repoSlugFromUrl(url.stdout.trim())) return 'branch';
    return (await this.github()).authenticated ? 'pull_request' : 'branch';
  }

  private async ahead(project: Project, from: string): Promise<number> {
    const base = this.base(project);
    if (this.coord.configFor(project.id).integration.mode === 'none') return 0;
    if (!(await revParse(project.root, from)) || !(await revParse(project.root, base))) return 0;
    return Number((await git(project.root, ['rev-list', '--count', `${base}..${from}`])).stdout.trim());
  }
}
