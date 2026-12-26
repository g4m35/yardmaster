import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Db } from './db.ts';
import { tx } from './transaction.ts';
import type { Coordinator, ClaimOwner } from './coordinator.ts';
import type { Task, Run } from './types.ts';
import { WORKER_ACTIVE_STATUSES, WORKER_FINALIZE_STATUSES } from './worker-policy.ts';
import { elsewhereKey, MACHINE_USES, savedUses, type MachineUse } from './machine-uses.ts';

/** Append to db.ts MIGRATIONS. Constructors and request handlers never create tables. */
export const migrationDDL = `
CREATE TABLE fleet_invitations (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  credential_ttl_ms INTEGER NOT NULL, redeemed_at INTEGER, revoked_at INTEGER
);
CREATE INDEX fleet_invitations_owner ON fleet_invitations(owner_id, created_at DESC);
CREATE TABLE fleet_credentials (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL, machine_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX fleet_credentials_owner ON fleet_credentials(owner_id, created_at DESC);
`;

/** Every project an invitation covers, as a JSON list. Empty on invitations from before, which cover `project_id`. */
export const invitationProjectsDDL = 'ALTER TABLE fleet_invitations ADD COLUMN project_ids TEXT;';

/** What a computer may do (src/machine-uses.ts). Empty on access from before, which only runs tasks. */
export const machineUsesDDL = `
ALTER TABLE fleet_invitations ADD COLUMN may TEXT;
ALTER TABLE fleet_credentials ADD COLUMN may TEXT;
`;

export interface OwnerIdentity { kind: 'owner'; ownerId: string }
/** Construct only from authenticate(), never from request JSON. This is a bearer principal, not a sandbox. */
export interface WorkerIdentity {
  kind: 'worker'; credentialId: string; ownerId: string; projectId: string; machineId: string; expiresAt: number;
  /** What this credential is for. Everything else is refused. */
  may: MachineUse[];
}
export interface InvitationMetadata {
  id: string; ownerId: string; projectId: string; projectIds: string[]; createdAt: number; expiresAt: number;
  redeemedAt: number | null; revokedAt: number | null; may: MachineUse[];
}
export interface InvitedProject { id: string; name: string; base: string }
/** Access to one project. An invitation for several projects gives one of these for each, so revoking stays per project. */
export interface Grant { token: string; identity: WorkerIdentity; credential: CredentialMetadata; project: InvitedProject }
export interface CredentialMetadata {
  id: string; ownerId: string; projectId: string; machineId: string; createdAt: number;
  expiresAt: number; revokedAt: number | null; may: MachineUse[];
}
interface InvitationRow {
  id: string; owner_id: string; project_id: string; code_hash: string; created_at: number;
  expires_at: number; credential_ttl_ms: number; redeemed_at: number | null; revoked_at: number | null; project_ids: string | null; may: string | null;
}
interface CredentialRow {
  id: string; owner_id: string; project_id: string; machine_id: string; token_hash: string;
  created_at: number; expires_at: number; revoked_at: number | null; may: string | null;
}
const DAY = 86_400_000;
/** A valid code that this computer may not use as it is. Unlike other refusals it says why, because only the code's holder sees it. */
export class PairingRefused extends Error {}
const TAKEN = 'Your hub already has another computer with the same id as this one. If this computer is a copy of that one, delete the file machine-id in ~/.yardmaster here. '
  + 'If this computer lost its saved access, run ym pair list on your hub computer, then ym pair revoke with the id of each entry for it. Then use your link again. It still works.';
