import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import type { Db } from './db.ts';
import { codeLookupHash } from './cloud-config.ts';
import { tx } from './transaction.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CODE = /^ymdi_[A-Za-z0-9_-]{32}$/;
const TOKEN = /^ymds_[A-Za-z0-9_-]{43}$/;
const ACCESS_CODE_META_KEY = 'dashboard.access_code.v1';
export const ACCESS_CODE_MIN_LEN = 12;
const ACCESS_CODE_MAX_LEN = 64;
const ACCESS_CODE_MIN_DISTINCT = 5;
/** Codes printed as examples in the help, the docs and the dashboard, which people paste unchanged. */
const EXAMPLE_CODES = new Set(['your-secret-code', 'my-secret-code']);
const RATE_WINDOW_MS = 5 * MINUTE;
const RATE_MAX_FAILURES = 10;

interface StoredAccessCode {
  salt: string;
  hash: string;
  lookupHash: string;
  updatedAt: number;
  sessionTtlMs: number;
}

export const dashboardSessionMigrationDDL = `
  CREATE TABLE IF NOT EXISTS dashboard_invitations (
    id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, session_ttl INTEGER NOT NULL, redeemed_at INTEGER, revoked_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS dashboard_devices (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, revoked_at INTEGER
  );
`;

export interface DashboardIdentity {
  deviceId: string;
  label: string;
  expiresAt: number;
}

interface DashboardDevice extends DashboardIdentity {
  createdAt: number;
  revokedAt: number | null;
}

interface DashboardInvitation {
  id: string;
  createdAt: number;
  expiresAt: number;
  redeemedAt: number | null;
  revokedAt: number | null;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const sessionHash = (origin: string, token: string) => hash(origin + '\0' + token);

function duration(value: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1000 || value > max) {
    throw new Error(`${name} must be an integer between 1000 and ${max} milliseconds.`);
  }
  return value;
}

/**
 * Why a new access code is refused, or null. Anyone on the internet can try codes at the cloud dashboard, so a new one
 * must be long. Only setting a code is checked: codes saved by earlier versions keep pairing devices.
 */
export function accessCodeProblem(rawCode: string): string | null {
  const code = rawCode.trim();
  if (code.length < ACCESS_CODE_MIN_LEN || code.length > ACCESS_CODE_MAX_LEN) {
    return `Access code must be between ${ACCESS_CODE_MIN_LEN} and ${ACCESS_CODE_MAX_LEN} characters. A few unrelated words work well.`;
  }
  if (/[\p{C}]/u.test(code)) return 'Access code cannot contain control characters.';
  if (new Set(code.toLowerCase()).size < ACCESS_CODE_MIN_DISTINCT) return `Access code must use at least ${ACCESS_CODE_MIN_DISTINCT} different characters.`;
  if (EXAMPLE_CODES.has(code.toLowerCase())) return 'That is the example code from the instructions. Choose your own.';
  return null;
}

export class DashboardSessions {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly activeDevice: StatementSync;
  private readonly identify: StatementSync;
  private readonly failedAttempts: number[] = [];

  constructor(db: Db, now = Date.now) {
    this.db = db;
    this.now = now;
    this.activeDevice = db.prepare('SELECT 1 FROM dashboard_devices WHERE id = ? AND revoked_at IS NULL AND expires_at > ?');
    this.identify = db.prepare(`SELECT id AS deviceId, label, expires_at AS expiresAt FROM dashboard_devices
      WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`);
  }

  private readAccessCode(): StoredAccessCode | null {
    try {
      const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(ACCESS_CODE_META_KEY) as { value?: string } | undefined;
      if (!row?.value) return null;
      const parsed = JSON.parse(row.value) as Partial<StoredAccessCode>;
      if (typeof parsed.salt !== 'string' || typeof parsed.hash !== 'string' || typeof parsed.lookupHash !== 'string') return null;
      return {
        salt: parsed.salt,
        hash: parsed.hash,
        lookupHash: parsed.lookupHash,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
        sessionTtlMs: typeof parsed.sessionTtlMs === 'number' ? parsed.sessionTtlMs : 30 * DAY,
      };
    } catch {
      return null;
    }
  }

  /** Set a user-made access code so any device can pair with your own memorable passcode. */
  setAccessCode(rawCode: string, { sessionTtlMs = 30 * DAY }: { sessionTtlMs?: number } = {}): { lookupHash: string; updatedAt: number } {
    const problem = accessCodeProblem(rawCode);
    if (problem) throw new Error(problem);
    const code = rawCode.trim();
    const ttl = duration(sessionTtlMs, 90 * DAY, 'Device session lifetime');
    const salt = randomBytes(16).toString('hex');
    const derived = scryptSync(code, salt, 32).toString('hex');
    const record: StoredAccessCode = {
      salt,
      hash: derived,
      lookupHash: codeLookupHash(code),
      updatedAt: this.now(),
      sessionTtlMs: ttl,
    };
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(ACCESS_CODE_META_KEY, JSON.stringify(record));
    return { lookupHash: record.lookupHash, updatedAt: record.updatedAt };
  }

  clearAccessCode(): void {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(ACCESS_CODE_META_KEY);
  }

  hasAccessCode(): boolean {
    return this.readAccessCode() !== null;
  }

