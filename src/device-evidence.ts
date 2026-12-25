import { createHash, randomUUID } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, extname, join, parse, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as z from 'zod/v4';
import type { Db } from './db.ts';
import type { ExecResult } from './simctl.ts';

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const Text = (max: number) => z.string().max(max);
export const CHECK_STATUSES = ['passed', 'failed', 'unknown', 'unavailable', 'skipped'] as const;

/**
 * One portable record per device verification. A simulator pass is never a physical-device pass: the two are
 * separate fields, and `overall` only passes when the stated requirement was met on that class of device.
 */
export const DeviceEvidenceSchema = z.object({
  kind: z.literal('yardmaster.device-evidence'),
  version: z.literal(1),
  requestId: z.string().max(100).nullable(),
  projectId: z.string().max(200).nullable(),
  taskId: z.string().max(100).nullable(),
  /** The committed artifact source these checks are bound to. */
  commit: z.string().regex(/^[a-f0-9]{40,64}$/).nullable(),
  requirement: z.enum(['simulator', 'physical']),
  status: z.object({
    /** Configured shell checks ran and passed before this device run (acceptance runs them first). */
    code: z.enum(['passed', 'not-run']),
    simulator: z.enum(['passed', 'failed', 'unknown', 'not-run']),
    physical: z.enum(['untested', 'passed', 'failed', 'unknown']),
    overall: z.enum(['passed', 'failed', 'unknown']),
  }),
  artifact: z.object({
    path: Text(4096), sha256: Sha256, bundleId: Text(300),
    source: z.enum(['built', 'reused', 'existing']),
    /** Compatibility key reported by the project's own tool; reuse happens only on an exact match. */
    fingerprint: Text(300).nullable(),
    builtFromCommit: z.string().regex(/^[a-f0-9]{40,64}$/).nullable(),
  }).nullable(),
  environment: z.object({ machineId: Text(200), os: Text(200), arch: Text(40), xcode: Text(200).nullable() }),
  device: z.object({
    kind: z.enum(['simulator', 'physical']), name: Text(200), model: Text(200), modelIdentifier: Text(200).nullable(),
    /** A simulator's UDID; for a physical device, its stable hashed key (`d-…`), never the hardware UDID. */
    runtime: Text(200), runtimeIdentifier: Text(300), udid: Text(100), createdByYardmaster: z.boolean(),
  }).nullable(),
  /**
   * The app as found on a physical device: its version, and whether this run installed it. With no `artifact`, the
   * run tested a copy someone else installed, which says nothing about this commit's code.
   */
  deviceApp: z.object({ bundleId: Text(300), name: Text(200).nullable(), version: Text(100).nullable(), build: Text(100).nullable(), installedByRun: z.boolean() })
    .nullable().default(null),
  checks: z.array(z.object({
    name: Text(80), runner: Text(40), status: z.enum(CHECK_STATUSES),
    durationMs: z.number().int().nonnegative().nullable(), detail: Text(2000), log: Text(4096).nullable(),
  })).max(40),
  files: z.array(z.object({ path: Text(4096), sha256: Sha256, kind: z.enum(['screenshot', 'log', 'report']) })).max(100),
  /** Files removed instead of kept, such as a binary that contained a declared credential. */
  omitted: z.array(z.object({ path: Text(4096), reason: Text(300) })).max(100).default([]),
  lease: z.object({
    id: Text(100), pool: Text(40), queuedAt: z.number(), acquiredAt: z.number().nullable(), releasedAt: z.number().nullable(),
    waitedMs: z.number().nonnegative(), cleanup: z.enum(['released', 'cleanup_failed', 'not-acquired']),
  }).nullable(),
  startedAt: Text(40),
  completedAt: Text(40),
  summary: Text(2000),
});
export type DeviceEvidence = z.infer<typeof DeviceEvidenceSchema>;

