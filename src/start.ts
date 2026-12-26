import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { remoteClient, type Client } from './api.ts';
import { inSea } from './assets.ts';
import { agentSettings, loadConfig, PROJECT_CONFIG_FILE, writeProjectConfig, type Config } from './config.ts';
import { connectAgents, connectPreview, inspectAgents, isThisInstall, shQuote, ymCommand } from './connect.ts';
import { detectVerify } from './detect.ts';
import { mainRepoRoot } from './git.ts';
import { ensureHub, ensureService, runningHub, type HubKept } from './hub-process.ts';
import { hubEnvFile, readHubEnv } from './hub-env.ts';
import type { ConnectActionResult, OnboardingAgentId } from './onboarding-types.ts';
import { hubToken } from './paths.ts';
import { missingProgram, signInVariables, which } from './proc.ts';
import { ownServiceFile } from './service.ts';
import { VERSION } from './version.ts';

/**
 * `ym start`: everything between "installed" and "working" in one command that can be run again at any time. It never
 * asks a question, because an agent runs it for a person who pasted one prompt.
 */

export interface StartOptions {
  agents: 'all' | string[];
  hooks: boolean;
  service: boolean;
  project: boolean;
}

export interface StartedAgent {
  id: OnboardingAgentId;
  name: string;
  connected: boolean;
  hooks: 'on' | 'needs_approval' | 'unsupported' | 'off';
  restartNeeded: boolean;
  detail: string;
  /** Connecting says nothing about whether the agent is signed in. This command shows it. */
  signInCheck: string;
}

export interface StartResult {
  ok: boolean;
  hub: { state: 'running' | 'failed'; keepsRunning: 'service' | 'background' | 'unknown' | 'no'; url: string | null; ownServiceFile: string | null };
  project: { id: string; name: string; checks: string[] } | null;
  agents: StartedAgent[];
  /** Files this run wrote. */
  changed: string[];
  /** Steps that were asked for and did not work. */
  problems: string[];
  needsUser: string[];
  next: string[];
}

type Report = Pick<StartResult, 'changed' | 'problems' | 'needsUser' | 'next'>;

export async function runStart(opts: StartOptions): Promise<StartResult> {
  const report: Report = { changed: [], problems: [], needsUser: [], next: [] };
  const hub = await hubStep(opts, report);
  const project = opts.project ? await projectStep(hub.url, report) : null;
  const agents = await agentsStep(opts, report);
  await checkStep(project, agents, report);
  return { ok: !report.problems.length, hub, project, agents, ...report };
}

async function hubStep(opts: StartOptions, report: Report): Promise<StartResult['hub']> {
  let kept: HubKept;
  try {
    readHubEnv(); // A hub refuses to start with an unsafe file; find out before stopping the one that runs.
    kept = opts.service ? await ensureService() : await ensureHub();
  } catch (err) {
    report.problems.push(`The hub did not start: ${(err as Error).message}`);
    return { state: 'failed', keepsRunning: 'no', url: null, ownServiceFile: null };
  }
  if (kept.by === 'service') {
    report.changed.push(...kept.changed);
    if (kept.undone) report.problems.push(`The hub service was not updated, so the earlier one is back and runs the hub: ${kept.undone}`);
    if (kept.copy) report.needsUser.push(`Look at ${kept.copy}. It is a copy of your hub service file, which had other settings before it was updated`);
    if (kept.lingerCommand) report.needsUser.push(`Keep the hub running after you log out: ${kept.lingerCommand}`);
    const step = missingSignInStep();
    if (step) report.needsUser.push(step);
  } else if (kept.by === 'unknown') {
    report.needsUser.push(kept.why);
  } else if (kept.why) {
    report.needsUser.push(`The hub cannot start by itself here (${kept.why.replace(/\.$/, '')}). After this computer or container restarts, run: ${ymCommand()} start`);
  }
  return { state: 'running', keepsRunning: kept.by, url: kept.url, ownServiceFile: kept.by === 'service' ? kept.ownFile : null };
}

/** Register a repository, and write its settings file when it has none. */
export async function registerRepo(client: Client, root: string, preset = 'balanced') {
  const project = await client['project.register']({ cwd: root });
  const file = join(root, PROJECT_CONFIG_FILE);
  const wrote = existsSync(file) ? null : file;
  if (wrote) writeProjectConfig(root, { preset, verify: detectVerify(root) });
  return { project, wrote };
}

