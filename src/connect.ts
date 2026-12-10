import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, which } from './proc.ts';
import { inSea, readAsset } from './assets.ts';
import type { AgentConnectionState, ConnectActionResult, OnboardingAgentId, OnboardingSnippets } from './onboarding-types.ts';

/** How agents should launch us: absolute paths, so it works regardless of the agent's PATH. */
export function selfCommand(): string[] {
  if (inSea) return [process.execPath];
  const cli = fileURLToPath(new URL('./cli' + (import.meta.url.endsWith('.ts') ? '.ts' : '.js'), import.meta.url));
  return [process.execPath, cli];
}

export interface ConnectStep {
  agent: string;
  action: string;
  file?: string;
  command?: string[];
  skipped?: string;
}

function backupAndWriteJson(file: string, update: (cfg: Record<string, unknown>) => void): void {
  let cfg: Record<string, unknown> = {};
  if (existsSync(file)) {
    const raw = readFileSync(file, 'utf8');
    try {
      cfg = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      throw new Error(`${file} is not plain JSON (comments?). Add the yardmaster MCP server by hand; see "ym connect --dry-run".`);
    }
    copyFileSync(file, `${file}.yardmaster-backup`);
  }
  update(cfg);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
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
        steps.push(which('claude') ? { agent, action: 'register MCP server (user scope)', command: ['claude', 'mcp', 'add', 'yardmaster', '-s', 'user', '--', ...cmd] } : { agent, action: '', skipped: 'Claude Code not installed' });
        break;
      case 'codex':
        steps.push(which('codex') ? { agent, action: 'register MCP server', command: ['codex', 'mcp', 'add', 'yardmaster', '--', ...cmd] } : { agent, action: '', skipped: 'Codex CLI not installed' });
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
        steps.push({ agent, action: '', skipped: `don't know how to connect "${agent}"` });
    }
  }
  return steps;
}

export async function applyConnect(steps: ConnectStep[]): Promise<{ step: ConnectStep; ok: boolean; detail: string }[]> {
  const out: { step: ConnectStep; ok: boolean; detail: string }[] = [];
  for (const step of steps) {
    if (step.skipped) {
      out.push({ step, ok: false, detail: step.skipped });
      continue;
    }
    try {
      if ((step.agent === 'claude' || step.agent === 'codex') && step.command) {
        // Re-running connect should be harmless: remove a previous registration first.
        await run(step.command[0]!, step.agent === 'claude' ? ['mcp', 'remove', 'yardmaster', '-s', 'user'] : ['mcp', 'remove', 'yardmaster'], { timeoutMs: 30_000 }).catch(() => undefined);
        const r = await run(step.command[0]!, step.command.slice(1), { timeoutMs: 30_000 });
        out.push({ step, ok: r.code === 0, detail: (r.stdout || r.stderr).trim().split('\n').pop() ?? '' });
      } else if (step.agent === 'opencode' && step.file && step.command) {
        backupAndWriteJson(step.file, (cfg) => {
          const mcp = (cfg.mcp ?? {}) as Record<string, unknown>;
          mcp.yardmaster = { type: 'local', command: step.command, enabled: true };
          cfg.mcp = mcp;
          cfg.$schema ??= 'https://opencode.ai/config.json';
        });
        out.push({ step, ok: true, detail: `updated ${step.file}` });
      } else if (step.file && step.command) {
        backupAndWriteJson(step.file, (cfg) => {
          const servers = (cfg.mcpServers ?? {}) as Record<string, unknown>;
          servers.yardmaster = { command: step.command![0], args: step.command!.slice(1) };
          cfg.mcpServers = servers;
        });
        out.push({ step, ok: true, detail: `updated ${step.file}` });
      }
    } catch (err) {
      out.push({ step, ok: false, detail: (err as Error).message });
    }
  }
  return out;
}