export async function captureScreenshot(file: string, capture: (file: string, timeoutMs?: number) => Promise<{ r: ExecResult; error?: string | null }>,
  keep: (file: string) => boolean, redact: (text: string) => string, signal?: AbortSignal): Promise<string | null> {
  let timedOut = false;
  const attempt = async (timeoutMs?: number) => {
    const { r, error } = await capture(file, timeoutMs);
    timedOut = r.end === 'timeout';
    if (r.ok && existsSync(file)) return keep(file) ? null : 'omitted';
    // A partial image from this attempt must not be mistaken for the next attempt's output.
    rmSync(file, { force: true, recursive: true });
    if (r.ok) return 'tool returned successfully without writing an image';
    const outcome = r.end === 'exit' && r.code !== null ? `exit ${r.code}` : r.end;
    // Redact before picking a line and before shortening: a cut through a credential or identifier leaves a piece
    // no redaction matches. Then redact the assembled reason as a whole, so no part of it is ever outside redaction.
    const output = redact((r.stderr || r.stdout).trim()).split('\n').at(-1);
    return redact(error || `${outcome}${output ? `: ${output}` : ''}`).slice(0, 300);
  };
  const first = await attempt();
  if (first === null) return null;
  const omitted = `${basename(file)} was omitted by evidence redaction.`;
  if (first === 'omitted') return omitted;
  if (!signal?.aborted) await delay(750);
  if (signal?.aborted) return `${basename(file)} missing after 1 attempt (${first}).`;
  // A first try that ran out of time means a slow machine, which a shorter second one could never beat. After any other
  // failure a short one is enough, so a dead display costs little.
  const second = await attempt(timedOut ? 120_000 : 20_000);
  return second === null ? null : second === 'omitted' ? omitted : `${basename(file)} missing after 2 attempts (${second}).`;
}

