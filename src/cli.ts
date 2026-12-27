#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { createInterface as createLineReader } from 'node:readline';
import { homedir as homedirPath, hostname, networkInterfaces, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { buildMethods, localClient, remoteClient, type Client } from './api.ts';
import { Coordinator } from './coordinator.ts';
import { openDb } from './db.ts';
import { expandHome, hubToken, machineId, paths } from './paths.ts';
import { configWarnings, loadConfig, PRESETS, PROJECT_CONFIG_FILE, worktreeRootOf, type Config, type Tier } from './config.ts';
import { agentExecutable, detectAgents, getAdapter } from './adapters/index.ts';
import { clearHubInfo, Hub, readHubInfo, readNotices, writeHubInfo } from './hub.ts';
import { ACCESS_CODE_MIN_LEN, accessCodeProblem, DashboardSessions } from './dashboard-session.ts';
import { disableCloudConfig, ensureCloudConfig, readCloudConfig } from './cloud-config.ts';
import { createCleanupSession, type CleanPlan } from './janitor.ts';
import { freeGb } from './disk.ts';
import { mainRepoRoot, repoRoot, projectIdFor, git, requireFullHistory, revParse } from './git.ts';
import { missingProgram, run, which } from './proc.ts';
import { printable } from './printable.ts';
import { ago, clip, formatUsd, taskTitle } from './text.ts';
import { STATUS_LABEL, type Task } from './types.ts';
import { FLAG_LABEL, STAGE_LABEL } from './features-types.ts';
import { noteLanded } from './features.ts';
import { MachineSlots, WorkerLoop } from './worker.ts';
import { allows, connectWorker, fleetClient, endWorkerCredential, joinedByLink, joinFleet, isLoopbackHub, normalizeHubUrl, SavedAccess, workerCredentialDirectory } from './fleet-client.ts';
import { joinedNotice, onlyOnHub, writeJoinedRoots } from './joined.ts';
import { hubsHere, joinedClient, joinFor, oneHub, type Hubs } from './hub-connections.ts';
import { land } from './land.ts';
import { describeUses, type MachineUse } from './machine-uses.ts';
import { PLATFORMS } from './placement.ts';
import { previewJoinSteps, renderJoin, runJoin, runLeave, startJoined, type JoinResult } from './join.ts';
import { WorkerHost, type ServedProject } from './worker-host.ts';
import { checkWorkerRestart, clearWorkerState, ensureWorker, leftRunning, runningWorker, servingList, serviceNotes, servingWithout, stopLeftService, stopWorker, workerLog, writeWorkerState } from './worker-process.ts';
import { processStartTime } from './proc.ts';
import { resolveEffort, describeEffort } from './effort.ts';
import { RELAY_PACE, Semaphore } from './runner.ts';
import { fetchFromHub, httpTransport } from './transport.ts';
import { patientClient } from './patience.ts';
import { connectAgents, connectPreview, describeConnection, inspectAgents, isKnownAgent, manualConnect } from './connect.ts';
import { agentPrompt, joinCommand, joinPrompt, UPDATE_JOINED } from './onboarding-text.ts';
import { missingSignInStep, previewStart, registerRepo, renderStart, runStart, sandboxWarning } from './start.ts';
import { HOOK_EVENTS, runHook } from './hook.ts';
import { hookClient, hubCredential } from './hookclient.ts';
import { creatorPrompt, loadPlugins, scaffoldPlugin, testPlugin } from './plugins.ts';
import { PlanError, planGoal } from './planner.ts';
import { BUILD, VERSION } from './version.ts';
import { ownFileNote, serviceDeps, serviceFiles, serviceLog, serviceStatus, uninstallService, type ServiceStatus } from './service.ts';
import { checkRestart, ensureService, hubLog, runningHubUrl, startHubInBackground, stopHub, type HubKept } from './hub-process.ts';
import { loadHubEnv, readHubEnv } from './hub-env.ts';
import { inSea } from './assets.ts';
import { runMockAgent } from './mockagent.ts';
import { runLocalAgent } from './local-agent.ts';
import { discoverLocalModels, localModelFor, localModelStatus, updateLocalModelConfig } from './local-models.ts';
import { LocalProviderSchema, TIERS, agentSettings, defaultAgentSettings, routingFor, verifySlotsFor } from './config.ts';
import { dedupeGroup, defaultScanRoots, purgeDedupeTrash, restoreLatest, scanDeps } from './devdeps.ts';

// ---------- tiny argument parser ----------

interface Args {
  _: string[];
  flags: Record<string, string | true>;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const equals = a.indexOf('=');
      const k = equals === -1 ? a.slice(2) : a.slice(2, equals);
      const next = argv[i + 1];
      if (equals !== -1) out.flags[k] = a.slice(equals + 1);
      else if (!BOOLEAN_FLAGS.has(k) && !(k === 'review' && out._[0] === 'local') && next !== undefined && (!next.startsWith('-') || (FREE_TEXT_FLAGS.has(k) && !looksLikeOption(next)))) {
        out.flags[k] = next;
        i++;
      } else out.flags[k] = true;
    } else if (a.startsWith('-') && a.length === 2) {
      const k = SHORT[a[1]!] ?? a[1]!;
      if (BOOLEAN_FLAGS.has(k)) out.flags[k] = true;
      else {
        out.flags[k] = argv[i + 1] ?? true;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

const SHORT: Record<string, string> = { f: 'follow', n: 'lines', y: 'yes', j: 'json', h: 'help' };
const BOOLEAN_FLAGS = new Set(['confirm-stopped', 'remote', 'adopt-legacy-journal', 'scan', 'dedupe', 'restore', 'purge', 'with-hooks', 'no-hooks', 'no-service', 'no-project', 'experimental', 'no-skill', 'now', 'version', 'strict', 'follow', 'yes', 'json', 'help', 'all', 'dry-run', 'foreground', 'force', 'no-changes-ok', 'watch', 'details', 'with-hook', 'no-hub', 'open', 'draft', 'quiet', 'hooks-path', 'private-network', 'invitation', 'only-work', 'only-agents', 'enable', 'disable', 'route', 'allow-remote-endpoint']);

// Only these flags take prose, which may begin with a dash. Every other flag keeps the rule that a dash-leading
// argument is never its value, so a switch missing from BOOLEAN_FLAGS cannot swallow the option after it.
const FREE_TEXT_FLAGS = new Set(['note', 'feature', 'outcome']);
const looksLikeOption = (arg: string) => arg === '--' || /^--[A-Za-z][\w-]*(=|$)/.test(arg) || /^-[A-Za-z]$/.test(arg);

const flag = (a: Args, k: string) => (typeof a.flags[k] === 'string' ? (a.flags[k] as string) : undefined);
const list = (a: Args, k: string) => flag(a, k)?.split(',').map((s) => s.trim()).filter(Boolean);


// ---------- output helpers ----------

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = c('1');
const dim = c('2');
const red = c('31');
const green = c('32');
const yellow = c('33');
const cyan = c('36');

const STATUS_COLOR: Record<string, (s: string) => string> = {
  queued: dim, running: cyan, verifying: cyan, ready: green, merging: green, done: green, needs_human: yellow, failed: red, canceled: dim,
};

function die(msg: string): never {
  console.error(red(`✖ ${msg}`));
  process.exit(1);
}

// ---------- hub discovery ----------

/** Remote hub if configured, the local running hub if any, otherwise direct database access. */
async function getClient(a: Args, opts: { needHub?: boolean } = {}): Promise<Client> {
  const remote = flag(a, 'hub') ?? process.env.YARDMASTER_HUB;
  if (remote) {
    const opts = { privateNetwork: a.flags['private-network'] === true || flag(a, 'private-network') === 'true' || process.env.YARDMASTER_PRIVATE_NETWORK === '1' };
    const explicit = flag(a, 'token') ?? process.env.YARDMASTER_TOKEN;
    const hubUrl = normalizeHubUrl(remote, opts);
    const projectId = !explicit && !isLoopbackHub(hubUrl)
      ? flag(a, 'project') ?? await projectIdFor(await mainRepoRoot(process.cwd()) ?? process.cwd()).catch(() => undefined) : undefined;
    const { hub, token } = hubCredential(hubUrl, explicit, { ...opts, projectId, machineId: projectId ? machineId() : undefined });
    if (!token) throw new Error('No local hub token. Start the local hub first.');
    return remoteClient(hub, token, opts);
  }
  let url = await runningHubUrl();
  // A second hub here would only split the work, and its empty board would look like lost tasks.
  const joined = url ? null : onlyOnHub();
  if (joined) throw new Error(joined);
  if (!url && opts.needHub && !a.flags['no-hub']) {
    url = await startHubInBackground();
    console.log(dim(`Started the Yardmaster hub in the background (${url}).`));
  }
  if (url) return remoteClient(url, hubToken(), { ownerLocal: true });
  const coord = new Coordinator(openDb());
  const cleanup = createCleanupSession(coord);
  return localClient(buildMethods(coord, { machineId: machineId(), cleanPlan: (p) => cleanup.plan(p), cleanRun: (p, planId) => cleanup.run(p, planId) }));
}

async function currentProject(client: Client, cwd = process.cwd()) {
  const root = await mainRepoRoot(cwd);
  if (!root) die('Run this inside a git repository (or pass --repo).');
  const id = await projectIdFor(root).catch((e: Error) => die(e.message));
  try {
    return await client['project.resolve']({ projectId: id });
  } catch {
    return await client['project.register']({ cwd: root });
  }
}

/** This folder's project on a hub that this computer joined, with a session to act as there. Null when its hub is here. */
async function joinedProject(a: Args, cwd = process.cwd()) {
  if (flag(a, 'hub') ?? process.env.YARDMASTER_HUB) return null;
  const root = await mainRepoRoot(cwd);
  const joined = root && joinFor(await projectIdFor(root).catch(() => null));
  if (!root || !joined) return null;
  const client = joinedClient(joined);
  return { client, joined, root, projectId: joined.projectId,
    session: () => client['session.register']({ name: 'ym-cli', agent: 'cli', projectId: joined.projectId, cwd: root, machineId: machineId() }) };
}

// ---------- commands ----------

const HELP = `${bold('Yardmaster')} ${VERSION}: share work across your coding agents and machines.

${bold('Start')}
  ym start                                 Start the hub, add this project, and connect coding agents
  ym prompt                                Print the setup prompt to paste into any coding agent
  ym connect [agent|all]                   Connect your coding agents to Yardmaster
  ym doctor                                Check that this machine is ready to run work

${bold('Work')}
  ym add "what you want"                   Add a task for a coding agent
  ym status                                Show what is running, waiting, or needs you
  ym show <id>                             Show one task (use ym logs <id> -f for live activity)
  ym approve <id>                          Approve finished work (also: retry, tell, stop, cancel)
  ym land                                  Bring finished work into your current branch
  ym ci ship                               Open one pull request for finished work

${bold('Other machines')}
  ym pair invite                           Create a one-time join link to add another machine
  ym start --join 'LINK'                   On the other machine: join your hub and start taking tasks
  ym machines                              Show your machines, what they can do, and why work waits

${bold('Dashboard on any device')}
  ym dashboard                             Open the dashboard on this computer
  ym cloud setup --url <url> [--code "..."]  Turn on remote access through your relay
  ym cloud invite                          Create a 10-minute one-time code and QR link for a device

Run ym help <command> for one command, or ym help all for every command (demo, call, plan, features, hub, service, worker, pause, clean, local models, CI, recovery, devices, providers, plugins).
`;

const HELP_ALL = `${bold('Yardmaster')} ${VERSION}: every command.

${bold('Start')}
  ym start                     Start the hub, add this project, and connect coding agents
                               (--agent claude,codex --no-hooks --no-service --no-project --dry-run --json)
  ym prompt                    Print the setup prompt to paste into any coding agent
  ym setup [--agent codex]     Run guided project setup (--dry-run previews without changing files)
  ym init                      Add this project and detect coding agents and checks
  ym doctor [--details]        Check what is ready and what to fix (--strict, --details, --json)
  ym verify [--dry-run]        Run project checks and configured external checks on your last commit (commit your changes first; JSON output)
  ym connect [agent|all]       Connect Claude Code, Codex, Cursor, OpenCode, or Gemini (--no-hooks to skip file guards)
  ym demo                      Try Yardmaster with a fake agent without spending tokens

${bold('Work')}
  ym add "what you want"       Add a task (--files, --after, --agent, --tier cheap|standard|strong, --on NAME|macos|linux|windows)
                               (--feature "name" groups related tasks; --outcome "..." describes the result)
  ym plan "a bigger goal"      Split a goal into parallel tasks (--yes to add them)
  ym status                    Show what is running, waiting, or needs you (--watch, --all, --json)
  ym features [--project ID]   Show each feature, its progress, and what needs you (--json)
  ym show <id>                 Show one task (also: ym logs <id> [-f], ym cancel|stop|approve <id>)
  ym retry <id> [--note "..."] Run stopped work again, with an optional note for the next attempt
  ym tell <id> "do X instead"  Guide a running coding agent (keeps its work so far)
  ym pause [--now] [--all]     Stop new work from starting (--now asks running agents to stop; checks and reviews finish)
  ym resume                    Start waiting work again
  ym land                      Bring finished work into your current branch
  ym clean [--yes]             Remove old worktrees, merged branches, and expired reserved files; never unmerged work
  ym disk                      Show disk usage and what can be freed (--scan finds duplicate dependencies)
  ym report [--days 7] [--all] Show recorded costs, token coverage, completions, and retries
  ym learn "..." [--files g]   Save a lesson for future coding agents in this project
  ym lessons [--all]           Show saved lessons (ym lessons forget <id> retires one)

${bold('For coding agents')}
  ym call                      List Yardmaster tools to use from any shell
  ym call yard_status          Run a tool (pass JSON as one argument, or - to read stdin)

${bold('Dashboard on any device')}
  ym dashboard                 Open the dashboard on this computer
  ym cloud setup --url https://your-relay [--code "..."]  Turn on remote access through your relay
  ym cloud invite              Create a 10-minute one-time code and QR link for a device
  ym cloud code "<your-code>"  Set or change your reusable access code (12 characters or more)
  ym cloud status | off        Check remote access, or turn it off
  ym dashboard invite          On the hub computer: create a one-time code for a browser that opens your private HTTPS dashboard
  ym dashboard devices         List signed-in devices and unused one-time codes
  ym dashboard revoke ID       Sign out a device (add --invitation to cancel a one-time code)

${bold('Other machines')}
  ym hub start|stop|restart|status|run [--host 0.0.0.0] [--port 7777]  Manage the hub process
  ym service [install|uninstall]  Keep the hub running across crashes and restarts
  ym machines [--json]         List machines that run your tasks and why any machine is pausing work
  ym machines allow|ask NAME   Choose whether coding agents on a joined machine may run tasks on other machines without asking
  ym pair invite [--project ID]  Create a one-time join link and agent prompt to add another machine
                               (--only-work: run tasks only; --only-agents: use Yardmaster tools only)
  ym start --join 'LINK' [--clone DIR]  On the other machine: join your hub and start taking tasks
  ym worker status|stop|restart  On a joined machine: check, stop, or restart taking tasks
  ym leave                     On a joined machine: stop taking tasks and give up its access
  ym pair list                 List joined machines and unused invitations (hub computer only)
  ym pair revoke ID [--invitation]  End a machine's access to one project (repeat for each ID in ym pair list), or cancel an unused invitation
  ym pair join CODE --hub URL  Connect directly without a relay (use --private-network for HTTP on an encrypted private network)
  ym worker --hub URL [--repo path]  Run tasks directly for a hub while this terminal stays open
  ym token                     Show the hub owner token (full hub access; never share it)

${bold('CI costs (GitHub Actions)')}
  ym ci audit [owner/repo]     Show where Actions minutes went and what to fix (--owner, --days)
  ym ci init                   Add a pre-push check gate and print the workflow guard
  ym ci budget | status | ship Show CI spend, gate status, or open one pull request for finished work (ym ci help for all)

${bold('Recovery, devices, providers, and plugins')}
  ym recover                   Replay saved planning usage before releasing budget
  ym recover --confirm-stopped <id> --note "how you checked"  Confirm an unrecorded local process stopped (add --remote for a lost machine)
  ym integration adopt <project> --head <SHA> --note "what you checked"  Check and keep interrupted merge work
  ym local status|models [--json]  Check configured and local model servers
  ym local configure --provider ollama --model NAME [--route] [--review]  Set up a local model
  ym providers list [--json]   List configured external check providers and routes
  ym providers plan|run <capability> [--input file.json] [--json]  Explain or run an external check once
  ym providers pending | resolve <id> --note "..."  Inspect or settle an unfinished external check
  ym devices status|evidence [--task id] [--json]  Show device and build slots and recorded evidence
  ym devices reap | release <lease-id> --note "..."  Free slots from crashed holders or resolve failed cleanup
  ym devices recover <lease-id> --note "..."  Free a stale slot whose holder cannot be identified
  ym devices lease <build|simulator|physical> -- <command...>  Run a command while holding a machine-wide slot
  ym plugin new <name> [--kind adapter|notifier|provider] [--describe "..."] [--with claude]  Create a plugin
  ym plugin test <name> | list  Test or list plugins
  ym presets                   List project presets
  ym version [--json]          Show version and build information
  ym licenses                  Show third-party licenses and notices
`;

/** What the full list says about one command, or the whole list when it does not name it. */
function commandHelp(command: string): string {
  const entries = HELP_ALL.split(/\n(?=\S|  ym |$)/).filter((entry) => entry.startsWith('  ym '));
  const named = /^[\w-]+$/.test(command) ? entries.filter((entry) => new RegExp(`\\bym (?:[\\w-]+\\|)*${command}(?![\\w-])`).test(entry)) : [];
  return named.length ? named.join('\n') : HELP_ALL;
}

async function cmdInit(a: Args) {
  const root = await mainRepoRoot(process.cwd());
  if (!root) die('Not a git repository. Run "git init" and make a first commit first.');
  const preset = flag(a, 'preset') ?? 'balanced';
  if (!(preset in PRESETS)) die(`Unknown preset ${preset}. Options: ${Object.keys(PRESETS).join(', ')}`);
  const { project, wrote } = await registerRepo(await getClient(a), root, preset);
  if (wrote) {
    const { verify } = loadConfig(root);
    console.log(green(`✔ Wrote ${PROJECT_CONFIG_FILE}`) + dim(` (preset ${preset}${verify.length ? `, checks: ${verify.join(' && ')}` : ', no test command found: add one to "verify"'})`));
    console.log(dim(`  Commit it so every machine and teammate uses the same settings.`));
  }
  const agents = detectAgents(loadConfig(root));
  console.log(green(`✔ Registered ${project.name}`) + dim(` (base branch ${project.base_branch}, id ${project.id})`));
  console.log(agents.length ? `Agents found: ${agents.map((x) => bold(x)).join(', ')}` : yellow('No coding agents found on PATH. Install Claude Code, Codex, OpenCode, Cursor CLI or Gemini CLI.'));
  console.log(`\nNext:\n  ${cyan('ym doctor')}               check local setup\n  ${cyan('ym connect all')}          connect your coding agents\n  ${cyan('ym add "what you want"')}  add your first task`);
}

async function cmdAdd(a: Args) {
  const title = a._.slice(1).join(' ').trim();
  if (!title) die('Say what you want done: ym add "fix the login redirect"');
  if (a.flags.on === true) die('Name a computer after --on: ym add "..." --on NAME. See ym machines. macos, linux and windows work too.');
  const tier = flag(a, 'tier') as Tier | undefined;
  if (tier && !TIERS.includes(tier)) die(`--tier must be one of ${TIERS.join(', ')}`);
  const joined = await joinedProject(a);
  if (joined && a.flags.force) die('--force works only on the hub computer.');
  const client = joined?.client ?? await getClient(a, { needHub: true });
  const project = joined ? { id: joined.projectId } : await currentProject(client);
  const res = await client['task.add']({
    projectId: project.id,
    createdBy: joined ? await joined.session() : 'cli',
    force: joined ? undefined : Boolean(a.flags.force),
    tasks: [{
      title: taskTitle(title),
      prompt: flag(a, 'prompt') ?? title,
      files: list(a, 'files'),
      after: list(a, 'after'),
      agent: flag(a, 'agent'),
      tier,
      verify: flag(a, 'verify') ? [flag(a, 'verify')!] : undefined,
      priority: flag(a, 'priority') ? Number(flag(a, 'priority')) : undefined,
      budgetUsd: flag(a, 'budget') ? Number(flag(a, 'budget')) : undefined,
      allowNoChanges: Boolean(a.flags['no-changes-ok']),
      bestOf: flag(a, 'best-of') ? Number(flag(a, 'best-of')) : undefined,
      review: flag(a, 'review') === 'always' || flag(a, 'review') === 'never' ? (flag(a, 'review') as 'always' | 'never') : undefined,
      feature: flag(a, 'feature'),
      outcome: flag(a, 'outcome'),
      on: flag(a, 'on'),
    }],
  });
  for (const t of res.created) {
    console.log(green(`✔ Queued ${bold(t.id)}`) + ` ${t.title} ${dim(`[${t.tier}${t.scope.length ? `; files ${t.scope.join(', ')}` : ''}]`)}`);
    if (t.place_pending) console.log(yellow(`  It waits for you to let it run on another computer. On the hub computer run ym approve ${t.id}, or use the dashboard.`));
  }
  for (const d of res.duplicates) console.log(yellow(`= Already queued as ${d.existing} "${d.existingTitle}". Use --force to add it anyway.`));
}

async function cmdPlan(a: Args) {
  const goal = a._.slice(1).join(' ').trim();
  if (!goal) die('Describe the goal: ym plan "add CSV export to reports with tests"');
  const root = (await mainRepoRoot(process.cwd())) ?? die('Run inside a git repository.');
  const config = loadConfig(root);
  const installed = detectAgents(config);
  const preferred = routingFor(config, 'strong');
  const defaultAgent = preferred.includes('local') ? preferred.find(name => installed.includes(name)) : installed[0];
  const agent = flag(a, 'agent') ?? defaultAgent ?? die('No coding agent available to plan with.');
  const client = await getClient(a);
  const project = await currentProject(client, root);
  const costCoverage = agent === 'local' ? 'zero API cost' : 'admission and reactive budget limits apply';
  console.log(dim(`Asking ${getAdapter(agent, config)?.label ?? agent} to plan (read-only; ${costCoverage})...`));
  const { planGoalManaged } = await import('./planner.ts');
  const plan = await planGoalManaged(goal, { hub: (flag(a, 'hub') ?? process.env.YARDMASTER_HUB) || `local:${resolve(paths.db())}`, cwd: root, agent, config, client, projectId: project.id, machineId: machineId() });
  const { tasks, costUsd } = plan;
  console.log(bold(`\nPlan (${tasks.length} tasks, planning cost ${formatUsd(costUsd)}):`));
  for (const t of tasks) console.log(`  ${cyan(t.key ?? '-')} ${t.title} ${dim(`[${t.tier ?? 'auto'}${t.files?.length ? `; ${t.files.join(', ')}` : ''}${t.after?.length ? `; after ${t.after.join(', ')}` : ''}]`)}`);
  let go = Boolean(a.flags.yes);
  if (!go && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    go = /^y/i.test(await rl.question('\nQueue these tasks? [y/N] '));
    rl.close();
  }
  if (!go) return console.log(dim('Nothing queued. Re-run with --yes to queue.'));
  const hubClient = await getClient(a, { needHub: true });
  const target = await currentProject(hubClient, root);
  const res = await hubClient['task.add']({ projectId: target.id, tasks, createdBy: `plan:${agent}` });
  console.log(green(`✔ Queued ${res.created.length} task(s).`) + (res.duplicates.length ? yellow(` Skipped ${res.duplicates.length} duplicate(s).`) : ''));
}

function taskLine(t: { id: string; title: string; status: string; label: string; agent?: string | null; waiting?: string | null; lastActivity?: string | null; cost?: number; assignee?: string | null }) {
  const color = STATUS_COLOR[t.status] ?? ((s: string) => s);
  const who = t.assignee?.startsWith('session:') ? t.assignee.slice(8) : t.agent ?? '';
  const detail = t.waiting ?? t.lastActivity ?? '';
  return `  ${color(t.label.padEnd(14))} ${bold(t.id)} ${printable(clip(t.title, 50))}${who ? dim(` · ${who}`) : ''}${t.cost ? dim(` · ${formatUsd(t.cost)}`) : ''}${detail ? `\n${' '.repeat(17)}${dim(printable(clip(detail, t.waiting ? 220 : 100)))}` : ''}`;
}

async function cmdStatus(a: Args) {
  const joined = await joinedProject(a);
  if (joined) {
    if (a.flags.json || a.flags.watch) die('On a joined computer ym status shows plain text once. Open the dashboard for more.');
    return console.log(await joined.client['board.text']({ projectId: joined.projectId }));
  }
  const client = await getClient(a);
  const projectId = a.flags.all ? null : (await currentProject(client).catch(() => null))?.id ?? null;
  const render = async () => {
    const b = await client['board.status']({ projectId });
    if (a.flags.json) return console.log(JSON.stringify(b, null, 2));
    const lines: string[] = [];
    const hub = await runningHubUrl();
    lines.push(`${bold('Yardmaster')} ${hub ? green('● hub running') : yellow('○ hub not running (ym hub start)')}  ${dim(`spent today ${formatUsd(b.spentToday)}`)}`);
    const machines = b.machines.filter((m) => m.online);
    if (machines.length) lines.push(dim(`Machines: ${machines.map((m) => `${m.name} (${m.running}/${m.maxParallel} busy, ${m.agents.join(' ') || 'no agents'}${m.diskFreeGb !== null ? `, ${m.diskFreeGb} GB free` : ''})`).join(', ')}`));
    for (const m of machines) {
      if (m.holding) lines.push(yellow(`${m.name} is not starting new work: ${m.holding}`));
      if (m.outdated) lines.push(yellow(`${m.name} runs Yardmaster ${m.version}, this hub runs ${VERSION}. See ym machines.`));
    }
    if (b.paused.paused) lines.push(yellow(bold(`Paused by ${b.paused.by}`)) + yellow(': no new work starts. Resume with "ym resume".'));
    if (b.budgetRunsOutAt) lines.push(yellow(`At this pace today's budget runs out around ${new Date(b.budgetRunsOutAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`));
    if (b.attention.length) {
      lines.push('', yellow(bold(`Needs you (${b.attention.length})`)));
      for (const t of b.attention) lines.push(`  ${yellow('!')} ${bold(t.id)} ${printable(clip(t.title, 60))}\n    ${printable(clip(t.why, 320))}`);
    }
    if (b.warnings.length) {
      lines.push('', bold('Heads up'));
      for (const w of b.warnings) lines.push(`  ${cyan('~')} ${clip(w.message, 220)}`);
    }
    if (b.active.length) {
      lines.push('', bold('In progress'));
      for (const t of b.active) lines.push(taskLine(t));
    }
    if (b.recentDone.length) {
      lines.push('', bold('Recently done'));
      for (const t of b.recentDone) lines.push(`  ${green('✔')} ${bold(t.id)} ${printable(clip(t.title, 60))}${t.summary ? dim(` · ${printable(clip(t.summary, 70))}`) : ''}`);
    }
    if (!b.active.length && !b.attention.length && !b.recentDone.length) lines.push('', dim('Nothing queued. Try: ym add "describe a change"'));
    if (a.flags.watch && tty) process.stdout.write('\x1b[2J\x1b[H');
    console.log(lines.join('\n'));
  };
  await render();
  if (a.flags.watch) setInterval(() => void render(), 2000);
}

/** All that a task from another computer asks for. Once the owner agrees, an agent carries it out where it wants to run. */
function placeRequest(t: Task): string {
  return `${yellow(printable(t.attention ?? 'An agent on another computer asks to run this elsewhere.'))}\n\n${bold('What it asks for')}\n${printable(t.prompt)}\n`;
}

const filesLine = (t: Task): string => (t.scope.length ? `Files: ${printable(t.scope.join(', '))}${t.scope_inferred ? dim(' (guessed from the request)') : ''}` : '');

async function cmdShow(a: Args) {
  const id = a._[1] ?? die('Which task? ym show <id>');
  const client = await getClient(a);
  const d = await client['task.get']({ id });
  if (a.flags.json) return console.log(JSON.stringify(d, null, 2));
  const t = d.task;
  console.log(`${bold(t.id)} ${printable(t.title)}\n${(STATUS_COLOR[t.status] ?? dim)(d.label)}  attempt ${t.attempts}/${t.max_attempts}  tier ${t.tier}  ${formatUsd(t.cost_usd)}  created ${ago(t.created_at)} ago`);
  if (d.waiting) console.log(yellow(`Waiting: ${d.waiting}`));
  if (t.place_pending) console.log(placeRequest(t));
  else if (t.attention) console.log(yellow(`Needs you: ${printable(t.attention)}`));
  if (t.scope.length) console.log(filesLine(t));
  if (d.deps.length) console.log(`After: ${d.deps.map((x) => `${x.id} (${x.status})`).join(', ')}`);
  if (t.branch) console.log(`Branch: ${t.branch}${t.worktree ? dim(`  worktree ${t.worktree}`) : ''}`);
  if (t.summary) console.log(`\n${bold('Summary')}\n${printable(t.summary)}`);
  if (t.last_error && t.status !== 'done') console.log(`\n${bold('Last problem')}\n${printable(clip(t.last_error, 1500))}`);
  if (d.runs.length) {
    console.log(`\n${bold('Runs')}`);
    for (const r of d.runs) {
      const verdict = r.role === 'review' && r.verdict ? (JSON.parse(r.verdict) as { verdict: string }).verdict : null;
      console.log(`  #${r.attempt} ${r.role === 'review' ? 'review by ' : ''}${r.agent}${r.model ? `/${r.model}` : ''} ${verdict ?? r.status}${r.stop_reason ? ` (${r.stop_reason})` : ''} ${formatUsd(r.cost_usd)}${r.cost_estimated ? dim(' est.') : ''}${r.lessons.length ? dim(` briefed with ${r.lessons.length} lesson(s)`) : ''} ${dim(`${ago(r.started_at)} ago on ${r.machine_id}`)}`);
    }
    if (t.policies.length) console.log(dim(`  rules applied: ${t.policies.join(', ')}`));
    if (t.race_group) console.log(dim(`  part of a race: ${t.race_group}`));
  }
  console.log(`\n${bold('Recent events')}`);
  for (const e of d.events.slice(-12)) console.log(`  ${dim(new Date(e.ts).toLocaleTimeString())} ${printable(e.message)}`);
}

async function cmdLogs(a: Args) {
  const id = a._[1] ?? die('Which task? ym logs <id>');
  const client = await getClient(a);
  const n = Number(flag(a, 'lines') ?? 60);
  let printed = '';
  const show = async () => {
    const text = await client['task.logs']({ id, lines: a.flags.follow ? 2000 : n });
    const fresh = text.startsWith(printed) ? text.slice(printed.length) : text;
    if (fresh) process.stdout.write(fresh);
    printed = text;
  };
  await show();
  if (a.flags.follow) setInterval(() => void show(), 1000);
}

async function cmdRecover(a: Args) {
  const client = await getClient(a);
  const { recoverPlanningReceipts } = await import('./planning-journal.ts');
  const receipts = await recoverPlanningReceipts(client, { hub: (flag(a, 'hub') ?? process.env.YARDMASTER_HUB) || `local:${resolve(paths.db())}`, machineId: machineId() });
  if (!a._[1] && a.flags['confirm-stopped'] !== true) {
    if (a.flags.json) return console.log(JSON.stringify(receipts));
    console.log(green(`Planning receipts recovered: ${receipts.replayed.length}.`));
    for (const item of receipts.pending) console.log(yellow(`${item.runId}: ${item.reason}`));
    if (receipts.skippedLive.length) console.log(dim(`Kept ${receipts.skippedLive.length} live or unverified invocation receipt(s).`));
    return;
  }
  if (a.flags['confirm-stopped'] !== true) die('Use ym recover --confirm-stopped <task> --note "how you verified process exit".');
  const id = a._[1] ?? die('Pass the task id shown by the process-recovery warning.');
  const note = flag(a, 'note');
  if (!note || note.trim().length < 12) die('Pass --note with how you confirmed every process has stopped (at least 12 characters).');
  if (receipts.replayed.includes(id)) return console.log(green(`✔ ${id}: final planning usage replayed and exit acknowledged.`));
  if (id.startsWith('r-')) await client['plan.confirmStopped']({ runId: id, by: 'you', note });
  else if (id.startsWith('p-')) await client['integration.confirmStopped']({ projectId: id, by: 'you', note });
  else await client['task.control']({ id, action: 'confirm-stopped', by: 'you', note, remote: a.flags.remote === true });
  console.log(green(`✔ ${id}: owner exit attestation recorded. Work is preserved.${id.startsWith('t-') ? ` Retry with ym retry ${id}.` : ''}`));
}

async function cmdIntegration(a: Args) {
  if (a._[1] !== 'adopt') die('Use ym integration adopt <project> --head <inspected SHA> --note "what you verified".');
  const projectId = a._[2] ?? die('Pass the project id shown by the integration warning.');
  const head = flag(a, 'head'); const note = flag(a, 'note');
  if (!head || !/^[a-f0-9]{40,64}$/.test(head) || !note || note.trim().length < 12) die('Pass --head with the exact inspected SHA and --note with at least 12 characters.');
  const client = await getClient(a);
  await client['integration.adopt']({ projectId, head, by: 'you', note });
  console.log(green('✔ Inspected integration commit checked and preserved. Pending artifacts return to verification and integration.'));
}

async function cmdControl(a: Args, action: 'retry' | 'cancel' | 'stop' | 'approve') {
  const id = a._[1] ?? die(`Which task? ym ${action} <id>`);
  if ('note' in a.flags && action !== 'retry') die(`--note goes with ym retry. To steer a task, use ym tell ${id} "what to do differently".`);
  const note = 'note' in a.flags ? flag(a, 'note')?.trim() || die('Pass the note after --note, for example ym retry <id> --note "use the existing date helper".') : undefined;
  const client = await getClient(a);
  // A task that waits to run on another computer is agreed to as that, so running this twice never approves a merge.
  const asked = action === 'approve' ? (await client['task.get']({ id })).task : null, place = asked?.place_pending;
  if (asked && place) console.log(`${bold(asked.id)} ${printable(asked.title)}\n${placeRequest(asked)}${filesLine(asked)}`);
  const t = await client['task.control']({ id, action, by: 'you', ...(note ? { note } : {}), ...(place ? { place } : {}) });
  if (place) return console.log(green(`✔ ${t.id} may run there now.`) + ` Its finished change goes through your usual checks and approval. To stop it: ym cancel ${t.id}`);
  console.log(green(`✔ ${t.id} is now ${STATUS_LABEL[t.status]}${note ? ', with your note for its next attempt' : ''}`));
}

async function cmdPause(a: Args, pause: boolean) {
  const client = await getClient(a);
  const projectId = a.flags.all ? null : (await currentProject(client).catch(() => null))?.id ?? null;
  if (pause) {
    await client['fleet.pause']({ projectId, stopRunning: Boolean(a.flags.now), by: 'you' });
    console.log(green(`✔ Paused ${projectId ? 'this project' : 'everything'}.`) + (a.flags.now ? ' Asked running coding agents to stop. Checks and reviews already running will finish.' : ' Running coding agents finish their current task; nothing new starts.'));
  } else {
    await client['fleet.resume']({ projectId, by: 'you' });
    console.log(green('✔ Resumed. Waiting work will start again.'));
  }
}

async function cmdTell(a: Args) {
  const id = a._[1] ?? die('Which task? ym tell <id> "what to do differently"');
  const note = a._.slice(2).join(' ').trim() || die('Say what the agent should do differently.');
  const client = await getClient(a);
  const t = await client['task.control']({ id, action: 'redirect', by: 'you', note });
  console.log(green(`✔ ${t.id} will ${t.status === 'running' ? 'restart with your guidance, keeping its work so far' : 'use your guidance on its next attempt'}.`));
}

const fmtBytes = (b: number) => (b < 1e9 ? `${Math.round(b / 1e6)} MB` : `${(b / 1e9).toFixed(1)} GB`);

/** Duplicate dependency installs anywhere on this machine (no hub needed), and recoverable sharing of them. */
async function cmdDiskDeps(a: Args): Promise<boolean> {
  if (a.flags.restore) {
    const r = restoreLatest();
    if (!r.restored.length && !r.skipped.length) console.log('Nothing to restore.');
    for (const p of r.restored) console.log(green(`✔ restored ${p}`));
    for (const s of r.skipped) console.log(yellow(`  kept ${s.path}: ${s.why}`));
    return true;
  }
  if (a.flags.purge) {
    const n = purgeDedupeTrash();
    console.log(n ? green(`✔ Deleting ${n} kept batch(es) of originals in the background; the space comes back as it goes.`) : 'The dedupe trash is empty.');
    return true;
  }
  if (!a.flags.scan && !a.flags.dedupe) return false;
  // Originals kept for undo are deleted for good after 3 days.
  purgeDedupeTrash(3 * 86_400_000);
  const roots = a._.slice(1).length ? a._.slice(1).map((p) => expandHome(p)) : defaultScanRoots();
  if (!roots.length) die('No project folders found. Pass the folders to scan: ym disk --scan ~/code');
  const progress = process.stderr.isTTY ? (d: number, t: number) => process.stderr.write(`\r  measuring ${d}/${t} dependency folders`.padEnd(50)) : undefined;
  const r = await scanDeps(roots, { onProgress: progress });
  if (progress) process.stderr.write('\r'.padEnd(52) + '\r');
  if (a.flags.json && !a.flags.dedupe) return (console.log(JSON.stringify(r, null, 2)), true);
  const reclaim = r.identical.reduce((n, g) => n + g.reclaimable, 0);
  console.log(`${bold(`${r.dirs.length} node_modules folders`)} in ${roots.map((x) => x.replace(homedirPath(), '~')).join(', ')}: ${bold(fmtBytes(r.total))}`);
  if (r.identical.length) {
    console.log(`\n${bold('Identical installs')} (same lockfile and same installed packages) ${green(`${fmtBytes(reclaim)} reclaimable`)}`);
    for (const g of r.identical.slice(0, 10)) console.log(`  ${String(g.dirs.length).padStart(2)} copies  ${fmtBytes(g.reclaimable).padStart(8)}  ${dim(g.dirs.slice(0, 3).map((d) => d.project.replace(homedirPath(), '~')).join(', '))}${g.dirs.length > 3 ? dim(', ...') : ''}`);
  }
  if (r.sameLock.length) {
    const n = r.sameLock.reduce((x, g) => x + g.dirs.length, 0);
    console.log(dim(`\n${n} more folders share a lockfile but were installed differently, so they can't be shared as they are (a fresh "npm ci" in each would make them identical).`));
  }
  console.log(dim('Sizes count every copy in full; copies that are already clones of each other take less real space.'));
  if (!a.flags.dedupe) {
    if (reclaim > 0) console.log(`\nShare them (experimental): ${cyan('ym disk --dedupe')} shows what would change; add ${cyan('--experimental --yes')} to do it. Originals are kept for undo until ${cyan('ym disk --purge')} or 3 days.`);
    return true;
  }
  // It replaces dependency folders across projects (other tools' worktrees included), so it stays opt-in for now.
  if (a.flags.yes && !a.flags.experimental) die('Sharing installs is experimental: it replaces node_modules folders across your projects. Review the dry run, then add --experimental --yes. Undo with ym disk --restore.');
  const apply = !!a.flags.yes;
  let freed = 0;
  for (const g of r.identical) {
    const out = await dedupeGroup(g, { dryRun: !apply });
    for (const e of out.replaced) {
      freed += g.dirs.find((d) => d.path === e.path)?.bytes ?? 0;
      console.log(`${apply ? green('✔ shared') : '  would share'} ${e.path.replace(homedirPath(), '~')} ${dim(`with ${e.from.replace(homedirPath(), '~')}`)}`);
    }
    for (const s of out.skipped) console.log(yellow(`  left ${s.path.replace(homedirPath(), '~')}: ${s.why}`));
  }
  if (!apply) console.log(`\nAbout ${bold(fmtBytes(freed))} would come back. Close dev servers in those projects, then run ${cyan('ym disk --dedupe --yes')}.`);
  else console.log(`\n${green(`✔ About ${fmtBytes(freed)} will come back`)} once the kept originals are purged (${cyan('ym disk --purge')}, or automatically after 3 days). Undo: ${cyan('ym disk --restore')}.`);
  return true;
}

async function cmdDisk(a: Args) {
  if (await cmdDiskDeps(a)) return;
  const client = await getClient(a);
  const projectId = a.flags.all ? null : (await currentProject(client).catch(() => null))?.id ?? null;
  const r = await client['disk.report']({ projectId });
  if (a.flags.json) return console.log(JSON.stringify(r, null, 2));
  const fmt = fmtBytes;
  const low = r.freeGb < r.minFreeGb;
  console.log(`${bold('Disk')}  ${low ? red(`${r.freeGb.toFixed(1)} GB free`) : green(`${r.freeGb.toFixed(1)} GB free`)} ${dim(`(new work pauses below ${r.minFreeGb} GB)`)}`);
  console.log(`Worktrees use ${bold(fmt(r.worktreesBytes))}${r.quotaGb ? dim(` of a ${r.quotaGb} GB quota`) : ''}, logs ${fmt(r.logsBytes)}.`);
  if (r.worktrees.length) {
    console.log(bold('\nLargest worktrees'));
    for (const w of r.worktrees.slice(0, 12)) console.log(`  ${fmt(w.bytes).padStart(8)}  ${(STATUS_COLOR[w.status] ?? dim)((STATUS_LABEL[w.status as keyof typeof STATUS_LABEL] ?? w.status).padEnd(14))} ${w.taskId} ${dim(clip(w.title ?? '', 50))}`);
  }
  console.log(r.reclaimableBytes > 0 ? `\n${green(fmt(r.reclaimableBytes))} can be freed safely: run ${cyan('ym clean --yes')}.` : dim('\nNothing more can be freed without touching unmerged work.'));
}

async function cmdReport(a: Args) {
  const days = Number(a.flags.days === undefined ? 7 : flag(a, 'days'));
  if (!Number.isInteger(days) || days < 1 || days > 365) die('--days requires a whole number from 1 to 365.');
  if (a.flags.project !== undefined && !flag(a, 'project')?.trim()) die('--project requires a project id.');
  if (a.flags.all && a.flags.project) die('Choose either --all or --project.');
  const client = await getClient(a);
  const projectId = a.flags.all ? null : flag(a, 'project') ?? (await currentProject(client)).id;
  const r = await client['report.summary']({ projectId, days });
  if (a.flags.json) return console.log(JSON.stringify(r, null, 2));
  const usd = (n: number | null) => (n === null ? 'n/a' : formatUsd(n));
  const secs = (n: number | null | undefined) => (n === null || n === undefined ? 'n/a' : n < 90 ? `${Math.round(n)}s` : `${(n / 60).toFixed(1)} min`);
  console.log(bold(`Last ${days} day${days === 1 ? '' : 's'}${projectId ? '' : ', all projects'}`));
  const c = r.coverage;
  const t = r.tasks;
  console.log(`  Tasks: ${t.done} completed, ${t.open} open, ${t.needsYou} need you, ${t.failed} failed, ${t.canceled} canceled`);
  if (!c) {
    console.log('  This hub does not report usage coverage or distinguish merges from other completions.');
    console.log(`  Recorded spend: ${usd(r.spend.total)}. Savings unknown.`);
    return;
  }
  if (t.done) console.log(`  Completed: ${green(`${t.merged} merged`)}, ${t.reports} report-only, ${t.branchOnly} branch-only, ${t.unknown} unknown`);
  if (c.runs) {
    const partial = r.spend.partial ?? (c.cost.unknown.runs > 0 || c.unfinished > 0);
    const total = partial && !r.spend.total ? 'unknown' : usd(r.spend.total);
    const breakdown = partial ? '' : `  (agents ${usd(r.spend.implement)}, reviews ${usd(r.spend.review)}, planning ${usd(r.spend.plan)})`;
    console.log(`  Recorded spend${partial ? ' (partial)' : ''}: ${bold(total)}${r.spend.estimated ? ' (includes estimates)' : ''}${breakdown}`);
    const costs = Object.entries(c.cost).filter(([, b]) => b.runs).map(([kind, b]) =>
      `${b.runs} ${kind}${kind === 'unknown' && !b.usd ? '' : ` (${usd(b.usd)})`}`);
    console.log(`  Costs across ${c.runs} run${c.runs === 1 ? '' : 's'}: ${costs.join(', ')}${c.unfinished ? `, ${c.unfinished} unfinished` : ''}`);
    const tokens = (n: number, covered: number) => `${covered ? n : 'unknown'} (${covered}/${c.runs} runs)`;
    console.log(`  Recorded tokens: input ${tokens(r.tokens.in, c.tokens.withInput)}, output ${tokens(r.tokens.out, c.tokens.withOutput)}`);
    if (c.cost.local.runs) console.log('  Local runs have zero API spend. Compute and power are unmetered.');
    if (r.wasted) console.log(`  Recorded on failed or canceled work and failed attempts: ${yellow(usd(r.wasted))}`);
  } else console.log('  No runs recorded.');
  if (c.incompleteTasks) console.log(`  Completed tasks without a full run history in this window: ${c.incompleteTasks}`);
  if (t.merged) console.log(`  Per merged task: ${r.perMergedTask === null ? 'unknown' : bold(usd(r.perMergedTask)) + (r.perMergedTaskEstimated ? ' estimated' : '')}`);
  console.log(`  Savings unknown. ${r.savings.reason}`);
  if (r.retries.runs) {
    const { runs, resumed, avgFresh, avgResumed } = r.retries;
    console.log(`  Retries: ${runs}, ${resumed} resumed. Average cost: ${usd(avgResumed)} resumed, ${usd(avgFresh)} fresh.`);
  }
  const ph = r.phases;
  if (Object.keys(ph).length) console.log(`  Typical attempt: prepare ${secs(ph.prepare)}, agent ${secs(ph.agent)}, checks ${secs(ph.verify)}${ph.review !== undefined ? `, review ${secs(ph.review)}` : ''}, other ${secs(ph.collect)}`);
  if (r.waits.toStart !== null || r.waits.toMerge !== null) console.log(`  Waits: ${secs(r.waits.toStart)} from added to started, ${secs(r.waits.toMerge)} from checks passing to merged`);
  if (r.byAgent.length) {
    console.log('  Recorded by agent:');
    for (const x of r.byAgent.slice(0, 8)) {
      const name = x.model ? `${x.agent} (${x.model})` : x.agent;
      const cost = x.incomplete && !x.cost ? 'unknown' : usd(x.cost);
      const label = (x.incomplete ? ' partial' : '') + (x.estimated ? ' est.' : '');
      console.log(`    ${name.padEnd(28)} ${String(x.runs).padStart(4)} runs  ${cost.padStart(8)}${label}  ${dim(`${Math.round((x.success / x.runs) * 100)}% succeeded`)}`);
    }
  }
}

async function cmdFeatures(a: Args) {
  const client = await getClient(a);
  const list = await client['features.list']({ project: flag(a, 'project') ?? null });
  if (a.flags.json) return console.log(JSON.stringify(list, null, 2));
  if (!list.features.length) return console.log(dim(`No features yet. Group work with: ym add "..." --feature "what a person will be able to do"`));
  const several = new Set(list.features.map((f) => f.projectId)).size > 1;
  for (const f of list.features) {
    const first = f.flags[0];
    const color = first === 'needs_you' || first === 'stuck' ? yellow : f.stage === 'finished' ? green : (s: string) => s;
    const pieces = `${f.piecesDone} of ${f.piecesTotal} piece${f.piecesTotal === 1 ? '' : 's'} done`;
    console.log(`${color(STAGE_LABEL[f.stage].padEnd(18))} ${bold(clip(f.name, 70))}${several ? dim(` · ${f.projectName}`) : ''}${dim(` · ${pieces}`)}`);
    if (first) console.log(`${' '.repeat(19)}${yellow(FLAG_LABEL[first])}${f.why ? `: ${clip(f.why, 160)}` : ''}`);
  }
}

async function cmdService(a: Args) {
  const sub = a._[1] ?? 'status';
  if (sub === 'install') return installHubService(a);
  if (sub === 'uninstall') {
    const { installed } = await serviceStatus();
    const copy = await uninstallService();
    console.log(installed ? green('✔ Removed the hub service. Start it by hand with "ym hub start" when needed.') : dim('No hub service is installed.'));
    if (copy) console.log(`The service file had other settings than Yardmaster writes now. A copy is in ${copy}`);
    return;
  }
  if (sub !== 'status') die('ym service install [--host H] [--port P] | uninstall | status');
  const st = await serviceStatus();
  if (st.otherHome) return console.log(yellow(`The service on this account runs the hub for ${st.otherHome}, not for ${paths.home()}.`));
  if (!st.installed) return console.log(dim('Not installed. Run "ym service install" to keep the hub running in the background.'));
  if (st.unreachable) console.log(yellow(`! ${st.unreachable}`));
  else console.log(st.running ? green(`● Installed and running (pid ${st.pid ?? 'unknown'})`) : yellow(`○ Installed, but not running. Start it with: ym hub start. Its log: ${serviceLog()}`));
  noteOwnService(st);
  if (st.lingerCommand) console.log(yellow(`! This computer stops the hub when you log out. To keep it running: ${st.lingerCommand}`));
}

function noteOwnService(st: Pick<ServiceStatus, 'ownFile'>, what: 'hub' | 'worker' = 'hub'): void {
  if (st.ownFile) console.log(dim(`  The ${what} service is your own file, ${st.ownFile}. Yardmaster does not change it.`));
}

async function installHubService(a: Args) {
  const at = { host: flag(a, 'host'), port: flag(a, 'port') };
  const refused = ownFileNote('install');
  if (refused) die(refused);
  if (a.flags['dry-run']) {
    const files = serviceFiles(at);
    return console.log(`${bold(files.path)}\n${files.content}`);
  }
  readHubEnv(); // An unsafe file would keep the new service from starting; say so before changing anything.
  const kept = await ensureService(at, { reinstall: true });
  const failed = installProblem(kept, (await serviceStatus()).installed);
  if (failed) {
    console.log(yellow(`✖ ${failed}`));
    process.exitCode = 1;
    return;
  }
  console.log(green(`✔ The hub runs at ${kept.url}, starts at login and restarts if it crashes.`) + dim('\n  Stop it for good with: ym service uninstall'));
  if (kept.by !== 'service') return;
  if (kept.copy) console.log(`The earlier service file had other settings. A copy is in ${kept.copy}`);
  for (const step of [kept.lingerCommand && `This computer stops the hub when you log out. To keep it running: ${kept.lingerCommand}`, missingSignInStep()]) if (step) console.log(yellow(`! ${step}`));
}

function installProblem(kept: HubKept, installed: boolean): string | null {
  if (kept.by === 'unknown') return `Nothing was changed. ${kept.why}`;
  if (kept.by === 'service') return kept.undone && `The service was not changed. ${kept.undone}\nThe earlier service is back and runs the hub at ${kept.url}.`;
  return `${installed ? 'The service was not changed, and does not run the hub now' : 'The service is not installed'}: ${kept.why.replace(/\.$/, '')}.\nThe hub runs in the background for now, at ${kept.url}. It stops when this computer or container stops.\nIn a container, make "ym hub run" its main process.`;
}

async function cmdLand(a: Args) {
  const root = (await mainRepoRoot(process.cwd())) ?? die('Run inside the repository.');
  const joined = await landingHub(a, root);
  const client = joined ? null : await getClient(a);
  const project = joined ?? await currentProject(client!, root);
  // Read before the branch moves: work that finishes while it moves is not in this landing.
  const finishedBefore = Date.now();
  const from = joined ? await joined.fetch() : loadConfig(root).integration.branch;
  const done = await land(root, project.base_branch, from);
  switch (done.state) {
    case 'nothing': return die('Nothing has been merged yet.');
    case 'up-to-date': return console.log(green('✔ Your branch already has all finished work.'));
    case 'landed': {
      console.log(green(`✔ ${project.base_branch} now includes ${done.commits} commit(s) of finished agent work.`));
      // A joined computer has its own copy, and landing here says nothing about the owner's branch on the hub.
      const warning = client && await noteLanded((p) => client['features.landed'](p), { projectId: project.id, finishedBefore });
      if (warning) console.log(yellow(warning));
      return;
    }
    case 'diverged':
      console.log(yellow(`${project.base_branch} has new commits of its own, so this is not a fast-forward.`));
      console.log(`Review and merge yourself:  ${cyan(`git merge ${from}`)}`);
  }
}

const LAND_ANSWER_MS = 30_000;
/** Where finished work comes from on a joined computer. Any access to the project may read it. */
async function landingHub(a: Args, root: string) {
  if (flag(a, 'hub') ?? process.env.YARDMASTER_HUB) return null;
  const id = await projectIdFor(root).catch(() => null);
  const saved = joinFor(id) ?? (await runningHubUrl() ? null : joinedByLink().find((j) => j.projectId === id));
  if (!saved) return null;
  // A connection that breaks now is usually back within seconds.
  const giveUp = Date.now() + LAND_ANSWER_MS, client = patientClient(joinedClient(saved), () => giveUp);
  const { base_branch } = allows(saved, 'agents') ? await client['project.resolve']({ projectId: saved.projectId }) : await client['worker.project']({ projectId: saved.projectId });
  console.log(dim('Getting finished work from your hub...'));
  return { id: saved.projectId, base_branch, fetch: () => fetchFromHub({ url: saved.hub, token: new SavedAccess(saved), hubKey: saved.hubKey }, saved.projectId, root, new AbortController().signal, { say: (line) => console.log(dim(line)) }) };
}

function printPlan(plan: CleanPlan, executed: boolean) {
  if (!plan.remove.length) console.log(green('✔ Nothing to clean up.'));
  else {
    console.log(bold(executed ? `Removed ${plan.remove.length} item(s):` : `Would remove ${plan.remove.length} item(s):`));
    for (const i of plan.remove) console.log(`  ${dim(i.kind.padEnd(8))} ${clip(i.target, 90)}\n           ${dim(i.reason)}`);
  }
  if (plan.keep.length) {
    console.log(bold(`\nKept on purpose (${plan.keep.length}):`));
    for (const i of plan.keep) console.log(`  ${yellow(i.kind.padEnd(8))} ${clip(i.target, 90)}\n           ${dim(i.reason)}`);
  }
}

async function cmdClean(a: Args) {
  const client = await getClient(a);
  const projectId = a.flags.all ? undefined : (await currentProject(client).catch(() => null))?.id;
  const plan = (await client['clean.plan']({ projectId })) as CleanPlan;
  if (!a.flags.yes) {
    printPlan(plan, false);
    if (plan.remove.length) console.log(dim('\nRun "ym clean --yes" to do it.'));
    return;
  }
  const res = (await client['clean.run']({ projectId, planId: plan.planId })) as { removed: CleanPlan['remove']; failed: { item: { target: string }; error: string }[] };
  printPlan({ remove: res.removed, keep: plan.keep }, true);
  for (const f of res.failed) console.log(yellow(`  kept ${f.item.target}: ${f.error}`));
}

const HUB_STOPPED = green('✔ Hub stopped. Running agents were paused and will resume from their worktrees.');

async function cmdHub(a: Args) {
  const sub = a._[1] ?? 'status';
  const extra: string[] = [];
  if (flag(a, 'host')) extra.push('--host', flag(a, 'host')!);
  if (flag(a, 'port')) extra.push('--port', flag(a, 'port')!);
  if (sub === 'run') {
    loadHubEnv();
    const hub = new Hub({ host: flag(a, 'host'), port: flag(a, 'port') ? Number(flag(a, 'port')) : undefined });
    const url = await hub.start();
    writeHubInfo(url);
    console.log(`Yardmaster hub ${VERSION} on ${url} (machine ${hub.machineId})`);
    const shutdown = async () => {
      await hub.stop();
      clearHubInfo();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }
  if (sub === 'start') {
    const url = await startHubInBackground(extra);
    const service = await serviceStatus();
    console.log(green(`✔ Hub running at ${url}`) + dim(`  (logs: ${hubLog(service)})`));
    return noteOwnService(service);
  }
  if (sub === 'stop') {
    const service = await serviceStatus();
    console.log(await stopHub() ? HUB_STOPPED : dim('Hub was not running.'));
    if (service.ownFile) console.log(dim(`It ran from your own service file, ${service.ownFile}, which may start it again at your next login.`));
    else if (service.installed) console.log(dim('It starts again at your next login. To stop it for good: ym service uninstall'));
    return;
  }
  if (sub === 'restart') {
    const running = await runningHubUrl();
    await checkRestart(extra).catch((err: Error) => die(`${err.message}\n${running ? 'The hub was not restarted. It keeps running as before.' : 'The hub was not started.'}`));
    console.log(await stopHub() ? HUB_STOPPED : dim('Hub was not running.'));
    console.log(green(`✔ Hub running at ${await startHubInBackground(extra)}`));
    return noteOwnService(await serviceStatus());
  }
  const [url, service] = [await runningHubUrl(), await serviceStatus()];
  if (url) console.log(green(`● Hub running at ${url}`));
  else console.log(yellow('○ Hub not running. Start it with: ym hub start'));
  noteOwnService(service);
  if (service.unreachable) console.log(yellow(`! ${service.unreachable}`));
  if (!url) process.exitCode = 1;
}

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const ad of addrs ?? []) if (ad.family === 'IPv4' && !ad.internal) out.push(`${ad.address}${/^(utun|tailscale)/.test(name) || ad.address.startsWith('100.') ? ' (tailscale)' : ''}`);
  }
  return out;
}

async function cmdToken() {
  console.log(`${bold('Hub owner token')} (full hub access; keep private): ${hubToken()}`);
  console.log('To add another machine, run ym pair invite and use the join link it prints there.');
  console.log('Use HTTPS or an encrypted private network. Never put this token in a link or share it to add a machine.');
}

async function cmdPair(a: Args) {
  const sub = a._[1];
  const privateNetwork = a.flags['private-network'] === true || flag(a, 'private-network') === 'true';
  const remote = flag(a, 'hub') ?? process.env.YARDMASTER_HUB;
  if (sub === 'join' && !remote && a._[2] && !/^ymi_/.test(a._[2])) return joinWithLink(a, a._[2]);
  if (sub === 'join') {
    const hub = remote ?? die("Use the link from ym pair invite: ym pair join 'LINK'. For a hub you reach directly: ym pair join CODE --hub https://hub-host:7777");
    // Validate before reading or creating any local identity files.
    normalizeHubUrl(hub, { privateNetwork });
    // The code works once, so find out first that this clone could never match the project.
    const here = await mainRepoRoot(process.cwd());
    if (here) await requireFullHistory(here);
    workerCredentialDirectory();
    const result = await joinFleet({ hub, code: a._[2] ?? flag(a, 'code') ?? '', machineId: machineId(), projectId: flag(a, 'project'), privateNetwork });
    console.log(green(`✔ Paired ${hostname()} for project ${result.identity.projectId}. Credential saved privately; expires ${new Date(result.identity.expiresAt).toISOString()}.`));
    console.log(`Run ym worker --hub ${normalizeHubUrl(hub, { privateNetwork })}${privateNetwork ? ' --private-network' : ''} --repo /path/to/this/project`);
    return;
  }
  if (!['invite', 'list', 'revoke'].includes(sub ?? '')) die("ym pair invite [--project ID] [--only-work | --only-agents] [--ttl-ms N] [--credential-ttl-ms N] | list | revoke ID [--invitation] | join 'LINK' | join CODE --hub URL [--private-network]");
  let client: Client;
  if (remote) {
    const hub = normalizeHubUrl(remote, { privateNetwork });
    const explicit = flag(a, 'token') ?? process.env.YARDMASTER_TOKEN;
    const local = readHubInfo();
    const localUrl = local ? normalizeHubUrl(local.url, { privateNetwork }) : null;
    const token = explicit ?? (isLoopbackHub(hub) && hub === localUrl ? hubToken() : die('Remote owner operations require an explicit owner credential. Prefer running ym pair invite/list/revoke on the owner hub machine.'));
    client = fleetClient(hub, token, { privateNetwork });
  } else client = await getClient(a);
  const identity = await client['fleet.identity']({});
  if (identity.kind !== 'owner') die('Pair invitations, device lists and revocation require owner access. Run this on the owner hub.');
  if (sub === 'invite') {
    const projectIds = list(a, 'project');
    if (a.flags.project !== undefined && !projectIds?.length) die('Give the project after --project: ym pair invite --project ID. Several are separated by commas.');
    const ttl = (name: string) => {
      const value = flag(a, name);
      if (a.flags[name] !== undefined && (!value || !Number.isSafeInteger(Number(value)) || Number(value) < 1)) die(`--${name} requires a positive integer in milliseconds.`);
      return value ? Number(value) : undefined;
    };
    if (a.flags['only-work'] && a.flags['only-agents']) die('Use one of --only-work and --only-agents, or neither for both.');
    const may: MachineUse[] | undefined = a.flags['only-work'] ? ['work'] : a.flags['only-agents'] ? ['agents'] : undefined;
    const invite = () => client['fleet.invite']({ projectIds, may, ttlMs: ttl('ttl-ms'), credentialTtlMs: ttl('credential-ttl-ms') });
    if (!remote && readCloudConfig()?.enabled) {
      // A relay that was just updated is noticed when the hub connects to it again.
      const status = await relayStatus(client);
      if (status.enabled && !status.machines) { await client['cloud.reload']({}); await relayStatus(client); }
    }
    const result = await invite();
    // A hub that still runs the version before ignores the choice, and would give the wrong access.
    if (!result.invitation.may) {
      if (may) { await client['fleet.revoke']({ id: result.invitation.id, invitation: true }); die('The running hub is older than this command and cannot limit a link. Run ym hub restart, then try again.'); }
      result.invitation.may = ['work'];
    }
    if (a.flags.json) return console.log(JSON.stringify(result, null, 2));
    const minutes = Math.round((result.invitation.expiresAt - result.invitation.createdAt) / 60_000);
    const covers = result.projects ? result.projects.map((p) => p.name).join(', ') : result.invitation.projectId;
    const allowed = `That computer may ${describeUses(result.invitation.may)}.`;
    if (result.link) {
      console.log(`${bold('Paste this into a coding agent on the other computer:')}\n\n${joinPrompt(result.link)}\n`);
      console.log(`${bold('Or run this there yourself, in your copy of the project:')}\n\n${joinCommand(result.link)}\n`);
      console.log(yellow('Keep the link private: whoever uses it first gets this access.'));
      console.log(`It works once, for ${minutes} minute${minutes === 1 ? '' : 's'}, and covers: ${covers}. ${allowed} It can also read these projects. End its access any time with ym pair revoke.`);
      if (!may) console.log(dim('For less, add --only-work or --only-agents.'));
      return;
    }
    if (result.linkProblem) console.log(yellow(`There is no join link yet. ${result.linkProblem}`) + '\nA computer that can reach this hub directly can use this code instead:\n');
    console.log(`One-use pairing code: ${result.code}`);
    console.log(`Works for ${minutes} minutes, and covers: ${covers} (invitation ${result.invitation.id}). ${allowed}`);
    console.log('On the other computer: ym pair join CODE --hub https://hub-host:7777 (then run ym worker there).');
    console.log('Only give this short-lived code to the intended worker. Do not share the owner token.');
  } else if (sub === 'list') {
    const devices = await client['fleet.devices']({});
    if (a.flags.json) return console.log(JSON.stringify(devices, null, 2));
    for (const device of devices.credentials) console.log(`${device.id}  machine ${device.machineId}  project ${device.projectId}  ${device.revokedAt !== null ? 'revoked' : device.expiresAt <= Date.now() ? 'expired' : 'active'}  expires ${new Date(device.expiresAt).toISOString()}  may ${describeUses(device.may ?? ['work'])}`);
    for (const invitation of devices.invitations) console.log(`${invitation.id}  invitation for ${(invitation.projectIds ?? [invitation.projectId]).join(', ')}  ${invitation.revokedAt !== null ? 'revoked' : invitation.redeemedAt !== null ? 'used' : invitation.expiresAt <= Date.now() ? 'expired' : 'unused'}  expires ${new Date(invitation.expiresAt).toISOString()}`);
    if (!devices.credentials.length && !devices.invitations.length) console.log('No paired devices or invitations. Run ym pair invite --project ID.');
  } else {
    const id = a._[2] ?? die('ym pair revoke ID [--invitation]');
    const changed = await client['fleet.revoke']({ id, invitation: a.flags.invitation === true || flag(a, 'invitation') === 'true' });
    console.log(changed ? `Revoked ${id}. Subsequent authenticated requests will be refused.` : `No active matching credential/invitation ${id}.`);
  }
}

function showJoin(a: Args, result: JoinResult): void {
  if (!result.ok) process.exitCode = 1;
  console.log(a.flags.json ? JSON.stringify(result, null, 2) : renderJoin(result));
}

/** Also `ym pair join LINK`. Without a link, looks after a computer that already joined. */
async function joinWithLink(a: Args, link: string | null): Promise<void> {
  const opts = { clone: flag(a, 'clone'), service: !a.flags['no-service'], agents: startAgents(a), hooks: !a.flags['no-hooks'] };
  if (a.flags['dry-run']) {
    const plan = previewJoinSteps(link, opts);
    return console.log(a.flags.json ? JSON.stringify({ dryRun: true, plan }, null, 2) : plan.join('\n'));
  }
  showJoin(a, link ? await runJoin(link, opts) : await startJoined(opts));
}

async function cmdLeave(a: Args) {
  for (const line of await runLeave({ force: a.flags.force === true })) console.log(line);
}

async function cmdMachines(a: Args) {
  const [, sub, name] = a._;
  if (sub !== undefined && !['allow', 'ask'].includes(sub)) die('ym machines [--json] | allow NAME | ask NAME');
  const client = await getClient(a);
  if (sub) {
    if (!name) die(`Name the computer: ym machines ${sub} NAME. See ym machines.`);
    const set = await client['machine.elsewhere']({ machineId: name, allow: sub === 'allow' });
    return console.log(green(set.elsewhere ? `✔ Tasks that agents on ${set.name} add may now run on your other computers without asking you.` : `✔ Tasks that agents on ${set.name} add now wait for you before they run on another computer.`)
      + dim(set.elsewhere ? `\n  Agents there now also read its notes, lessons and reports.\n  To be asked again: ym machines ask ${name}` : ''));
  }
  const { machines } = await client['board.status']({});
  if (a.flags.json) return console.log(JSON.stringify(machines, null, 2));
  if (!machines.length) return console.log('No machine has checked in yet. Start Yardmaster with ym start.');
  for (const m of machines) {
    const onlyAgents = Boolean(m.may && !m.may.includes('work'));
    const state = m.may?.length === 0 ? dim('its access has ended') : onlyAgents ? dim(`runs no tasks, its agents were last here ${ago(m.lastSeenAt)} ago`) : !m.online ? dim(`offline, last seen ${ago(m.lastSeenAt)} ago`) : m.running ? cyan(`working on ${m.running} of ${m.maxParallel} at a time`) : green('ready');
    console.log(`${bold(m.name)}  ${state}`);
    console.log(dim(`  ${[m.platform ? PLATFORMS[m.platform] ?? m.platform : null, m.version ? `Yardmaster ${m.version}` : null, onlyAgents ? null : m.agents.join(', ') || 'no coding agents found'].filter(Boolean).join(' · ')}`));
    if (m.may?.length) console.log(dim(`  May ${describeUses(m.may)}${m.may.includes('agents') ? `. Tasks its agents add ${m.elsewhere ? 'may run on any computer' : 'run there, or wait for you'}` : ''}`));
    if (m.online && m.holding) console.log(yellow(`  Not starting new work: ${m.holding}`));
    if (m.outdated) console.log(yellow(`  Older than this hub (${VERSION}). On that computer run: ${UPDATE_JOINED}`));
  }
  console.log(dim('\nAdd a computer: ym pair invite. Run a task on one: ym add "..." --on NAME'));
}

const startAgents = (a: Args): 'all' | string[] => (a.flags.agent === undefined || a.flags.agent === 'all' ? 'all' : list(a, 'agent') ?? []);

async function cmdStart(a: Args) {
  const usage = "ym start [--agent all|claude,codex,cursor,opencode,gemini] [--no-hooks] [--no-service] [--no-project] [--join 'LINK'] [--clone DIR] [--dry-run] [--json]";
  const known = ['agent', 'no-hooks', 'no-service', 'no-project', 'join', 'clone', 'dry-run', 'json', 'repo'];
  const unknown = Object.keys(a.flags).find((name) => !known.includes(name));
  if (unknown || a._.length > 1) die(`Unknown option ${unknown ? `--${unknown}` : a._[1]}. ${usage}`);
  const agents = startAgents(a);
  const other = agents === 'all' ? undefined : agents.length ? agents.find((x) => !isKnownAgent(x)) : '';
  if (other !== undefined) die(other ? `ym start cannot connect "${other}". Run "ym connect ${other}" to see how to add it by hand.` : `Name the agents after --agent. ${usage}`);
  if (process.env.YARDMASTER_TASK_ID) die('This is a background task. It is already connected.');
  if (process.env.YARDMASTER_HUB) die('YARDMASTER_HUB points this shell at another hub. Unset it to set up Yardmaster on this computer.');
  // Looking for a hub creates Yardmaster's folder, which a dry run must not do.
  if (a.flags.join !== undefined || (joinedNotice() && !await runningHubUrl())) {
    if (a.flags.join === true) die("Put the link after --join, in quotes: ym start --join 'LINK'. Get one with ym pair invite on your hub computer.");
    if (a.flags.clone === true) die('Name a folder after --clone, such as --clone ~/code.');
    return joinWithLink(a, flag(a, 'join') ?? null);
  }
  if (a.flags.clone !== undefined) die('--clone gets projects from a hub on another computer. Join it first: ym start --join \'LINK\' --clone ~/code');
  const opts = { agents, hooks: !a.flags['no-hooks'], service: !a.flags['no-service'], project: !a.flags['no-project'] };
  if (a.flags['dry-run']) {
    const plan = await previewStart(opts);
    return console.log(a.flags.json ? JSON.stringify({ dryRun: true, plan }, null, 2) : plan.join('\n'));
  }
  const result = await runStart(opts);
  if (!result.ok) process.exitCode = 1;
  console.log(a.flags.json ? JSON.stringify(result, null, 2) : renderStart(result));
}

async function cmdSetup(a: Args) {
  const remote = flag(a, 'hub') ?? process.env.YARDMASTER_HUB;
  if (remote) {
    const hub = normalizeHubUrl(remote, { privateNetwork: a.flags['private-network'] === true || flag(a, 'private-network') === 'true' });
    if (!flag(a, 'token') && !process.env.YARDMASTER_TOKEN) die('Run setup on the owner hub machine, or supply an explicit owner credential for remote setup.');
    a = { ...a, flags: { ...a.flags, hub } };
  }
  const choices = ['claude', 'codex', 'cursor', 'opencode', 'gemini', 'all', 'none'];
  let selected = flag(a, 'agent');
  if (a.flags.agent !== undefined && (!selected || !choices.includes(selected))) die(`--agent must be one of ${choices.join(', ')}.`);
  const root = await mainRepoRoot(process.cwd());
  if (!root) die('Run setup inside a git repository with a first commit.');
  if (a.flags['dry-run']) console.log(`Setup plan for ${root}: ym init (register repo; create ${PROJECT_CONFIG_FILE} only when absent).`);
  else await cmdInit(a);
  if (!selected && process.stdin.isTTY && process.stdout.isTTY && !a.flags['dry-run']) {
    console.log('\nYour coding agent can use Yardmaster from inside its own app. You keep using it as before.');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { selected = (await rl.question(`Connect which agent? ${choices.join(' / ')} [none]: `)).trim() || 'none'; }
    finally { rl.close(); }
    if (!choices.includes(selected)) die('Unknown agent. Run ym setup --agent codex, or ym connect AGENT --dry-run.');
  }
  if (selected && selected !== 'none') {
    await cmdConnect({ ...a, _: ['connect', selected] });
  } else {
    console.log('No coding agent settings were changed. To preview what connecting changes, run: ym connect codex --dry-run');
  }
  console.log('Open the dashboard: ym dashboard');
}

/** Runs tasks for everything this computer joined, in this process, until it is stopped. */
async function runJoinedWorker(): Promise<void> {
  loadHubEnv();
  const other = await runningWorker();
  if (other) die(`This computer already takes tasks (pid ${other.pid}). To restart it: ym worker restart`);
  const joined = joinedByLink().filter((j) => allows(j, 'work'));
  const ended = joined.length ? null : joinedByLink().length ? 'This computer joined a hub for its agents only, so it runs no tasks.' : joinedNotice();
  // Not a failure, or the system service would start it again every few seconds.
  if (ended) return console.log(ended);
  if (!joined.length) die("This computer has not joined a hub. On your hub computer run ym pair invite, then use its link here: ym start --join 'LINK'. For a hub you reach directly: ym worker --hub URL");
  const id = machineId();
  const slots = new MachineSlots();
  const verifySlots = new Semaphore(verifySlotsFor(loadConfig()));
  const state = { pid: process.pid, startedAt: await processStartTime(process.pid), serving: servingList(joined), connected: false, status: 'Connecting to your hub.' };
  const left = new Set(joined.map((j) => j.hub));
  const away = new Set(left);
  const reach = (hubUrl: string, reached: boolean) => {
    if (reached) away.delete(hubUrl); else away.add(hubUrl);
    state.connected = !away.size;
    writeWorkerState(state);
  };
  const note = (hubUrl: string, line: string) => console.log(`${new Date().toISOString()} ${new URL(hubUrl).host}: ${line}`);
  const say = (hubUrl: string, line: string) => {
    state.status = left.size > 1 ? `${new URL(hubUrl).host}: ${line}` : line;
    writeWorkerState(state);
    note(hubUrl, line);
  };
  const { machineChannel } = await import('./machine-channel.ts');
  const hosts: WorkerHost[] = [];
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await Promise.all(hosts.map((host) => host.stop()));
    clearWorkerState();
    process.exit(0);
  };
  for (const hubUrl of [...left]) {
    const projects: ServedProject[] = [];
    for (const j of joined.filter((x) => x.hub === hubUrl)) {
      const name = j.name ?? j.projectId;
      const root = j.repo && existsSync(j.repo) ? await mainRepoRoot(j.repo) : null;
      if (!root || await projectIdFor(root).catch(() => null) !== j.projectId) {
        if (j.repo) say(hubUrl, `The copy of ${name} is no longer at ${j.repo}. In a copy of it, run ym start.`);
        continue;
      }
      const access = new SavedAccess(j);
      projects.push({ name, access, loop: new WorkerLoop({
        hub: hubUrl, client: fleetClient(hubUrl, access, { hubKey: j.hubKey }), machineId: id, repos: () => ({ [j.projectId]: root }),
        agents: () => detectAgents(loadConfig(), process.env.YARDMASTER_ENABLE_MOCK === '1'), localConfig: () => loadConfig(), transport: httpTransport(hubUrl, access, id, j.hubKey, (line) => note(hubUrl, line)),
        verifySlots, slots, pace: RELAY_PACE, partial: true,
      }) });
    }
    if (!projects.length) { left.delete(hubUrl); reach(hubUrl, true); continue; }
    hosts.push(new WorkerHost({ projects, slots, channel: machineChannel(hubUrl, joined.find((j) => j.hub === hubUrl)!.hubKey!), say: (line) => say(hubUrl, line),
      note: (line) => note(hubUrl, line),
      onReach: (reached) => reach(hubUrl, reached),
      onEnded: ({ access }) => {
        if (!endWorkerCredential(access!)) return false;
        state.serving = servingWithout(state.serving, access!.saved);
        writeWorkerState(state);
        return true;
      },
      onAllEnded: () => { left.delete(hubUrl); if (!left.size) void shutdown(); } }));
  }
  if (!hosts.length) die('This computer has no copy of a project it joined. Go to a copy and run ym start, or get copies from your hub: ym start --clone ~/code');
  writeWorkerState(state);
  writeJoinedRoots();
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  for (const host of hosts) host.start();
}

