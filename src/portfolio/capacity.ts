import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cpus, freemem, homedir, hostname, loadavg, networkInterfaces, totalmem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CapacitySnapshot, MachineCapacity } from '../portfolio-types.ts';

const execFileAsync = promisify(execFile);
const CACHE_MS = 15_000;
let cached: { snapshot: CapacitySnapshot; at: number } | null = null;

/** Parses macOS `memory_pressure -Q` output for used memory percentage (100 - free%). */
export function parseMacMemoryPressure(stdout: string): number | null {
  const m = /System-wide memory free percentage:\s*(\d+)%/i.exec(stdout);
  if (!m?.[1]) return null;
  const free = Math.max(0, Math.min(100, Number(m[1])));
  return 100 - free;
}

async function readLocalCapacity(): Promise<MachineCapacity> {
  const cores = Math.max(1, cpus().length);
  const load1 = Math.round((loadavg()[0] ?? 0) * 100) / 100;
  const cpuPct = Math.min(100, Math.round((load1 / cores) * 100));
  let memPct = Math.min(100, Math.round(((totalmem() - freemem()) / Math.max(1, totalmem())) * 100));

  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('memory_pressure', ['-Q'], { timeout: 2_500 });
      const parsed = parseMacMemoryPressure(stdout);
      if (parsed !== null) memPct = parsed;
    } catch { /* fall back to freemem */ }
  }

  return {
    id: 'local',
    name: `${hostname().replace(/\.local$/, '')} (local)`,
    online: true,
    cpuPct,
    memPct,
    load1,
    cores,
    atLimit: cpuPct >= 95 || memPct >= 95,
    activeJobs: null,
    note: null,
  };
}

const SSH_TARGET_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(?:@[a-zA-Z0-9][a-zA-Z0-9._:-]{0,253})?$/;

/** Validates an SSH target string so leading dashes or shell characters cannot inject SSH options. */
export function isValidSshTarget(host: string): boolean {
  return SSH_TARGET_RE.test(host) && !host.startsWith('-');
}

/** Extracts the configured remote SSH host from YARDMASTER_REMOTE_CI_HOST, DEV_CI_HOST, or ~/.local/bin/dev-ci. */
export function resolveRemoteCiHost(home: string): string | null {
  const pick = (candidate: string | undefined): string | null => {
    const clean = candidate?.trim() ?? '';
    return clean && isValidSshTarget(clean) ? clean : null;
  };
  const fromYm = pick(process.env.YARDMASTER_REMOTE_CI_HOST);
  if (fromYm) return fromYm;
  const fromEnv = pick(process.env.DEV_CI_HOST);
  if (fromEnv) return fromEnv;
  const devCi = join(home, '.local', 'bin', 'dev-ci');
  if (!existsSync(devCi)) return null;
  try {
    const content = readFileSync(devCi, 'utf8').slice(0, 4_096);
    const match = /DEV_CI_HOST['"]\s*,\s*['"]([^'"]+)['"]/.exec(content);
    return pick(match?.[1]);
  } catch {
    return null;
  }
}

/** What tells this computer apart from others, so tests can stand in for it. */
export interface ThisComputer {
  hostname: string;
  addresses: string[];
  /** The settings ssh would use for a host, as `ssh -G` prints them. */
  sshSettings: (host: string) => Promise<string>;
  resolve: (name: string) => Promise<string[]>;
}

const thisComputer = (): ThisComputer => ({
  hostname: hostname(),
  addresses: Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map((a) => a.address)),
  sshSettings: async (host) => (await execFileAsync('ssh', ['-G', '--', host], { timeout: 2_500 })).stdout,
  resolve: async (name) => (await lookup(name, { all: true })).map((a) => a.address),
});

const within = <T>(ms: number, work: Promise<T>, otherwise: T): Promise<T> =>
  Promise.race([work.catch(() => otherwise), new Promise<T>((done) => { setTimeout(() => done(otherwise), ms).unref(); })]);

