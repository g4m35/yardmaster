import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import type { Db } from './db.ts';
import { tx } from './transaction.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CODE = /^ymdi_[A-Za-z0-9_-]{32}$/;
const TOKEN = /^ymds_[A-Za-z0-9_-]{43}$/;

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

export class DashboardSessions {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly activeDevice: StatementSync;
  private readonly identify: StatementSync;

  constructor(db: Db, now = Date.now) {
    this.db = db;
    this.now = now;
    this.activeDevice = db.prepare('SELECT 1 FROM dashboard_devices WHERE id = ? AND revoked_at IS NULL AND expires_at > ?');
    this.identify = db.prepare(`SELECT id AS deviceId, label, expires_at AS expiresAt FROM dashboard_devices
      WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`);
  }

  invite({ ttlMs = 10 * MINUTE, sessionTtlMs = 30 * DAY }: { ttlMs?: number; sessionTtlMs?: number } = {}) {
    const createdAt = this.now();
    const expiresAt = createdAt + duration(ttlMs, 60 * MINUTE, 'Invitation lifetime');
    const sessionTtl = duration(sessionTtlMs, 90 * DAY, 'Device session lifetime');
    const id = randomUUID();
    const code = 'ymdi_' + randomBytes(24).toString('base64url');
    this.db.prepare('INSERT INTO dashboard_invitations (id, code_hash, created_at, expires_at, session_ttl) VALUES (?, ?, ?, ?, ?)')
      .run(id, hash(code), createdAt, expiresAt, sessionTtl);
    return { id, code, expiresAt };
  }

  redeem(code: string, label: string, origin: string): { token: string; identity: DashboardIdentity } | null {
    if (!CODE.test(code)) return null;
    return tx(this.db, () => {
      const now = this.now();
      const invite = this.db.prepare(`UPDATE dashboard_invitations SET redeemed_at = ?
        WHERE code_hash = ? AND expires_at > ? AND redeemed_at IS NULL AND revoked_at IS NULL RETURNING session_ttl`)
        .get(now, hash(code), now) as { session_ttl: number } | undefined;
      if (!invite) return null;
      const deviceId = randomUUID();
      const token = 'ymds_' + randomBytes(32).toString('base64url');
      const expiresAt = now + invite.session_ttl;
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