async function projectStep(url: string | null, report: Report): Promise<StartResult['project']> {
  const root = await mainRepoRoot(process.cwd());
  if (!root) {
    report.next.push(`This folder is not a git project. Go to your project folder and run: ${ymCommand()} start`);
    return null;
  }
  if (!url) return null;
  try {
    const { project, wrote } = await registerRepo(remoteClient(url, hubToken(), { ownerLocal: true }), root);
    if (wrote) {
      report.changed.push(wrote);
      report.needsUser.push(`Commit ${PROJECT_CONFIG_FILE}, so every copy of the project uses the same settings`);
    }
    const config = loadConfig(root);
    const checks = [...config.verify.filter((c) => c.trim()), ...config.services.verify.map((s) => s.capability)];
    if (!checks.length) report.needsUser.push(`Add a test command to "verify" in ${PROJECT_CONFIG_FILE}. Without one, finished code waits for you`);
    for (const program of new Set(config.verify.map(missingProgram))) if (program) report.needsUser.push(`Install ${program}. The project's checks need it`);
    return { id: project.id, name: project.name, checks };
  } catch (err) {
    report.problems.push(`The project was not added: ${(err as Error).message}`);
    return null;
  }
}

/** Gives the installed agents the tools and hooks. Also for a joined computer, whose agents use the hub it joined. */
export async function agentsStep(opts: Pick<StartOptions, 'agents' | 'hooks'>, report: Pick<Report, 'changed' | 'problems'>): Promise<StartedAgent[]> {
  const results = await connectAgents(opts.agents, { hooks: opts.hooks });
  report.changed.push(...results.flatMap((r) => r.changed ?? []));
  const states = inspectAgents().agents;
  const nameOf = (id: string) => states.find((s) => id === s.id)?.name ?? id;
  for (const r of results) if (!r.ok) report.problems.push(`${r.agent.endsWith('-hooks') ? `Hooks for ${nameOf(r.agent.slice(0, -6))}` : nameOf(r.agent)}: ${r.detail}`);
  return states.flatMap((state) => {
    const r = results.find((x) => x.agent === state.id);
    return r ? [startedAgent(state.id, state.name, state.hooksSupported, r, results.find((x) => x.agent === `${state.id}-hooks`))] : [];
  });
}

const SIGN_IN_CHECK: Record<OnboardingAgentId, string> = {
  claude: 'claude auth status', codex: 'codex login status', cursor: 'cursor-agent status', opencode: 'opencode auth list', gemini: 'gemini -p hello',
};

function startedAgent(id: OnboardingAgentId, name: string, supported: boolean, tools: ConnectActionResult, hooks?: ConnectActionResult): StartedAgent {
  return {
    id, name, connected: tools.ok, detail: tools.detail, signInCheck: SIGN_IN_CHECK[id],
    hooks: !supported ? 'unsupported' : !hooks?.ok ? 'off' : id === 'codex' ? 'needs_approval' : 'on',
    restartNeeded: Boolean(tools.changed?.length || hooks?.changed?.length),
  };
}

/** What is left for the user before connected agents have the tools. */
export function agentSteps(agents: StartedAgent[]): string[] {
  const connected = agents.filter((a) => a.connected);
  return [
    ...connected.filter((a) => a.restartNeeded).map((a) => `Restart ${a.name} to load the tools${a.id === 'claude' ? ' ("claude --continue" keeps the conversation)' : ''}`),
    ...(connected.some((a) => a.hooks === 'needs_approval') ? ['In Codex, type /hooks and approve Yardmaster, if you have not yet'] : []),
  ];
}

async function checkStep(project: StartResult['project'], agents: StartedAgent[], report: Report): Promise<void> {
  const connected = agents.filter((a) => a.connected);
  report.needsUser.push(...agentSteps(agents));
  if (!agents.length) report.needsUser.push(`Install a coding agent such as Claude Code or Codex and sign in to it. Then run: ${ymCommand()} start`);
  const warning = sandboxWarning(loadConfig());
  if (warning) report.needsUser.push(warning);
  const path = pathStep(inSea ? process.execPath : null, which('ym'));
  if (path) report.needsUser.push(path);

  const hub = await runningHub();
  if (hub?.version && hub.version !== VERSION) report.next.push(`The running hub is version ${hub.version} and this is ${VERSION}. When no work is running, run: ${ymCommand()} hub restart`);
  if (hub && project) report.next.push(`Until your agent restarts, use the tools from the shell: ${ymCommand()} call yard_status`);
  if (connected.length) report.next.push('Read ~/.agents/skills/yardmaster/SKILL.md to learn how to use Yardmaster');
}