async function restartWorker(): Promise<void> {
  const running = await runningWorker();
  await checkWorkerRestart().catch((err: Error) => die(`${err.message}\n${running ? 'The worker was not restarted. It keeps running as before.' : 'The worker was not started.'}`));
  // In the way it was set up: whoever chose no service must not get one from an update.
  const { installed } = await serviceStatus(serviceDeps('worker'));
  const kept = await ensureWorker({ service: installed, restart: true });
  const { problems, needsUser } = serviceNotes(kept);
  console.log(green(`✔ This computer takes tasks again${kept.by === 'service' ? '' : ', in the background'}.`));
  if (installed && kept.by === 'background') problems.push(`The worker service does not run it: ${kept.why}`);
  for (const line of [...problems, ...needsUser]) console.log(yellow(`! ${line}`));
  if (problems.length) process.exitCode = 1;
  noteOwnService({ ownFile: kept.ownFile }, 'worker');
}

async function cmdWorker(a: Args) {
  const sub = a._[1];
  if (sub === 'stop') {
    const { installed, ownFile } = await serviceStatus(serviceDeps('worker')), { worker, left } = await stopWorker();
    console.log(worker ? green('✔ This computer stopped taking tasks. Unfinished work goes back to your hub.') : dim('This computer was not taking tasks.'));
    if (left) console.log(dim(`${leftRunning(left)} ${stopLeftService()}`));
    else if (ownFile) console.log(dim(`Your own service file, ${ownFile}, may start it again at your next login.`));
    else if (installed) console.log(dim('It starts again at your next login.'));
    return console.log(dim('To start again: ym start. To leave the hub for good: ym leave'));
  }
  if (sub === 'restart') {
    if (!joinedByLink().some((j) => allows(j, 'work'))) die('This computer has not joined a hub to run tasks.');
    return restartWorker();
  }
  if (sub === 'status') {
    const [state, service] = [await runningWorker(), await serviceStatus(serviceDeps('worker'))];
    if (state) console.log(`${state.connected ? green('● Taking tasks') : yellow('○ Not connected')}  ${state.status}${dim(`  (log: ${await workerLog(state, service)})`)}`);
    noteOwnService(service, 'worker');
    if (service.unreachable) console.log(yellow(`! ${service.unreachable}`));
    if (state) return;
    console.log(joinedByLink().length && !joinedByLink().some((j) => allows(j, 'work')) ? dim('This computer joined a hub for its agents only, so it runs no tasks.') : joinedByLink().length ? yellow('○ This computer joined a hub, but is not taking tasks. Start it with: ym start') : dim('This computer has not joined a hub.'));
    process.exitCode = 1;
    return;
  }
  if (sub !== undefined) die('ym worker [--hub URL --repo PATH] | status | stop | restart');
  const inputHub = flag(a, 'hub') ?? process.env.YARDMASTER_HUB;
  if (!inputHub) return runJoinedWorker();
  const privateNetwork = a.flags['private-network'] === true || flag(a, 'private-network') === 'true';
  normalizeHubUrl(inputHub, { privateNetwork });
  const repoPaths = list(a, 'repo') ?? [process.cwd()];
  const repos: Record<string, string> = {};
  for (const p of repoPaths) {
    const root = await mainRepoRoot(expandHome(p));
    if (!root) die(`${p} is not a git repository.`);
    repos[await projectIdFor(root)] = root;
  }
  if (!flag(a, 'token') && !process.env.YARDMASTER_TOKEN) workerCredentialDirectory();
  const id = machineId();
  const { hub, token, client, identity } = await connectWorker({ hub: inputHub, token: flag(a, 'token') ?? process.env.YARDMASTER_TOKEN, machineId: id, projectIds: Object.keys(repos), privateNetwork }).catch(async (err: unknown) => {
    // A partial clone looks like a different project; say that instead of "no credential".
    for (const root of Object.values(repos)) await requireFullHistory(root);
    throw err;
  });
  if (identity.kind === 'owner') console.log(yellow('Privileged legacy owner channel: this explicit token grants full hub administration. Prefer ym pair invite/join for workers.'));
  for (const projectId of Object.keys(repos)) {
    if (identity.kind === 'worker') await client['task.list']({ projectId });
    else await client['project.resolve']({ projectId });
  }
  if (a.flags['adopt-legacy-journal'] && identity.kind !== 'owner') die('Legacy adoption requires an explicit owner channel and all affected repos; scoped credentials remain restricted.');
  const loop = new WorkerLoop({
    hub, adoptLegacyJournal: Boolean(a.flags['adopt-legacy-journal']), client, machineId: id, repos: () => repos, agents: () => detectAgents(loadConfig()), localConfig: () => loadConfig(),
    transport: httpTransport(hub, token, id, undefined, (line) => console.error(dim(line))), verifySlots: new Semaphore(verifySlotsFor(loadConfig())),
  });
  await loop.heartbeat();
  console.log(green(`✔ ${hostname()} joined ${hub}`) + dim(` with ${Object.keys(repos).length} repo(s) and agents: ${detectAgents(loadConfig()).join(', ') || 'none'}`));
  const slots = new MachineSlots();
  const host = new WorkerHost({ projects: [{ name: basename(Object.values(repos)[0]!), loop }], slots, say: (line) => console.error(dim(line)) });
  host.start();
  const shutdown = async () => {
    await host.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

async function cmdConnect(a: Args) {
  const target: 'all' | string[] = a._[1] && a._[1] !== 'all' ? a._[1].split(',').map((s) => s.trim()).filter(Boolean) : 'all';
  // Hooks are the zero-token part (file reservations, the edit guard, a session briefing): on unless asked not to.
  const opts = { hooks: !a.flags['no-hooks'], skill: !a.flags['no-skill'] };
  if (a.flags['dry-run']) return console.log(connectPreview(target, opts).map((l) => `- ${l}`).join('\n'));
  const results = await connectAgents(target, opts);
  if (!results.length) return console.log(yellow('No coding agents found. Install Claude Code, Codex, OpenCode, Cursor CLI or Gemini CLI, then run ym connect again.'));
  for (const r of results) console.log(r.ok ? green(`✔ ${r.agent}: ${r.detail}`) : yellow(`✖ ${r.agent}: ${r.detail}`));
  if (target !== 'all' && target.some((x) => !isKnownAgent(x))) console.log(`\n${manualConnect()}`);
  if (results.some((r) => !r.ok)) process.exitCode = 1;
  if (!results.some((r) => r.ok)) return;
  if (!opts.hooks) console.log(dim('Skipped automatic file guards (--no-hooks). Without them, coding agents only reserve files when they call Yardmaster tools.'));
  else if (results.some((r) => r.agent === 'codex-hooks' && r.ok)) console.log('In Codex, type /hooks and approve Yardmaster if you have not yet.');
  console.log(dim('Restart open agent sessions to load the tools. In Claude Code, "claude --continue" keeps the conversation. T3 Code uses its Claude Code and Codex agents.'));
}

/**
 * The hubs for an agent's tools: the configured one, else for each project the one this computer joined for it, else
 * the local one, started quietly if needed. Never a second hub on a joined computer.
 */
async function agentHubs(a: Args, opts: { lingerMs?: number } = {}): Promise<Hubs> {
  if (flag(a, 'hub') ?? process.env.YARDMASTER_HUB) return oneHub(await getClient(a));
  let local: Client | null = null;
  return hubsHere(async (projectId) => {
    if (local) return local;
    let url = await runningHubUrl();
    const joined = url ? null : joinedNotice(projectId);
    if (joined) throw new Error(joined);
    // Inside a background task the hub is whoever launched it; never start a stray one.
    if (!url && process.env.YARDMASTER_TASK_ID) throw new Error('No Yardmaster hub on this machine for this background task.');
    url ??= await startHubInBackground();
    return local = remoteClient(url, hubToken(), { ownerLocal: true });
  }, opts);
}

/** Agents call tools in bursts, and each new connection through a relay counts there. */
const MCP_LINGER_MS = 45_000;

async function cmdMcp(a: Args) {
  const hubs = await agentHubs(a, { lingerMs: MCP_LINGER_MS });
  // Loaded only for the tools: the MCP SDK is the slowest import, and every other command skips it.
  const { runMcp } = await import('./mcp.ts');
  await runMcp(hubs);
}

async function cmdCall(a: Args) {
  const { callTool, describeTools } = await import('./mcp.ts');
  const [, tool, json = ''] = a._;
  if (!tool) return console.log(`Use the Yardmaster tools from the shell: ym call <tool> '<json>'  (or - to read the JSON from stdin)\n\n${describeTools()}`);
  if (a._.length > 3) die('Put the JSON in one quoted argument, or use - and send it on stdin.');
  let input = json;
  if (json === '-') {
    input = '';
    for await (const chunk of process.stdin) input += chunk;
  }
  console.log(await callTool(await agentHubs(a), tool, input, { cwd: process.cwd(), session: flag(a, 'session') }));
}

async function cmdHook(a: Args) {
  const event = a._[1] ?? '';
  if (![...HOOK_EVENTS, 'claude-pretool'].includes(event as never)) die(`Unknown hook "${event}". Events: ${HOOK_EVENTS.join(', ')}`);
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  // The same fast path as the npm build's hook entry (the standalone binary comes through here): no health check
  // round trip, and a short timeout so a stuck hub never holds up the agent.
  const r = await runHook(event, stdin, async (projectId) => hookClient(projectId));
  if (r.stdout) process.stdout.write(r.stdout + '\n');
  if (r.stderr) process.stderr.write(r.stderr + '\n');
  process.exit(r.code);
}

async function cmdLearn(a: Args) {
  const text = a._.slice(1).join(' ').trim();
  if (text.length < 12) die('Write the lesson in a sentence, e.g. ym learn "Run npm run build before the e2e tests" --files "e2e/**"');
  const client = await getClient(a);
  const project = await currentProject(client);
  const l = await client['lesson.add']({ projectId: project.id, text, files: list(a, 'files') ?? [], source: 'you' });
  console.log(l ? green('✔ Saved. Agents working on related files will be briefed with it.') : yellow('Not saved: too short.'));
}

async function cmdLessons(a: Args) {
  const client = await getClient(a);
  const project = await currentProject(client);
  if (a._[1] === 'forget') {
    const id = a._[2] ?? die('ym lessons forget <id>');
    await client['lesson.forget']({ id });
    return console.log(green(`✔ ${id} will no longer be used.`));
  }
  const lessons = await client['lesson.list']({ projectId: project.id, all: Boolean(a.flags.all) });
  if (a.flags.json) return console.log(JSON.stringify(lessons, null, 2));
  if (!lessons.length) return console.log(dim('No lessons yet. They are learned from fixed failures, reviews and your redirects, or add one with ym learn "...".'));
  const label: Record<string, string> = { you: 'you', review: 'review', fix: 'fix', agent: 'agent' };
  for (const l of lessons) {
    const track = l.uses ? dim(` helped ${l.wins}/${l.uses}`) : '';
    console.log(`${bold(l.id)} ${cyan(`[${label[l.source] ?? l.source}]`)}${l.disabled ? red(' retired') : ''}${track}${l.scope.length ? dim(` ${l.scope.join(', ')}`) : ''}\n  ${l.text}`);
  }
}

async function cmdPlugin(a: Args) {
  const sub = a._[1];
  if (sub === 'list') {
    const loaded = await loadPlugins();
    console.log(`Plugins in ${paths.plugins()}:`);
    for (const n of loaded.adapters) console.log(`  ${green('adapter')}  ${n}`);
    for (const n of loaded.notifiers) console.log(`  ${green('notifier')} ${n.name}`);
    for (const p of loaded.providers) console.log(`  ${green('provider')} ${p.name}: ${Object.keys(p.capabilities).join(', ')}`);
    for (const e of loaded.errors) console.log(`  ${red('broken')}   ${e.dir}: ${clip(e.error, 120)}`);
    if (!loaded.adapters.length && !loaded.notifiers.length && !loaded.providers.length && !loaded.errors.length) console.log(dim('  none yet. Try: ym plugin new my-agent --describe "drive the aider CLI" --with claude'));
    return;
  }
  const name = a._[2] ?? die(`ym plugin ${sub ?? 'new'} <name>`);
  if (sub === 'test') {
    const r = await testPlugin(join(paths.plugins(), name));
    for (const ch of r.checks) console.log(`${ch.ok ? green('✔') : red('✖')} ${ch.name}${ch.detail ? dim(`  ${clip(ch.detail, 160)}`) : ''}`);
    process.exit(r.ok ? 0 : 1);
  }
  if (sub === 'new') {
    const kind = (flag(a, 'kind') ?? 'adapter') as 'adapter' | 'notifier' | 'provider';
    if (kind !== 'adapter' && kind !== 'notifier' && kind !== 'provider') die('--kind must be adapter, notifier or provider');
    const describe = flag(a, 'describe');
    const dir = scaffoldPlugin(name, kind, describe);
    console.log(green(`✔ Created ${dir}`));
    const builder = flag(a, 'with');
    if (!builder) return console.log(`Edit ${join(dir, 'index.mjs')} (guide: PLUGIN_GUIDE.md), then run ${cyan(`ym plugin test ${name}`)}.`);
    if (!describe) die('Creator mode needs --describe "what the plugin should do".');
    const config = loadConfig();
    const adapter = getAdapter(builder, config) ?? die(`Unknown agent ${builder}`);
    console.log(dim(`Creator mode: ${adapter.label} is writing the plugin...`));
    const spec = adapter.build({ prompt: creatorPrompt(name, kind, describe), cwd: dir, model: null, settings: defaultAgentSettings({ maxParallel: 1 }) });
    const child = spawn(spec.command, spec.args, { cwd: dir, stdio: [spec.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'inherit'], env: process.env });
    if (spec.stdin !== undefined) child.stdin?.end(spec.stdin);
    const rl = createLineReader({ input: child.stdout! });
    rl.on('line', (line) => {
      for (const ev of adapter.parse(line)) if (ev.type === 'tool') console.log(dim(`  · ${ev.name}`));
    });
    await new Promise((r) => child.on('close', r));
    const r = await testPlugin(dir);
    for (const ch of r.checks) console.log(`${ch.ok ? green('✔') : red('✖')} ${ch.name}`);
    console.log(r.ok ? green(kind === 'provider' ? `\n✔ Provider ${name} manifest valid; commands not executed. Implement provider.mjs, enable a route and verify the real service.` : `\n✔ Plugin ${name} works. Run "ym hub restart" to load it.`) : yellow(`\nThe plugin needs more work: edit ${dir} or run the command again.`));
    return;
  }
  die('ym plugin new|test|list');
}

async function cmdProviders(a: Args) {
  const { planService, providerInventory, runService } = await import('./providers.ts');
  const sub = a._[1] ?? 'list';
  if (sub === 'pending' || sub === 'resolve') {
    for (const name of Object.keys(a.flags)) if (!['json', 'repo', 'note', 'hub', 'token'].includes(name)) die(`Unknown provider option --${name}`);
    const client = await getClient(a);
    if (sub === 'pending') {
      if (a._.length !== 2) die('ym providers pending');
      return console.log(JSON.stringify(await client['providers.pending']({}), null, 2));
    }
    const requestId = a._[2], note = flag(a, 'note');
    if (!requestId || !note || a._.length !== 3) die('ym providers resolve <request-id> --note "inspected remote state"');
    return console.log(JSON.stringify(await client['providers.resolve']({ requestId, note }), null, 2));
  }
  if (!['list', 'plan', 'run'].includes(sub)) die('ym providers list|plan|run [capability]');
  for (const name of Object.keys(a.flags)) if (!['json', 'input', 'dry-run', 'repo'].includes(name)) die(`Unknown provider option --${name}`);
  if (a._.length > (sub === 'list' ? 2 : 3)) die('Too many provider arguments. Use --input file.json for request data.');
  if (a.flags.input === true) die('--input needs a JSON file path');
  let cwd = process.cwd();
  const root = await repoRoot(cwd).catch(() => null);
  while (root && cwd !== root && !existsSync(join(cwd, PROJECT_CONFIG_FILE))) cwd = dirname(cwd);
  const config = loadConfig(cwd);
  const loaded = await loadPlugins();
  const report = providerInventory(config.services, loaded.providers, cwd);
  if (sub === 'list') {
    if (a.flags.json) return console.log(JSON.stringify({ ...report, errors: loaded.errors }, null, 2));
    console.log(`Services: ${report.categories.join(', ')}`);
    console.log('Discovery checks executable and environment presence only; sign-in and quota are not checked.');
    for (const p of report.providers) console.log(`${p.name}: ${p.installed ? (p.enabled ? 'enabled' : 'disabled') : 'not installed'} (${p.capabilities.join(', ')})`);
    for (const r of report.routes) console.log(`${r.capability}: ${r.selected ?? 'no eligible provider'}`);
    for (const error of loaded.errors) console.log(`Plugin failed to load: ${error.dir}`);
    if (!report.routes.length) console.log('No service routes configured. Add services.local commands or enable a provider; see docs/PROVIDERS.md.');
    return;
  }
  const capability = a._[2] ?? die(`ym providers ${sub} <capability>`);
  if (a.flags['dry-run']) {
    console.log(JSON.stringify(planService(capability, config.services, loaded.providers, cwd), null, 2));
    return;
  }
  const inputFile = flag(a, 'input');
  if (inputFile && statSync(resolve(inputFile)).size > 1024 * 1024) die('Provider input exceeds 1 MiB');
  const input = inputFile ? JSON.parse(readFileSync(resolve(inputFile), 'utf8')) as unknown : {};
  if (sub === 'plan') {
    console.log(JSON.stringify(planService(capability, config.services, loaded.providers, cwd, process.env, input), null, 2));
    return;
  }
  const stop = new AbortController();
  const abort = () => stop.abort('provider command interrupted');
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    const project = await cliProject(cwd);
    const result = await runService(capability, input, config.services, loaded.providers, { cwd, signal: stop.signal, context: { sha: await revParse(cwd, 'HEAD'), ...project } });
    await keepDeviceEvidence(result, project);
    console.log(JSON.stringify(result, null, 2));
    if (result.result.status !== 'passed') process.exitCode = 1;
  } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort); }
}

