import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { basename, join } from 'node:path';
import * as z from 'zod/v4';
import type { Db } from '../db.ts';
import { repoSlugFromUrl } from '../ci/github.ts';
import { git } from '../git.ts';
import type { DiscoveredFolder, PortfolioProject, StackScan, VercelLink } from '../portfolio-types.ts';
import type { Project } from '../types.ts';
import { repoName } from './github.ts';
import { folderLabel, folderProblem, gone, isSystemError, notAllowed, safeProjectPath } from './roots.ts';
import { scanStack, vercelLinkIn } from './stack.ts';

interface Row {
  id: string; name: string; path: string | null; repo: string | null; vercel: string | null; yard_project_id: string | null;
  hidden: number; stack: string | null; added_at: number; updated_at: number;
}

export const VercelLinkSchema = z.strictObject({
  projectId: z.string().regex(/^prj_[A-Za-z0-9]{1,64}$/, 'Choose a Vercel project from the list.'),
  teamId: z.string().regex(/^team_[A-Za-z0-9]{1,64}$/).nullable(),
  name: z.string().trim().min(1).max(100),
});

export const ProjectNameSchema = z.string().trim().min(1, 'Enter a project name.').max(100, 'Keep the name under 100 characters.');

/** Readable name from a folder: "paper-lantern" becomes "Paper Lantern". */
export function folderTitle(path: string): string {
  return basename(path).replace(/[-_]+/g, ' ').replace(/\b\w/g, (s) => s.toUpperCase()).trim() || 'Project';
}

/** GitHub "owner/name" from a folder's origin remote, or null when it has none on github.com. Runs git directly. */
export async function repoOfFolder(path: string): Promise<string | null> {
  const remote = await git(path, ['remote', 'get-url', 'origin'], { allowFail: true, timeoutMs: 5000 });
  if (remote.code !== 0) return null;
  const slug = repoSlugFromUrl(remote.stdout);
  return slug && repoName(slug) ? slug : null;
}

function parseJson<T>(text: string | null, schema: z.ZodType<T>): T | null {
  return text === null ? null : schema.parse(JSON.parse(text));
}

const StoredStack = z.object({
  services: z.array(z.object({ name: z.string(), role: z.string(), kind: z.enum(['app', 'api', 'data', 'service', 'deploy', 'source']), evidence: z.array(z.string()) })),
  files: z.array(z.string()), unreadable: z.array(z.string()), truncated: z.boolean(), scannedAt: z.number(),
});

function toProject(row: Row, home: string | undefined, stackProblem?: string): PortfolioProject {
  return {
    id: row.id, name: row.name, path: row.path, pathLabel: row.path === null ? null : folderLabel(row.path, home), repo: row.repo,
    vercel: parseJson<VercelLink>(row.vercel, VercelLinkSchema),
    yardProjectId: row.yard_project_id, addedAt: row.added_at, stack: parseJson<StackScan>(row.stack, StoredStack),
    ...(stackProblem && row.stack === null ? { stackProblem } : {}),
  };
}

const FOLDER_GONE = 'This project\'s folder is no longer there.';
const newId = () => `pp-${randomBytes(6).toString('hex')}`;

/** A folder that went away or cannot be looked at since it was listed is simply not suggested. */
function modifiedAtOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch (err) {
    if (gone(err) || notAllowed(err)) return null;
    throw folderProblem(err);
  }
}
const FOLDER_SIGNS = ['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'];

export interface ProjectPatch {
  name?: string;
  repo?: string | null;
  vercel?: VercelLink | null;
}

export interface RegistryOptions {
  /** The home folder that folder labels are relative to. */
  home?: string;
  /** Called once the background scans waiting have all run and at least one stored a stack, so open pages read again. */
  onScanned?: () => void;
}