const hashChunk = Buffer.alloc(1024 * 1024);
/** Streams the file, so any test output (a screen recording included) can be hashed in bounded memory. */
export function fileSha256(file: string): string {
  const hash = createHash('sha256'), fd = openSync(file, 'r');
  try {
    for (let n = readSync(fd, hashChunk, 0, hashChunk.length, null); n > 0; n = readSync(fd, hashChunk, 0, hashChunk.length, null)) hash.update(hashChunk.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

/**
 * Content identity for an app bundle directory (or a single file): sorted relative paths with each file's hash,
 * symlink targets included. Timestamps and ownership are not part of the identity.
 */
export function artifactSha256(path: string): string {
  const top = lstatSync(path);
  if (top.isFile()) return fileSha256(path);
  if (!top.isDirectory()) throw new Error(`Artifact ${path} is neither a file nor a directory`);
  const hash = createHash('sha256');
  let entries = 0;
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (++entries > 200_000) throw new Error('Artifact has too many files to identify');
      const full = join(dir, name), at = rel ? `${rel}/${name}` : name, st = lstatSync(full);
      if (st.isSymbolicLink()) hash.update(`l\0${at}\0${readlinkSync(full)}\0`);
      else if (st.isDirectory()) { hash.update(`d\0${at}\0`); walk(full, at); }
      else if (st.isFile()) hash.update(`f\0${at}\0${fileSha256(full)}\0`);
    }
  };
  walk(path, '');
  return hash.digest('hex');
}

export function recordDeviceEvidence(db: Db, evidence: DeviceEvidence, receiptPath: string | null): void {
  const parsed = DeviceEvidenceSchema.parse(evidence);
  db.prepare(`INSERT OR REPLACE INTO device_evidence (id, project_id, task_id, sha, requirement, status, evidence, receipt_path, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(parsed.requestId ?? `e-${randomUUID()}`, parsed.projectId, parsed.taskId, parsed.commit,
    parsed.requirement, parsed.status.overall, JSON.stringify(parsed), receiptPath, Date.now());
}

export interface StoredEvidence { evidence: DeviceEvidence; receiptPath: string | null; recordedAt: number }
export function deviceEvidence(db: Db, filter: { taskId?: string | null; projectId?: string | null; limit?: number } = {}): StoredEvidence[] {
  const where: string[] = [], args: string[] = [];
  if (filter.taskId) { where.push('task_id = ?'); args.push(filter.taskId); }
  if (filter.projectId) { where.push('project_id = ?'); args.push(filter.projectId); }
  const rows = db.prepare(`SELECT evidence, receipt_path, created_at FROM device_evidence ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...args, Math.min(200, filter.limit ?? 20)) as { evidence: string; receipt_path: string | null; created_at: number }[];
  return rows.flatMap(row => {
    const parsed = DeviceEvidenceSchema.safeParse(JSON.parse(row.evidence));
    return parsed.success ? [{ evidence: parsed.data, receiptPath: row.receipt_path, recordedAt: row.created_at }] : [];
  });
}

/** Whether a provider result carries device evidence (`result.data.evidence`), and whether it is well-formed. */
export function evidenceState(result: object): { kind: 'absent' } | { kind: 'invalid' } | { kind: 'valid'; evidence: DeviceEvidence } {
  const data = (result as { data?: unknown }).data;
  if (!data || typeof data !== 'object' || !('evidence' in data)) return { kind: 'absent' };
  const parsed = DeviceEvidenceSchema.safeParse((data as { evidence: unknown }).evidence);
  return parsed.success ? { kind: 'valid', evidence: parsed.data } : { kind: 'invalid' };
}
/** The request a piece of evidence must belong to: this dispatch, and its project and task when known. */
export interface EvidenceExpectation { requestId: string; projectId?: string | null; taskId?: string | null }

/** Why evidence was not produced for this request, or null. Earlier evidence for the same commit does not count. */
export function bindingProblem(e: DeviceEvidence, expect: EvidenceExpectation): string | null {
  if (e.requestId !== expect.requestId) return `it belongs to request ${e.requestId ?? 'none'}, not this check's request ${expect.requestId}`;
  if (expect.projectId && e.projectId !== expect.projectId) return `it names project ${e.projectId ?? 'none'}, not ${expect.projectId}`;
  if (expect.taskId && e.taskId !== expect.taskId) return `it names task ${e.taskId ?? 'none'}, not ${expect.taskId}`;
  return null;
}

/** Well-formed evidence bound to this request, for recording; anything else is not persisted. */
export function boundEvidence(result: object, expect: EvidenceExpectation): DeviceEvidence | null {
  const state = evidenceState(result);
  return state.kind === 'valid' && !bindingProblem(state.evidence, expect) ? state.evidence : null;
}

export function evidenceOf(result: object): DeviceEvidence | null {
  const state = evidenceState(result);
  return state.kind === 'valid' ? state.evidence : null;
}

/** One line for text surfaces (CLI, MCP): the three statuses, never collapsed into one "passed". */
export function evidenceLine(e: DeviceEvidence): string {
  const device = e.device ? `${e.device.model}, ${e.device.runtime} (${e.device.kind})` : 'no device';
  const code = e.status.code === 'passed' ? 'code passed' : 'code checks not run';
  const sim = `simulator ${e.status.simulator === 'not-run' ? 'not run' : e.status.simulator}`;
  const physical = `physical device ${e.status.physical}`;
  const artifact = e.artifact ? ` artifact sha256 ${e.artifact.sha256.slice(0, 12)}${e.artifact.source === 'reused' ? ' (reused)' : ''}`
    : e.deviceApp ? ` installed app ${e.deviceApp.version ?? '?'} (${e.deviceApp.build ?? '?'}), not built from this commit` : '';
  return `${e.status.overall.toUpperCase()} ${e.commit?.slice(0, 12) ?? 'uncommitted'}: ${code}, ${sim}, ${physical} [${device}]${artifact}`;
}

const LEVELS = { simulator: 0, physical: 1 } as const;
export type DeviceLevel = keyof typeof LEVELS;
const LevelSchema = z.object({ requires: z.enum(['simulator', 'physical']) });

/** The level the request (per-check input) or project configuration asks for, never what the provider reports. */
export function requiredDeviceLevel(input: unknown, providerOptions: unknown): DeviceLevel | null {
  for (const source of [input, providerOptions]) {
    const parsed = LevelSchema.safeParse(source);
    if (parsed.success) return parsed.data.requires;
  }
  return null;
}

/**
 * Why evidence does not establish a pass of `required` on commit `sha`, or null when it does. A pass must be
 * consistent with the device it names: a physical pass needs a physical device, and a simulator never stands in.
 */
export function evidenceProblem(e: DeviceEvidence, sha: string | null, required: DeviceLevel): string | null {
  if (e.commit !== sha) return `it is bound to ${e.commit ?? 'no commit'}, not ${sha}`;
  if (LEVELS[e.requirement] < LEVELS[required]) return `it answers a ${e.requirement} requirement, but this check requires ${required}`;
  if (e.status.physical === 'passed' && e.device?.kind !== 'physical') return `it claims a physical-device pass on ${e.device ? `a ${e.device.kind}` : 'no device'}`;
  if (e.status.simulator === 'passed' && !e.device) return 'it claims a simulator pass without naming a device';
  if (e.status.overall !== 'passed') return e.summary.trim() || `its overall status is ${e.status.overall}`;
  if (required === 'physical' && e.status.physical !== 'passed') return `physical device ${e.status.physical}; a simulator pass does not satisfy a physical-device requirement`;
  if (e.status.physical === 'passed' && !e.artifact && e.deviceApp && !e.deviceApp.installedByRun) {
    return `it tested the copy of ${e.deviceApp.bundleId} already installed on the device${e.deviceApp.version ? ` (${e.deviceApp.version}${e.deviceApp.build ? ` build ${e.deviceApp.build}` : ''})` : ''}, not a build of this commit`;
  }
  if (e.status.physical === 'passed' && e.artifact && (!sha || e.artifact.builtFromCommit !== sha)) {
    return 'the physical-device artifact was not built from this commit; a prebuilt app is smoke evidence only';
  }
  if (required === 'simulator' && e.status.simulator !== 'passed' && e.status.physical !== 'passed') return 'no device check passed';
  return null;
}

const REDACTED = Buffer.from('[redacted]');
const needlesOf = (secrets: string[]) => [...new Set(secrets.filter(Boolean))].map(secret => Buffer.from(secret));

/** Every occurrence of every secret, overlapping and adjacent ones merged: the union scrubFile redacts too. */
function secretSpans(buf: Buffer, needles: Buffer[]): [number, number][] {
  const spans: [number, number][] = [];
  for (const needle of needles) for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + 1)) spans.push([at, at + needle.length]);
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