async function cliProject(cwd: string): Promise<{ projectId?: string }> {
  const root = await mainRepoRoot(cwd).catch(() => null);
  return root ? { projectId: await projectIdFor(root) } : {};
}

/** Device evidence from CLI runs joins the same machine-local record the hub shows. */
async function keepDeviceEvidence(run: { requestId: string; result: object; receiptPath: string }, context: { projectId?: string }): Promise<void> {
  const { boundEvidence, recordDeviceEvidence } = await import('./device-evidence.ts');
  const evidence = boundEvidence(run.result, { requestId: run.requestId, projectId: context.projectId });
  const receiptPath = run.receiptPath;
  if (!evidence) return;
  const db = openDb();
  try { recordDeviceEvidence(db, evidence, receiptPath); } finally { db.close(); }
}

async function cmdDevices(a: Args) {
  const { LEASE_POOLS, acquireLease, describeOwned, listLeases, queuePosition, reapLeases, resolveLease } = await import('./leases.ts');
  const { hostCleanup } = await import('./simctl.ts');
  const sub = a._[1] ?? 'status';
  const allowed: Record<string, string[]> = { status: ['json'], evidence: ['json', 'task', 'limit'], reap: ['json'], release: ['note', 'json'], recover: ['note', 'json'], lease: ['wait-minutes'] };
  if (!allowed[sub]) die('ym devices status|evidence|reap|release|recover|lease');
  for (const name of Object.keys(a.flags)) if (!allowed[sub]!.includes(name)) die(`Unknown devices option --${name}`);
  const cwd = process.cwd();
  const projectConfig = loadConfig((await mainRepoRoot(cwd).catch(() => null)) ?? undefined);
  const config = projectConfig.devices;
  // Projects may lower the machine-wide limits, never raise them.
  const machine = loadConfig().devices;
  const capacity = (pool: (typeof LEASE_POOLS)[number]) => Math.min(config.limits[pool], machine.limits[pool]);
  if (sub === 'status') {
    const { memoryHold, sampleMemory } = await import('./machine-pressure.ts');
    const db = openDb();
    const leases = (() => { try { return listLeases(db); } finally { db.close(); } })();
    const memory = await sampleMemory();
    const hold = memoryHold(memory, config);
    const report = { machineId: machineId(), limits: Object.fromEntries(LEASE_POOLS.map(pool => [pool, capacity(pool)])), memory: { ...memory, admitsHeavyWork: !hold, hold },
      leases: leases.map(lease => ({ ...lease, position: queuePosition(leases, lease) })) };
    if (a.flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`Limits on this machine: ${LEASE_POOLS.map(pool => `${pool} ${leases.filter(l => l.pool === pool && l.state !== 'waiting').length}/${capacity(pool)}`).join(', ')}`);
    console.log(hold ? yellow(`Heavy device work is held: ${hold}.`) : green(`Memory admits heavy device work (${Math.round(memory.availableMb)} MB available${memory.pressure ? `, pressure ${memory.pressure}` : ''}).`));
    if (!leases.length) return console.log(dim('No leases held or queued.'));
    for (const lease of report.leases) {
      const where = [lease.projectId, lease.taskId].filter(Boolean).join(' ');
      const owned = lease.owned.map(describeOwned).join(', ');
      const stale = lease.state === 'held' && lease.expiresAt < Date.now() ? ' stale (not renewing; kept until its holder process exits)' : '';
      console.log(`${lease.id} ${lease.pool} ${lease.state}${stale}${lease.position ? ` #${lease.position}` : ''} ${lease.holder}${where ? ` (${where})` : ''} pid ${lease.pid}${owned ? ` owns ${owned}` : ''}${lease.note ? ` - ${lease.note}` : ''}`);
    }
    return;
  }
  if (sub === 'evidence') {
    const { deviceEvidence, evidenceLine } = await import('./device-evidence.ts');
    const db = openDb();
    const root = await mainRepoRoot(cwd).catch(() => null);
    const projectId = flag(a, 'task') ? undefined : root ? await projectIdFor(root).catch(() => undefined) : undefined;
    const items = (() => { try { return deviceEvidence(db, { taskId: flag(a, 'task'), projectId, limit: Number(flag(a, 'limit') ?? 10) }); } finally { db.close(); } })();
    if (a.flags.json) return console.log(JSON.stringify(items, null, 2));
    if (!items.length) return console.log(dim('No device evidence recorded on this machine yet. Configure device.test (docs/DEVICES.md) and run ym verify.'));
    for (const item of items) console.log(`${evidenceLine(item.evidence)}\n  ${dim(item.evidence.summary)}${item.receiptPath ? dim(`\n  receipt ${item.receiptPath}`) : ''}`);
    return;
  }
  if (sub === 'reap') {
    const results = await reapLeases(hostCleanup());
    if (a.flags.json) return console.log(JSON.stringify(results, null, 2));
    if (!results.length) return console.log(dim('Nothing to reap: every lease has a live holder.'));
    for (const r of results) console.log(`${r.outcome === 'cleanup_failed' ? yellow('!') : green('✔')} ${r.id} ${r.pool} ${r.holder}: ${r.outcome} (${r.detail})`);
    return;
  }
  if (sub === 'release') {
    const id = a._[2], note = flag(a, 'note');
    if (!id || !note || a._.length !== 3) die('ym devices release <lease-id> --note "how the leftover simulator was inspected and removed"');
    const lease = resolveLease(id, note);
    return console.log(a.flags.json ? JSON.stringify(lease, null, 2) : green(`✔ Recorded your inspection and freed ${lease.pool} lease ${lease.id}. No device was touched.`));
  }
  if (sub === 'recover') {
    const id = a._[2], note = flag(a, 'note');
    if (!id || !note || a._.length !== 3) die('ym devices recover <lease-id> --note "how you confirmed the holder is gone"');
    const { recoverStaleLease } = await import('./leases.ts');
    const r = await recoverStaleLease(id, note, hostCleanup());
    if (a.flags.json) return console.log(JSON.stringify(r, null, 2));
    return console.log(r.outcome === 'released' ? green(`✔ Recovered ${r.pool} lease ${r.id}: ${r.detail}. Only simulators it recorded were touched.`)
      : yellow(`! Cleanup of ${r.id} failed (${r.detail}); the slot stays held. Inspect, then "ym devices release ${r.id} --note ...".`));
  }
  const pool = a._[2] as (typeof LEASE_POOLS)[number];
  const command = a._.slice(3);
  if (!LEASE_POOLS.includes(pool) || !command.length) die('ym devices lease <build|simulator|physical> [--wait-minutes N] -- <command> [args...]');
  const { memoryHold, sampleMemory } = await import('./machine-pressure.ts');
  const { cleanEnv, runOwnedProcess } = await import('./proc.ts');
  const stop = new AbortController();
  const abort = () => stop.abort('interrupted');
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    const waitMinutes = flag(a, 'wait-minutes') !== undefined ? Number(flag(a, 'wait-minutes')) : config.waitMinutes;
    const outcome = await acquireLease({ pool, capacity: capacity(pool), holder: `cli:${command[0]}`, ...await cliProject(cwd).catch(() => ({})),
      ttlMs: config.leaseMinutes * 60_000, waitMs: waitMinutes * 60_000, signal: stop.signal, cleanup: hostCleanup(),
      admit: async () => memoryHold(await sampleMemory(), config),
      onWait: ({ reason }) => process.stderr.write(dim(`${reason}\n`)) });
    if (!outcome.lease) die(`No ${pool} slot: ${outcome.reason}`);
    let unconfirmed: { pid: number; startedAt: number | null } | null = null;
    try {
      const r = await runOwnedProcess(command[0]!, command.slice(1), { cwd, env: cleanEnv({ YARDMASTER_LEASE_ID: outcome.lease.id }, { pass: projectConfig.env.checks.pass }), signal: AbortSignal.any([stop.signal, outcome.lease.lost]),
        onStdout: chunk => process.stdout.write(chunk), onStderr: chunk => process.stderr.write(chunk) });
      process.exitCode = r.end === 'exit' && r.code !== null ? r.code : 1;
      if (!r.reaped && r.pid !== null) unconfirmed = { pid: r.pid, startedAt: r.startedAt };
    } finally {
      // A command that may still be running keeps the slot; the reaper frees it once it is confirmed stopped.
      if (unconfirmed) {
        outcome.lease.retain([unconfirmed], 'leased command not confirmed stopped');
        process.stderr.write(yellow(`! The command could not be confirmed stopped. Its ${pool} slot stays held until it is (ym devices status, ym devices reap).\n`));
      } else outcome.lease.release();
    }
  } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort); }
}