export class ProjectRegistry {
  private readonly db: Db;
  private readonly yardProjects: () => Project[];
  private readonly opts: RegistryOptions;
  private syncing: Promise<void> | null = null;
  /** Managed projects waiting for their first scan, and those already tried while this hub runs. */
  private readonly toScan: string[] = [];
  private readonly tried = new Set<string>();
  private readonly scanProblems = new Map<string, string>();
  private scanTimer: NodeJS.Immediate | null = null;
  /** A stack or a new reason was stored since the queue last drained. */
  private scannedAny = false;
  private stopped = false;

  constructor(db: Db, yardProjects: () => Project[], opts: RegistryOptions = {}) {
    this.db = db;
    this.yardProjects = yardProjects;
    this.opts = opts;
  }

  /** Pending first scans are dropped; the next hub lists their projects again and scans them then. */
  stop(): void {
    this.stopped = true;
    if (this.scanTimer) clearImmediate(this.scanTimer);
    this.scanTimer = null;
    this.toScan.length = 0;
  }

  /** Every project Yardmaster manages is listed; the first sight reads its GitHub remote once. */
  sync(): Promise<void> {
    const running = this.syncing ?? this.syncNow().finally(() => {
      this.syncing = null;
    });
    this.syncing = running;
    return running;
  }

  private async syncNow(): Promise<void> {
    this.deduplicate();
    for (const p of this.yardProjects()) {
      const row = this.db.prepare('SELECT id, path, repo FROM portfolio_projects WHERE yard_project_id = ?').get(p.id) as { id: string; path: string | null; repo: string | null } | undefined;
      if (row) {
        if (row.path !== p.root) this.db.prepare('UPDATE portfolio_projects SET path = ?, updated_at = ? WHERE id = ?').run(p.root, Date.now(), row.id);
        continue;
      }
      const repo = existsSync(p.root) ? await repoOfFolder(p.root) : null;
      const now = Date.now();
      // Link an existing portfolio row for the same folder or GitHub repo instead of creating a duplicate entry.
      const match = (this.db.prepare(`SELECT id, path, repo FROM portfolio_projects
        WHERE yard_project_id IS NULL AND (path = ? OR (? IS NOT NULL AND lower(repo) = lower(?)))
        ORDER BY hidden ASC, added_at ASC LIMIT 1`).get(p.root, repo, repo) as { id: string; path: string | null; repo: string | null } | undefined);
      if (match) {
        this.db.prepare('UPDATE portfolio_projects SET yard_project_id = ?, path = COALESCE(path, ?), repo = COALESCE(repo, ?), updated_at = ? WHERE id = ?')
          .run(p.id, p.root, repo, now, match.id);
        continue;
      }
      this.db.prepare(`INSERT INTO portfolio_projects (id, name, path, repo, vercel, yard_project_id, hidden, stack, added_at, updated_at)
        VALUES (?, ?, ?, ?, NULL, ?, 0, NULL, ?, ?) ON CONFLICT(yard_project_id) DO NOTHING`).run(newId(), p.name, p.root, repo, p.id, now, now);
    }
    this.queueFirstScans();
  }

