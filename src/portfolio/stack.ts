import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { join, relative } from 'node:path';
import type { StackKind, StackScan, StackService } from '../portfolio-types.ts';

/** Folders that never describe the project itself (dependencies, build output, samples). */
const IGNORED = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'vendor', 'Pods', 'coverage', '.cache', '.venv',
  'venv', 'DerivedData', 'outputs', 'output', 'work', 'scratchpad', '.turbo', 'examples', 'fixtures', '__fixtures__']);
const MANIFESTS = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'docker-compose.yml',
  'compose.yaml', 'schema.prisma', 'wrangler.toml', 'vercel.json', 'app.json']);
export const MAX_DEPTH = 3;
export const MAX_FOLDERS = 600;
const MAX_MANIFEST_BYTES = 2_000_000;

/** Name, role, kind, and the package names that prove it. */
const DEFINITIONS: readonly [string, string, StackKind, readonly string[]][] = [
  ['Next.js', 'Web + API', 'app', ['next']],
  ['React', 'Web app', 'app', ['react']],
  ['Expo', 'Mobile app', 'app', ['expo']],
  ['React Native', 'Mobile app', 'app', ['react-native']],
  ['Express', 'API', 'api', ['express']],
  ['Fastify', 'API', 'api', ['fastify']],
  ['Hono', 'API', 'api', ['hono']],
  ['NestJS', 'API', 'api', ['@nestjs/core']],
  ['PostgreSQL', 'Database', 'data', ['pg', 'postgres', '@neondatabase/serverless']],
  ['Prisma', 'Data access', 'data', ['@prisma/client', 'prisma']],
  ['Drizzle', 'Data access', 'data', ['drizzle-orm']],
  ['Redis', 'Cache', 'data', ['redis', 'ioredis', '@upstash/redis']],
  ['Sentry', 'Error tracking', 'service', ['@sentry/nextjs', '@sentry/react', '@sentry/node', '@sentry/react-native']],
  ['Resend', 'Email', 'service', ['resend']],
  ['Stripe', 'Payments', 'service', ['stripe', '@stripe/stripe-js']],
  ['Clerk', 'Authentication', 'service', ['@clerk/nextjs', '@clerk/clerk-react']],
  ['Supabase', 'Backend services', 'service', ['@supabase/supabase-js']],
  ['Firebase', 'Backend services', 'service', ['firebase', 'firebase-admin']],
  ['OpenAI', 'AI', 'service', ['openai']],
  ['Browserbase', 'Browser automation', 'service', ['@browserbasehq/sdk', '@browserbasehq/stagehand']],
];

export interface PackageManifest {
  source: string;
  dependencies: Record<string, unknown>;
}

/** Services proven by package dependencies, plus extras found another way. A framework hides the one it is built on. */
export function detectStack(packages: readonly PackageManifest[], extras: readonly StackService[] = []): StackService[] {
  const services: StackService[] = [];
  for (const [name, role, kind, deps] of DEFINITIONS) {
    const evidence = packages.filter((p) => deps.some((d) => Object.hasOwn(p.dependencies, d))).map((p) => p.source);
    if (evidence.length) services.push({ name, role, kind, evidence: [...new Set(evidence)] });
  }
  const drop = (name: string) => {
    const i = services.findIndex((s) => s.name === name);
    if (i >= 0) services.splice(i, 1);
  };
  if (services.some((s) => s.name === 'Next.js')) drop('React');
  if (services.some((s) => s.name === 'Expo')) drop('React Native');
  for (const extra of extras) {
    const same = services.find((s) => s.name === extra.name);
    if (same) same.evidence = [...new Set([...same.evidence, ...extra.evidence])];
    else services.push({ ...extra, evidence: [...extra.evidence] });
  }
  return services;
}

interface Walk {
  files: string[];
  unreadable: string[];
  truncated: boolean;
}