async function cmdVerify(a: Args) {
  for (const name of Object.keys(a.flags)) if (!['json', 'dry-run', 'repo'].includes(name)) die(`Unknown verification option --${name}`);
  if (a._.length !== 1) die('ym verify [--json] [--dry-run]');
  let cwd = process.cwd();
  const root = await repoRoot(cwd).catch(() => null);
  while (root && cwd !== root && !existsSync(join(cwd, PROJECT_CONFIG_FILE))) cwd = dirname(cwd);
  const config = loadConfig(cwd);
  const { verifyArtifact } = await import('./verification.ts');
  if (a.flags['dry-run']) {
    const { planService } = await import('./providers.ts'), loaded = await loadPlugins();
    return console.log(JSON.stringify({ commands: config.verify, services: config.services.verify.map(check => planService(check.capability, config.services, loaded.providers, cwd, process.env, check.input)) }, null, 2));
  }
  const stop = new AbortController();
  const abort = () => stop.abort('verification interrupted');
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    const receipts: string[] = [];
    const project = await cliProject(cwd);
    const result = await verifyArtifact(cwd, config.verify, config.verifyTimeoutMinutes, stop.signal, undefined, {
      envPass: config.env.checks.pass, services: config.services, context: project,
      onServiceResult: async run => { receipts.push(run.receiptPath); await keepDeviceEvidence(run, project); },
    });
    console.log(JSON.stringify({ ...result, receipts }, null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort); }
}

