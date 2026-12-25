export type OnboardingAgentId = 'claude' | 'codex' | 'cursor' | 'opencode' | 'gemini';

export interface AgentConnectionState {
  id: OnboardingAgentId;
  name: string;
  installed: boolean;
  mcpConfigured: boolean;
  /** Registered with a command that no longer exists, for example after a Node upgrade. */
  mcpCommandMissing?: boolean;
  hooksSupported: boolean;
  hooksConfigured: boolean;
  canRunTasks: boolean;
  configPath: string;
  cliCommand: string;
  setupHint: string;
  mcpSnippet: string;
  mcpSnippetFile: string;
  cursorDeeplink?: string;
}

export interface OnboardingSnippets {
  /** One-paste prompt for any AI coding agent (Claude Code, Codex, Cursor, Gemini, T3 Code). */
  agentPrompt: string;
  /** Quick single-line CLI setup command. */
  quickCli: string;
  /** Install Yardmaster CLI on a fresh machine. */
  installCli: string;
  /** Generic MCP servers JSON block for manual or custom-client config. */
  mcpJson: string;
  /** Starter yardmaster.json config for repository-level checks, routing, and review. */
  repoConfigJson: string;
  /** Concise AGENTS.md / CLAUDE.md instructions block so coding agents use Yardmaster cleanly. */
  agentsMd: string;
  /** Minimal GitHub Actions CI guard & recorder snippet. */
  ciWorkflow: string;
}

export interface OnboardingSnapshot {
  version: string;
  skillInstalled: boolean;
  projectsCount: number;
  machinesOnline: number;
  availableRunners: string[];
  localModelReady: boolean;
  localModelName: string | null;
  agents: AgentConnectionState[];
  snippets: OnboardingSnippets;
}

export interface ConnectActionResult {
  agent: string;
  ok: boolean;
  detail: string;
  /** Files this step wrote. Empty or absent when everything was already in place. */
  changed?: string[];
}
