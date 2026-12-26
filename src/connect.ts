import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import * as z from 'zod/v4';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { run, which } from './proc.ts';
import { inSea, readAsset } from './assets.ts';
import { AGENTS_MD, INSTALL_CLI, QUICK_CLI, agentPrompt } from './onboarding-text.ts';
import type { AgentConnectionState, ConnectActionResult, OnboardingAgentId, OnboardingSnippets } from './onboarding-types.ts';

/** How agents should launch us: absolute paths, so it works regardless of the agent's PATH. */
export function selfCommand(): string[] {
  if (inSea) return [process.execPath];
  const cli = fileURLToPath(new URL('./cli' + (import.meta.url.endsWith('.ts') ? '.ts' : '.js'), import.meta.url));
  return [process.execPath, cli];
}

/** Whether a program is this install, followed through links such as the ones npm makes. */
export function isThisInstall(program: string): boolean {
  try {
    return realpathSync(program) === realpathSync(selfCommand().at(-1)!);
  } catch {
    return false;
  }
}

/** How to type this command in a shell here: `ym` when that runs this install, else its full path. Another program, or an older install, can own the name. */
export function ymCommand(): string {
  const found = which('ym');
  return found && isThisInstall(found) ? 'ym' : selfCommand().map(shQuote).join(' ');
}

export interface ConnectStep {
  agent: string;
  action: string;
  file?: string;
  command?: string[];
  skipped?: string;
}