function localServerLines(status: Awaited<ReturnType<typeof discoverLocalModels>>): string[] {
  const lines = status.detectedServers.filter(server => server.reachable).map(server =>
    `${server.provider} ${server.endpoint}: ${server.models.join(', ') || 'no models reported'}`);
  if (status.configured && !status.reachable) lines.unshift(`Configured model server unavailable${status.endpoint ? ` at ${status.endpoint}` : ''}. ${status.error ?? ''}`.trim());
  return lines;
}

async function cmdLocal(a: Args) {
  const option = (name: string) => {
    if (a.flags[name] === true) die(`Pass a value for --${name}.`);
    return flag(a, name);
  };
  const source = () => ({
    endpoint: option('endpoint'),
    provider: LocalProviderSchema.optional().parse(option('provider')),
    allowRemoteEndpoint: a.flags['allow-remote-endpoint'] ? true : undefined,
  });
  switch (a._[1]) {
    case 'models': {
      const status = await discoverLocalModels(loadConfig(), source());
      if (a.flags.json) return console.log(JSON.stringify(status, null, 2));
      return console.log(localServerLines(status).join('\n') || 'No local model servers responded.');
    }
    case 'status':
    case 'configure': {
      let config;
      if (a._[1] === 'configure') {
        if (a.flags.enable && a.flags.disable) die('Choose either --enable or --disable.');
        const model = option('model');
        const models = { cheap: option('cheap') ?? model, standard: option('standard') ?? model, strong: option('strong') ?? model };
        const input = { ...source(), enabled: !a.flags.disable, models: Object.values(models).some(v => v !== undefined) ? models : undefined,
          includeInRouting: a.flags.route ? true : undefined, includeInReviewers: a.flags.review ? true : undefined };
        config = await updateLocalModelConfig(Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)));
      } else config = loadConfig();
      const status = await localModelStatus(config);
      if (a.flags.json) return console.log(JSON.stringify(status, null, 2));
      console.log(`Local model ${status.enabled ? 'enabled' : 'disabled'} (${status.configured ? 'configured' : 'unconfigured'}). Local inference has zero API cost.`);
      console.log(`Routing ${status.routingTiers.join(', ') || 'disabled'} · Reviewers ${status.includeInReviewers ? 'enabled' : 'disabled'}`);
      for (const line of localServerLines(status)) console.log(line);
      return;
    }
    default: return die('Use ym local status, ym local models, or ym local configure.');
  }
}