  /** Merges duplicate visible rows that point at the same folder or GitHub repo (for example a friendly entry and a later auto-synced repo). */
  private deduplicate(): void {
    const rows = this.db.prepare('SELECT * FROM portfolio_projects WHERE hidden = 0 ORDER BY added_at ASC').all() as unknown as Row[];
    const seenPath = new Map<string, Row>();
    const seenRepo = new Map<string, Row>();
    for (const row of rows) {
      const existing = (row.path && seenPath.get(row.path)) || (row.repo && seenRepo.get(row.repo.toLowerCase())) || null;
      if (!existing) {
        if (row.path) seenPath.set(row.path, row);
        if (row.repo) seenRepo.set(row.repo.toLowerCase(), row);
        continue;
      }
      // Keep the earlier (typically user-named) row unless it lacks metadata the newer row has; never discard a yard_project_id or renewal.
      const keep = existing;
      const drop = row;
      if (keep.yard_project_id && drop.yard_project_id) continue;
      const now = Date.now();
      this.db.exec('BEGIN');
      try {
        if (drop.yard_project_id && !keep.yard_project_id) {
          this.db.prepare('UPDATE portfolio_projects SET yard_project_id = NULL WHERE id = ?').run(drop.id);
          this.db.prepare('UPDATE portfolio_projects SET yard_project_id = ?, path = COALESCE(path, ?), repo = COALESCE(repo, ?), vercel = COALESCE(vercel, ?), stack = COALESCE(stack, ?), updated_at = ? WHERE id = ?')
            .run(drop.yard_project_id, drop.path, drop.repo, drop.vercel, drop.stack, now, keep.id);
          keep.yard_project_id = drop.yard_project_id;
        } else {
          this.db.prepare('UPDATE portfolio_projects SET path = COALESCE(path, ?), repo = COALESCE(repo, ?), vercel = COALESCE(vercel, ?), stack = COALESCE(stack, ?), updated_at = ? WHERE id = ?')
            .run(drop.path, drop.repo, drop.vercel, drop.stack, now, keep.id);
        }
        this.db.prepare('UPDATE portfolio_renewals SET project_id = ? WHERE project_id = ?').run(keep.id, drop.id);
        this.db.prepare('DELETE FROM portfolio_projects WHERE id = ?').run(drop.id);
        this.db.exec('COMMIT');
      } catch {
        this.db.exec('ROLLBACK');
      }
    }
  }

  /**
   * A managed project's folder is scanned once it is listed, like a folder the owner adds, so its stack shows without a
   * manual scan. Scans run off the request path, one project per turn of the event loop, so a first overview with many
   * projects answers at once and the hub stays responsive. Until then the page says the folder is not scanned yet.
   */
  private queueFirstScans(): void {
    if (this.stopped) return;
    const rows = this.db.prepare(`SELECT id FROM portfolio_projects
      WHERE yard_project_id IS NOT NULL AND hidden = 0 AND stack IS NULL AND path IS NOT NULL ORDER BY added_at`).all() as { id: string }[];
    for (const { id } of rows) {
      if (this.tried.has(id)) continue;
      this.tried.add(id);
      this.toScan.push(id);
    }
    this.nextScan();
  }

  private nextScan(): void {
    if (this.stopped || this.scanTimer) return;
    if (!this.toScan.length) {
      // One "Projects changed." for the whole queue, not one per project, so a first start does not fill Activity.
      if (this.scannedAny && this.db.isOpen) { this.scannedAny = false; this.opts.onScanned?.(); }
      return;
    }
    this.scanTimer = setImmediate(() => {
      this.scanTimer = null;
      const id = this.toScan.shift();
      if (id !== undefined && !this.stopped && this.db.isOpen && this.firstScan(id)) this.scannedAny = true;
      this.nextScan();
    });
  }

  /**
   * Best effort: a folder that is gone, that the hub may not read, or that fails in any other way leaves the project
   * listed with no stack, and "Scan again" says why. A scan that failed with the folder still there is tried again at
   * the next sync (once per sync, so never in a loop); a folder that is gone is not. A project hidden while it waited
   * is skipped. Returns whether the page has something new to show: a stack, or a reason it does not have yet.
   */
  private firstScan(id: string): boolean {
    const row = this.db.prepare('SELECT path, repo FROM portfolio_projects WHERE id = ? AND hidden = 0 AND stack IS NULL').get(id) as { path: string | null; repo: string | null } | undefined;
    if (!row?.path) return false;
    if (!existsSync(row.path)) return this.setScanProblem(id, FOLDER_GONE);
    let stack: StackScan;
    try {
      stack = scanStack(row.path, row.repo);
    } catch (err) {
      this.tried.delete(id);
      // The scan's own errors are already sentences for the page; a system error's text would name the absolute path.
      return this.setScanProblem(id, (isSystemError(err) || !(err instanceof Error) ? folderProblem(err) : err).message);
    }
    this.scanProblems.delete(id);
    return Number(this.db.prepare('UPDATE portfolio_projects SET stack = ?, updated_at = ? WHERE id = ? AND stack IS NULL')
      .run(JSON.stringify(stack), Date.now(), id).changes) > 0;
  }