  /** Active lookup hashes (user-made access code + unredeemed non-expired invitations) for relay routing. */
  activeLookupHashes(): string[] {
    const hashes: string[] = [];
    const access = this.readAccessCode();
    if (access?.lookupHash) hashes.push(access.lookupHash);
    try {
      const now = this.now();
      const rows = this.db.prepare(`SELECT value FROM meta WHERE key LIKE 'dashboard.invite_lookup.%'`).all() as { value: string }[];
      for (const r of rows) {
        const parsed = JSON.parse(r.value) as { lookupHash?: string; expiresAt?: number };
        if (parsed.lookupHash && parsed.expiresAt && parsed.expiresAt > now) hashes.push(parsed.lookupHash);
      }
    } catch { /* ignore */ }
    return [...new Set(hashes)];
  }

  invite({ ttlMs = 10 * MINUTE, sessionTtlMs = 30 * DAY }: { ttlMs?: number; sessionTtlMs?: number } = {}) {
    const createdAt = this.now();
    const expiresAt = createdAt + duration(ttlMs, 60 * MINUTE, 'Invitation lifetime');
    const sessionTtl = duration(sessionTtlMs, 90 * DAY, 'Device session lifetime');
    const id = randomUUID();
    const code = 'ymdi_' + randomBytes(24).toString('base64url');
    this.db.prepare('INSERT INTO dashboard_invitations (id, code_hash, created_at, expires_at, session_ttl) VALUES (?, ?, ?, ?, ?)')
      .run(id, hash(code), createdAt, expiresAt, sessionTtl);
    try {
      this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
        .run(`dashboard.invite_lookup.${id}`, JSON.stringify({ lookupHash: codeLookupHash(code), expiresAt }));
    } catch { /* ignore if meta table absent in isolated unit tests */ }
    return { id, code, expiresAt };
  }

  private rateLimited(now: number): boolean {
    while (this.failedAttempts.length && now - this.failedAttempts[0]! > RATE_WINDOW_MS) {
      this.failedAttempts.shift();
    }
    return this.failedAttempts.length >= RATE_MAX_FAILURES;
  }

  private verifyAccessCode(code: string): StoredAccessCode | null {
    const stored = this.readAccessCode();
    if (!stored) return null;
    const derived = scryptSync(code, stored.salt, 32);
    const expected = Buffer.from(stored.hash, 'hex');
    if (derived.length !== expected.length || !timingSafeEqual(derived, expected)) return null;
    return stored;
  }

  redeem(code: string, label: string, origin: string): { token: string; identity: DashboardIdentity } | null {
    const trimmed = code.trim();
    const now = this.now();
    if (this.rateLimited(now)) return null;
    if (CODE.test(trimmed)) {
      const redeemed = tx(this.db, () => {
        const invite = this.db.prepare(`UPDATE dashboard_invitations SET redeemed_at = ?
          WHERE code_hash = ? AND expires_at > ? AND redeemed_at IS NULL AND revoked_at IS NULL RETURNING session_ttl`)
          .get(now, hash(trimmed), now) as { session_ttl: number } | undefined;
        if (!invite) return null;
        const deviceId = randomUUID();
        const token = 'ymds_' + randomBytes(32).toString('base64url');
        const expiresAt = now + invite.session_ttl;
        this.db.prepare('INSERT INTO dashboard_devices (id, token_hash, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
          .run(deviceId, sessionHash(origin, token), label, now, expiresAt);
        return { token, identity: { deviceId, label, expiresAt } };
      });
      if (!redeemed) this.failedAttempts.push(now);
      return redeemed;
    }
    const stored = this.verifyAccessCode(trimmed);
    if (!stored) {
      this.failedAttempts.push(now);
      return null;
    }
    return tx(this.db, () => {
      const deviceId = randomUUID();
      const token = 'ymds_' + randomBytes(32).toString('base64url');
      const expiresAt = now + stored.sessionTtlMs;
      this.db.prepare('INSERT INTO dashboard_devices (id, token_hash, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(deviceId, sessionHash(origin, token), label, now, expiresAt);
      return { token, identity: { deviceId, label, expiresAt } };
    });
  }

  authenticate(token: string, origin: string): DashboardIdentity | null {
    if (!TOKEN.test(token)) return null;
    const row = this.identify.get(sessionHash(origin, token), this.now());
    return row ? { deviceId: String(row.deviceId), label: String(row.label), expiresAt: Number(row.expiresAt) } : null;
  }

  active(deviceId: string): boolean {
    return !!this.activeDevice.get(deviceId, this.now());
  }

  list() {
    return {
      devices: this.db.prepare(`SELECT id AS deviceId, label, created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt
        FROM dashboard_devices ORDER BY created_at DESC`).all() as unknown as DashboardDevice[],
      invitations: this.db.prepare(`SELECT id, created_at AS createdAt, expires_at AS expiresAt,
        redeemed_at AS redeemedAt, revoked_at AS revokedAt FROM dashboard_invitations ORDER BY created_at DESC`).all() as unknown as DashboardInvitation[],
    };
  }

  revoke(id: string, invitation = false): boolean {
    const now = this.now();
    const statement = invitation
      ? 'UPDATE dashboard_invitations SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND redeemed_at IS NULL AND expires_at > ?'
      : 'UPDATE dashboard_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > ?';
    return Number(this.db.prepare(statement).run(now, id, now).changes) > 0;
  }
}