/** What to do so that typing `ym` runs this install. `binary` is null for an npm install, whose folder npm manages. */
export function pathStep(binary: string | null, found: string | null): string | null {
  if (found && isThisInstall(found)) return null;
  const add = binary && `add export PATH="${dirname(binary)}${delimiter}$PATH" to your shell profile`;
  if (!found) return add && `Put ym on your PATH: ${add}`;
  return `The ym on your PATH is ${found}, not this install. ${add ? `To use this one, ${add}` : 'Use the commands here exactly as printed'}`;
}

/** Claude Code's sandbox needs bubblewrap on Linux and is silently absent without it. Codex brings its own. */
export function sandboxWarning(config: Config, platform: NodeJS.Platform = process.platform, has: (program: string) => boolean = (p) => which(p) !== null): string | null {
  const settings = agentSettings(config, 'claude');
  if (platform !== 'linux' || !has('claude') || has('bwrap')) return null;
  if (!settings.enabled || settings.autonomy === 'full' || !settings.sandbox?.enabled) return null;
  return 'Claude Code background agents run without a sandbox on this computer. Install bubblewrap to turn it on';
}

/** How to put sign-in variables where a hub without the user's shell profile finds them. Names only, never values. */
export function missingSignInStep(what: 'hub' | 'worker' = 'hub'): string | null {
  const saved = readHubEnv();
  const missing = signInVariables(inspectAgents().agents.filter((a) => a.installed).map((a) => a.id)).filter((name) => !(name in saved));
  if (!missing.length) return null;
  // The empty line keeps a last line without a newline from running into the first new one.
  const save = `(umask 077; { echo; env | grep -E '^(${missing.join('|')})='; } >> ${shQuote(hubEnvFile())}) && ${ymCommand()} ${what} restart`;
  return `The ${what} service cannot see ${missing.join(', ')}, so agents that sign in that way would fail. To save this in a file only you can read: ${save}`;
}

/** What `ym start` would do, without doing or creating anything. */
export async function previewStart(opts: StartOptions): Promise<string[]> {
  const root = opts.project ? await mainRepoRoot(process.cwd()) : null;
  const ownFile = ownServiceFile();
  return [
    ownFile ? `Would start the hub through your own service file ${ownFile}, without changing it`
      : opts.service ? 'Would start the hub and install its system service, so it starts at login (a background hub where that is not possible)' : 'Would start the hub in the background',
    ...(root ? [`Would add the project in ${root}${existsSync(join(root, PROJECT_CONFIG_FILE)) ? '' : ` and create ${PROJECT_CONFIG_FILE}`}`] : ['Would not add a project']),
    ...connectPreview(opts.agents, { hooks: opts.hooks }).map((l) => `Would connect ${l}`),
  ];
}

export const HOOKS_TEXT = { on: ', hooks on', needs_approval: ', hooks installed', unsupported: '', off: ', no hooks' } as const;

const KEPT_TEXT = {
  service: 'running, starts again after a restart', background: 'running in the background until this computer restarts', unknown: 'running', no: 'not running',
} as const;

const short = (file: string) => (file.startsWith(`${homedir()}/`) ? `~${file.slice(homedir().length)}` : file);

export function renderStart(r: StartResult): string {
  const group = (title: string, lines: string[]) => (lines.length ? [title, ...lines.map((l) => `  ${l}`)] : []);
  const kept = r.hub.ownServiceFile ? `running through your own service file ${short(r.hub.ownServiceFile)}, which was not changed` : KEPT_TEXT[r.hub.keepsRunning];
  const connected = r.agents.filter((a) => a.connected);
  return [
    ...group('Ready', [
      ...(r.hub.state === 'running' ? [`Hub: ${kept}`] : []),
      ...(r.project ? [`Project: ${r.project.name} (${r.project.checks.length ? `checks: ${r.project.checks.join(', ')}` : 'no checks yet'})`] : []),
      ...connected.map((a) => `${a.name}: connected${HOOKS_TEXT[a.hooks]}`),
      ...(connected[0] ? [`Agent sign-ins were not tested. To check ${connected[0].name}, run: ${connected[0].signInCheck}`] : []),
      ...(r.changed.length ? [`Changed files: ${r.changed.map(short).join(', ')}`] : []),
    ]),
    ...group('Did not work', r.problems),
    ...group('You still need to', r.needsUser),
    ...group('Next', r.next),
  ].join('\n');
}