function shQuote(p: string): string {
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
  const guard = [
    `[ -z "\${YARDMASTER_TASK_ID:-}" ] || exit 0`,
    `if [ -z "\${YARDMASTER_HUB:-}" ]; then [ -f ${home}/hub.json ] || exit 0; ok=; d="$(pwd -P)"; [ -f ${home}/roots ] && while IFS= read -r p; do case "$d/" in "$p"/*) ok=1; break;; esac; done < ${home}/roots; [ -n "$ok" ] || exit 0; fi`,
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

export function installHooks(agent: 'claude' | 'codex'): string {
  const { file, hooks } = hookPlan(agent);
  backupAndWriteJson(file, (cfg) => {
    const existing = (cfg.hooks ?? {}) as Record<string, unknown[]>;
    for (const [event, groups] of Object.entries(hooks)) {
      // Re-running connect replaces our entries and leaves everyone else's alone.
      existing[event] = [...(existing[event] ?? []).filter((g) => !isOurHookGroup(g)), ...groups];
    }
    cfg.hooks = existing;
  });
  return file;
}

/** Install the Yardmaster skill where each agent discovers skills. */
export function installSkill(): string[] {
  const text = readAsset('SKILL.md', inSea ? [] : [fileURLToPath(new URL('../skills/yardmaster/SKILL.md', import.meta.url))]);
  const targets = [join(homedir(), '.claude', 'skills', 'yardmaster'), join(homedir(), '.agents', 'skills', 'yardmaster')];
  for (const dir of targets) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), text);
  }
  return targets;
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

  const snippets: OnboardingSnippets = {
    agentPrompt: [
      'Set up Yardmaster (ym) for this repository and connect my coding agents:',
      '1. Check `ym --version`. If missing, install it with: curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh',
      '2. Ensure the local hub is running: `ym hub status || ym hub start`',
      '3. Register this repository so AI tasks can run in isolated worktrees: `ym init`',
      '4. Connect my installed coding agents (MCP tools, skill, and file-lock hooks): `ym connect all`',
      '5. Run `ym doctor` and report back which agents are ready and whether any step failed.',
    ].join('\n'),
    quickCli: 'ym init && ym connect all && ym doctor',
    installCli: 'curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh',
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
    agentsMd: [
      '## Yardmaster multi-agent coordination',
      '- Use `yard_add_tasks` to fan out independent work across isolated worktrees (always pass specific `files` globs so agents never collide).',
      '- Call `yard_wait` on returned task ids instead of polling `yard_status`.',
      '- Before editing shared files directly, reserve them with `yard_claim_files` (automatic when Yardmaster hooks are installed).',
      '- Save repo gotchas and required build steps with `yard_learn` so future tasks inherit them.',
    ].join('\n'),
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

/** Connect one or all detected agents (MCP + skill + optional hooks) and return structured outcomes. */
export async function connectAgents(
  target: OnboardingAgentId | 'all',
  opts: { hooks?: boolean; skill?: boolean } = {},
): Promise<ConnectActionResult[]> {
  const agents: OnboardingAgentId[] = target === 'all'
    ? (['claude', 'codex', 'cursor', 'opencode', 'gemini'] as OnboardingAgentId[]).filter((x) => {
        if (x === 'cursor') return which('cursor-agent') !== null || existsSync(join(homedir(), '.cursor'));
        if (x === 'gemini') return which('gemini') !== null;
        if (x === 'opencode') return which('opencode') !== null;
        return true;
      })
    : [target];

  const steps = connectPlan(agents);
  const applied = await applyConnect(steps);
  const results: ConnectActionResult[] = applied.map((r) => ({
    agent: r.step.agent,
    ok: r.ok,
    detail: r.detail || (r.ok ? 'Connected' : 'Skipped'),
  }));

  if (opts.skill !== false) {
    try {
      const dirs = installSkill();
      results.push({ agent: 'skill', ok: true, detail: `Installed in ${dirs.length} skill locations` });
    } catch (err) {
      results.push({ agent: 'skill', ok: false, detail: (err as Error).message });
    }
  }

  if (opts.hooks !== false) {
    const hookTargets = (['claude', 'codex'] as const).filter((x) => agents.includes(x) && which(x));
    for (const t of hookTargets) {
      try {
        const file = installHooks(t);
        results.push({ agent: `${t}-hooks`, ok: true, detail: `Hooks written to ${file}` });
      } catch (err) {
        results.push({ agent: `${t}-hooks`, ok: false, detail: (err as Error).message });
      }
    }
  }

  return results;
}