const MAX_INVITED_PROJECTS = 100;
/** What fits in a pairing request. */
const MAX_PROOFS = 20;
const IN_USE_MS = 90_000;
export class AccessDenied extends Error {}
export function fail(): never { throw new AccessDenied('Worker access denied'); }
export function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,199}$/.test(value)) fail();
  return value;
}
function integer(value: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) fail();
  return value;
}
function timestamp(value: number): number { return integer(value, 0); }
function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function equal(a: string, b: string): boolean {
  const aa = Buffer.from(a); const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function secret(value: unknown, prefix: 'ymi_' | 'ymw_'): string | null {
  return typeof value === 'string' && value.length === 47 && value.startsWith(prefix) && /^[A-Za-z0-9_-]+$/.test(value) ? value : null;
}
function metadata(row: CredentialRow): CredentialMetadata {
  return { id: row.id, ownerId: row.owner_id, projectId: row.project_id, machineId: row.machine_id,
    createdAt: row.created_at, expiresAt: row.expires_at, revokedAt: row.revoked_at, may: savedUses(row.may) };
}
const invitedProjects = (row: InvitationRow): string[] => row.project_ids ? JSON.parse(row.project_ids) as string[] : [row.project_id];
function invitationMetadata(row: InvitationRow): InvitationMetadata {
  return { id: row.id, ownerId: row.owner_id, projectId: row.project_id, projectIds: invitedProjects(row), createdAt: row.created_at,
    expiresAt: row.expires_at, redeemedAt: row.redeemed_at, revokedAt: row.revoked_at, may: savedUses(row.may) };
}
function identity(row: CredentialRow): WorkerIdentity {
  return { kind: 'worker', credentialId: row.id, ownerId: row.owner_id, projectId: row.project_id,
    machineId: row.machine_id, expiresAt: row.expires_at, may: savedUses(row.may) };
}

/** One trusted personal owner. The HTTP layer must authenticate the owner before passing OwnerIdentity.
 * Requires private HTTPS/overlay transport. Does not isolate a malicious user with this OS account/DB access.
 */
export class PairingStore {
  private readonly db: Db;
  private readonly ownerId: string;
  private readonly now: () => number;
  constructor(db: Db, options: { ownerId: string; now?: () => number }) {
    this.db = db; this.ownerId = id(options.ownerId); this.now = options.now ?? Date.now;
  }
  private owner(actor: OwnerIdentity): void {
    if (actor?.kind !== 'owner' || typeof actor.ownerId !== 'string' || !equal(id(actor.ownerId), this.ownerId)) fail();
  }
  createInvitation(actor: OwnerIdentity, options: ({ projectIds: string[] } | { projectId: string }) & { ttlMs?: number; credentialTtlMs?: number; may?: MachineUse[] }): { code: string; invitation: InvitationMetadata } {
    this.owner(actor);
    const projectIds = [...new Set(('projectIds' in options ? options.projectIds : [options.projectId]).map(id))];
    const [projectId] = projectIds;
    if (!projectId || projectIds.length > MAX_INVITED_PROJECTS || projectIds.some((p) => !this.project(p))) fail();
    const now = timestamp(this.now());
    const ttl = integer(options.ttlMs ?? 10 * 60_000, 1000, DAY);
    const credentialTtl = integer(options.credentialTtlMs ?? 90 * DAY, 1000, 365 * DAY);
    const may = MACHINE_USES.filter((use) => (options.may ?? MACHINE_USES).includes(use));
    if (!may.length) fail();
    const code = `ymi_${randomBytes(32).toString('base64url')}`;
    const row: InvitationRow = { id: `invite-${randomUUID()}`, owner_id: this.ownerId, project_id: projectId,
      code_hash: hash(code), created_at: now, expires_at: timestamp(now + ttl), credential_ttl_ms: credentialTtl, redeemed_at: null, revoked_at: null,
      project_ids: JSON.stringify(projectIds), may: may.join(',') };
    this.db.prepare(`INSERT INTO fleet_invitations
      (id, owner_id, project_id, code_hash, created_at, expires_at, credential_ttl_ms, project_ids, may) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.owner_id, row.project_id, row.code_hash, row.created_at, row.expires_at, credentialTtl, row.project_ids, row.may);
    return { code, invitation: invitationMetadata(row) };
  }
  private project(projectId: string): InvitedProject | null {
    return (this.db.prepare('SELECT id, name, base_branch AS base FROM projects WHERE id = ?').get(projectId) as unknown as InvitedProject | undefined) ?? null;
  }
  /** The invitation a code still opens, with the projects that still exist. */
  private open(code: string, now: number): { row: InvitationRow; projects: InvitedProject[] } {
    const validCode = secret(code, 'ymi_'); if (!validCode) fail();
    const row = this.db.prepare('SELECT * FROM fleet_invitations WHERE code_hash = ?').get(hash(validCode)) as unknown as InvitationRow | undefined;
    if (!row || !equal(row.code_hash, hash(validCode)) || row.owner_id !== this.ownerId || row.revoked_at !== null ||
        row.redeemed_at !== null || !Number.isSafeInteger(row.expires_at) || row.expires_at <= now || row.created_at > now) fail();
    const projects = invitedProjects(row).flatMap((p) => this.project(p) ?? []);
    if (!projects.length) fail();
    return { row, projects };
  }
  /** What a code would give, without using it, so a computer in the wrong folder keeps its one-time code. */
  previewInvitation(code: string): { projects: InvitedProject[]; may: MachineUse[] } {
    const { row, projects } = this.open(code, timestamp(this.now()));
    return { projects, may: savedUses(row.may) };
  }
  /**
   * Work is fenced by machine id alone, so nobody may join under the id of the hub or of another computer. A computer
   * that joins again shows a credential it still has. Checked before the code is used, for everyone not on this computer.
   */
  checkMachine(code: string, machineId: string, options: { hubMachineId: string; proof?: unknown }): void {
    id(machineId);
    const now = timestamp(this.now());
    this.open(code, now);
    const proven = Array.isArray(options.proof) && options.proof.slice(0, MAX_PROOFS).some((token) => typeof token === 'string' && this.authenticate(token)?.machineId === machineId);
    if (machineId !== options.hubMachineId && proven) return;
    const known = this.db.prepare('SELECT is_hub, last_seen FROM machines WHERE id = ?').get(machineId) as { is_hub: number; last_seen: number } | undefined;
    const paired = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(revoked_at IS NULL AND expires_at > ?), 0) AS live FROM fleet_credentials WHERE machine_id = ?').get(now, machineId) as { n: number; live: number };
    // A computer that works here with the owner's own token has no credential to show, but it is still another computer.
    const unpaired = known !== undefined && !paired.n && now - known.last_seen < IN_USE_MS;
    if (machineId === options.hubMachineId || known?.is_hub || paired.live || unpaired) throw new PairingRefused(TAKEN);
  }
  /** A successful transaction consumes the invitation. Lost responses require a new invitation, never replay. */
  redeemInvitation(code: string, machineId: string): Grant & { grants: Grant[] } {
    id(machineId);
    return tx(this.db, () => {
      const now = timestamp(this.now());
      const { row, projects } = this.open(code, now);
      const changed = this.db.prepare('UPDATE fleet_invitations SET redeemed_at = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?')
        .run(now, row.id, now);
      if (Number(changed.changes) !== 1) fail();
      // A computer that starts afresh gets no more than the link says.
      const live = this.db.prepare('SELECT 1 FROM fleet_credentials WHERE machine_id = ? AND revoked_at IS NULL AND expires_at > ?').get(machineId, now);
      if (!live) this.db.prepare('DELETE FROM meta WHERE key = ?').run(elsewhereKey(machineId));
      for (const project of projects) this.narrow(machineId, project.id, savedUses(row.may));
      const grants = projects.map((project) => this.grant(row, project, machineId, now));
      // The first one also stands alone, for computers whose version knows only one project per code.
      return { ...grants[0]!, grants };
    });
  }
  /**
   * The newest link decides what a computer may do, so its earlier access to the project keeps nothing the link leaves
   * out. What both allow goes on, because running tasks still use it.
   */
  private narrow(machineId: string, projectId: string, may: MachineUse[]): void {
    const rows = this.db.prepare('SELECT id, may FROM fleet_credentials WHERE machine_id = ? AND project_id = ?').all(machineId, projectId) as { id: string; may: string | null }[];
    for (const old of rows) {
      const kept = savedUses(old.may).filter((use) => may.includes(use));
      if (kept.length < savedUses(old.may).length) this.db.prepare('UPDATE fleet_credentials SET may = ? WHERE id = ?').run(kept.join(','), old.id);
    }
  }
  private grant(row: InvitationRow, project: InvitedProject, machineId: string, now: number): Grant {
    const token = `ymw_${randomBytes(32).toString('base64url')}`;
    const credential: CredentialRow = { id: `worker-${randomUUID()}`, owner_id: row.owner_id, project_id: project.id,
      machine_id: machineId, token_hash: hash(token), created_at: now,
      expires_at: timestamp(now + integer(row.credential_ttl_ms, 1000, 365 * DAY)), revoked_at: null, may: row.may };
    this.db.prepare(`INSERT INTO fleet_credentials (id, owner_id, project_id, machine_id, token_hash, created_at, expires_at, may)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(credential.id, credential.owner_id, credential.project_id, machineId, credential.token_hash, now, credential.expires_at, credential.may);
    return { token, identity: identity(credential), credential: metadata(credential), project };
  }
  authenticate(token: string): WorkerIdentity | null {
    const validToken = secret(token, 'ymw_'); if (!validToken) return null;
    const row = this.db.prepare('SELECT * FROM fleet_credentials WHERE token_hash = ?').get(hash(validToken)) as unknown as CredentialRow | undefined;
    const now = timestamp(this.now());
    if (!row || !equal(row.token_hash, hash(validToken)) || row.owner_id !== this.ownerId || !liveCredential(this.db, row, now)) return null;
    return identity(row);
  }
  revokeCredential(actor: OwnerIdentity, credentialId: string): boolean {
    this.owner(actor); id(credentialId);
    return Number(this.db.prepare('UPDATE fleet_credentials SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL')
      .run(timestamp(this.now()), credentialId, this.ownerId).changes) === 1;
  }
  revokeInvitation(actor: OwnerIdentity, invitationId: string): boolean {
    this.owner(actor); id(invitationId);
    return Number(this.db.prepare('UPDATE fleet_invitations SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL')
      .run(timestamp(this.now()), invitationId, this.ownerId).changes) === 1;
  }
  listCredentials(actor: OwnerIdentity, limit = 100): CredentialMetadata[] {
    this.owner(actor); integer(limit, 1, 500);
    return (this.db.prepare('SELECT * FROM fleet_credentials WHERE owner_id = ? ORDER BY created_at DESC, id LIMIT ?')
      .all(this.ownerId, limit) as unknown as CredentialRow[]).map(metadata);
  }
  listInvitations(actor: OwnerIdentity, limit = 100): InvitationMetadata[] {
    this.owner(actor); integer(limit, 1, 500);
    return (this.db.prepare('SELECT * FROM fleet_invitations WHERE owner_id = ? ORDER BY created_at DESC, id LIMIT ?')
      .all(this.ownerId, limit) as unknown as InvitationRow[]).map(invitationMetadata);
  }
}

function liveCredential(db: Db, row: CredentialRow, now: number): boolean {
  return row.revoked_at === null && Number.isSafeInteger(row.created_at) && row.created_at <= now &&
    Number.isSafeInteger(row.expires_at) && row.expires_at > now &&
    !!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(row.project_id);
}
/** Recheck durable revocation on every call, even when the principal was authenticated earlier. */
export function principal(coord: Coordinator, who: WorkerIdentity): void {
  if (!who || who.kind !== 'worker') fail();
  id(who.credentialId); id(who.ownerId); id(who.projectId); id(who.machineId); integer(who.expiresAt);
  const row = coord.db.prepare('SELECT * FROM fleet_credentials WHERE id = ?').get(who.credentialId) as unknown as CredentialRow | undefined;
  if (!row || !liveCredential(coord.db, row, Date.now()) || !equal(row.owner_id, who.ownerId) || row.project_id !== who.projectId ||
      row.machine_id !== who.machineId || row.expires_at !== who.expiresAt || savedUses(row.may).join() !== who.may?.join()) fail();
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail();
  return value as Record<string, unknown>;
}
/** Bound work before the API schema parses it; HTTP integration must also cap request bytes. */
export function bounded(value: unknown, depth = 0, budget = { nodes: 0, chars: 0 }): void {
  if (++budget.nodes > 10_000 || depth > 12) fail();
  if (typeof value === 'string') { budget.chars += value.length; if (value.length > 100_000 || budget.chars > 512_000) fail(); }
  else if (Array.isArray(value)) { if (value.length > 2000) fail(); for (const v of value) bounded(v, depth + 1, budget); }
  else if (value !== null && typeof value === 'object') {
    const obj = record(value); const keys = Object.keys(obj); if (keys.length > 2000) fail();
    for (const key of keys) { bounded(key, depth + 1, budget); bounded(obj[key], depth + 1, budget); }
  } else if (value !== null && !['boolean', 'number', 'undefined'].includes(typeof value)) fail();
  else if (typeof value === 'number' && !Number.isFinite(value)) fail();
}
export function project(who: WorkerIdentity, value: unknown): void { if (id(value) !== who.projectId) fail(); }
export function task(coord: Coordinator, who: WorkerIdentity, value: unknown): Task {
  const t = coord.getTask(id(value)); if (!t || t.project_id !== who.projectId) fail(); return t;
}
/** Existing owner APIs permit cross-project dependencies; expanded reads must not reveal their titles/data. */
export function expandedTask(coord: Coordinator, who: WorkerIdentity, value: unknown): Task {
  const t = task(coord, who, value);
  const linked = [...coord.depsOf(t.id), ...coord.dependentsOf(t.id)];
  if (t.wait_for) linked.push(task(coord, who, t.wait_for));
  if (t.race_group) linked.push(...coord.raceMembers(t.race_group));
  for (const linkedTask of linked) {
    if (linkedTask.project_id !== who.projectId) fail();
    if (linkedTask.race_group && coord.raceMembers(linkedTask.race_group).some(member => member.project_id !== who.projectId)) fail();
  }
  return t;
}
function owner(who: WorkerIdentity, value: unknown, statuses = WORKER_ACTIVE_STATUSES): ClaimOwner & { generation: number } {
  const o = record(value); const generation = integer(o.generation);
  if (o.assignee !== `machine:${who.machineId}`) fail();
  // The method policy, shared with dispatch, determines the fence.
  if (o.statuses !== undefined && (!Array.isArray(o.statuses) || !o.statuses.length ||
      o.statuses.some(s => !statuses.includes(s as Task['status'])))) fail();
  return { generation, assignee: o.assignee, statuses };
}
function currentTask(coord: Coordinator, who: WorkerIdentity, value: unknown, claim: unknown, statuses = WORKER_ACTIVE_STATUSES): Task {
  const t = task(coord, who, value); const o = owner(who, claim, statuses);
  if (t.machine_id !== who.machineId) fail();
  coord.assertTaskOwner(t.id, o); return t;
}
function ownRun(coord: Coordinator, who: WorkerIdentity, runId: unknown, claim: unknown, taskId?: unknown, historical = false, statuses = WORKER_ACTIVE_STATUSES): Run {
  const r = coord.getRun(id(runId)); const o = owner(who, claim, statuses);
  if (!r || r.machine_id !== who.machineId || r.generation !== o.generation || (taskId !== undefined && r.task_id !== taskId)) fail();
  task(coord, who, r.task_id);
  if (!historical) currentTask(coord, who, r.task_id, claim, statuses);
  return r;
}
const TASK_PATCH = new Set(['status', 'attempts', 'tier', 'branch', 'worktree', 'base_sha', 'head_sha', 'lease_until',
  'not_before', 'wait_for', 'pending_rebase', 'summary', 'last_error', 'retry_note', 'error_fp', 'same_error_count',
  'conflict_rounds', 'attention', 'started_at', 'finished_at', 'ready_at', 'review_rounds', 'agent_session', 'session_agent',
  'session_cost', 'session_at', 'session_fingerprint', 'assignee', 'machine_id']);
const RUN_PATCH = new Set(['pid', 'proc_started', 'status', 'stop_reason', 'exit_code', 'cost_usd', 'tokens_in', 'tokens_out',
  'cost_estimated', 'last_activity', 'touched', 'ended_at', 'lessons', 'verdict', 'phases', 'resumed', 'phase', 'effort', 'effort_source', 'launch_fingerprint', 'verdict_sha']);

/** Assert before dispatch; return value intentionally contains no replacement params or secret.
 * Deny by default. Existing API validation and transactional generation fences remain mandatory at mutation time.
 * Do not await between this check and synchronous dispatch. Recheck bundle guards after awaited transfer/import.
 */
export function authorizeWorkerRpc(coord: Coordinator, who: WorkerIdentity, method: string, params: unknown): void {
  principal(coord, who); bounded(params);
  if (!who.may.includes('work')) fail();
  const p = record(params);
  switch (method) {
    case 'worker.project': case 'task.list': case 'events.since': case 'lesson.list': case 'lock.check':
      project(who, p.projectId);
      if (p.taskId !== undefined && p.taskId !== null) task(coord, who, p.taskId);
      return;
    case 'task.peek':
      task(coord, who, p.id); return;
    case 'task.get': case 'task.context':
      expandedTask(coord, who, p.id); return;
    case 'task.wait':
      if (!Array.isArray(p.ids) || !p.ids.length || p.ids.length > 50) fail();
      for (const value of p.ids) expandedTask(coord, who, value);
      return;
    case 'worker.claim': {
      if (p.machineId !== who.machineId) fail();
      const repos = record(p.repos);
      if (Object.keys(repos).length !== 1 || typeof repos[who.projectId] !== 'string') fail();
      return;
    }
    case 'machine.heartbeat': {
      if (p.id !== who.machineId) fail();
      const info = record(p.info);
      const repos = record(info.repos);
      if (Object.keys(repos).some(key => key !== who.projectId) || info.is_hub || info.isHub) fail();
      if (!Array.isArray(p.running) || p.running.length > 50) fail();
      for (const raw of p.running) {
        const r = record(raw); const o = { generation: r.generation, assignee: `machine:${who.machineId}` };
        // Stale claims must not prevent this machine's other leases from renewing.
        // Dispatch renews each generation independently and returns per-entry controls.
        task(coord, who, r.taskId); owner(who, o);
        if (r.runId !== undefined && r.runId !== null) ownRun(coord, who, r.runId, o, r.taskId, true);
      }
      return;
    }
    case 'task.update': {
      currentTask(coord, who, p.id, p.owner); const patch = record(p.patch);
      if (Object.keys(patch).some(key => !TASK_PATCH.has(key))) fail();
      if ('assignee' in patch && patch.assignee !== null && patch.assignee !== `machine:${who.machineId}`) fail();
      if ('machine_id' in patch && patch.machine_id !== null && patch.machine_id !== who.machineId) fail();
      if ('wait_for' in patch && patch.wait_for !== null) task(coord, who, patch.wait_for);
      // Acceptance/landing belongs to the hub, never to a worker reporting completion.
      if ('status' in patch && !['queued', 'running', 'verifying', 'ready', 'needs_human', 'failed'].includes(String(patch.status))) fail();
      return;
    }
    case 'task.completeReport': {
      const t = currentTask(coord, who, p.taskId, p.owner, ['verifying', 'done']);
      ownRun(coord, who, p.runId, p.owner, p.taskId, false, ['verifying', 'done']);
      if (!t.allow_no_changes) fail();
      return;
    }
    case 'run.start':
      if (p.machineId !== who.machineId) fail();
      currentTask(coord, who, p.taskId, p.owner); return;
    case 'run.update':
      ownRun(coord, who, p.runId, p.owner, undefined, false, WORKER_FINALIZE_STATUSES);
      if (Object.keys(record(p.patch)).some(key => !RUN_PATCH.has(key))) fail();
      return;
    case 'run.log':
      ownRun(coord, who, p.runId, p.owner, undefined, false, WORKER_FINALIZE_STATUSES); return;
    case 'task.usage':
      currentTask(coord, who, p.id, p.owner); ownRun(coord, who, p.runId, p.owner, p.id); return;
    case 'task.touched': case 'lesson.outcome':
      currentTask(coord, who, p.taskId, p.owner); ownRun(coord, who, p.runId, p.owner, p.taskId); return;
    case 'task.event':
      project(who, p.projectId); currentTask(coord, who, p.taskId, p.owner, WORKER_FINALIZE_STATUSES); return;
    case 'run.exit':
      if (p.reaped !== true) fail();
      ownRun(coord, who, p.runId, p.owner, p.taskId, true); return;
    case 'run.utility':
      ownRun(coord, who, p.runId, p.owner, p.taskId, record(p.operation).action !== 'intent'); return;
    case 'run.service':
      currentTask(coord, who, p.taskId, p.owner, WORKER_FINALIZE_STATUSES);
      ownRun(coord, who, p.runId, p.owner, p.taskId); return;
    case 'run.usage':
      // Reserved for an optional ledger endpoint. Dispatch still rejects it unless installed.
      // Historical accounting grants no right to update/log/renew an old claim or its lifecycle.
      ownRun(coord, who, p.runId, p.owner, p.taskId, true); return;
    default: fail();
  }
}

export function authorizeWorkerBaseBundle(coord: Coordinator, who: WorkerIdentity, projectId: string): void {
  principal(coord, who); project(who, projectId);
}
export function authorizeWorkerUpload(coord: Coordinator, who: WorkerIdentity, input: {
  taskId: string; machineId: string; generation: number; head: string; branch: string;
}): void {
  principal(coord, who); bounded(input);
  if (!who.may.includes('work')) fail();
  if (input.machineId !== who.machineId) fail();
  task(coord, who, input.taskId); integer(input.generation);
  coord.assertBundleOwner(input.taskId, who.machineId, input.generation, input.head, input.branch);
}