/** Returns whether the file changed. An unchanged file is not rewritten, so its backup keeps the state before Yardmaster. */
function backupAndWriteJson(file: string, update: (cfg: Record<string, unknown>) => void): boolean {
  let cfg: Record<string, unknown> = {};
  if (existsSync(file)) {
    const raw = readFileSync(file, 'utf8');
    try {
      cfg = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      throw new Error(`${file} is not plain JSON (comments?). Add the yardmaster MCP server by hand; see "ym connect --dry-run".`);
    }
  }
  const before = JSON.stringify(cfg);
  update(cfg);
  if (JSON.stringify(cfg) === before) return false;
  if (existsSync(file)) copyFileSync(file, `${file}.yardmaster-backup`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  return true;
}

function mcpServersJson(file: string, agent: string, cmd: string[]): ConnectStep {
  return {
    agent,
    action: `add "yardmaster" to mcpServers in ${file}`,
    file,
    command: cmd,
  };
}

export function connectPlan(agents: string[]): ConnectStep[] {
  const cmd = [...selfCommand(), 'mcp'];
  const steps: ConnectStep[] = [];
  for (const agent of agents) {
    switch (agent) {
      case 'claude':
        steps.push(which('claude') ? { agent, action: 'register MCP server (user scope)', command: ['claude', 'mcp', 'add', 'yardmaster', '-s', 'user', '--', ...cmd] } : { agent, action: '', skipped: 'Claude Code is not installed' });
        break;
      case 'codex':
        steps.push(which('codex') ? { agent, action: 'register MCP server', command: ['codex', 'mcp', 'add', 'yardmaster', '--', ...cmd] } : { agent, action: '', skipped: 'Codex CLI is not installed' });
        break;
      case 'cursor':
        steps.push(mcpServersJson(join(homedir(), '.cursor', 'mcp.json'), agent, cmd));
        break;
      case 'gemini':
        steps.push(mcpServersJson(join(homedir(), '.gemini', 'settings.json'), agent, cmd));
        break;
      case 'opencode':
        steps.push({ agent, action: `add "yardmaster" to mcp in ~/.config/opencode/opencode.json`, file: join(homedir(), '.config', 'opencode', 'opencode.json'), command: cmd });
        break;
      default:
        steps.push({ agent, action: '', skipped: `Yardmaster cannot connect "${agent}" by itself` });
    }
  }
  return steps;
}

type Entry = Record<string, unknown>;

/** The entry an agent keeps for Yardmaster in its JSON settings, or null. */
function jsonEntry(file: string, key: 'mcpServers' | 'mcp' = 'mcpServers'): Entry | null {
  const entry = z.record(z.string(), z.unknown()).safeParse((readJsonSafe(file)?.[key] as Entry | undefined)?.yardmaster);
  return entry.success ? entry.data : null;
}

/** The command an agent has registered for Yardmaster's tools, or null when it has none that can be read. */
function registeredCommand(agent: OnboardingAgentId, home = homedir()): string[] | null {
  if (agent === 'codex') {
    const file = codexConfig(home);
    return existsSync(file) ? codexCommand(readFileSync(file, 'utf8')) : null;
  }
  const file = agent === 'claude' ? claudeConfig(home) : join(home, { cursor: '.cursor/mcp.json', gemini: '.gemini/settings.json', opencode: '.config/opencode/opencode.json' }[agent]);
  const entry = ServerEntry.safeParse(jsonEntry(file, agent === 'opencode' ? 'mcp' : 'mcpServers'));
  return entry.success ? [entry.data.command, entry.data.args ?? []].flat() : null;
}

const ServerEntry = z.object({ command: z.union([z.string(), z.array(z.string())]), args: z.array(z.string()).optional() });

/** What a person added to an entry, such as env or a timeout. How to reach another kind of server does not carry over. */
function keptSettings(entry: Entry | null): Entry {
  return Object.fromEntries(Object.entries(entry ?? {}).filter(([name, value]) => (name === 'type' ? value === 'stdio' : !['url', 'httpUrl', 'serverUrl', 'headers'].includes(name))));
}

const codexConfig = (home = homedir()) => join(home, '.codex', 'config.toml');

const TOML_STRING = `"(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'`;
const CODEX_TABLE = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:yardmaster|"yardmaster"|'yardmaster')[ \t]*\][ \t]*(?:#.*)?\r?$/m;
const CODEX_COMMAND = new RegExp(`^([ \\t]*command[ \\t]*=[ \\t]*)(${TOML_STRING})(?=[ \\t]*(?:#.*)?\\r?$)`, 'm');
const CODEX_ARGS = new RegExp(`^([ \\t]*args[ \\t]*=[ \\t]*)(\\[(?:[^\\]"'#]|${TOML_STRING}|#.*)*\\])(?=[ \\t]*(?:#.*)?\\r?$)`, 'm');

/** Where Codex's own table for Yardmaster starts and ends in its settings, or null when it is written another way. */
function codexTable(text: string): { start: number; end: number } | null {
  const header = CODEX_TABLE.exec(text);
  if (!header) return null;
  const start = header.index + header[0].length;
  const next = /^[ \t]*\[/m.exec(text.slice(start));
  return { start, end: next ? start + next.index : text.length };
}

const tomlStrings = (value: string) => [...value.replace(new RegExp(`(${TOML_STRING})|#.*`, 'g'), '$1').matchAll(new RegExp(TOML_STRING, 'g'))]
  .map(([word]) => (word.startsWith("'") ? word.slice(1, -1) : JSON.parse(word) as string));

function codexCommand(text: string): string[] | null {
  const at = codexTable(text);
  const table = at ? text.slice(at.start, at.end) : '';
  const command = CODEX_COMMAND.exec(table)?.[2];
  if (!command) return null;
  try {
    return [command, CODEX_ARGS.exec(table)?.[2] ?? ''].flatMap(tomlStrings);
  } catch {
    return null; // An escape that only TOML has.
  }
}

/** Codex's settings with only Yardmaster's command replaced, or null when the entry is not one this can read. */
function withCodexCommand(text: string, [program, ...args]: string[]): string | null {
  const at = codexTable(text);
  const table = at ? text.slice(at.start, at.end) : '';
  if (!at || !CODEX_COMMAND.test(table)) return null;
  const argLine = JSON.stringify(args);
  const hasArgs = CODEX_ARGS.test(table);
  if (!hasArgs && /^[ \t]*["']?args\b/m.test(table)) return null;
  const next = table.replace(CODEX_COMMAND, (_, key: string) => `${key}${JSON.stringify(program)}${hasArgs ? '' : `\nargs = ${argLine}`}`)
    .replace(CODEX_ARGS, (_, key: string) => `${key}${argLine}`);
  const out = text.slice(0, at.start) + next + text.slice(at.end);
  return isDeepStrictEqual(codexCommand(out), [program, ...args]) ? out : null;
}

/** Replaces a client's own settings file in one step, because the client may read or write it at any time. */
function replaceFile(file: string, text: string): void {
  const target = existsSync(file) ? realpathSync(file) : file;
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
  const next = `${target}.yardmaster-${process.pid}`;
  writeFileSync(next, text, { mode });
  renameSync(next, target);
}

/** Runs a client's command. A client that cannot run at all counts as one that failed. */
const client = (cmd: string, args: string[], input?: string) => run(cmd, args, { timeoutMs: 30_000, ...(input === undefined ? {} : { input }) })
  .catch((err: Error) => ({ code: 1, stdout: '', stderr: err.message }));

const BACK = 'The earlier registration is back, so nothing changed';

/** The last line a failed client printed, without the values of the entry's settings, which can be secret. */
function clientError(r: { stdout: string; stderr: string }, name: string, entry: Entry | null): string {
  const values = [entry?.env, entry?.headers].flatMap((group) => Object.values(group ?? {})).filter((v): v is string => typeof v === 'string' && v.length > 3);
  const line = (r.stderr || r.stdout).trim().split('\n').pop()?.replace(/\.$/, '') || `${name} mcp add failed`;
  return values.reduce((text, value) => text.replaceAll(value, '...'), line);
}

/** Claude Code keeps its registrations in CLAUDE_CONFIG_DIR when that is set. */
const claudeConfig = (home = homedir()) => join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json');

/** Writes the entry through Claude Code, on standard input so that no value shows in a process list. */
const claudeAddJson = (entry: Entry) => client('claude', ['mcp', 'add-json', 'yardmaster', '-', '-s', 'user'], JSON.stringify(entry));

/** For what Claude Code's command did not take: puts the entry in its file, and leaves everything else there alone. */
function writeClaudeEntry(entry: Entry): void {
  const cfg = readJsonSafe(claudeConfig());
  if (!cfg && existsSync(claudeConfig())) throw new Error(`${claudeConfig()} is not plain JSON`);
  replaceFile(claudeConfig(), JSON.stringify({ ...cfg, mcpServers: { ...(cfg?.mcpServers as Entry | undefined), yardmaster: entry } }, null, 2));
}

/** Claude Code does not replace a registration, so the earlier one is removed first and put back when adding fails. */
async function registerClaude(add: string[], [program, ...args]: string[]): Promise<string> {
  const earlier = jsonEntry(claudeConfig());
  await client('claude', ['mcp', 'remove', 'yardmaster', '-s', 'user']);
  const { env, ...kept } = keptSettings(earlier);
  const entry: Entry = { ...kept, type: 'stdio', command: program, args, ...(env && Object.keys(env).length ? { env } : {}) };
  const hasMore = Object.keys(entry).length > 3;
  let r = hasMore ? await claudeAddJson(entry) : null;
  // Older versions do not read the entry from standard input.
  if (r?.code !== 0) r = await client('claude', add);
  if (r.code === 0) {
    if (hasMore && !isDeepStrictEqual(jsonEntry(claudeConfig()), entry)) writeClaudeEntry(entry);
    return 'Connected';
  }
  const reason = clientError(r, 'claude', earlier);
  if (!earlier) throw new Error(reason);
  await claudeAddJson(earlier);
  if (!isDeepStrictEqual(jsonEntry(claudeConfig()), earlier)) writeClaudeEntry(earlier);
  throw new Error(`${reason}. ${BACK}`);
}

/** Codex's command drops every other setting of an entry it replaces, so an entry that can be read is changed in place. */
async function registerCodex(add: string[], wanted: string[]): Promise<string> {
  const file = codexConfig(), copy = `${file}.yardmaster-backup`;
  const earlier = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const edited = earlier && withCodexCommand(earlier, wanted);
  if (earlier !== null) copyFileSync(file, copy);
  if (edited) {
    replaceFile(file, edited);
    return 'Connected';
  }
  await client('codex', ['mcp', 'remove', 'yardmaster']);
  const r = await client('codex', add);
  if (r.code === 0) return earlier?.includes('yardmaster') ? `Connected. If the earlier entry had other settings, they are in ${copy}` : 'Connected';
  const lost = earlier !== null && (!existsSync(file) || readFileSync(file, 'utf8') !== earlier);
  if (lost) replaceFile(file, earlier);
  throw new Error(`${clientError(r, 'codex', null)}${lost ? `. ${BACK}` : ''}`);
}

const ALREADY = { detail: 'Already connected', changed: [] };

/** Registers one agent, unless it already has this command. */
async function applyStep(step: ConnectStep): Promise<{ detail: string; changed: string[] }> {
  const command = step.command!;
  if (step.agent === 'claude' || step.agent === 'codex') {
    const wanted = command.slice(command.indexOf('--') + 1);
    if (isDeepStrictEqual(registeredCommand(step.agent), wanted)) return ALREADY;
    return step.agent === 'claude' ? { detail: await registerClaude(command.slice(1), wanted), changed: [claudeConfig()] }
      : { detail: await registerCodex(command.slice(1), wanted), changed: [codexConfig()] };
  }
  const changed = backupAndWriteJson(step.file!, (cfg) => {
    const key = step.agent === 'opencode' ? 'mcp' : 'mcpServers';
    const servers = (cfg[key] ?? {}) as Entry;
    const kept = keptSettings(jsonEntry(step.file!, key));
    servers.yardmaster = step.agent === 'opencode' ? { ...kept, type: 'local', command, enabled: true } : { ...kept, command: command[0], args: command.slice(1) };
    cfg[key] = servers;
    if (step.agent === 'opencode') cfg.$schema ??= 'https://opencode.ai/config.json';
  });
  return changed ? { detail: 'Connected', changed: [step.file!] } : ALREADY;
}

export function shQuote(p: string): string {
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command an agent runs for a hook. Two speed tricks, because hooks run on every prompt and edit:
 * - a shell guard exits immediately (a few ms, no Node startup) when there is no Yardmaster hub for this folder;
 * - otherwise a small dedicated entry loads only the hook code, not the whole CLI.
 */
export function hookCommand(event: string): string {
  const home = process.env.YARDMASTER_HOME ? shQuote(process.env.YARDMASTER_HOME) : '"$HOME/.yardmaster"';
  const target = inSea ? [process.execPath, 'hook', event] : [process.execPath, hookEntry(), event];
  // In plain POSIX sh: skip Yardmaster's own background agents, and run only inside managed repos of a hub here or of
  // one this computer joined.
  const nothingHere = `[ -f ${home}/hub.json ] || [ -d ${home}/worker-credentials ] || exit 0`;
  const guard = [
    `[ -z "\${YARDMASTER_TASK_ID:-}" ] || exit 0`,
    `if [ -z "\${YARDMASTER_HUB:-}" ]; then ${nothingHere}; ok=; d="$(pwd -P)"; [ -f ${home}/roots ] && while IFS= read -r p; do case "$d/" in "$p"/*) ok=1; break;; esac; done < ${home}/roots; [ -n "$ok" ] || exit 0; fi`,
  ].join('; ');
  return `${guard}; exec ${target.map(shQuote).join(' ')}`;
}

function hookEntry(): string {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL(`./hook-main${ext}`, import.meta.url));
}

export function hookPlan(agent: 'claude' | 'codex'): { file: string; hooks: Record<string, unknown[]> } {
  const edit = agent === 'claude' ? 'Edit|Write|MultiEdit|NotebookEdit' : 'Edit|Write|apply_patch|file_change';
  const h = (event: string, timeout: number) => ({ type: 'command', command: hookCommand(event), timeout });
  return {
    file: agent === 'claude' ? join(homedir(), '.claude', 'settings.json') : join(homedir(), '.codex', 'hooks.json'),
    hooks: {
      SessionStart: [{ matcher: 'startup|resume|clear|compact', hooks: [h('session-start', 10)] }],
      UserPromptSubmit: [{ hooks: [h('prompt', 5)] }],
      PreToolUse: [{ matcher: edit, hooks: [h('pre-edit', 10)] }],
      // Reserving the file just edited doesn't need to hold the agent up.
      PostToolUse: [{ matcher: edit, hooks: [{ ...h('post-edit', 10), async: true }] }],
    },
  };
}

const HOOK_EVENT = '(?:session-start|prompt|pre-edit|post-edit|claude-pretool)';
const OUR_HOOK = new RegExp(
  `(?:(?:^|[\\s"'])(?:\\S*yardmaster\\S*|\\S*cli\\.(?:js|ts)["']?|\\S*\\/ym["']?|ym)\\s+hook\\s+${HOOK_EVENT}|\\S*hook-main\\.(?:js|ts)["']?\\s+${HOOK_EVENT})["']?\\s*$`,
);

/** A hook group is ours if every command in it is a Yardmaster hook command (npm, source, or standalone install). */
export function isOurHookGroup(group: unknown): boolean {
  const hooks = (group as { hooks?: { command?: unknown }[] })?.hooks;
  return Array.isArray(hooks) && hooks.length > 0 && hooks.every((h) => typeof h.command === 'string' && OUR_HOOK.test(h.command));
}

function writeHooks(agent: 'claude' | 'codex'): { file: string; changed: boolean } {
  const { file, hooks } = hookPlan(agent);
  const changed = backupAndWriteJson(file, (cfg) => {
    const existing = (cfg.hooks ?? {}) as Record<string, unknown[]>;
    for (const [event, groups] of Object.entries(hooks)) {
      // Re-running connect replaces our entries and leaves everyone else's alone.
      existing[event] = [...(existing[event] ?? []).filter((g) => !isOurHookGroup(g)), ...groups];
    }
    cfg.hooks = existing;
  });
  return { file, changed };
}

export function installHooks(agent: 'claude' | 'codex'): string {
  return writeHooks(agent).file;
}

/** Install the Yardmaster skill where each agent discovers skills. */
export function installSkill(): string[] {
  return writeSkill().dirs;
}

function writeSkill(): { dirs: string[]; changed: string[] } {
  const text = readAsset('SKILL.md', inSea ? [] : [fileURLToPath(new URL('../skills/yardmaster/SKILL.md', import.meta.url))]);
  const targets = [join(homedir(), '.claude', 'skills', 'yardmaster'), join(homedir(), '.agents', 'skills', 'yardmaster')];
  const changed: string[] = [];
  for (const dir of targets) {
    const file = join(dir, 'SKILL.md');
    if (existsSync(file) && readFileSync(file, 'utf8') === text) continue;
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, text);
    changed.push(file);
  }
  return { dirs: targets, changed };
}

function readJsonSafe(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  try {
    const raw = readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function hasJsonMcp(file: string, rootKey: 'mcpServers' | 'mcp' = 'mcpServers'): boolean {
  const cfg = readJsonSafe(file);
  const group = cfg?.[rootKey];
  return Boolean(group && typeof group === 'object' && !Array.isArray(group) && Object.hasOwn(group, 'yardmaster'));
}

function hasCodexMcp(home: string): boolean {
  const toml = join(home, '.codex', 'config.toml');
  if (!existsSync(toml)) return false;
  try {
    return /\[mcp_servers\.yardmaster\]/.test(readFileSync(toml, 'utf8'));
  } catch {
    return false;
  }
}

function hasClaudeMcp(home: string): boolean {
  if (hasJsonMcp(claudeConfig(home), 'mcpServers')) return true;
  return hasJsonMcp(join(home, '.claude', 'settings.json'), 'mcpServers');
}

function hasOurHooks(file: string): boolean {
  const cfg = readJsonSafe(file);
  const hooks = cfg?.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false;
  return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some((g) => isOurHookGroup(g)));
}

export function isSkillInstalled(home = homedir()): boolean {
  return existsSync(join(home, '.claude', 'skills', 'yardmaster', 'SKILL.md'))
    || existsSync(join(home, '.agents', 'skills', 'yardmaster', 'SKILL.md'));
}

/** Build a Cursor one-click MCP install deep link (`cursor://anysphere.cursor-deeplink/mcp/install`). */
export function cursorMcpDeeplink(cmd: string[]): string {
  const config = Buffer.from(JSON.stringify({ command: cmd[0], args: cmd.slice(1) }), 'utf8').toString('base64');
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=yardmaster&config=${encodeURIComponent(config)}`;
}

/**
 * Inspect local coding-agent installation and Yardmaster connection status without modifying any files
 * or returning credentials. Used by both CLI diagnostics and the dashboard's Onboarding & Code Setup UI.
 */
export function inspectAgents(opts: { home?: string; availableRunners?: string[] } = {}): {
  agents: AgentConnectionState[];
  skillInstalled: boolean;
  snippets: OnboardingSnippets;
} {
  const home = opts.home ?? homedir();
  const cmd = [...selfCommand(), 'mcp'];
  const runnerSet = new Set(opts.availableRunners ?? []);
  const mcpServerEntry = { command: cmd[0], args: cmd.slice(1) };
  const standardMcpJson = JSON.stringify({ mcpServers: { yardmaster: mcpServerEntry } }, null, 2);
  const opencodeMcpJson = JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    mcp: { yardmaster: { type: 'local', command: cmd, enabled: true } },
  }, null, 2);
  const deeplink = cursorMcpDeeplink(cmd);

  const claudeInstalled = which('claude') !== null;
  const codexInstalled = which('codex') !== null;
  const cursorInstalled = which('cursor-agent') !== null || existsSync(join(home, '.cursor'));
  const geminiInstalled = which('gemini') !== null;
  const opencodeInstalled = which('opencode') !== null;

  const agents: AgentConnectionState[] = [
    {
      id: 'claude',
      name: 'Claude Code',
      installed: claudeInstalled,
      mcpConfigured: hasClaudeMcp(home),
      hooksSupported: true,
      hooksConfigured: hasOurHooks(join(home, '.claude', 'settings.json')),
      canRunTasks: runnerSet.has('claude') || claudeInstalled,
      configPath: `${process.env.CLAUDE_CONFIG_DIR ? claudeConfig(home) : '~/.claude.json'} & ~/.claude/settings.json`,
      cliCommand: 'ym connect claude',
      setupHint: 'npm i -g @anthropic-ai/claude-code && claude',
      mcpSnippet: `claude mcp add yardmaster -s user -- ${cmd.join(' ')}`,
      mcpSnippetFile: 'Terminal (Claude Code)',
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      installed: codexInstalled,
      mcpConfigured: hasCodexMcp(home),
      hooksSupported: true,
      hooksConfigured: hasOurHooks(join(home, '.codex', 'hooks.json')),
      canRunTasks: runnerSet.has('codex') || codexInstalled,
      configPath: '~/.codex/config.toml & ~/.codex/hooks.json',
      cliCommand: 'ym connect codex',
      setupHint: 'npm i -g @openai/codex && codex login',
      mcpSnippet: `codex mcp add yardmaster -- ${cmd.join(' ')}`,
      mcpSnippetFile: 'Terminal (Codex CLI)',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      installed: cursorInstalled,
      mcpConfigured: hasJsonMcp(join(home, '.cursor', 'mcp.json'), 'mcpServers'),
      hooksSupported: false,
      hooksConfigured: false,
      canRunTasks: runnerSet.has('cursor') || which('cursor-agent') !== null,
      configPath: '~/.cursor/mcp.json',
      cliCommand: 'ym connect cursor',
      setupHint: 'curl https://cursor.com/install -fsS | bash && cursor-agent login',
      mcpSnippet: standardMcpJson,
      mcpSnippetFile: '~/.cursor/mcp.json',
      cursorDeeplink: deeplink,
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      installed: geminiInstalled,
      mcpConfigured: hasJsonMcp(join(home, '.gemini', 'settings.json'), 'mcpServers'),
      hooksSupported: false,
      hooksConfigured: false,
      canRunTasks: runnerSet.has('gemini') || geminiInstalled,
      configPath: '~/.gemini/settings.json',
      cliCommand: 'ym connect gemini',
      setupHint: 'npm i -g @google/gemini-cli && gemini',
      mcpSnippet: standardMcpJson,
      mcpSnippetFile: '~/.gemini/settings.json',
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      installed: opencodeInstalled,
      mcpConfigured: hasJsonMcp(join(home, '.config', 'opencode', 'opencode.json'), 'mcp'),
      hooksSupported: false,
      hooksConfigured: false,
      canRunTasks: runnerSet.has('opencode') || opencodeInstalled,
      configPath: '~/.config/opencode/opencode.json',
      cliCommand: 'ym connect opencode',
      setupHint: 'Install from https://opencode.ai and run opencode auth login',
      mcpSnippet: opencodeMcpJson,
      mcpSnippetFile: '~/.config/opencode/opencode.json',
    },
  ];

  for (const agent of agents) {
    const program = agent.mcpConfigured ? registeredCommand(agent.id, home)?.[0] : undefined;
    agent.mcpCommandMissing = Boolean(program && !which(program));
  }

  const snippets: OnboardingSnippets = {
    agentPrompt: agentPrompt(),
    quickCli: QUICK_CLI,
    installCli: INSTALL_CLI,
    mcpJson: standardMcpJson,
    repoConfigJson: JSON.stringify({
      preset: 'balanced',
      verify: ['npm test'],
      routing: {
        cheap: ['codex', 'claude', 'gemini', 'local'],
        standard: ['claude', 'codex', 'cursor', 'opencode'],
        strong: ['claude', 'codex'],
      },
      integration: {
        requireApproval: true,
      },
    }, null, 2),
    agentsMd: AGENTS_MD,
    ciWorkflow: [
      '# Run local checks once per tree before every git push:',
      'ym ci init',
      '',
      '# Check CI gate health and recent GitHub Actions spend:',
      'ym ci status',
      'ym ci audit',
    ].join('\n'),
  };

  return {
    agents,
    skillInstalled: isSkillInstalled(home),
    snippets,
  };
}

const ALL_AGENTS: OnboardingAgentId[] = ['claude', 'codex', 'cursor', 'opencode', 'gemini'];

export const isKnownAgent = (name: string): name is OnboardingAgentId => (ALL_AGENTS as string[]).includes(name);

/** The coding agents installed on this computer that Yardmaster can connect. */
export function installedAgents(): OnboardingAgentId[] {
  return ALL_AGENTS.filter((x) => x === 'cursor' ? which('cursor-agent') !== null || existsSync(join(homedir(), '.cursor')) : which(x) !== null);
}

const hookTargets = (agents: string[]) => (['claude', 'codex'] as const).filter((x) => agents.includes(x) && which(x));

export interface ConnectOptions { hooks?: boolean; skill?: boolean }

/** Connect agents (tools, skill and, where supported, hooks). The CLI, `ym start` and the dashboard all come through here. */
export async function connectAgents(target: 'all' | string[], opts: ConnectOptions = {}): Promise<ConnectActionResult[]> {
  const agents = target === 'all' ? installedAgents() : target;
  const results: ConnectActionResult[] = [];
  const attempt = async (agent: string, work: () => Promise<{ detail: string; changed: string[] }>) => {
    try { results.push({ agent, ok: true, ...(await work()) }); }
    catch (err) { results.push({ agent, ok: false, detail: (err as Error).message }); }
  };
  for (const step of connectPlan(agents)) {
    await attempt(step.agent, async () => {
      if (step.skipped) throw new Error(step.skipped);
      return await applyStep(step);
    });
  }
  // Nothing to teach when no agent was connected.
  if (!results.some((r) => r.ok)) return results;
  if (opts.skill !== false) {
    await attempt('skill', async () => {
      const { dirs, changed } = writeSkill();
      return { detail: `${changed.length ? 'Installed' : 'Already installed'} in ${dirs.length} skill folders`, changed };
    });
  }
  if (opts.hooks !== false) {
    for (const t of hookTargets(agents)) {
      await attempt(`${t}-hooks`, async () => {
        const { file, changed } = writeHooks(t);
        return { detail: `${changed ? 'Hooks written to' : 'Hooks already in'} ${file}`, changed: changed ? [file] : [] };
      });
    }
  }
  return results;
}

/** What connecting would change, for --dry-run. */
export function connectPreview(target: 'all' | string[], opts: ConnectOptions = {}): string[] {
  const agents = target === 'all' ? installedAgents() : target;
  const lines = connectPlan(agents).map((s) => (s.skipped ? `${s.agent}: ${s.skipped}` : `${s.agent}: ${s.action}\n    ${s.command?.join(' ') ?? ''}`));
  if (opts.skill !== false) lines.push('skill: copy the Yardmaster skill to ~/.claude/skills and ~/.agents/skills');
  if (opts.hooks !== false) for (const t of hookTargets(agents)) lines.push(`${t} hooks: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse in ${hookPlan(t).file}`);
  return lines;
}

/** One plain line on how an installed agent is connected, and the command that fixes what is missing. */
export function describeConnection(agent: AgentConnectionState): { ok: boolean; text: string } {
  const fix = `Run: ${agent.cliCommand}`;
  if (!agent.mcpConfigured) return { ok: false, text: `not connected. ${fix}` };
  if (agent.mcpCommandMissing) return { ok: false, text: `connected to a Yardmaster that is no longer there. ${fix}` };
  if (!agent.hooksSupported) return { ok: true, text: 'connected (this agent has no Yardmaster hooks)' };
  if (!agent.hooksConfigured) return { ok: false, text: `connected, hooks not installed. ${fix}` };
  // Nothing on disk says whether Codex was told to trust them.
  return { ok: true, text: agent.id === 'codex' ? 'connected, hooks installed (Codex runs them once you approve them with /hooks)' : 'connected, hooks installed' };
}

/** For an agent Yardmaster has no recipe for: everything it needs to use Yardmaster anyway. */
export function manualConnect(): string {
  const cmd = [...selfCommand(), 'mcp'];
  return [
    'If your agent supports MCP servers, add this to its MCP settings:',
    JSON.stringify({ mcpServers: { yardmaster: { command: cmd[0], args: cmd.slice(1) } } }, null, 2),
    '',
    'Put this in the AGENTS.md of your project, so the agent knows how to use it:',
    AGENTS_MD,
    '',
    'Any agent that can run shell commands can also use the tools right away: ym call yard_status',
  ].join('\n');
}