/** Manifest files up to MAX_DEPTH folders deep, never following a symlink and never entering ignored folders. */
export function findManifests(root: string): Walk {
  const walk: Walk = { files: [], unreadable: [], truncated: false };
  let folders = 0;
  const visit = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    if (++folders > MAX_FOLDERS) {
      walk.truncated = true;
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (dir === root) throw err;
      walk.unreadable.push(relative(root, dir));
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isFile() && MANIFESTS.has(entry.name)) walk.files.push(full);
      else if (entry.isDirectory() && !IGNORED.has(entry.name) && !entry.name.startsWith('.')) visit(full, depth + 1);
    }
  };
  visit(root, 0);
  return walk;
}

function readJson(file: string): unknown {
  if (statSync(file).size > MAX_MANIFEST_BYTES) throw new Error('too large');
  return JSON.parse(readFileSync(file, 'utf8'));
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const EXTRA_BY_FILE: readonly [RegExp, Omit<StackService, 'evidence'>][] = [
  [/(^|\/)(requirements\.txt|pyproject\.toml)$/, { name: 'Python', role: 'Backend', kind: 'api' }],
  [/(^|\/)Cargo\.toml$/, { name: 'Rust', role: 'Application', kind: 'app' }],
  [/(^|\/)go\.mod$/, { name: 'Go', role: 'Backend', kind: 'api' }],
  [/(^|\/)(docker-compose\.yml|compose\.yaml)$/, { name: 'Docker', role: 'Local services', kind: 'deploy' }],
  [/(^|\/)wrangler\.toml$/, { name: 'Cloudflare', role: 'Hosting', kind: 'deploy' }],
  [/(^|\/)vercel\.json$/, { name: 'Vercel', role: 'Hosting', kind: 'deploy' }],
];

/** The Vercel project this folder is linked to by the Vercel CLI, when `.vercel/project.json` says so. */
export function vercelLinkIn(root: string): { projectId: string; teamId: string | null; name: string | null } | null {
  const file = join(root, '.vercel', 'project.json');
  if (!existsSync(file)) return null;
  const data = record(readJson(file));
  if (typeof data.projectId !== 'string' || !/^prj_[A-Za-z0-9]{1,64}$/.test(data.projectId)) return null;
  return {
    projectId: data.projectId,
    teamId: typeof data.orgId === 'string' && /^team_[A-Za-z0-9]{1,64}$/.test(data.orgId) ? data.orgId : null,
    name: typeof data.projectName === 'string' ? data.projectName.slice(0, 100) : null,
  };
}

/** Reads files only; never runs anything from the project. */
export function scanStack(root: string, repo: string | null, now = Date.now()): StackScan {
  const walk = findManifests(root);
  const packages: PackageManifest[] = [];
  const extras: StackService[] = [];
  const unreadable = [...walk.unreadable];
  for (const file of walk.files) {
    const source = relative(root, file);
    if (source === 'package.json' || source.endsWith('/package.json')) {
      try {
        const data = record(readJson(file));
        packages.push({ source, dependencies: { ...record(data.dependencies), ...record(data.devDependencies) } });
      } catch {
        unreadable.push(source);
      }
    }
    for (const [pattern, service] of EXTRA_BY_FILE) if (pattern.test(source)) extras.push({ ...service, evidence: [source] });
  }
  if (repo) extras.push({ name: 'GitHub', role: 'Source + issues', kind: 'source', evidence: [`Git remote: ${repo}`] });
  try {
    if (vercelLinkIn(root)) extras.push({ name: 'Vercel', role: 'Hosting', kind: 'deploy', evidence: ['.vercel/project.json'] });
  } catch {
    unreadable.push('.vercel/project.json');
  }
  if (existsSync(join(root, '.circleci', 'config.yml'))) extras.push({ name: 'CircleCI', role: 'CI pipeline', kind: 'deploy', evidence: ['.circleci/config.yml'] });
  if (existsSync(join(root, '.github', 'workflows'))) extras.push({ name: 'GitHub Actions', role: 'CI pipeline', kind: 'deploy', evidence: ['.github/workflows'] });
  return {
    services: detectStack(packages, extras),
    files: walk.files.map((f) => relative(root, f)),
    unreadable,
    truncated: walk.truncated,
    scannedAt: now,
  };
}
