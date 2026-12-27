import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paths } from './paths.ts';

const CLOUD_GUIDE = 'https://github.com/g4m35/yardmaster/blob/main/docs/CLOUD.md';

export interface CloudConfig {
  enabled: boolean;
  url: string;
  hubId: string;
  hubSecret: string;
}

export interface CloudStatus {
  enabled: boolean;
  connected: boolean;
  /** Whether other computers can join through this relay. Missing from older hubs. */
  machines?: boolean;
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
    throw new Error('The relay address must be a valid https:// address.');
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('The relay address must use https:// (http:// is allowed only for local loopback testing).');
  }
  if (parsed.hostname === 'your-relay') throw new Error('Replace YOUR-RELAY with the address of your own relay.');
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('The relay address must be a plain origin with no path, query, fragment or credentials.');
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

/** The hub's identity on its relay, or null when the file does not hold a usable one. */
function savedIdentity(file: string): Pick<CloudConfig, 'hubId' | 'hubSecret'> | null {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<CloudConfig>;
    if (typeof raw.hubId !== 'string' || typeof raw.hubSecret !== 'string') return null;
    return /^[a-z0-9-]{8,64}$/.test(raw.hubId) && raw.hubSecret.length >= 24 ? { hubId: raw.hubId, hubSecret: raw.hubSecret } : null;
  } catch {
    return null;
  }
}

export function readCloudConfig(): CloudConfig | null {
  const file = cloudConfigPath();
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<CloudConfig>;
    const identity = savedIdentity(file);
    if (typeof raw.url !== 'string' || !identity) return null;
    return { enabled: Boolean(raw.enabled), url: normalizeCloudUrl(raw.url), ...identity };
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

/** Turns remote access on. Without an address it keeps the relay already set; there is no default one. */
export function ensureCloudConfig(url?: string): CloudConfig {
  const existing = readCloudConfig();
  if (existing) return writeCloudConfig({ ...existing, enabled: true, url: url === undefined ? existing.url : normalizeCloudUrl(url) });
  const file = cloudConfigPath();
  const identity = existsSync(file) ? savedIdentity(file) : { hubId: 'hub-' + randomBytes(8).toString('hex'), hubSecret: 'ymcs_' + randomBytes(32).toString('base64url') };
  // A new identity would sign out every paired device, so a damaged file is never replaced silently.
  if (!identity) throw new Error(`${file} cannot be read. Restore it, or move it away to connect as a new hub and pair your devices again.`);
  if (url === undefined) throw new Error(`Give the address of your relay: ym cloud setup --url https://YOUR-RELAY. How to run one: ${CLOUD_GUIDE}`);
  return writeCloudConfig({ enabled: true, url: normalizeCloudUrl(url), ...identity });
}

export function disableCloudConfig(): CloudConfig | null {
  const existing = readCloudConfig();
  if (!existing) return null;
  return writeCloudConfig({ ...existing, enabled: false });
}