  /** Whether the reason is new. The same failure at every read must stay quiet, or telling the page would make it read again. */
  private setScanProblem(id: string, problem: string): boolean {
    if (this.scanProblems.get(id) === problem) return false;
    this.scanProblems.set(id, problem);
    return true;
  }

  /** A folder that has come back (an unplugged drive, say) is not scanned again by itself, but it is not gone either. */
  private scanProblem(row: Row): string | undefined {
    const problem = this.scanProblems.get(row.id);
    return problem === FOLDER_GONE && row.path && existsSync(row.path) ? undefined : problem;
  }

  list(): PortfolioProject[] {
    return (this.db.prepare('SELECT * FROM portfolio_projects WHERE hidden = 0 ORDER BY name COLLATE NOCASE, added_at').all() as unknown as Row[])
      .map((row) => toProject(row, this.opts.home, this.scanProblem(row)));
  }

  get(id: string): PortfolioProject | null {
    const row = this.db.prepare('SELECT * FROM portfolio_projects WHERE id = ? AND hidden = 0').get(id) as Row | undefined;
    return row ? toProject(row, this.opts.home, this.scanProblem(row)) : null;
  }

  require(id: string): PortfolioProject {
    const project = this.get(id);
    if (!project) throw new Error('That project is no longer in your list. Reload the page.');
    return project;
  }

