import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cpus, freemem, homedir, hostname, loadavg, totalmem } from 'node:os';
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

/** Extracts the configured remote host from DEV_CI_HOST or ~/.local/bin/dev-ci without hardcoding private hosts. */
export function resolveRemoteCiHost(home: string): string | null {
  const fromEnv = process.env.DEV_CI_HOST?.trim();
  if (fromEnv) return fromEnv;
  const devCi = join(home, '.local', 'bin', 'dev-ci');
  if (!existsSync(devCi)) return null;
  try {
    const content = readFileSync(devCi, 'utf8').slice(0, 4_096);
    const match = /DEV_CI_HOST['"]\s*,\s*['"]([^'"]+)['"]/.exec(content);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

/** Optional non-blocking probe of remote CI host when DEV_CI_HOST or ~/.local/bin/dev-ci is configured. */
async function readRemoteCiCapacity(home: string): Promise<MachineCapacity | null> {
  const host = resolveRemoteCiHost(home);
  if (!host) return null;
  try {
    const cmd = 'cat /proc/loadavg; nproc; free -m | awk \'/^Mem:/ {print $2, $7}\'; ls -1 /tmp/dev-ci-running 2>/dev/null | wc -l || echo 0';
    const { stdout } = await execFileAsync(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-o', 'StrictHostKeyChecking=accept-new', host, cmd],
      { timeout: 4_500 },
    );
    const lines = stdout.trim().split(/\r?\n/).map((l) => l.trim());
    const load1 = Math.round(Number(lines[0]?.split(/\s+/)[0] ?? 0) * 100) / 100;
    const cores = Math.max(1, Number(lines[1] ?? 1));
    const [totalMb, availMb] = (lines[2] ?? '0 0').split(/\s+/).map(Number);
    const cpuPct = Math.min(100, Math.round((load1 / cores) * 100));
    const memPct = totalMb && totalMb > 0 ? Math.min(100, Math.round(((totalMb - (availMb ?? 0)) / totalMb) * 100)) : 0;
    const activeJobs = Number(lines[3] ?? 0);
    return {
      id: 'ci-01',
      name: 'ci-01 (remote CI)',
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
      id: 'ci-01',
      name: 'ci-01 (remote CI)',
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
  const [local, remote] = await Promise.all([readLocalCapacity(), readRemoteCiCapacity(home)]);
  const machines = remote ? [local, remote] : [local];
  const snapshot: CapacitySnapshot = { machines, checkedAt: now };
  cached = { snapshot, at: now };
  return snapshot;
}