/** In-memory form of scrubFile: union of all matches, so overlapping secrets never leave a fragment. */
export function redactText(text: string, secrets: string[], tailLimit = text.length): string {
  const needles = needlesOf(secrets);
  const start = Math.max(0, text.length - tailLimit);
  if (!needles.length) return text.slice(start);
  const buf = Buffer.from(text);
  const parts: Buffer[] = [];
  let at = Buffer.byteLength(text.slice(0, start));
  for (const [from, end] of secretSpans(buf, needles)) {
    if (end <= at) continue;
    if (from > at) parts.push(buf.subarray(at, from));
    parts.push(REDACTED);
    at = end;
  }
  parts.push(buf.subarray(at));
  return Buffer.concat(parts).toString('utf8');
}

/**
 * A file or folder name with every identifier removed, by the same union redactText applies to contents. The
 * extension survives when an identifier swallowed it (a device may be named "report.xml"), so the file keeps its type.
 */
export function redactName(name: string, identifiers: string[]): string {
  const safe = redactText(name, identifiers).replaceAll(REDACTED.toString(), 'redacted');
  const extension = extname(name);
  return extension && !safe.endsWith(extension) && redactText(extension, identifiers) === extension ? safe + extension : safe;
}

const carries = (name: string, needles: string[]) => needles.some(needle => needle && name.includes(needle));

/**
 * A path in `dir` for `name`, a name another program wrote, that nothing occupies and that carries none of `needles`:
 * the name itself, or the name with a numeric prefix. The prefix is checked too, since it can complete an identifier.
 * When no form of the name will do, a fixed word and a counter, which say nothing about any value.
 */
export function freePath(dir: string, name: string, needles: string[] = [], taken?: ReadonlySet<string>): string {
  const free = (path: string) => !taken?.has(path) && !lstatSync(path, { throwIfNoEntry: false });
  for (let n = 1; n <= 1000; n++) {
    const candidate = n === 1 ? name : `${n}-${name}`;
    // A replacement can be longer than what it replaces; 255 bytes is the longest name the filesystem takes.
    if (!carries(candidate, needles) && Buffer.byteLength(candidate) <= 255 && free(join(dir, candidate))) return join(dir, candidate);
  }
  for (let n = 1; ; n++) if (free(join(dir, `unnamed_${n}`))) return join(dir, `unnamed_${n}`);
}

/** Values that must not survive in saved evidence: declared credentials and the device's hardware identifiers. */
export interface Redaction { secrets: string[]; identifiers: string[] }
/** A file kept as evidence: where it ended up, and what it was judged to be under its original name. */
export interface KeptFile { path: string; text: boolean; name: string }
export interface Sanitation { kept: KeptFile[]; omitted: DeviceEvidence['omitted']; failures: string[] }
/**
 * `owned`: paths Yardmaster named itself, which are never matched or renamed. `omitted`: labels already given to
 * removed entries, which no kept file may reuse; the pass adds its own.
 */
export interface EvidenceNames { owned: Map<string, unknown>; omitted: Set<string> }

/**
 * Make files under the evidence folder safe to keep. `roots` are files or folders; a missing one is skipped. Every
 * entry, at any depth, is judged once, from its original name and its content, and then handled in this order:
 * 1. Credentials: text is scrubbed; anything else that contains a declared credential is removed and listed as omitted.
 * 2. Identifiers: scrubbed from text (in the same pass as credentials, so overlapping values leave no fragment).
 * 3. Name: unless Yardmaster chose it, one that carries an identifier or credential is replaced by a clean name
 *    nothing occupies.
 * Folders are renamed before their contents are visited, so every recorded path is final. Links are removed without
 * being followed: their targets lie outside the evidence and their target text cannot be scrubbed. An entry that cannot be made safe is removed and listed in `failures`, which the caller must
 * not treat as a pass. Never throws for one entry; nothing replaces another entry.
 */
export function sanitizeEvidence(roots: string[], redaction: Redaction, names: EvidenceNames): Sanitation {
  const out: Sanitation = { kept: [], omitted: [], failures: [] };
  const needles = [...new Set([...redaction.secrets, ...redaction.identifiers].filter(Boolean))];
  const pending = [...roots];
  for (let index = 0; index < pending.length; index++) {
    for (const child of sanitizeEntry(pending[index]!, redaction.secrets, needles, names, out)) pending.push(child);
  }
  return out;
}

