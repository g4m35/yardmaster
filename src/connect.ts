import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import * as z from 'zod/v4';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

/** The command an agent has registered for Yardmaster's tools, or null when it has none that can be read. */
function registeredCommand(agent: OnboardingAgentId, home = homedir()): string[] | null {
  if (agent === 'codex') return codexCommand(home);
  const file = { claude: '.claude.json', cursor: '.cursor/mcp.json', gemini: '.gemini/settings.json', opencode: '.config/opencode/opencode.json' }[agent];
  const entry = ServerEntry.safeParse((readJsonSafe(join(home, file))?.[agent === 'opencode' ? 'mcp' : 'mcpServers'] as Record<string, unknown> | undefined)?.yardmaster);
  return entry.success ? [entry.data.command, entry.data.args ?? []].flat() : null;
}

const ServerEntry = z.object({ command: z.union([z.string(), z.array(z.string())]), args: z.array(z.string()).optional() });

/** Codex writes plain quoted strings, which read the same in TOML and JSON. Anything else counts as unreadable. */
function codexCommand(home: string): string[] | null {
  const file = join(home, '.codex', 'config.toml');
  if (!existsSync(file)) return null;
  const section = readFileSync(file, 'utf8').split(/^\[mcp_servers\.yardmaster\]\s*$/m)[1]?.split(/^\[/m)[0] ?? '';
  const command = /^command\s*=\s*(".*")\s*$/m.exec(section)?.[1];
  const args = /^args\s*=\s*(\[[\s\S]*?\])\s*$/m.exec(section)?.[1];
  if (!command) return null;
  try {
    return z.array(z.string()).parse([JSON.parse(command), ...(args ? JSON.parse(args) as unknown[] : [])]);
  } catch {
    return null;
  }
}

/** Registers one agent. Returns the file it changed, or null when it was already connected with this command. */
async function applyStep(step: ConnectStep): Promise<string | null> {
  const command = step.command!;
  if (step.agent === 'claude' || step.agent === 'codex') {
    const wanted = command.slice(command.indexOf('--') + 1);
    if (JSON.stringify(registeredCommand(step.agent)) === JSON.stringify(wanted)) return null;
    // Neither client replaces an existing registration, so remove a different one first.
    await run(command[0]!, step.agent === 'claude' ? ['mcp', 'remove', 'yardmaster', '-s', 'user'] : ['mcp', 'remove', 'yardmaster'], { timeoutMs: 30_000 }).catch(() => undefined);
    const r = await run(command[0]!, command.slice(1), { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split('\n').pop() || `${command[0]} mcp add failed`);
    return step.agent === 'claude' ? join(homedir(), '.claude.json') : join(homedir(), '.codex', 'config.toml');
  }
  const changed = backupAndWriteJson(step.file!, (cfg) => {
    const key = step.agent === 'opencode' ? 'mcp' : 'mcpServers';
    const servers = (cfg[key] ?? {}) as Record<string, unknown>;
    servers.yardmaster = step.agent === 'opencode' ? { type: 'local', command, enabled: true } : { command: command[0], args: command.slice(1) };
    cfg[key] = servers;
    if (step.agent === 'opencode') cfg.$schema ??= 'https://opencode.ai/config.json';
  });
  return changed ? step.file! : null;
}

export function shQuote(p: string): string {
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command an agent runs for a hook. Two speed tricks, because hooks run on every prompt and edit:
 * - a shell guard exits immediately (a few ms, no Node startup) when no Yardmaster hub is running;
 * - otherwise a small dedicated entry loads only the hook code, not the whole CLI.
 */
export function hookCommand(event: string): string {
  const home = process.env.YARDMASTER_HOME ? shQuote(process.env.YARDMASTER_HOME) : '"$HOME/.yardmaster"';
  const target = inSea ? [process.execPath, 'hook', event] : [process.execPath, hookEntry(), event];
  // In plain POSIX sh: skip Yardmaster's own background agents; with a local hub, run only inside managed repos.
  // A joined computer has no hub, and says so once, when a session starts.
  const nothingHere = event === 'session-start' ? `[ -f ${home}/hub.json ] || [ -f ${home}/worker.json ] || exit 0` : `[ -f ${home}/hub.json ] || exit 0`;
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
  const claudeJson = join(home, '.claude.json');
  if (hasJsonMcp(claudeJson, 'mcpServers')) return true;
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
      configPath: '~/.claude.json & ~/.claude/settings.json',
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
      const file = await applyStep(step);
      return file ? { detail: 'Connected', changed: [file] } : { detail: 'Already connected', changed: [] };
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
