import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, networkInterfaces, platform } from 'node:os';
import { join, resolve } from 'node:path';
import type { Client } from './api.ts';
import { hubFetch } from './hub-fetch.ts';
import { HUB_KEY } from './join-link.ts';
import { MACHINE_USES, savedUses, type MachineUse } from './machine-uses.ts';
import { machineId } from './paths.ts';
import { rpcDeadline } from './rpc.ts';
import { VERSION } from './version.ts';

export interface PrivateTransport {
  privateNetwork?: boolean;
  /** The hub's public key, needed for an address that goes through a relay. */
  hubKey?: string;
}
export interface FleetWorkerIdentity { kind: 'worker'; machineId: string; projectId: string; expiresAt: number;
  /** What this access is for. A hub from before this only knows running tasks. */
  may?: MachineUse[];
}
export type FleetIdentity = { kind: 'owner' } | FleetWorkerIdentity;
export interface SavedWorkerCredential extends FleetWorkerIdentity {
  version: 1; hub: string; token: string;
  /** The hub's public key from the join link. Nothing else is accepted from this address later. */
  hubKey?: string;
  /** This computer's copy of the project. Missing until there is one. */
  repo?: string;
  name?: string;
}
const ID = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,199}$/;
const TOKEN = /^ymw_[A-Za-z0-9_-]{43}$/;

/** Canonical endpoint, never a URL containing a bearer token. HTTP requires loopback or an explicit overlay acknowledgment. */
export function normalizeHubUrl(input: string, opts: PrivateTransport = {}): string {
  if (!/^https?:\/\//i.test(input) || /[\s\\?#]/.test(input)) throw new Error('Hub URL must be an absolute http(s) URL without credentials, query or fragment.');
  let url: URL;
  try { url = new URL(input); } catch { throw new Error('Invalid hub URL. Use https://hub-host:7777.'); }
  if (url.username || url.password || input.split('/')[2]?.includes('@')) throw new Error('Hub URL must not contain credentials.');
  const loopback = isLoopbackHub(url.href);
  if (url.protocol === 'http:' && !loopback && !opts.privateNetwork) {
    throw new Error('Non-loopback HTTP requires --private-network to acknowledge an existing encrypted private overlay. Otherwise use HTTPS.');
  }
  return url.href.replace(/\/+$/, '');
}

/**
 * Loopback, or an address one of this machine's own interfaces holds right now (an overlay IP the local hub is bound
 * to). A published hub address on any other host is not this owner's hub, whatever hub.info says.
 */
export function isThisMachineAddress(input: string): boolean {
  if (isLoopbackHub(input)) return true;
  const host = new URL(input).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return Object.values(networkInterfaces()).some(list => (list ?? []).some(a => a.address.toLowerCase() === host));
}

export function isLoopbackHub(input: string): boolean {
  const host = new URL(input).hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** The hub no longer knows this credential: it expired or was revoked, and only a new join link helps. */
export class AccessEnded extends Error {}

/** Do not follow redirects with invitation codes or bearer credentials. */
async function request<T>(hub: string, path: string, params: unknown, token: string | undefined, timeoutMs: number, hubKey?: string): Promise<T> {
  const response = await hubFetch(hub, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(params ?? {}), signal: AbortSignal.timeout(timeoutMs),
  }, hubKey);
  const body = await response.json() as { ok?: boolean; result?: T; error?: string };
  if (response.status === 401) throw new AccessEnded(body.error ?? 'This computer no longer has access. Pair it again.');
  if (!response.ok || body.ok !== true) throw new Error(body.error ?? `Hub request refused (${response.status}). Pair again if the credential expired or was revoked.`);
  return body.result as T;
}

/**
 * This computer's saved access to one project. After joining again there is newer access in its place, which work that
 * is already running picks up when the hub refuses the old one.
 */
export class SavedAccess {
  token: string;
  readonly saved: SavedWorkerCredential;
  constructor(saved: SavedWorkerCredential) { this.saved = saved; this.token = saved.token; }

  get file(): string { return workerCredentialPath(this.saved.hub, this.saved.projectId, { privateNetwork: true }); }

  /** Whether there is another token to try than the one that was refused. */
  renew(refused: string): boolean {
    if (this.token !== refused) return true;
    let newer: SavedWorkerCredential;
    // Nothing saved, or expired: this access really ended.
    try { newer = loadWorkerCredential(this.saved.hub, this.saved.projectId, this.saved.machineId, { privateNetwork: true }); } catch { return false; }
    if (newer.token === refused || newer.hubKey !== this.saved.hubKey) return false;
    this.token = newer.token;
    return true;
  }
}
export type Access = string | SavedAccess;
export const tokenOf = (access: Access): string => (typeof access === 'string' ? access : access.token);
export const renewed = (access: Access, refused: string): boolean => typeof access !== 'string' && access.renew(refused);

export function fleetClient(input: string, access: Access, opts: PrivateTransport = {}): Client {
  const hub = normalizeHubUrl(input, opts);
  const call = async (name: string, params: unknown): Promise<unknown> => {
    const token = tokenOf(access);
    const ask = () => request(hub, `/api/rpc/${name}`, params, tokenOf(access), rpcDeadline(name, params), opts.hubKey);
    try { return await ask(); }
    catch (err) {
      // Refused before the hub looked at the request, so asking again is always safe.
      if (err instanceof AccessEnded && renewed(access, token)) return await ask();
      throw err;
    }
  };
  return new Proxy({} as Client, {
    get: (_target, name: string) => name === 'then' ? undefined : (params: unknown) => {
      if (!/^[a-z][a-zA-Z.]+$/.test(name)) throw new Error('Invalid RPC method');
      return call(name, params);
    },
  });
}

function workerIdentity(value: unknown): FleetWorkerIdentity {
  const v = value as Partial<FleetWorkerIdentity> | null;
  if (!v || v.kind !== 'worker' || typeof v.machineId !== 'string' || !ID.test(v.machineId) ||
      typeof v.projectId !== 'string' || !ID.test(v.projectId) || !Number.isSafeInteger(v.expiresAt) || v.expiresAt! <= Date.now()) {
    throw new Error('Hub did not return a valid, unexpired worker identity. Pair again.');
  }
  return { kind: 'worker', machineId: v.machineId, projectId: v.projectId, expiresAt: v.expiresAt!,
    ...(Array.isArray(v.may) ? { may: MACHINE_USES.filter((use) => v.may!.includes(use)) } : {}) };
}

/** Whether saved access is for this. What was saved before it said so only runs tasks. */
export const allows = (saved: Pick<FleetWorkerIdentity, 'may'>, use: MachineUse): boolean => (saved.may ?? savedUses(null)).includes(use);

function checkPrivate(path: string, directory: boolean): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || (directory ? !st.isDirectory() : !st.isFile()) ||
      (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
    throw new Error(`Unsafe worker credential ${directory ? 'directory' : 'file'}: ${path}. Require owner-only ${directory ? '0700' : '0600'} permissions and no symlinks.`);
  }
}

