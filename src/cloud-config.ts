import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paths } from './paths.ts';

export interface CloudConfig {
  enabled: boolean;
  url: string;
  hubId: string;
  hubSecret: string;
}

export interface CloudStatus {
  enabled: boolean;
  connected: boolean;
  url: string | null;
  hubId: string | null;
  hasAccessCode: boolean;
  lastConnectedAt: number | null;
  lastError: string | null;
}

export function cloudConfigPath(): string {
  return join(paths.home(), 'cloud.json');
}

export function normalizeCloudUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Cloud relay URL must be a valid https:// address.');
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('Cloud relay URL must use https:// (http:// is allowed only for local loopback testing).');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('Cloud relay URL must be a plain origin with no path, query, fragment, or credentials.');
  }
  return parsed.origin;
}

/**
 * Deterministic routing key so the cloud relay can map a user-made code or one-time pairing code
 * to its owning hubId without ever storing or seeing the plaintext code.
 * The hub itself still validates the code with scrypt / one-time invitation checks.
 */
export function codeLookupHash(code: string): string {
  return createHash('sha256').update(`ym-cloud-code-v1:${code.trim()}`).digest('hex');
}

export function readCloudConfig(): CloudConfig | null {
  const file = cloudConfigPath();
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<CloudConfig>;
    if (typeof raw.url !== 'string' || typeof raw.hubId !== 'string' || typeof raw.hubSecret !== 'string') return null;
    if (!/^[a-z0-9-]{8,64}$/.test(raw.hubId) || raw.hubSecret.length < 24) return null;
    return {
      enabled: Boolean(raw.enabled),
      url: normalizeCloudUrl(raw.url),
      hubId: raw.hubId,
      hubSecret: raw.hubSecret,
    };
  } catch {
    return null;
  }
}

export function writeCloudConfig(cfg: CloudConfig): CloudConfig {
  const normalized: CloudConfig = {
    enabled: Boolean(cfg.enabled),
    url: normalizeCloudUrl(cfg.url),
    hubId: cfg.hubId,
    hubSecret: cfg.hubSecret,
  };
  const file = cloudConfigPath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* ignore on non-POSIX */ }
  return normalized;
}

/** Turns cloud access on. Without an address it keeps the relay already set; there is no default one. */
export function ensureCloudConfig(url?: string): CloudConfig {
  const existing = readCloudConfig();
  if (existing) return writeCloudConfig({ ...existing, enabled: true, url: url === undefined ? existing.url : normalizeCloudUrl(url) });
  if (url === undefined) throw new Error('Give the address of your relay: ym cloud setup --url https://YOUR-RELAY. docs/CLOUD.md says how to run one.');
  return writeCloudConfig({
    enabled: true,
    url: normalizeCloudUrl(url),
    hubId: 'hub-' + randomBytes(8).toString('hex'),
    hubSecret: 'ymcs_' + randomBytes(32).toString('base64url'),
  });
}

export function disableCloudConfig(): CloudConfig | null {
  const existing = readCloudConfig();
  if (!existing) return null;
  return writeCloudConfig({ ...existing, enabled: false });
}