/** One entry of sanitizeEvidence; returns a folder's children, under its final path, to visit next. */
function sanitizeEntry(original: string, secrets: string[], needles: string[], names: EvidenceNames, out: Sanitation): string[] {
  let at = original;
  const dir = dirname(at), name = basename(at), owned = names.owned.has(at);
  const unsafe = !owned && carries(name, needles), safe = unsafe ? redactName(name, needles) : name;
  // What the evidence calls this entry if it is removed: never its original name when that carries a value.
  let label = join(dir, unsafe && carries(safe, needles) ? 'unnamed' : safe);
  const remove = (reason: string) => {
    removeEntry(at);
    if (unsafe || names.omitted.has(label)) label = freePath(dir, basename(label), needles, names.omitted);
    names.omitted.add(label);
    names.owned.delete(at);
    out.omitted.push({ path: label, reason });
  };
  const rename = () => {
    if (!unsafe && !names.omitted.has(at)) return at;
    const target = freePath(dir, safe, needles, names.omitted);
    renameSync(at, target);
    return target;
  };
  try {
    const entry = lstatSync(at, { throwIfNoEntry: false });
    if (!entry) return [];
    if (entry.isDirectory()) {
      if (owned) chmodSync(at, 0o700);
      const children = readdirSync(at);
      // A tool may leave a read-only folder (a copied bundle); what is in it still has to be scrubbed and renamed.
      if ((entry.mode & 0o700) !== 0o700) chmodSync(at, 0o700);
      at = rename();
      return children.map(child => join(at, child));
    }
    if (!entry.isFile()) {
      remove(entry.isSymbolicLink() ? 'omitted: a link; links in test output are never followed' : 'omitted: not a regular file or folder');
      return [];
    }
    // Something nobody can read cannot be judged, whatever its name says it is.
    accessSync(at, constants.R_OK);
    const text = isTextFile(at);
    if (text) scrubFile(at, needles);
    else if (fileContainsSecret(at, secrets)) { remove('omitted: contains a declared credential'); return []; }
    at = rename();
    out.kept.push({ path: at, text, name });
  } catch (error) {
    const why = errorCode(error);
    try {
      remove(`removed: could not be made safe (${why})`);
      out.failures.push(`${label} (${why}), removed`);
    } catch (removal) {
      out.failures.push(`${label} (${why}), and removing it failed (${errorCode(removal)})`);
    }
  }
  return [];
}

/** Only the code: a filesystem error's message holds the path, original name included. */
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? 'unknown error';

/** Remove a file or folder, including folders a tool left unreadable or read-only. Throws if anything remains. */
function removeEntry(path: string): void {
  try { rmSync(path, { recursive: true, force: true }); } catch {
    const open = (at: string) => {
      if (!lstatSync(at).isDirectory()) return;
      chmodSync(at, 0o700);
      for (const child of readdirSync(at)) open(join(at, child));
    };
    open(path);
    rmSync(path, { recursive: true, force: true });
  }
  if (lstatSync(path, { throwIfNoEntry: false })) throw Object.assign(new Error('still there'), { code: 'EEXIST' });
}

type Files = DeviceEvidence['files'];

/**
 * The evidence folder of one device run, for both Apple providers. Names Yardmaster chooses are registered here as
 * they are created: fixed words (`tests`, `crashes`, `launch.png`), a configured test name when it carries no value
 * to redact, otherwise the test's position. They hold nothing about the device, so they are never matched or renamed.
 * Every other name was written by another program and is judged by `finish`, the one pass over the whole folder.
 */
export class EvidenceFolder {
  readonly receipt: string;
  readonly omitted: DeviceEvidence['omitted'] = [];
  /** Output that could not be made safe; any entry keeps the run from passing. */
  readonly failures: string[] = [];
  private readonly dir: string;
  private readonly tests: string;
  private readonly crashes: string;
  /** Which folder this is, so one put in its place (or a link) is never taken for it. */
  private readonly identity: { real: string; dev: bigint; ino: bigint };
  private readonly redaction: Redaction;
  private readonly names: { owned: Map<string, Files[number]['kind'] | 'folder'>; omitted: Set<string> };
  /** What the caller keeps here itself (its own receipt, rewritten after the run) is not this run's evidence. */
  private readonly callers: Set<string>;