// Only named prerequisites gate local setup. The hub and unused local servers are optional.
// A technical check that blocks nothing is shown with --details only.
type DoctorCheck = [name: string, ok: boolean, detail: string, prerequisite?: string, kind?: 'worth-fixing' | 'technical'];

function printDoctor(a: Args, checks: DoctorCheck[], notes: string[] = []) {
  const blockers = [...new Set(checks.flatMap(([, ok, , id]) => !ok && id ? [id] : []))];
  const ready = blockers.length === 0;
  if (a.flags.strict && !ready) process.exitCode = 1;
  if (a.flags.json) return console.log(JSON.stringify({ scope: 'local-setup', ready, blockers }));
  const isFix = ([, ok, , id, kind]: DoctorCheck) => !ok && Boolean(id || kind === 'worth-fixing');
  const fixes = checks.filter(isFix).sort((x, y) => Number(Boolean(y[3])) - Number(Boolean(x[3])));
  const again = `ym doctor${a.flags.strict ? ' --strict' : ''}`;
  console.log(ready ? green(fixes.length ? 'Ready. Worth fixing:' : 'Ready.') : yellow(`Not ready. Fix these, then run ${again} again:`));
  for (const [name, , detail, id] of fixes) console.log(`  ${id ? red('✖') : yellow('!')} ${name}: ${detail}`);
  console.log(bold(`\n${a.flags.details ? 'All checks' : 'Checked'}`));
  for (const check of checks) {
    const [name, ok, detail, id, kind] = check;
    if (!a.flags.details && (isFix(check) || kind === 'technical')) continue;
    console.log(`  ${ok ? green('✔') : id ? red('✖') : yellow('!')} ${name.padEnd(28)} ${dim(detail)}`);
  }
  if (a.flags.details) console.log([bold('\nDetails'), ...notes.map((note) => `  ${note}`)].join('\n'));
  console.log(`\nSign-in was not tested: open each agent once to make sure it is signed in.${a.flags.details ? '' : dim(`\nPolicies, cost coverage and routes: ${again} --details`)}`);
}