export function workerCredentialDirectory(): string {
  const home = credentialHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // Unlike the shared home helper, fail closed on existing public paths; do not silently change host settings.
  checkPrivate(home, true);
  const dir = join(home, 'worker-credentials');
  mkdirSync(dir, { mode: 0o700, recursive: true });
  checkPrivate(dir, true);
  return dir;
}

export function workerCredentialPath(hub: string, projectId: string, opts: PrivateTransport = {}): string {
  const canonical = normalizeHubUrl(hub, opts);
  if (!ID.test(projectId)) throw new Error('Invalid worker project ID.');
  const key = createHash('sha256').update(JSON.stringify([canonical, projectId])).digest('hex');
  return join(workerCredentialDirectory(), `${key}.json`);
}

export function saveWorkerCredential(value: SavedWorkerCredential, opts: PrivateTransport = {}): string {
  const identity = workerIdentity(value);
  if (!TOKEN.test(value.token)) throw new Error('Refusing to save a non-worker credential.');
  const hub = normalizeHubUrl(value.hub, opts);
  const file = workerCredentialPath(hub, identity.projectId, opts);
  try { checkPrivate(file, false); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify({ version: 1, hub, ...identity, token: value.token, hubKey: value.hubKey, repo: value.repo, name: value.name }) + '\n');
    closeSync(fd); fd = undefined;
    renameSync(temporary, file);
    chmodSync(file, 0o600);
    rmSync(endedFile(file), { force: true });
    return file;
  } finally { if (fd !== undefined) closeSync(fd); rmSync(temporary, { force: true }); }
}