  /** `redaction` is read at each use, so identifiers can be added as devices are discovered. */
  constructor(dir: string, redaction: Redaction) {
    this.dir = dir;
    this.redaction = redaction;
    this.callers = new Set(readdirSync(dir));
    const real = realpathSync(dir), { dev, ino } = lstatSync(real, { bigint: true });
    this.identity = { real, dev, ino };
    this.receipt = join(dir, 'device-evidence.json');
    this.tests = join(dir, 'tests');
    this.crashes = join(dir, 'crashes');
    // The receipt's path is taken from the start, so a tool's file there is moved aside like any reused name.
    this.names = { owned: new Map([[this.tests, 'folder'], [this.crashes, 'folder']]), omitted: new Set([this.receipt]) };
  }

  private get needles() { return [...this.redaction.secrets, ...this.redaction.identifiers]; }
  /** One pass over both lists: redacting credentials first can break an identifier apart before it is matched. */
  redact(text: string): string { return redactText(text, this.needles); }

  /** A test can move the folder and leave a link or another folder in its place; what is there now is not ours to touch. */
  private assertInPlace(): void {
    const { real, dev, ino } = this.identity;
    const now = lstatSync(real, { bigint: true, throwIfNoEntry: false });
    if (!now?.isDirectory() || now.dev !== dev || now.ino !== ino || realpathSync(this.dir) !== real) {
      throw new Error('the evidence folder was moved or replaced during the run');
    }
  }
  /** A folder inside the evidence folder, never one a link leads to. */
  private folder(path: string): string {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (realpathSync(path) !== join(this.identity.real, relative(this.dir, path))) throw new Error(`a link replaced ${relative(this.dir, path)} in the evidence folder`);
    this.names.owned.set(path, 'folder');
    return path;
  }

  /** A path for a file Yardmaster names with a fixed word; a counter keeps it off anything already there. */
  claim(name: string, kind: Files[number]['kind']): string {
    this.assertInPlace();
    const { name: stem, ext } = parse(name);
    for (let n = 1; ; n++) {
      const path = join(this.dir, n === 1 ? name : `${stem}_${n}${ext}`);
      if (this.names.owned.has(path) || this.names.omitted.has(path) || lstatSync(path, { throwIfNoEntry: false })) continue;
      this.names.owned.set(path, kind);
      return path;
    }
  }
  /** Give up a claimed name nothing was written to, so a tool's later file there is not taken for Yardmaster's. */
  release(path: string): void {
    if (!lstatSync(path, { throwIfNoEntry: false })) this.names.owned.delete(path);
  }
  /** The folder test number `position` writes to. Test names have no underscore, so a position never looks like one. */
  testFolder(name: string, position: number): string {
    this.assertInPlace();
    return this.folder(join(this.folder(this.tests), carries(name, this.needles) ? `test_${position}` : name));
  }
  crashFolder(): string {
    this.assertInPlace();
    return this.folder(this.crashes);
  }
  saveLog(name: string, text: string): string { return this.write(this.claim(name, 'log'), text); }
  saveTestLog(name: string, position: number, text: string): string {
    this.assertInPlace();
    const named = `test-${name}.log`, path = join(this.dir, named);
    const there = lstatSync(path, { throwIfNoEntry: false });
    if (there?.isDirectory()) throw new Error('EISDIR: a directory occupies the device log path');
    if (there || this.names.omitted.has(path) || carries(named, this.needles)) return this.saveLog(`test_${position}.log`, text);
    this.names.owned.set(path, 'log');
    return this.write(path, text);
  }
  private write(path: string, text: string): string {
    writeFileSync(path, this.redact(text), { mode: 0o600, flag: 'wx' });
    return path;
  }

  /** Take a screenshot, retried once; why it is missing, or null when it was kept. */
  async screenshot(name: string, capture: Parameters<typeof captureScreenshot>[1], redact: (text: string) => string, signal?: AbortSignal): Promise<string | null> {
    const path = this.claim(name, 'screenshot');
    const missing = await captureScreenshot(path, capture, file => this.keepScreenshot(file), redact, signal);
    this.release(path);
    return missing;
  }
  /** Judged as soon as it is taken, so the run can say what happened to it. */
  private keepScreenshot(path: string): boolean {
    const folder = lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
    const result = folder ? null : sanitizeEvidence([path], this.redaction, this.names);
    if (!result || result.failures.length) {
      this.discard(path);
      this.failures.push(`${basename(path)} could not be made safe and was excluded from evidence`);
      return false;
    }
    for (const entry of result.omitted) this.omitted.push(entry);
    return result.kept.length > 0;
  }

  /** Remove something that must not outlive the run; what stays behind is reported, never thrown. */
  discard(path: string): void {
    try { removeEntry(path); } catch (error) { this.failures.push(`${basename(path)} could not be removed (${errorCode(error)})`); }
  }

