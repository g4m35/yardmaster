import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod/v4';
import { inSea } from '../assets.ts';
import { cleanEnv } from '../proc.ts';
import { paths } from '../paths.ts';
import { readT3Overview } from '../t3-overview.ts';
import { t3ActionState, type T3Overview } from '../t3-overview-types.ts';
import type { ChatApp, ChatSection, ChatSourceStatus, PortfolioChat } from '../portfolio-types.ts';
import { CHAT_LIMIT, type RawChat, type ReaderResult } from './chat-readers.ts';
import type { ChatRequest } from './chat-child.ts';
import { isInside } from './roots.ts';
import type { PortfolioConfig } from './config.ts';

/** The page shows the text before "Setting name:" and keeps the setting behind Details (see roots.ts REFUSED). */
export const CHATS_OFF = 'Chat reading is off. Turn it on in the Yardmaster settings to see chat titles and activity. Setting name: portfolio.chats.enabled';
export const READER_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const LABEL: Record<ChatApp, string> = { codex: 'Codex', t3: 'T3 Code' };

// ---------------- the reader process ----------------

/** How to start the chat reader: a hidden command in the standalone binary, a small entry file otherwise. */
export function readerCommand(): string[] {
  if (inSea) return [process.execPath, '__portfolio-chats'];
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return [process.execPath, fileURLToPath(new URL(`./chat-reader-main${ext}`, import.meta.url))];
}

const RawChatSchema = z.object({
  id: z.string().min(1).max(512),
  app: z.enum(['codex', 't3']),
  title: z.string().max(400),
  state: z.enum(['working', 'needs_you', 'idle', 'error']),
  updatedAt: z.number().nullable(),
  cwd: z.string().nullable(),
  repo: z.string().nullable(),
});
const AnswerSchema = z.object({
  pid: z.number().int().positive(),
  result: z.discriminatedUnion('state', [
    z.object({ state: z.literal('ready'), chats: z.array(RawChatSchema).max(CHAT_LIMIT) }),
    z.object({ state: z.literal('missing') }),
    z.object({ state: z.literal('error'), message: z.string().max(400) }),
  ]),
});
export type ReaderAnswer = { pid: number | null; result: ReaderResult };

/**
 * Runs one read in a separate process with a hard time limit, so a large or locked database can never stall the hub.
 * The process gets a cleaned environment (no tokens) and is stopped by its own handle, never by a name pattern.
 */
export function runChatReader(request: ChatRequest, opts: { command?: string[]; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ReaderAnswer> {
  const [cmd, ...args] = opts.command ?? readerCommand();
  const label = LABEL[request.app];
  const failed = (message: string): ReaderAnswer => ({ pid: null, result: { state: 'error', message } });
  const shutdown = `Reading the ${label} chats was stopped because Yardmaster is shutting down.`;
  if (opts.signal?.aborted) return Promise.resolve(failed(shutdown));
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const child = spawn(cmd!, args, { stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnv(), windowsHide: true });
    const finish = (answer: ReaderAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', stop);
      resolve(answer);
    };
    const stop = () => {
      child.kill('SIGKILL');
      finish(failed(shutdown));
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(failed(`Reading the ${label} chats took too long and was stopped. It is tried again shortly.`));
    }, opts.timeoutMs ?? READER_TIMEOUT_MS);
    opts.signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        finish(failed(`The ${label} chat reader answered with too much data and was stopped.`));
      } else chunks.push(chunk);
    });
    child.on('error', () => finish(failed(`The ${label} chat reader could not start.`)));
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) return finish(failed(`The ${label} chat reader stopped unexpectedly.`));
      try {
        finish(AnswerSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      } catch {
        finish(failed(`The ${label} chat reader gave an answer Yardmaster could not use.`));
      }
    });
    // A reader that exits before reading its request makes this write fail; the close handler reports that run.
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(request));
  });
}

// ---------------- matching ----------------

export interface MatchTarget {
  id: string;
  repo: string | null;
  path: string | null;
}

const repoKey = (repo: string | null) => repo?.trim().toLowerCase() || null;

/** The exact GitHub repository decides first, then the deepest listed folder that contains the chat's folder. */
export function matchChat(chat: { repo: string | null; cwd: string | null }, targets: readonly MatchTarget[]): Pick<PortfolioChat, 'projectId' | 'matchedBy'> {
  const depth = (t: MatchTarget) => (t.path && chat.cwd && isInside(t.path, chat.cwd) ? t.path.length : -1);
  const deepest = (list: readonly MatchTarget[]) => list.reduce<MatchTarget | null>((best, t) => (!best || depth(t) > depth(best) ? t : best), null);
  const key = repoKey(chat.repo);
  const sameRepo = key ? targets.filter((t) => repoKey(t.repo) === key) : [];
  if (sameRepo.length) return { projectId: deepest(sameRepo)!.id, matchedBy: 'repo' };
  const byFolder = deepest(targets.filter((t) => depth(t) >= 0));
  return byFolder ? { projectId: byFolder.id, matchedBy: 'folder' } : { projectId: null, matchedBy: null };
}

// ---------------- the cached snapshot and its poller ----------------

export interface ChatSnapshot {
  /** When the read started: the time the data describes. */
  fetchedAt: number;
  /** When the read finished, for deciding whether the snapshot is still current. */
  takenAt: number;
  results: Record<ChatApp, ReaderResult>;
  overview: T3Overview | null;
}

export interface ChatServiceOptions {
  codexFile?: string;
  t3File?: string;
  overviewFile?: string;
  now?: () => number;
  intervalMs?: number;
  demandWindowMs?: number;
  timeoutMs?: number;
  /** The reader process to start (tests); the hub's own reader otherwise. */
  readerCommand?: string[];
  read?: (request: ChatRequest) => Promise<ReaderAnswer>;
}