async function cmdDoctor(a: Args) {
  const checks: DoctorCheck[] = [];
  const notes: string[] = [];
  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  checks.push(['Node.js 22.16+', major > 22 || (major === 22 && minor >= 16), process.versions.node, 'node']);
  const g = await run('git', ['--version']).catch(() => null);
  checks.push(['git installed', !!g && g.code === 0, g?.stdout.trim() ?? 'missing', 'git']);
  const root = await mainRepoRoot(process.cwd()).catch(() => null);
  checks.push(['inside a git repository', !!root, root ?? 'run from your project folder', 'repository', 'technical']);
  if (root) {
    const head = await revParse(root, 'HEAD');
    checks.push(['repository has a commit', !!head, head?.slice(0, 12) ?? 'make a first commit, then run ym init', 'commit', 'technical']);
    const configured = existsSync(join(root, PROJECT_CONFIG_FILE));
    checks.push(['project configuration', configured, configured ? PROJECT_CONFIG_FILE : `run ym init to create ${PROJECT_CONFIG_FILE}`, 'project_config']);
  }
  let config: Config;
  try { config = loadConfig(root ?? undefined); }
  catch (err) {
    if (!a.flags.json) throw err;
    checks.push(['configuration', false, '', 'invalid_config']);
    process.exitCode = 1;
    return printDoctor(a, checks);
  }
  const { providerInventory, planService, resolveProviderExecutable } = await import('./providers.ts');
  const servicePlugins = await loadPlugins();
  const agents = detectAgents(config);
  const local = await discoverLocalModels(config);
  const localReady = local.enabled && local.reachable && Boolean(localModelFor(agentSettings(config, 'local')) || local.models.length);
  const localStatus = localReady ? 'ready' : !local.enabled ? 'disabled' : local.reachable ? 'no model selected or reported' : local.configured ? 'server unavailable' : 'unconfigured';
  checks.push(['local model readiness', localReady, localStatus, undefined, local.enabled && !localReady ? 'worth-fixing' : 'technical']);
  const available = agents.filter(agent => {
    if (agent === 'local') return localReady;
    const command = agentExecutable(agent, config);
    return command && resolveProviderExecutable(command, root ?? process.cwd(), process.env);
  });
  checks.push(['at least one coding agent', available.length > 0, available.join(', ') || 'install and enable a coding CLI on PATH or configure a reachable model with ym local configure --route. For built-in agents, put only the executable in command and flags in extraArgs', 'agent']);
  if (available.length) {
    const tiers = TIERS.filter(tier => routingFor(config, tier).some(agent => available.includes(agent)));
    checks.push(['agent routing', tiers.length > 0, tiers.join(', ') || `add an available agent to routing in ${PROJECT_CONFIG_FILE}`, 'routing', 'technical']);
  }
  if (root) {
    const commands = config.verify.filter(command => command.trim());
    const services = config.services.verify;
    const configured = [...commands, ...services.map(check => check.capability)];
    const unavailable = commands.flatMap(command => { const program = missingProgram(command); return program ? [`${program} was not found on PATH, needed by "${command}"`] : []; });
    checks.push(['checks configured (verify)', configured.length > 0 && !unavailable.length, unavailable.join('; ') || configured.join(' && ') || `add a test command to "verify" in ${PROJECT_CONFIG_FILE} or configure services.verify`, 'verification']);
    for (const check of services) {
      const plan = planService(check.capability, config.services, servicePlugins.providers, root, process.env, check.input);
      checks.push([`service ${check.capability}`, !!plan.selected, plan.selected ?? 'no eligible provider, run ym verify --dry-run', 'service_route']);
    }
  }
  checks.push(['required review policy', !config.review.required || config.review.mode !== 'never', `required=${config.review.required}, mode=${config.review.mode}; configured policy, not proof a review passed`, 'review_policy', 'technical']);
  for (const agent of [...new Set([...agents, ...Object.keys(config.agents)])]) {
    const settings = agentSettings(config, agent);
    if (!settings.enabled) continue;
    try {
      const resolutions = TIERS.map(tier => resolveEffort(agent, { settings, tier }));
      checks.push([`${agent} effort policy`, true, resolutions.map((r, i) => `${TIERS[i]}: ${describeEffort(r)}`).join('; ') + '; launch configuration, model behavior unmeasured', undefined, 'technical']);
    } catch (err) { checks.push([`${agent} effort policy`, false, (err as Error).message, 'effort_policy']); }
  }
  if (a.flags.json) return printDoctor(a, checks);

  for (const agent of inspectAgents().agents.filter((x) => x.installed)) {
    const { ok, text } = describeConnection(agent);
    checks.push([agent.name, ok, text, undefined, 'worth-fixing']);
  }
  const unsandboxed = sandboxWarning(config);
  if (unsandboxed) checks.push(['Claude Code sandbox', false, unsandboxed, undefined, 'worth-fixing']);

  const services = providerInventory(config.services, servicePlugins.providers, root ?? process.cwd());
  notes.push(`Service providers: ${services.providers.filter(p => p.enabled && p.installed).length} enabled/installed, ${services.routes.filter(r => r.selected).length} eligible routes; sign-in, entitlement and quota unverified. Run "ym providers list" for details.`);
  for (const line of localServerLines(local)) notes.push(`Local model server: ${line}`);
  const remote = flag(a, 'hub') ?? process.env.YARDMASTER_HUB;
  const privateNetwork = a.flags['private-network'] === true || flag(a, 'private-network') === 'true';
  const url = remote ? normalizeHubUrl(remote, { privateNetwork }) : await runningHubUrl();
  // A joined computer uses the hub of another one, and must not be told to start its own.
  const joined = remote || url ? undefined : joinedByLink()[0];
  const ended = remote || url || joined ? null : joinedNotice();
  checks.push(joined ? ['joined a hub', true, `through ${new URL(joined.hub).host}`]
    : ended ? ['joined a hub', false, ended, undefined, 'worth-fixing']
    : [remote ? 'hub endpoint configured' : 'hub running', !!url, url ?? 'not now. It starts when needed, or run: ym hub start']);
  // The limit and the disk that new work really waits for, which are this computer's and not the project's.
  const machine = loadConfig(), free = freeGb(worktreeRootOf(machine)), { minFreeGb } = machine.disk;
  if (Number.isFinite(free)) {
    checks.push(['disk space for worktrees', free >= minFreeGb, `${free.toFixed(1)} GB free${free >= minFreeGb ? '' : `. New work waits until ${minFreeGb} GB are free (disk.minFreeGb). To see what can go, run: ${joined || ended ? 'ym disk --scan' : 'ym disk'}`}`, undefined, 'worth-fixing']);
  }
  notes.push(`Cost coverage: provider-reported / estimated / local (zero API cost) / unknown; missing usage is not free. JEV classifier cost is excluded from task totals. Configured task/day budgets: ${config.budget.perTaskUsd ?? 'unset'} / ${config.budget.dailyUsd ?? 'unset'} USD; native hard caps only where supported, other limits use admission/reactive checks.`);
  if (url) {
    try {
      let client: Client;
      if (remote) {
        const explicit = flag(a, 'token') ?? process.env.YARDMASTER_TOKEN;
        const local = readHubInfo();
        if (explicit || (isLoopbackHub(url) && local && normalizeHubUrl(local.url, { privateNetwork }) === url)) client = fleetClient(url, explicit ?? hubToken(), { privateNetwork });
        else {
          const projectId = flag(a, 'project') ?? (root ? await projectIdFor(root) : undefined);
          if (!projectId) throw new Error('Pass --project ID or run from the paired repo to check this worker channel.');
          workerCredentialDirectory();
          client = (await connectWorker({ hub: url, projectIds: [projectId], machineId: machineId(), privateNetwork })).client;
        }
      } else client = fleetClient(url, hubToken(), { privateNetwork });
      const identity = await client['fleet.identity']({});
      if (identity.kind === 'worker') {
        await client['task.list']({ projectId: identity.projectId! });
        checks.push(['paired connection', true, `machine ${identity.machineId}, project ${identity.projectId}; registry requires owner access`]);
      } else {
        const registry = await client['registry.list']({ projectId: flag(a, 'project') });
        const counts = { managed: 0, observed: 0, stale: 0, unconnected: 0 };
        for (const entry of registry.entries) counts[entry.state]++;
        checks.push(['connected registry', true, Object.entries(counts).map(([name, n]) => `${name}=${n}`).join(', '), undefined, 'technical']);
        notes.push(`Registry coverage: ${JSON.stringify(registry.coverage)}. Unconnected means advertised availability, not an active process. Native clients without a bridge/hook are not discovered.`);
      }
    } catch (err) { checks.push(['connection / registry', false, (err as Error).message, undefined, 'worth-fixing']); }
  } else notes.push('Registry coverage: unknown until the hub is running. Install/detection alone does not prove a connected client.');
  printDoctor(a, checks, notes);
}

function cmdPresets() {
  console.log(bold('Presets') + dim(' (set "preset" in yardmaster.json)'));
  const desc: Record<string, string> = {
    frugal: 'fewest tokens: 2 agents, small models first, tight budgets, escalate only on failure',
    balanced: 'default: 3 agents, model size picked per task, $3/task and $25/day caps',
    fast: 'most parallelism: 6 agents, mid-size models, quick retries',
    careful: 'strong models, strict file scopes, every merge waits for your approval',
  };
  for (const [k, v] of Object.entries(desc)) console.log(`  ${cyan(k.padEnd(9))} ${v}`);
}

async function cmdDashboard(a: Args) {
  const sub = a._[1];
  if (sub) {
    const usage = 'ym dashboard invite [--ttl-ms N] [--session-ttl-ms N] | devices [--json] | revoke ID [--invitation]';
    if (sub !== 'invite' && sub !== 'devices' && sub !== 'revoke') die(usage);
    const allowed = sub === 'invite' ? ['ttl-ms', 'session-ttl-ms'] : sub === 'devices' ? ['json'] : ['invitation'];
    if (Object.keys(a.flags).some(name => !allowed.includes(name))) die(usage + '\nRun browser device management on the owner hub.');
    if (a._.length !== (sub === 'revoke' ? 3 : 2)) die(usage);
    const db = openDb();
    try {
      const sessions = new DashboardSessions(db);
      if (sub === 'invite') {
        const ttl = (name: string) => a.flags[name] === undefined ? undefined : Number(flag(a, name) ?? NaN);
        const invite = sessions.invite({ ttlMs: ttl('ttl-ms'), sessionTtlMs: ttl('session-ttl-ms') });
        console.log(`One-use dashboard code: ${invite.code}`);
        const origin = loadConfig().hub.dashboardOrigin;
        if (origin) await showPairingLink(origin.replace(/\/$/, ''), invite.code);
        console.log(`Invitation ${invite.id} expires ${new Date(invite.expiresAt).toISOString()}.`);
        console.log('Open the private HTTPS dashboard on the second device and enter the code and a device name.');
      } else if (sub === 'devices') {
        const devices = sessions.list();
        if (a.flags.json) return console.log(JSON.stringify(devices, null, 2));
        const now = Date.now();
        for (const d of devices.devices) console.log(`${d.deviceId}  ${d.label}  ${d.revokedAt !== null ? 'revoked' : d.expiresAt <= now ? 'expired' : 'active'}  ${d.lastUsedAt === null ? 'last use unknown' : `last used ${new Date(d.lastUsedAt).toISOString()}`}  expires ${new Date(d.expiresAt).toISOString()}`);
        for (const i of devices.invitations) console.log(`${i.id}  invitation  ${i.revokedAt !== null ? 'revoked' : i.redeemedAt !== null ? 'used' : i.expiresAt <= now ? 'expired' : 'unused'}  expires ${new Date(i.expiresAt).toISOString()}`);
        if (!devices.devices.length && !devices.invitations.length) console.log('No browser devices or invitations.');
      } else {
        const id = a._[2]!;
        const changed = sessions.revoke(id, a.flags.invitation === true || flag(a, 'invitation') === 'true');
        console.log(changed ? 'Revoked.' : 'No active matching device or invitation.');
      }
    } finally {
      db.close();
    }
    return;
  }
  const url = (await runningHubUrl()) ?? (await startHubInBackground());
  if (!isLoopbackHub(url)) die('The local owner dashboard requires a loopback hub URL. Use ym dashboard invite for the private HTTPS dashboard.');
  const full = `${url}/#token=${hubToken()}`;
  console.log(`Dashboard: ${full}`);
  if (a.flags.open !== undefined || process.stdout.isTTY) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    if (which(opener)) spawn(opener, [full], { stdio: 'ignore', detached: true }).unref();
  }
}