  /**
   * Make everything in the folder safe, however the run ended, and return what to record under its final paths. Runs
   * once, after the last tool has stopped. The recording limits apply here, after every file was made safe.
   */
  finish(checks: DeviceEvidence['checks']): Files {
    let entries: string[] = [];
    try {
      this.assertInPlace();
      chmodSync(this.dir, 0o700);
      this.moveAside(this.receipt);
      const there = new Set(readdirSync(this.dir));
      // The caller replaces its own files after the run, which works only while each is a plain file under its exact name.
      const callers = [...this.callers].filter(name => {
        const file = lstatSync(join(this.dir, name), { throwIfNoEntry: false })?.isFile() && there.has(name);
        if (!file) this.moveAside(join(this.dir, name));
        return file;
      });
      entries = readdirSync(this.dir).filter(name => !callers.includes(name)).map(name => join(this.dir, name));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      this.failures.push(code ? `the evidence folder could not be read (${code})` : (error as Error).message);
    }
    const { kept, omitted, failures } = sanitizeEvidence(entries, this.redaction, this.names);
    // Added one by one: a tool can leave more entries than one call takes arguments.
    for (const entry of omitted) this.omitted.push(entry);
    for (const failure of failures) this.failures.push(failure);
    // Where letter case does not matter, a later file can answer to a label under another spelling.
    for (const entry of this.omitted) {
      if (!entries.length || !lstatSync(entry.path, { throwIfNoEntry: false })) continue;
      entry.path = freePath(dirname(entry.path), basename(entry.path), this.needles, this.names.omitted);
      this.names.omitted.add(entry.path);
    }
    type Listed = Omit<Files[number], 'sha256'>;
    const own: Listed[] = [], crashes: Listed[] = [], tests: Listed[] = [], other: Listed[] = [];
    for (const { path, text, name } of kept) {
      const kind = this.names.owned.get(path), parts = relative(this.dir, path).split(sep);
      if (kind && kind !== 'folder') own.push({ path, kind });
      else if (parts[0] === 'crashes') crashes.push({ path, kind: 'log' });
      else if (parts.length > 8) continue;
      else if (parts[0] === 'tests') tests.push({ path, kind: /\.(png|jpe?g|heic)$/i.test(name) ? 'screenshot' : 'report' });
      else other.push({ path, kind: text ? 'log' : 'report' });
    }
    // A later test can remove or replace an earlier log.
    for (const check of checks) if (check.log && !own.some(file => file.path === check.log)) check.log = null;
    return [...own, ...crashes, ...[...tests, ...other].slice(0, 80)].slice(0, 100).flatMap(file => {
      try { return [{ ...file, sha256: fileSha256(file.path) }]; } catch (error) {
        this.failures.push(`${file.path} could not be hashed (${errorCode(error)}) and is not listed`);
        return [];
      }
    });
  }

  /** Move whatever has a name that must be free, by any spelling the file system takes for it, to one nothing has. */
  private moveAside(path: string): void {
    const there = lstatSync(path, { throwIfNoEntry: false });
    if (!there) return;
    try {
      if (there.isDirectory()) chmodSync(path, 0o700);
      renameSync(path, freePath(this.dir, redactName(basename(path), this.needles), this.needles, this.names.omitted));
    } catch (error) { this.failures.push(`${basename(path)} is in the way and could not be moved (${errorCode(error)})`); }
  }

  /** For the summary, or empty when everything was kept safely. */
  get note(): string {
    const count = this.failures.length;
    return count ? ` Some output could not be made safe (${count} ${count === 1 ? 'entry' : 'entries'}). ${this.failures[0]}.` : '';
  }

  /**
   * Write the record and return its path. When it cannot be written there is none, and the record itself (which the
   * caller still returns) says so and is no longer a pass; what its checks found stays.
   */
  saveReceipt(evidence: DeviceEvidence): string[] {
    try {
      this.assertInPlace();
      writeFileSync(this.receipt, JSON.stringify(evidence, null, 2), { mode: 0o600, flag: 'wx' });
      return [this.receipt];
    } catch (error) {
      const { status } = evidence;
      if (status.simulator === 'passed') status.simulator = 'unknown';
      if (status.physical === 'passed') status.physical = 'unknown';
      if (status.overall === 'passed') status.overall = 'unknown';
      const why = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      evidence.summary = `The evidence record could not be saved (${why}), so this run cannot pass. ${evidence.summary}`.slice(0, 2000);
      return [];
    }
  }
}

/**
 * Replace every occurrence of the given secrets in a file of any size, streaming in chunks. Overlapping and adjacent
 * matches form one redacted run (union of all matches). Memory is one chunk plus the longest secret, and a coverage
 * mask of the same size: only the last (longest - 1) bytes are carried, since a match starting there may continue
 * in the next chunk. A run still open at that point is kept as a position (`coveredUntil`), not as bytes, so a long
 * stretch of overlapping matches is redacted as it streams. Returns whether anything was replaced.
 */