  /** Add by local folder (checked against the allowed folders) or by GitHub repository. */
  async addFolder(input: string, roots: readonly string[], name?: string): Promise<PortfolioProject> {
    const path = safeProjectPath(input, roots);
    const existing = this.db.prepare('SELECT * FROM portfolio_projects WHERE path = ?').get(path) as Row | undefined;
    if (existing && !existing.hidden) throw new Error(`That folder is already listed as "${existing.name}".`);
    const repo = await repoOfFolder(path);
    const linked = vercelLinkIn(path);
    const vercel = linked ? { projectId: linked.projectId, teamId: linked.teamId, name: linked.name ?? basename(path) } : null;
    const stack = scanStack(path, repo);
    const now = Date.now();
    if (existing) {
      // A managed project the owner removed earlier comes back with its identity, renewals and links intact.
      this.db.prepare('UPDATE portfolio_projects SET hidden = 0, stack = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(stack), now, existing.id);
      return this.require(existing.id);
    }
    const id = newId();
    this.db.prepare(`INSERT INTO portfolio_projects (id, name, path, repo, vercel, yard_project_id, hidden, stack, added_at, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`).run(id, name?.trim() || folderTitle(path), path, repo,
      vercel ? JSON.stringify(VercelLinkSchema.parse(vercel)) : null, JSON.stringify(stack), now, now);
    return this.require(id);
  }

  addRepo(input: string, name?: string): PortfolioProject {
    const repo = repoName(input);
    if (!repo) throw new Error('Enter a GitHub repository as owner/name, or paste its github.com address.');
    const dup = this.db.prepare('SELECT name FROM portfolio_projects WHERE lower(repo) = lower(?) AND hidden = 0').get(repo) as { name: string } | undefined;
    if (dup) throw new Error(`That repository is already listed as "${dup.name}".`);
    const id = newId();
    const now = Date.now();
    this.db.prepare(`INSERT INTO portfolio_projects (id, name, path, repo, vercel, yard_project_id, hidden, stack, added_at, updated_at)
      VALUES (?, ?, NULL, ?, NULL, NULL, 0, NULL, ?, ?)`).run(id, name?.trim() || repo.split('/')[1]!, repo, now, now);
    return this.require(id);
  }

  update(id: string, patch: ProjectPatch): PortfolioProject {
    const project = this.require(id);
    let repo = project.repo;
    if (patch.repo !== undefined) {
      repo = patch.repo === null ? null : repoName(patch.repo);
      if (patch.repo !== null && !repo) throw new Error('Enter a GitHub repository as owner/name, or paste its github.com address.');
      const dup = repo && this.db.prepare('SELECT name FROM portfolio_projects WHERE lower(repo) = lower(?) AND id <> ? AND hidden = 0').get(repo, id) as { name: string } | undefined;
      if (dup) throw new Error(`That repository is already linked to "${dup.name}".`);
    }
    const name = patch.name === undefined ? project.name : ProjectNameSchema.parse(patch.name);
    const vercel = patch.vercel === undefined ? project.vercel : patch.vercel === null ? null : VercelLinkSchema.parse(patch.vercel);
    this.db.prepare('UPDATE portfolio_projects SET name = ?, repo = ?, vercel = ?, updated_at = ? WHERE id = ?')
      .run(name, repo, vercel ? JSON.stringify(vercel) : null, Date.now(), id);
    return this.require(id);
  }

  /** A managed project is hidden rather than deleted, because the next sync would list it again. */
  remove(id: string): { removed: true; hidden: boolean } {
    const project = this.require(id);
    if (project.yardProjectId) {
      this.db.prepare('UPDATE portfolio_projects SET hidden = 1, updated_at = ? WHERE id = ?').run(Date.now(), id);
      return { removed: true, hidden: true };
    }
    this.db.prepare('DELETE FROM portfolio_projects WHERE id = ?').run(id);
    return { removed: true, hidden: false };
  }

  async rescan(id: string): Promise<PortfolioProject> {
    const project = this.require(id);
    if (!project.path) throw new Error('This project has no local folder to scan. Add it by folder to see its stack.');
    if (!existsSync(project.path)) throw new Error('This project\'s folder is no longer there.');
    const repo = project.repo ?? (await repoOfFolder(project.path));
    this.db.prepare('UPDATE portfolio_projects SET repo = ?, stack = ?, updated_at = ? WHERE id = ?')
      .run(repo, JSON.stringify(scanStack(project.path, repo)), Date.now(), id);
    return this.require(id);
  }

  /**
   * Child folders of the allowed folders that look like projects and are not listed yet, newest first. An allowed folder
   * Yardmaster may not read (macOS asks before an app reads Desktop or Documents) is skipped and returned in `unreadable`,
   * so one such folder never hides the others.
   */
  discoverFolders(roots: readonly string[], limit = 100): { folders: DiscoveredFolder[]; unreadable: string[] } {
    const listed = new Set((this.db.prepare('SELECT path FROM portfolio_projects WHERE path IS NOT NULL AND hidden = 0').all() as { path: string }[]).map((r) => r.path));
    const found = new Map<string, DiscoveredFolder>();
    const unreadable: string[] = [];
    for (const configured of roots) {
      let root: string;
      let entries: Dirent[];
      try {
        root = realpathSync(configured);
        entries = readdirSync(root, { withFileTypes: true });
      } catch (err) {
        // A default folder such as ~/Developer often does not exist.
        if (gone(err)) continue;
        if (notAllowed(err)) {
          unreadable.push(configured);
          continue;
        }
        throw folderProblem(err);
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const path = join(root, e.name);
        if (listed.has(path) || found.has(path) || !FOLDER_SIGNS.some((n) => existsSync(join(path, n)))) continue;
        const modifiedAt = modifiedAtOf(path);
        if (modifiedAt !== null) found.set(path, { path, label: folderLabel(path, this.opts.home), name: e.name, modifiedAt });
      }
    }
    return { folders: [...found.values()].sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, limit), unreadable };
  }

  /** Projects for chat matching: listed ones with a folder or repository. */
  matchTargets(): { id: string; repo: string | null; path: string | null }[] {
    return this.list().map((p) => ({ id: p.id, repo: p.repo, path: p.path }));
  }
}