/** An isolated sandbox with a fake agent, so anyone can see how Yardmaster behaves without spending tokens. */
async function cmdDemo(a: Args) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'yardmaster-demo-')));
  // Everything the demo makes is in this folder, so nothing is left behind, a demo that could not start included.
  process.on('exit', () => { try { rmSync(base, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Only temporary files. */ } });
  process.env.YARDMASTER_HOME = join(base, 'home');
  process.env.YARDMASTER_ENABLE_MOCK = '1';
  mkdirSync(process.env.YARDMASTER_HOME, { recursive: true });
  writeFileSync(paths.globalConfig(), JSON.stringify({ notify: false, worktreeRoot: join(base, 'worktrees'), routing: { cheap: ['mock'], standard: ['mock'], strong: ['mock'] }, retry: { backoffSeconds: 2 }, liveOverlapIntervalSeconds: 1, watchdog: { repeatThreshold: 6 }, supervision: { slowProgressMinutes: 0.4, queueStallMinutes: 0.3 } }));
  const repo = join(base, 'shop');
  mkdirSync(repo);
  const g = (args: string[]) => git(repo, args);
  await g(['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), '# Demo shop\n');
  // A plain shell check, so the demo works on machines without Node (the standalone binary's audience).
  writeFileSync(join(repo, 'check.sh'), '#!/bin/sh\nif grep -rl "TODO-BUG" --include="*.js" . 2>/dev/null | grep -v "/.git/"; then echo "bug markers found" >&2; exit 1; fi\necho "checks ok"\n');
  writeFileSync(join(repo, PROJECT_CONFIG_FILE), JSON.stringify({ verify: ['sh check.sh'] }, null, 2));
  await g(['add', '-A']);
  await g(['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', 'commit', '-qm', 'init']);
  const port = Number(flag(a, 'port') ?? 7788);
  const hub = new Hub({ host: flag(a, 'host') ?? '127.0.0.1', port, includeMock: true, tickMs: 700 });
  const url = await hub.start();
  const project = await hub.coord.registerProject(repo);
  const slow = (ms: number) => `@mock sleep ${ms}`;
  hub.coord.addTasks(project.id, [
    { key: 'cart', title: 'Build the shopping cart module', prompt: `@mock write src/cart/cart.js export const cart = []\n${slow(9000)}\n@mock write src/cart/total.js export const total = 0\n${slow(4000)}`, files: ['src/cart/**'], agent: 'mock' },
    { key: 'search', title: 'Add product search', prompt: `${slow(4000)}\n@mock write src/search/index.js export const search = () => []\n${slow(8000)}`, files: ['src/search/**'], agent: 'mock' },
    { key: 'cart-tests', title: 'Add discount codes to the cart', prompt: `@mock write src/cart/discount.js export const discount = 0\n${slow(3000)}`, files: ['src/cart/**'], agent: 'mock' },
    { key: 'checkout', title: 'Checkout page that uses cart and search', prompt: `@mock write src/checkout.js import './cart/cart.js'\n${slow(5000)}`, files: ['src/checkout.js'], after: ['cart', 'search'], agent: 'mock' },
    { title: 'Fix the README wording', prompt: `${slow(2000)}\n@mock attempt 1 write src/readme-helper.js TODO-BUG\n@mock attempt 2 write src/readme-helper.js export const ok = true\n${slow(3000)}`, tier: 'cheap', agent: 'mock' },
    { title: 'Investigate flaky config loader', prompt: '@mock loop', agent: 'mock' },
    { title: 'Profile the slow product listing', prompt: `@mock cost 0.4\n@mock unless-prompt FOCUS sleep 240000\n@mock write src/listing.js export const pageSize = 24`, agent: 'mock', allowNoChanges: true },
  ], 'demo');
  writeHubInfo(url);
  console.log(`${bold('Yardmaster demo')} running with a fake agent (no tokens spent).\n  Dashboard: ${cyan(`${url}/#token=${hub.token}`)}\n  Repo:      ${repo}\n  Press Ctrl+C to stop.`);
  const stop = () => void hub.stop().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const cloudOffText = (url: string | null) => url ? `Remote access is off. Run \`ym cloud setup\` to connect to ${url} again.`
  : 'Remote access is off. Run `ym cloud setup --url https://YOUR-RELAY` to open the dashboard from any device.';
const NEEDS_HUB = 'The link opens at any time. Live data and work need this computer awake with Yardmaster running.';

/** A person at a terminal gets a picture to scan. A program, or an agent, gets the link alone. */
async function showPairingLink(address: string, code: string): Promise<void> {
  const { pairingLink, terminalQr } = await import('./pairing-link.ts');
  const link = pairingLink(address, code);
  console.log(`Open this link on the phone or computer you want to add:\n  ${cyan(link)}`);
  if (!process.stdout.isTTY) return;
  const picture = terminalQr(link);
  const width = [...picture.split('\n', 1)[0]!.replace(/\x1b\[[\d;]*m/g, '')].length;
  if ((process.stdout.columns ?? 80) >= width) console.log(`Or scan it with the phone's camera:\n\n${picture}`);
}

/** Waits a few seconds, because the hub connects to its relay in the background. */
async function relayStatus(client: Client): Promise<Awaited<ReturnType<Client['cloud.status']>>> {
  for (let tries = 0; ; tries++) {
    const status = await client['cloud.status']({});
    if (status.connected || !status.enabled || tries >= 16) return status;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function cmdCloud(a: Args) {
  const sub = a._[1] ?? 'status';
  if (sub === 'setup' || sub === 'on') {
    const url = flag(a, 'url');
    if ('url' in a.flags && !url) die('Give the address after --url: ym cloud setup --url https://YOUR-RELAY');
    const code = flag(a, 'code');
    // A refused, empty or missing code must not leave remote access switched on without one.
    const problem = 'code' in a.flags ? accessCodeProblem(code ?? '') : null;
    if (problem) die(problem);
    const cfg = ensureCloudConfig(url);
    const hubUrl = await runningHubUrl();
    let status: Awaited<ReturnType<typeof relayStatus>> | null = null;
    if (hubUrl) {
      const client = remoteClient(hubUrl, hubToken(), { ownerLocal: true });
      if (code) await client['cloud.setAccessCode']({ code });
      await client['cloud.reload']({});
      status = await relayStatus(client);
    } else if (code) {
      const db = openDb();
      try { new DashboardSessions(db).setAccessCode(code); }
      finally { db.close(); }
    }
    if (status?.connected) console.log(green('✔ Remote access is on.'));
    else if (status) console.log(yellow(`○ Remote access is set up, but your hub has not reached the relay yet. ${status.lastError ?? ''}`.trim()) + '\nCheck again with ym cloud status.');
    else console.log(yellow('○ Remote access is set up. Start Yardmaster to use it: ym hub start'));
    console.log(`Your dashboard link: ${cyan(cfg.url)}`);
    if (code) console.log('Your access code is saved. Open the link on any device and type the code.');
    console.log(`${code ? 'Or add' : 'Next: add'} a phone with a QR code: ${cyan('ym cloud invite')}`);
    console.log(dim(`${NEEDS_HUB} To keep it running in the background: ym service install`));
    return;
  }
  if (sub === 'code') {
    const code = a._.slice(2).join(' ').trim();
    if (!code) die(`Give the code you want, at least ${ACCESS_CODE_MIN_LEN} characters: ym cloud code "..."`);
    const problem = accessCodeProblem(code);
    if (problem) die(problem);
    const hubUrl = await runningHubUrl();
    if (hubUrl) {
      const client = remoteClient(hubUrl, hubToken(), { ownerLocal: true });
      await client['cloud.setAccessCode']({ code });
    } else {
      const db = openDb();
      try { new DashboardSessions(db).setAccessCode(code); }
      finally { db.close(); }
    }
    const cfg = readCloudConfig();
    console.log(green('✔ Access code saved.') + dim(' Only a salted hash of it is stored.'));
    if (cfg?.enabled) console.log(`Open ${cyan(cfg.url)} on any device and type the code.`);
    console.log(dim('Paired devices stay signed in. See them with ym dashboard devices; remove one with ym dashboard revoke ID.'));
    return;
  }
  if (sub === 'clear-code') {
    const hubUrl = await runningHubUrl();
    if (hubUrl) {
      const client = remoteClient(hubUrl, hubToken(), { ownerLocal: true });
      await client['cloud.clearAccessCode']({});
    } else {
      const db = openDb();
      try { new DashboardSessions(db).clearAccessCode(); }
      finally { db.close(); }
    }
    console.log(green('✔ Access code removed. Paired devices stay signed in until you revoke them.'));
    return;
  }
  if (sub === 'invite') {
    const ttlMinutes = Number(flag(a, 'ttl') ?? 10);
    if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 60) die('Give --ttl as whole minutes, from 1 to 60.');
    const cfg = readCloudConfig();
    const address = cfg?.enabled ? cfg.url : loadConfig().hub.dashboardOrigin?.replace(/\/$/, '');
    if (!address) die(cloudOffText(cfg?.url ?? null));
    const hubUrl = await runningHubUrl();
    const client = hubUrl ? remoteClient(hubUrl, hubToken(), { ownerLocal: true }) : null;
    let code: string;
    if (client) code = (await client['cloud.invite']({ ttlMinutes })).code;
    else {
      const db = openDb();
      try { code = new DashboardSessions(db).invite({ ttlMs: ttlMinutes * 60_000 }).code; }
      finally { db.close(); }
    }
    await showPairingLink(address, code);
    console.log(`It works once, for ${ttlMinutes} minute${ttlMinutes === 1 ? '' : 's'}. To type it instead, open ${cyan(address)} and enter: ${bold(code)}`);
    if (!client) console.log(yellow('Yardmaster is not running, so the link will not work yet. Start it: ym hub start'));
    else if (cfg?.enabled) {
      const status = await relayStatus(client);
      if (!status.connected) console.log(yellow(`Your hub has not reached the relay, so the link will not work yet. ${status.lastError ?? ''}`.trim()) + '\nCheck with ym cloud status.');
    }
    return;
  }
  if (sub === 'off' || sub === 'disable') {
    disableCloudConfig();
    const hubUrl = await runningHubUrl();
    if (hubUrl) {
      const client = remoteClient(hubUrl, hubToken(), { ownerLocal: true });
      await client['cloud.reload']({});
    }
    console.log(green('✔ Remote access is off.'));
    return;
  }
  if (sub === 'status') {
    const hubUrl = await runningHubUrl();
    if (hubUrl) {
      const client = remoteClient(hubUrl, hubToken(), { ownerLocal: true });
      const st = await client['cloud.status']({});
      if (a.flags.json) return console.log(JSON.stringify(st, null, 2));
      if (!st.enabled) {
        console.log(dim(cloudOffText(st.url)));
        return;
      }
      console.log(`${st.connected ? green('● Remote access is on') : yellow('○ Remote access is reconnecting')}  ${cyan(st.url ?? '')}  ${dim(`(${st.hubId})`)}`);
      if (st.lastError) console.log(yellow(st.lastError));
      console.log(`Access code: ${st.hasAccessCode ? green('set') : dim('not set (add a device with ym cloud invite)')}`);
      console.log(dim(NEEDS_HUB));
      return;
    }
    const cfg = readCloudConfig();
    if (a.flags.json) return console.log(JSON.stringify({ enabled: Boolean(cfg?.enabled), connected: false, url: cfg?.url ?? null, hubId: cfg?.hubId ?? null }, null, 2));
    console.log(cfg?.enabled ? yellow(`○ Remote access is set up (${cfg.url}), but Yardmaster is not running. Start it: ym hub start`) : dim(cloudOffText(cfg?.url ?? null)));
    return;
  }
  die(`Unknown cloud command "${sub}". Try: ym cloud setup | code | invite | status | off`);
}

async function main() {
  if (process.argv[2] === '__mock-agent') return runMockAgent();
  if (process.argv[2] === '__portfolio-chats') return (await import('./portfolio/chat-child.ts')).runChatChild();
  if (process.argv[2] === '__local-agent') return runLocalAgent();
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if ((a.flags.version && !cmd) || cmd === 'version' || cmd === '--version') {
    return console.log(a.flags.json ? JSON.stringify(BUILD) : VERSION);
  }
  const about = cmd === 'help' ? a._[1] : a.flags.help ? cmd : undefined;
  if (about) return console.log(about === 'all' ? HELP_ALL : commandHelp(about));
  if (!cmd || a.flags.help || cmd === 'help') return console.log(cmd === 'help' && a.flags.all ? HELP_ALL : HELP);
  if (a.flags.repo && typeof a.flags.repo === 'string' && cmd !== 'worker') process.chdir(expandHome(a.flags.repo));
  switch (cmd) {
    case 'init': return cmdInit(a);
    case 'start': return cmdStart(a);
    case 'prompt': return console.log(agentPrompt());
    case 'setup': return cmdSetup(a);
    case 'pair': return cmdPair(a);
    case 'add': return cmdAdd(a);
    case 'plan': return cmdPlan(a);
    case 'recover': return cmdRecover(a);
    case 'integration': return cmdIntegration(a);
    case 'status': case 'ls': return cmdStatus(a);
    case 'features': return cmdFeatures(a);
    case 'show': return cmdShow(a);
    case 'logs': return cmdLogs(a);
    case 'retry': case 'cancel': case 'stop': case 'approve': return cmdControl(a, cmd);
    case 'land': return cmdLand(a);
    case 'pause': return cmdPause(a, true);
    case 'resume': return cmdPause(a, false);
    case 'tell': return cmdTell(a);
    case 'learn': return cmdLearn(a);
    case 'lessons': return cmdLessons(a);
    case 'disk': return cmdDisk(a);
    case 'report': return cmdReport(a);
    case 'service': return cmdService(a);
    case 'clean': return cmdClean(a);
    case 'hub': return cmdHub(a);
    case 'up': return cmdHub({ ...a, _: ['hub', 'start'] });
    case 'token': return cmdToken();
    case 'worker': return cmdWorker(a);
    case 'leave': return cmdLeave(a);
    case 'machines': return cmdMachines(a);
    case 'connect': return cmdConnect(a);
    case 'mcp': return cmdMcp(a);
    case 'call': return cmdCall(a);
    case 'hook': return cmdHook(a);
    case 'plugin': return cmdPlugin(a);
    case 'providers': return cmdProviders(a);
    case 'devices': return cmdDevices(a);
    case 'verify': return cmdVerify(a);
    case 'doctor': return cmdDoctor(a);
    case 'local': return cmdLocal(a);
    case 'presets': return cmdPresets();
    case 'dashboard': return cmdDashboard(a);
    case 'cloud': return cmdCloud(a);
    case 'demo': return cmdDemo(a);
    case 'ci': return (await import('./ci/cli.ts')).runCi(a._[1], { positional: a._.slice(2), flag: (k) => flag(a, k), has: (k) => a.flags[k] !== undefined }, { bold, dim, red, green, yellow, cyan });
    case 'licenses': return void process.stdout.write(readNotices());
    default: die(`Unknown command "${cmd}". Run "ym help".`);
  }
}

const QUIET_COMMANDS = new Set(['hook', 'mcp', '__mock-agent', '__local-agent', 'version', '--version', 'licenses']);

/** Typos in config files are reported once per command, after its output, so they never go unnoticed. */
function reportConfigWarnings(): void {
  const [cmd, sub] = [process.argv[2] ?? '', process.argv[3] ?? ''];
  // Machine-facing or long-running: hooks, the MCP server, the git push gate, and the hub (which logs them as events).
  if (QUIET_COMMANDS.has(cmd) || (cmd === 'ci' && sub === 'gate') || cmd === 'hub' || process.argv.includes('--json')) return;
  for (const w of configWarnings()) {
    process.stderr.write(yellow(`! ${w.file}:\n`) + w.problems.map((p) => yellow(`  ${p}\n`)).join(''));
  }
}

main().then(reportConfigWarnings, (err: Error) => {
  reportConfigWarnings();
  die(err.message);
});