function readCredential(file: string): SavedWorkerCredential {
  let fd: number | undefined;
  try {
    checkPrivate(file, false);
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid()) || st.size > 8192) throw new Error('Unsafe worker credential file.');
    let value: SavedWorkerCredential;
    try { value = JSON.parse(readFileSync(fd, 'utf8')) as SavedWorkerCredential; } catch { throw new Error('Invalid saved worker credential. Pair again.'); }
    const identity = workerIdentity(value);
    if (value.version !== 1 || typeof value.hub !== 'string' || !TOKEN.test(value.token) || (value.hubKey !== undefined && !HUB_KEY.test(value.hubKey)) ||
        [value.repo, value.name].some((text) => text !== undefined && typeof text !== 'string')) {
      throw new Error('Saved worker credential does not match this hub, machine and project. Pair again.');
    }
    return { version: 1, hub: value.hub, ...identity, token: value.token, hubKey: value.hubKey, repo: value.repo, name: value.name };
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function loadWorkerCredential(hub: string, projectId: string, machineId: string, opts: PrivateTransport = {}): SavedWorkerCredential {
  const canonical = normalizeHubUrl(hub, opts);
  let value: SavedWorkerCredential;
  try { value = readCredential(workerCredentialPath(canonical, projectId, opts)); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('No saved worker credential for this hub and project. Run ym pair join <code> --hub URL first.');
    throw err;
  }
  if (value.hub !== canonical || value.projectId !== projectId || value.machineId !== machineId) {
    throw new Error('Saved worker credential does not match this hub, machine and project. Pair again.');
  }
  return value;
}

const credentialHome = () => resolve(process.env.YARDMASTER_HOME ?? join(homedir(), '.yardmaster'));
/** Asked on every command, so a computer that never joined anything must not get files for it. */
const hasJoins = () => existsSync(join(credentialHome(), 'worker-credentials'));

/** Everything this computer joined, and the files that no longer work (expired, damaged, copied from another computer). */
export function savedWorkers(machineId: string): { joined: SavedWorkerCredential[]; unusable: { file: string; why: string }[] } {
  if (!hasJoins()) return { joined: [], unusable: [] };
  const dir = workerCredentialDirectory();
  const joined: SavedWorkerCredential[] = [], unusable: { file: string; why: string }[] = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const file = join(dir, name);
    try {
      const value = readCredential(file);
      if (value.machineId !== machineId) throw new Error('This credential belongs to another computer.');
      joined.push(value);
    } catch (err) { unusable.push({ file, why: (err as Error).message }); }
  }
  return { joined, unusable };
}

const endedFile = (file: string) => file.replace(/\.json$/, '.ended');

/**
 * Remembers that the hub ended this access, so this computer is not taken for one that never joined. False when it has
 * newer access by now, which stays.
 */
export function endWorkerCredential(ended: SavedAccess): boolean {
  if (ended.renew(ended.token)) return false;
  if (existsSync(ended.file)) renameSync(ended.file, endedFile(ended.file));
  return true;
}

/** Files of joins that the hub ended, or that expired. */
export function endedJoins(): string[] {
  if (!hasJoins()) return [];
  const dir = workerCredentialDirectory();
  return readdirSync(dir).filter((name) => /\.(json|ended)$/.test(name)).map((name) => join(dir, name)).filter((file) => {
    try {
      const { hubKey, expiresAt } = JSON.parse(readFileSync(file, 'utf8')) as Partial<SavedWorkerCredential>;
      return hubKey !== undefined && (file.endsWith('.ended') || !(Number(expiresAt) > Date.now()));
    } catch { return false; }
  });
}

/** Only computers that joined with a link know their hub's key; other saved credentials are used by naming the hub. */
export function joinedByLink(): SavedWorkerCredential[] {
  return hasJoins() ? savedWorkers(machineId()).joined.filter((j) => j.hubKey !== undefined) : [];
}

export function forgetWorkerCredential(value: SavedWorkerCredential): void {
  rmSync(workerCredentialPath(value.hub, value.projectId, { privateNetwork: true }), { force: true });
}

interface Grant { token: string; identity: FleetWorkerIdentity; credential: { projectId: string; machineId: string; expiresAt: number }; project?: InvitedProject }
export interface InvitedProject { id: string; name: string; base: string }
export interface JoinedProject { identity: FleetWorkerIdentity; file: string; token: string; name: string | null; base: string | null }
type JoinInput = { hub: string; code: string; machineId: string } & PrivateTransport;
const PAIR_WITHIN_MS = 15_000;

function joinRequest(input: JoinInput): string {
  if (!/^ymi_[A-Za-z0-9_-]{43}$/.test(input.code) || !ID.test(input.machineId)) throw new Error('Invalid pairing code or machine ID. Create a fresh invitation on the owner hub.');
  return normalizeHubUrl(input.hub, input);
}