export function defaultChatFiles(home = homedir(), env: NodeJS.ProcessEnv = process.env): { codex: string; t3: string } {
  const t3Dir = join(home, '.t3', 'userdata');
  const v2 = join(t3Dir, 'statev2.sqlite');
  return {
    codex: join(env.CODEX_HOME || join(home, '.codex'), 'state_5.sqlite'),
    t3: existsSync(v2) ? v2 : join(t3Dir, 'state.sqlite'),
  };
}

/**
 * Keeps a snapshot of recent chats. Reads happen on a timer, at most every 15 seconds and only while a page asked within
 * the last 2 minutes; a request only records that it asked and reads the snapshot, so it never waits on a database.
 */
export class ChatService {
  private readonly opts: ChatServiceOptions;
  private readonly now: () => number;
  private snapshot: ChatSnapshot | null = null;
  private lastAsked = 0;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly abort = new AbortController();

  constructor(opts: ChatServiceOptions = {}) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  demand(): void {
    this.lastAsked = this.now();
    if (!this.timer && !this.running && !this.stopped) this.schedule(0);
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped || this.now() - this.lastAsked > (this.opts.demandWindowMs ?? 120_000)) return;
      this.running = this.refresh().finally(() => {
        this.running = null;
        if (!this.stopped) this.schedule(this.opts.intervalMs ?? 15_000);
      });
    }, delay);
    this.timer.unref();
  }

  /** One read of both apps. Never throws: each app's failure is part of the snapshot. */
  async refresh(): Promise<void> {
    const files = { ...defaultChatFiles(), ...(this.opts.codexFile ? { codex: this.opts.codexFile } : {}), ...(this.opts.t3File ? { t3: this.opts.t3File } : {}) };
    const now = this.now();
    const read = this.opts.read ?? ((request: ChatRequest) =>
      runChatReader(request, { command: this.opts.readerCommand, timeoutMs: this.opts.timeoutMs, signal: this.abort.signal }));
    const [codex, t3, overview] = await Promise.all([
      read({ app: 'codex', file: files.codex, now, limit: CHAT_LIMIT }),
      read({ app: 't3', file: files.t3, now, limit: CHAT_LIMIT }),
      readT3Overview(this.opts.overviewFile ?? join(paths.home(), 't3-overview.json'), now),
    ]);
    this.snapshot = { fetchedAt: now, takenAt: this.now(), results: { codex: codex.result, t3: t3.result }, overview };
  }

  /** Waits for a read in progress (tests and shutdown). */
  async settled(): Promise<void> {
    await this.running;
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  view(config: PortfolioConfig['chats'], targets: readonly MatchTarget[], projectId?: string): ChatSection {
    if (!config.enabled) return { state: 'off', reason: CHATS_OFF };
    this.demand();
    const snapshot = this.snapshot;
    // While pages keep asking, a new snapshot lands within one interval plus one read. An older one means nobody asked
    // for a while and the poller stopped: it could say a chat needs you after it was answered, so it is not shown.
    const current = (this.opts.intervalMs ?? 15_000) + (this.opts.timeoutMs ?? READER_TIMEOUT_MS);
    if (!snapshot || this.now() - snapshot.takenAt > current) return { state: 'loading' };
    const enrich = enrichment(snapshot.overview);
    const sources = {} as Record<ChatApp, ChatSourceStatus>;
    const chats: PortfolioChat[] = [];
    for (const app of ['codex', 't3'] as const) {
      const result = snapshot.results[app];
      sources[app] = result.state === 'ready' ? { state: 'ready', count: result.chats.length } : result;
      if (result.state !== 'ready') continue;
      for (const raw of result.chats) {
        const chat = publicChat(raw, targets, enrich);
        if (projectId ? chat.projectId === projectId : chat.projectId !== null || config.includeUnmatched) chats.push(chat);
      }
    }
    const errors = Object.values(sources).filter((s): s is Extract<ChatSourceStatus, { state: 'error' }> => s.state === 'error');
    if (errors.length && Object.values(sources).every((s) => s.state !== 'ready')) {
      return { state: 'error', message: errors.map((e) => e.message).join(' ') };
    }
    chats.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return { state: 'ready', fetchedAt: snapshot.fetchedAt, chats, sources, includesUnmatched: !projectId && config.includeUnmatched };
  }
}

type Enrichment = Map<string, Pick<PortfolioChat, 'goal' | 'nextAction' | 'blocker' | 'actionState' | 'openUrl'>>;

/** Only a fresh T3 overview adds goals and next steps; a stale one could describe work that has moved on. */
function enrichment(overview: T3Overview | null): Enrichment {
  const out: Enrichment = new Map();
  if (overview?.state !== 'ready') return out;
  const actions = new Map(overview.nextActions.map((a) => [a.threadId, a] as const));
  for (const thread of overview.threads) {
    const action = actions.get(thread.id);
    out.set(thread.id, {
      openUrl: thread.link,
      goal: action?.goal ?? null,
      nextAction: action?.nextAction ?? null,
      blocker: action?.blocker ?? null,
      actionState: t3ActionState(thread, action),
    });
  }
  return out;
}

function publicChat(raw: RawChat, targets: readonly MatchTarget[], enrich: Enrichment): PortfolioChat {
  const base: PortfolioChat = {
    id: raw.id, app: raw.app, title: raw.title, state: raw.state, updatedAt: raw.updatedAt,
    ...matchChat(raw, targets),
    openUrl: raw.app === 'codex' ? `codex://threads/${encodeURIComponent(raw.id)}` : null,
  };
  const extra = raw.app === 't3' ? enrich.get(raw.id) : undefined;
  return extra ? { ...base, ...extra } : base;
}