export function scrubFile(file: string, secrets: string[], chunkBytes = 1024 * 1024): boolean {
  const needles = needlesOf(secrets);
  if (!needles.length) return false;
  const keep = Math.max(...needles.map(n => n.length)) - 1;
  // Named apart from the file, whose own name may carry a value or leave no room for a suffix.
  const temp = join(dirname(file), `.scrub-${randomUUID()}`);
  const input = openSync(file, 'r');
  let output: number;
  // Exclusive: an entry that already has the temporary copy's name is never overwritten.
  try { output = openSync(temp, 'wx', 0o600); } catch (error) { closeSync(input); throw error; }
  let changed = false, complete = false;
  try {
    const chunk = Buffer.alloc(Math.max(1, chunkBytes));
    let carry = Buffer.alloc(0);
    let base = 0;            // stream offset of buf[0]
    let coveredUntil = 0;    // end of the furthest match seen (stream offset); may reach into the carried tail
    let inRun = false;       // the byte before `base` was redacted, so the current run's marker is already written
    for (;;) {
      const n = readSync(input, chunk, 0, chunk.length, null);
      const buf = Buffer.concat([carry, chunk.subarray(0, n)]);
      const last = n === 0;
      const settled = last ? buf.length : Math.max(0, buf.length - keep);
      const mask = new Uint8Array(buf.length);
      if (coveredUntil > base) mask.fill(1, 0, Math.min(buf.length, coveredUntil - base));
      // Matches starting in the settled part lie wholly in `buf`; later ones are found again from the carried tail.
      for (const needle of needles) {
        let filled = 0;
        for (let at = buf.indexOf(needle); at >= 0 && at < settled; at = buf.indexOf(needle, at + 1)) {
          const end = at + needle.length;
          mask.fill(1, Math.max(at, filled), end);
          filled = end;
          coveredUntil = Math.max(coveredUntil, base + end);
        }
      }
      for (let i = 0; i < settled;) {
        const run = mask.indexOf(1, i);
        const plainEnd = run < 0 || run > settled ? settled : run;
        if (plainEnd > i) { writeSync(output, buf.subarray(i, plainEnd)); inRun = false; i = plainEnd; continue; }
        const stop = mask.indexOf(0, i);
        const runEnd = stop < 0 || stop > settled ? settled : stop;
        if (!inRun) { writeSync(output, REDACTED); changed = true; }
        inRun = true;
        i = runEnd;
      }
      if (last) break;
      carry = Buffer.from(buf.subarray(settled));
      base += settled;
    }
    if (changed) renameSync(temp, file);
    complete = true;
  } finally {
    closeSync(input); closeSync(output);
    // The temporary copy holds part of the file's content; it never outlives a failed scrub.
    if (!complete || !changed) rmSync(temp, { force: true });
  }
  return changed;
}

/** Whether any secret occurs in the file, streaming with an overlap so a match across chunks is found. */
export function fileContainsSecret(file: string, secrets: string[], chunkBytes = 1024 * 1024): boolean {
  const needles = needlesOf(secrets);
  if (!needles.length) return false;
  const keep = Math.max(...needles.map(n => n.length)) - 1;
  const input = openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(Math.max(1, chunkBytes));
    let carry = Buffer.alloc(0);
    for (;;) {
      const n = readSync(input, chunk, 0, chunk.length, null);
      if (n === 0) return false;
      const buf = Buffer.concat([carry, chunk.subarray(0, n)]);
      if (needles.some(needle => buf.includes(needle))) return true;
      carry = Buffer.from(buf.subarray(Math.max(0, buf.length - keep)));
    }
  } finally { closeSync(input); }
}

const TEXT_EXTENSIONS = /\.(txt|log|out|err|xml|json|jsonl|html?|csv|tsv|md|ya?ml|tap|junit|plist|ips|crash)$/i;
/**
 * Only files confidently identified as text are rewritten: an allowlisted text extension, valid UTF-8 across the
 * whole file and no NUL byte. Anything else (PNGs, protobuf reports, archives) would be corrupted by substitution.
 */
export function isTextFile(file: string, chunkBytes = 1024 * 1024): boolean {
  if (!TEXT_EXTENSIONS.test(file)) return false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const fd = openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(chunkBytes);
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) { decoder.decode(); return true; }
      const part = chunk.subarray(0, n);
      if (part.includes(0)) return false;
      decoder.decode(part, { stream: true });
    }
  } catch { return false; } finally { closeSync(fd); }
}