/** Shows the hub that this is the computer it already knows by this id, not another one that took it. */
function proofFor(hub: string, id: string): string[] {
  return savedWorkers(id).joined.filter((j) => j.hub === hub).sort((a, b) => b.expiresAt - a.expiresAt).slice(0, 20).map((j) => j.token);
}

/** Shown on the hub for a computer that only has agents, which never reports otherwise. */
const about = () => ({ name: hostname(), platform: platform(), version: VERSION });

/** Which projects a code opens and what it allows, without using it. Only hubs that serve joined computers through a relay know this. */
export async function previewJoin(input: JoinInput): Promise<{ projects: InvitedProject[]; may: MachineUse[] }> {
  const hub = joinRequest(input);
  const { projects, may } = await request<{ projects: InvitedProject[]; may?: MachineUse[] }>(hub, '/api/pair', { code: input.code, machineId: input.machineId, preview: true, proof: proofFor(hub, input.machineId) }, undefined, PAIR_WITHIN_MS, input.hubKey);
  return { projects, may: may ?? savedUses(null) };
}

/** Uses the code and saves access to every project it covers. `repos` says where this computer keeps them. */
export async function joinFleet(input: JoinInput & { projectId?: string; repos?: Record<string, string> }): Promise<{ identity: FleetWorkerIdentity; file: string; projects: JoinedProject[] }> {
  const hub = joinRequest(input);
  // Verify storage before consuming the one-use invitation.
  workerCredentialDirectory();
  const result = await request<Grant & { grants?: Grant[] }>(hub, '/api/pair', { code: input.code, machineId: input.machineId, about: about(), proof: proofFor(hub, input.machineId) }, undefined, PAIR_WITHIN_MS, input.hubKey);
  const grants = result?.grants?.length ? result.grants : [result];
  const checked = grants.map((grant) => {
    const identity = workerIdentity(grant?.identity);
    if (identity.machineId !== input.machineId || (input.projectId && identity.projectId !== input.projectId) ||
        grant.credential?.projectId !== identity.projectId || grant.credential.machineId !== identity.machineId || grant.credential.expiresAt !== identity.expiresAt || !TOKEN.test(grant.token)) {
      throw new Error('Pairing response scope does not match. Invitation may be consumed; create a fresh invitation.');
    }
    return { grant, identity };
  });
  await Promise.all(checked.map(async ({ grant, identity }) => {
    const live = workerIdentity(await fleetClient(hub, grant.token, input)['fleet.identity']({}));
    if (live.machineId !== identity.machineId || live.projectId !== identity.projectId || live.expiresAt !== identity.expiresAt) throw new Error('Pairing identity changed; create a fresh invitation.');
  }));
  const projects = checked.map(({ grant, identity }): JoinedProject => ({
    identity, token: grant.token, name: grant.project?.name ?? null, base: grant.project?.base ?? null,
    file: saveWorkerCredential({ version: 1, hub, ...identity, token: grant.token, hubKey: input.hubKey, repo: input.repos?.[identity.projectId], name: grant.project?.name }, input),
  }));
  return { identity: projects[0]!.identity, file: projects[0]!.file, projects };
}

/** Explicit tokens keep the legacy owner path; failed/unknown credentials never fall back to an owner token. */
export async function connectWorker(input: { hub: string; machineId: string; projectIds: string[]; token?: string } & PrivateTransport) {
  const hub = normalizeHubUrl(input.hub, input);
  if (!ID.test(input.machineId) || !input.projectIds.length || input.projectIds.some(id => !ID.test(id))) throw new Error('A worker needs a valid machine ID and project.');
  if (!input.token && input.projectIds.length !== 1) throw new Error('Paired workers use one project per channel. Run a separate worker for each project.');
  const saved = input.token ? null : loadWorkerCredential(hub, input.projectIds[0]!, input.machineId, input);
  const token = input.token ?? saved!.token;
  const hubKey = input.hubKey ?? saved?.hubKey;
  const client = fleetClient(hub, token, { ...input, hubKey });
  const result = await client['fleet.identity']({});
  let identity: FleetIdentity;
  if (result?.kind === 'owner' && input.token) identity = { kind: 'owner' };
  else {
    identity = workerIdentity(result);
    if (input.projectIds.length !== 1 || identity.machineId !== input.machineId || identity.projectId !== input.projectIds[0]) {
      throw new Error('Worker credential is bound to one different machine/project. Use that repository and machine, or pair again.');
    }
  }
  return { hub, token, identity, client, hubKey };
}