/** Whether an SSH target leads back here. A computer often has no key for itself, so asking it over SSH would not tell. */
export async function isThisComputer(host: string, here = thisComputer()): Promise<boolean> {
  const settings = await here.sshSettings(host).catch(() => '');
  const setting = (name: string) => new RegExp(`^${name} (.+)$`, 'm').exec(settings)?.[1]?.trim();
  // Another port can be a virtual machine or a container here, and behind a jump host the name means something else.
  if ((setting('port') ?? '22') !== '22' || ['proxyjump', 'proxycommand'].some((name) => (setting(name) ?? 'none') !== 'none')) return false;
  const name = (setting('hostname') ?? host.replace(/^[^@]+@/, '')).toLowerCase();
  const own = here.hostname.toLowerCase();
  if (name === own || name === own.split('.')[0]) return true;
  const addresses = await within(2_500, here.resolve(name), []);
  return addresses.some((address) => address === '::1' || address.startsWith('127.') || here.addresses.includes(address));
}

const CI_JOBS = '/tmp/dev-ci-running';

function localCiJobs(): number {
  try { return readdirSync(CI_JOBS).length; } catch { return 0; }
}

/** Optional non-blocking probe of a remote Linux CI host over SSH. */
async function readRemoteCiCapacity(host: string): Promise<MachineCapacity> {
  const fallbackLabel = process.env.YARDMASTER_REMOTE_CI_NAME?.trim() || host.replace(/^[^@]+@/, '');
  try {
    const cmd = 'hostname -s 2>/dev/null || echo remote-ci; cat /proc/loadavg; nproc; free -m | awk \'/^Mem:/ {print $2, $7}\'; ls -1 ' + CI_JOBS + ' 2>/dev/null | wc -l || echo 0';
    const { stdout } = await execFileAsync(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-o', 'StrictHostKeyChecking=accept-new', '--', host, cmd],
      { timeout: 4_500 },
    );
    const lines = stdout.trim().split(/\r?\n/).map((l) => l.trim());
    const remoteLabel = process.env.YARDMASTER_REMOTE_CI_NAME?.trim() || lines[0] || fallbackLabel;
    const load1 = Math.round(Number(lines[1]?.split(/\s+/)[0] ?? 0) * 100) / 100;
    const cores = Math.max(1, Number(lines[2] ?? 1));
    const [totalMb, availMb] = (lines[3] ?? '0 0').split(/\s+/).map(Number);
    const cpuPct = Math.min(100, Math.round((load1 / cores) * 100));
    const memPct = totalMb && totalMb > 0 ? Math.min(100, Math.round(((totalMb - (availMb ?? 0)) / totalMb) * 100)) : 0;
    const activeJobs = Number(lines[4] ?? 0);
    return {
      id: 'remote-ci',
      name: `${remoteLabel} (remote CI)`,
      online: true,
      cpuPct,
      memPct,
      load1,
      cores,
      atLimit: cpuPct >= 95 || memPct >= 95,
      activeJobs: Number.isFinite(activeJobs) ? activeJobs : null,
      note: totalMb ? `${Math.round((availMb ?? 0) / 102.4) / 10} GB available of ${Math.round(totalMb / 102.4) / 10} GB` : null,
    };
  } catch {
    return {
      id: 'remote-ci',
      name: `${fallbackLabel} (remote CI)`,
      online: false,
      cpuPct: null,
      memPct: null,
      load1: null,
      cores: null,
      atLimit: false,
      activeJobs: null,
      note: 'SSH probe timed out or unavailable',
    };
  }
}

export async function readCapacitySnapshot(opts: { home?: string; refresh?: boolean; now?: number } = {}): Promise<CapacitySnapshot> {
  const now = opts.now ?? Date.now();
  if (!opts.refresh && cached && now - cached.at < CACHE_MS) return cached.snapshot;
  const home = opts.home ?? homedir();
  const host = resolveRemoteCiHost(home);
  // The CI host can be the hub's own computer, which is in the list already.
  const ciHere = host !== null && await isThisComputer(host);
  const [local, remote] = await Promise.all([readLocalCapacity(), host && !ciHere ? readRemoteCiCapacity(host) : null]);
  const machines = remote ? [local, remote] : [ciHere ? { ...local, activeJobs: localCiJobs() } : local];
  const snapshot: CapacitySnapshot = { machines, checkedAt: now };
  cached = { snapshot, at: now };
  return snapshot;
}
