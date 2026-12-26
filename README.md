# Yardmaster

Yardmaster runs several coding agents at once (Claude Code, Codex, Cursor, OpenCode, Gemini CLI, or any agent with a CLI) on one repository, without them colliding, looping, or leaving a mess. Each task runs in its own git worktree, has to pass your checks, and lands on an integration branch that you bring into your branch when you choose. The command is `ym`.

It is for developers who already use a coding agent and want to give it parallel work. You drive it from inside your agent or from the terminal, and see everything on one local dashboard. One person runs one private hub; other machines can join it as workers with project-scoped credentials.

## Start with one prompt

Open your coding agent in your project folder and paste this:

```text
Set up Yardmaster for me, so you can split big jobs across several coding agents.
1. In my project folder, run: curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh -s -- start
2. Follow the "Next" lines it prints. Ask me before anything that needs a password or costs money.
3. Tell me in plain words what is ready and what I still need to do. Never show me or save any token.
4. From now on, use Yardmaster whenever a job has two or more parts that can be done separately.
```

It installs `ym`, starts the hub, adds your project and connects the coding agents on this computer. To look first without spending tokens, [install](#install) and run `ym demo`. Yardmaster is early software (0.13.0); see [Status](#status) for what is and isn't tested.

## What you get

- **Stay where you work.** Yardmaster adds a few tools to your agent over MCP. In Claude Code, Codex, Cursor, OpenCode, Gemini CLI, or T3 Code, say *"split this into parallel tasks with yardmaster"* and keep working.
- **Coordinate file ownership.** Declared overlapping tasks wait; live checks pause conflicting managed work. Native edit hooks respect each session's reservations. Hooks fail open when the hub is unavailable, and unbridged clients are outside this coordination. Your own branch and checkout are preserved.
- **No runaway agents.** Repeated actions, back-and-forth loops, repeated errors, silence, questions nobody will answer, and budget overruns are caught by plain code (no AI babysitter burning tokens) and stopped with an explanation.
- **Code work requires configured checks.** Code changes without verification commands wait for your attention. Explicit report-only tasks that change no files can finish without code checks or integration. Requested reviews block acceptance when they fail or remain unresolved by default. The same failure twice stops early instead of using every retry.
- **Cheaper by default.** Small jobs go to small models, retries escalate only when needed, and per-task and per-day budgets decide what may start and stop runs that go over. Claude Code also gets its native spending cap. Missing usage is shown as unknown, not as free.
- **Cleans up after itself.** Finished worktrees, merged branches, stale reservations and orphaned processes are removed. Anything unmerged or yours is kept and listed.
- **You stay in charge.** Pause new work (or park running agents with their work saved), redirect a running agent with one sentence, and see "heads up" notes when something is slow, stuck in the queue, or about to run past the budget.
- **Disk-aware.** New worktrees wait when the disk is low or Yardmaster's quota is used. Finished worktrees, old logs, and rebuildable build output (`node_modules`, `dist`, `target`, ...) in kept worktrees are cleaned automatically.
- **Agents get better here over time.** A second model from a different family reviews risky changes before they merge. Fixed failures, review findings and your redirects become lessons that brief future agents on related files. The router learns which agent and configured model pass checks on this repo, and at what cost.
- **Smarter scheduling.** Work on the critical path starts first. Tasks editing files that import each other are warned (or kept apart). Several verified tasks merge together with one check run. Hard tasks can be raced by two agents, and the first verified result wins.
- **Your rules.** Policies like "anything under `src/auth` uses a strong model, gets reviewed, and needs my approval" or "docs tasks are cheap" apply automatically.
- **Lighter on CI.** More agents means more pushes, and every push runs your GitHub Actions suite. A git push gate runs your checks once per file tree before anything reaches CI, a workflow guard skips re-testing a tree that already passed, finished agent work ships as one pull request, and pushes to private repos pause before the month's Actions allowance runs out. `ym ci audit` shows where your minutes go.
- **Many machines.** Run `ym worker` on a laptop, desktop or server and they share one queue. Work moves between them as git bundles, so you don't need GitHub or SSH between them.

## Install

Needs git and at least one coding agent CLI you are signed in to.

**Standalone binary, no Node needed** (macOS on Apple Silicon, Linux x64 and arm64):

```sh
curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh
```

It installs `ym` to `~/.local/bin`, checks the download's SHA-256 checksum, and runs the program once before it says it is installed. An older install is updated, unless its hub is running: then the script leaves it and prints the command that updates it (`YARDMASTER_UPDATE=1`). To set everything up in the same step, end the line with `| sh -s -- start`.

**With Node 22.16+** (Intel Macs and other platforms; Windows is not tested): install the prebuilt package attached to the latest GitHub release. Nothing is compiled on install.

```sh
npm install -g https://github.com/g4m35/yardmaster/releases/latest/download/yardmaster.tgz
```

To pin a version, use that release's file, for example `npm install -g https://github.com/g4m35/yardmaster/releases/download/v0.13.0/yardmaster-0.13.0.tgz`. Each file has a `.sha256` checksum next to it on the release page.

Yardmaster is not on the npm registry, so `npm install -g yardmaster` does not install it (and an unrelated package could take that name). To try a commit that isn't released yet, `npm install -g github:g4m35/yardmaster` builds from source on install, which is slower. See [docs/PUBLISHING.md](docs/PUBLISHING.md).

Then try it with a fake agent, spending no tokens: `ym demo`. Check your setup with `ym doctor`.

## Five-minute start

```sh
cd your-project         # a git repository with at least one commit
ym start --dry-run      # say what it would do, change nothing
ym start                # hub, project and coding agents; says what is ready and what you still need to do
ym doctor               # check everything again at any time
ym add "Fix the typo in README.md"
ym add "Add CSV export to the reports page with tests" --files "src/reports/**"
ym dashboard            # live view in your browser
```

The dashboard opens on **Overview**: a unified command center with a persistent project sidebar, a prioritized **Needs attention** queue (broken builds with 1-click **Rerun** and **Fix with AI**, failed deployments, down domains or expiring SSL, waiting chats, and upcoming renewals), live **Running now** work, full-screen **Project Workspaces** with live **Stack Maps** and PR **Squash & merge**, automatic **Subscriptions** detection (with RDAP domain expiries and local-only CSV import), and live local/remote **Machine capacity** monitoring (`YARDMASTER_REMOTE_CI_HOST` for an optional SSH CI runner). See [docs/PROJECTS.md](docs/PROJECTS.md).

`ym start` never asks a question and can be run again at any time. It installs the hub as a system service where the system allows it, and says so where it does not. `--agent claude,codex` limits which agents it connects; `--no-hooks`, `--no-service` and `--no-project` skip a step; `--json` prints the result for a program. It lists every file it changed, and exits 1 only when something you asked for failed. It does not test whether your agents are signed in, and prints a command that checks one.

To choose each step yourself, use `ym setup`. In an interactive terminal it asks which client to connect. In a noninteractive shell without `--agent`, it only initializes the repo and prints the connect commands; it does not change native client settings. The choices are `claude`, `codex`, `cursor`, `opencode`, `gemini`, `all` and `none`. Restart the client afterwards so it loads the new tools (`claude --continue` keeps a Claude Code conversation). `ym init` and `ym connect AGENT` also work on their own.

`ym doctor` says for each installed agent whether it is connected and has hooks, and ends with "Ready" or a list of fixes. It exits 0 when diagnostics complete, even with missing prerequisites. For automation, `ym doctor --strict --json` returns a [local setup summary](docs/FLEET.md#diagnose-coverage-and-policy) and exits 1 if blocked. Install and enable a coding agent and add your project's test command to `verify` in `yardmaster.json` if setup missed them. Doctor does not run tests or verify sign-in.

Or let an agent plan it: `ym plan "add dark mode across the app" --yes`.

When work is done, it waits on the `yardmaster/integration` branch. Bring it into your branch with `ym land`. It only fast-forwards, and you need to be on the project's base branch with no uncommitted changes to tracked files.

## Everyday commands

| | |
|---|---|
| `ym status` | What's running, what's waiting and why, what needs you (`--watch`, `--all`) |
| `ym show <id>` / `ym logs <id> -f` | One task's details and live activity |
| `ym stop`, `cancel`, `approve` `<id>` | Control a task |
| `ym retry <id> [--note "start the database first"]` | Queue stopped or failed work again. To send an optional note in the same call, use the shown form or `--note="Use FOO=bar"`. |
| `ym features` | What is being built, in plain words: each feature, its stage, and how many pieces are done |
| `ym land` | Fast-forward your branch to the finished work |
| `ym tell <id> "use the existing date helper"` | Redirect a running agent; it restarts with your guidance and keeps its work |
| `ym pause [--now]` / `ym resume` | Stop new work from starting (`--now` parks coding agents and saves their work; checks/reviews already running finish) |
| `ym disk` | What uses disk space and what can be freed safely |
| `ym start` | Set up this computer and this project; safe to repeat |
| `ym prompt` | Print the prompt to paste into a coding agent |
| `ym call` | Use the agent tools from any shell |
| `ym service install` | [Keep the hub running](#keep-the-hub-running) across crashes and reboots (launchd on macOS, systemd on Linux) |
| `ym clean` | Show what can be cleaned up; `--yes` to do it |
| `ym doctor` | Check your setup |
| `ym verify` | Run committed-artifact checks and optional provider checks; save service receipts |
| `ym presets` | List the presets: `frugal`, `balanced`, `fast`, `careful` |
| `ym licenses` | Licenses and notices for the third-party code and fonts in the dashboard |
| `ym help` | Command reference |

`ym add` options: `--feature "Renters can pay a deposit"` and `--outcome "one sentence on what you will see"` (group the work under a feature on the dashboard), `--files a,b` (what it will change), `--after t-123`, `--agent codex`, `--tier cheap|standard|strong`, `--verify "npm run e2e"` (extra checks, on top of the project's), `--budget 1.5`, `--best-of 2`, `--review always|never`, `--no-changes-ok` (for reviews and research). The first sentence of the request becomes the task's name; the whole request goes to the agent.

## Making agents better

| Feature | What happens | Configure |
|---|---|---|
| Cross-model review | After checks pass, a reviewer from a different model family reads the diff. Blocking issues go back to the implementer (keeping its work); approval lets it merge. | `review.mode` (`auto`/`always`/`never`), `review.reviewers`, `review.maxRounds`, `review.onUnresolved` (`needs_human` by default) |
| Lessons | Learned from fixed failures, accepted review points and your redirects; injected into briefs of related tasks; retired automatically if they don't help. | `learning.lessons`, `ym learn "..."`, `ym lessons` |
| Learned routing | Picks the agent with the best verified-per-dollar record for that kind of work on this repo, and explores now and then. | `learning.routing`, `learning.costWeight`, `learning.explore` |
| Best-of-N | `--best-of 2` (or a policy) races agents on the same task in separate worktrees; the first verified one merges, the rest stop. | `bestOf` on a task or policy |
| Critical path | Tasks that unblock long chains start first. | automatic |
| Coupling | An import graph finds tasks that touch files importing each other; their briefs say what to keep stable, or they wait. | `coupling` (`warn`/`serialize`/`off`) |
| Merge trains | Several verified tasks merge together and are checked once; on failure they go one at a time to find the culprit. | `integration.trainSize` |
| Policies | Rules matched by files, wording, tier or creator set model size, agent, review, races, checks, budgets, approval and house rules. | `policies` |

```json
{
  "policies": [
    { "name": "auth is sensitive", "when": { "files": ["src/auth/**"] },
      "set": { "tier": "strong", "review": "always", "requireApproval": true, "guidance": "Never log tokens or passwords." } },
    { "name": "docs are cheap", "when": { "text": "readme|docs?\\b" }, "set": { "tier": "cheap", "review": "never" } },
    { "name": "hard bugs get two tries at once", "when": { "text": "race condition|flaky|deadlock" }, "set": { "bestOf": 2 } }
  ]
}
```

## From inside your agent

After `ym connect`, your agent has these tools:

| Tool | Use |
|---|---|
| `yard_add_tasks` | Queue background work with files, order, and model size |
| `yard_wait` | Wait until any task finishes or needs help, without polling |
| `yard_status`, `yard_task` | See what everyone is doing and why things wait |
| `yard_claim_files`, `yard_release_files`, `yard_who` | Reserve files you are editing by hand so background agents stay away |
| `yard_take_task`, `yard_finish_task` | Do a queued task yourself in this session |
| `yard_send`, `yard_inbox` | Short handoff notes between agents |
| `yard_control` | Retry, cancel, stop, approve, prioritize, or redirect with a note |
| `yard_learn` | Save repo knowledge for future agents |

An agent that has not been restarted yet, or that Yardmaster cannot connect by itself, can use the same tools from its shell: `ym call yard_status`, or `ym call yard_add_tasks -` with the JSON on standard input. `ym call` lists them. Taking and finishing a queued task yourself needs the connected tools. To reserve files this way outside Claude Code, pass the same `--session NAME` every time.

Clients that load every tool definition up front can set `YARDMASTER_MCP_PROFILE=minimal` to get a single `yard` tool instead.

`ym connect` also installs a short skill that teaches agents when and how to fan out. For Claude Code and Codex it also installs hooks that coordinate with zero tool calls (skip them with `--no-hooks`): a briefing at session start, board changes before a prompt (only when something changed), automatic reservation of files the agent edits, and a guard on edits to files another agent holds. Codex asks you to approve the hooks once with `/hooks`. Hooks fail open: if the hub isn't running, nothing is blocked. Why Yardmaster uses hooks and a skill as well as MCP: [docs/INTEGRATION.md](docs/INTEGRATION.md).

Each MCP connection and native hook session has its own project- and machine-scoped identity. Sharing a folder does not grant access to another session's reservations. In Claude Code, the tools and hooks of one session share an identity, so an agent can edit what it reserved. After `/clear` the tools still act as the earlier session; a blocked edit then says to release the reservation with `yard_release_files`. For other clients, launch them with a unique `YARDMASTER_SESSION` value inherited by both hooks and MCP; use a different value for every independently editing client. If your client filters the MCP environment, configure it to forward that value as well. Without that link, a reservation created through MCP blocks the native hook until it is released.

For native code work, commit the result and pass its local branch to `yard_finish_task`; it enters the same checks/review/integration pipeline. Report-only completion without a branch is limited to tasks explicitly created with `allowNoChanges: true` for research or review.

## Keep the hub running

`ym start` and `ym service install` install a system service that restarts the hub and starts it at login. `ym service` says whether it runs. `ym hub stop` stops it until the next login; `ym service uninstall` removes it. When an update of the service does not start the hub, the earlier service comes back.

- **Linux servers:** systemd stops your services when you log out unless lingering is on. Yardmaster prints the command that turns it on.
- **Your own service file:** a `yardmaster-hub.service` or `dev.yardmaster.hub.plist` you wrote yourself is never changed or removed. `ym start` and `ym hub start`, `stop`, `restart` and `status` work through it, and `ym service install` and `uninstall` say what to do instead. If you changed more than the address in a file Yardmaster wrote, it keeps a copy beside it before replacing or removing it.
- **Containers and sandboxes:** there is usually no service manager. The hub then runs in the background until the container stops. Make `ym hub run` the container's main process to keep it.
- **Sign-in through variables:** a service does not read your shell profile. If your agents sign in with a variable such as `ANTHROPIC_API_KEY`, put it in `~/.yardmaster/env`, one `NAME=value` per line, readable only by you (`chmod 600`). The hub refuses the file otherwise, and `ym hub restart` checks it before it stops a working hub. Yardmaster names variables the service cannot see and never prints their values.

## Use it from any device

Open your dashboard from a phone or another computer without opening a port. It is off until you turn it on. Your hub stays on your computer and connects out to a relay you run on Cloudflare, while queued work still runs on your machine.

```sh
ym cloud setup --url https://YOUR-RELAY
ym service install
ym cloud invite          # a QR code and a link that work once, for 10 minutes
```

Scan the code with your phone, or open the link on the other device, and press **Pair this device**. You can also pair over private HTTPS without a relay. [docs/CLOUD.md](docs/CLOUD.md) covers setting up the relay, access codes and what passes through the relay. The relay carries the dashboard only; to let another computer run work, see [More machines](#more-machines).

## More machines

On the owner hub machine, initialize the project and create a short-lived invitation:

```sh
ym init
ym pair invite                 # this repo; or --project ID
ym pair list                   # metadata only
```

Make the hub reachable through HTTPS (a separately configured TLS proxy) or an existing encrypted private overlay. The built-in server uses HTTP; Yardmaster does not configure DNS, certificates, tunnels, firewall rules or overlays. Keep the default loopback listener for local use; bind a private interface explicitly only when your private access is ready.

On the worker, inside a full clone of the project (a shallow clone cannot be matched to it; run `git fetch --unshallow` first):

```sh
ym pair join CODE --hub https://hub.example
ym worker --hub https://hub.example --repo .
```

For non-loopback HTTP over an already encrypted overlay, append `--private-network` to **both** commands. HTTP on a plain LAN is not encrypted. Codes are one-use and expire after 10 minutes by default; worker credentials expire after 90 days by default. They bind the declared machine ID to one project, are stored with owner-only permissions under `YARDMASTER_HOME/worker-credentials`, and never contain the hub owner token. Run one worker channel per project. Revoke with `ym pair revoke CREDENTIAL_ID`; revoke an unused invitation with `ym pair revoke INVITATION_ID --invitation`.

Each worker keeps its own provider logins and local configuration. `ym token` deliberately displays the full owner secret for owner administration; do not share it to onboard workers. Explicit `--token` / `YARDMASTER_TOKEN` retains the privileged legacy owner path. The owner dashboard controls connected work; native clients without a bridge/hook are not automatically discovered. See [private fleet setup, scope and recovery](docs/FLEET.md).

## iPhone apps and devices

Yardmaster can check an iPhone app on a simulator, or on a paired iPhone or iPad, as part of accepting a task, with no cloud account: it builds with your existing command, takes a machine-wide simulator slot so parallel agents and projects never fight over simulators, installs and launches the app, runs your smoke test (Maestro, `xcodebuild test` or any command), records evidence tied to the commit and the app's checksum, and deletes only the simulator it created. The opt-in `apple-device` provider does the same on a real device through Xcode's `devicectl` under a machine-wide device lease, and never installs over or removes an app it did not install. A simulator pass never counts as a physical-device pass. Setup for Swift, Expo/React Native and Flutter: [docs/DEVICES.md](docs/DEVICES.md).

## Supervision

Three layers, none of which spend tokens:

1. **Per-agent watchdog** stops a run on: the same action repeated, back-and-forth between two actions, the same error repeated, silence, a question nobody will answer, a runtime cap, or the task's budget.
2. **Fleet supervisor** (every few seconds) adds "heads up" notes: an agent running a while without changing any files; work that could start but hasn't, with the reason (no machine has that agent, all slots busy, low disk); today's budget projected to run out soon. It also releases file reservations left by agent sessions that went away.
3. **Process supervision**: agents run in their own process groups. Cleanup also tracks ordinary detached descendants retaining an OS-visible inherited ownership marker, using private durable receipts for restart recovery. Unverifiable cleanup holds work for attention. Children clearing or hiding that marker, remote children and hostile same-account code are outside this containment; it is not an OS security sandbox. `ym service install` has the OS restart the hub itself. See [process ownership and recovery](docs/ARCHITECTURE.md#process-ownership-and-recovery).

Every state change from an agent run is tied to its attempt, so a canceled task, or one taken over by another machine after a laptop slept, can never be overwritten by the old run.

## Disk space

- Before starting work a machine checks free space (`disk.minFreeGb`, default 5) and Yardmaster's own usage (`disk.maxWorktreesGb`, default 40). Over either, it holds new work and cleans up.
- Merged worktrees and branches are removed right after merging. Worktrees kept on purpose (needs you, unmerged work) lose only git-ignored build output from `disk.artifactDirs`.
- Logs are capped (`disk.maxLogsMb`) and expire (`cleanup.logRetentionDays`).
- `ym disk` lists the largest worktrees and how much `ym clean --yes` would free.

## CI costs

```sh
ym ci audit owner/repo   # where the Actions minutes went and the fixes worth making
ym ci init               # push gate in this repo, plus the guard to paste into your workflow
ym ci budget             # this month's spend against your allowance
ym ci ship               # finished agent work as one pull request: one CI run for the batch
```

In the agent-heavy private repos we audited, 15 to 20% of billed minutes went to re-testing an identical file tree after a pull request merged, and another 10 to 25% to failed runs that local checks would have caught. None of this needs the hub, and it works the same for agents and people. Details, the guard's safety rules, and alternatives: [docs/CI.md](docs/CI.md).

## Configuration

`yardmaster.json` in the repo (shared) and `~/.yardmaster/config.json` (this machine). Everything is optional:

```json
{
  "preset": "balanced",
  "verify": ["npm run typecheck", "npm test"],
  "maxParallel": 3,
  "routing": { "cheap": ["claude", "codex"], "standard": ["codex", "claude"], "strong": ["claude"] },
  "agents": {
    "claude": { "models": { "cheap": "haiku", "standard": "sonnet", "strong": "opus" }, "maxParallel": 2 },
    "codex": { "autonomy": "workspace" },
    "aider": { "command": "aider --yes-always --message {prompt}" }
  },
  "budget": { "perTaskUsd": 3, "dailyUsd": 25 },
  "integration": { "requireApproval": false },
  "watchdog": { "repeatThreshold": 4, "stallMinutes": 10, "maxRuntimeMinutes": 45 },
  "hotFiles": ["package-lock.json", "**/migrations/**"]
}
```

Claude Code background agents use lean context by default: your CLAUDE.md, AGENTS.md, hooks and permission rules apply, while optional MCP servers, skills and tools are omitted. Set `agents.claude.context` to `"full"` to load everything, or use `mcpConfig` to keep chosen MCP servers. The token savings were measured on Claude Code only; other adapters are not claimed to save the same. `autonomy: "workspace"` (default) keeps unattended agents inside their task. Claude Code runs in its sandbox: shell commands can write only inside the task's worktree and temp folders (not your checkout, the repo's `.git` folder or `~/.yardmaster`) and reach only common package registries and GitHub; any other host is refused. Add hosts or writable folders with `agents.claude.sandbox.allowedDomains` / `allowWrite` (the list replaces the defaults), or turn it off with `"sandbox": { "enabled": false }`. On Linux the sandbox needs bubblewrap; without it commands run unsandboxed. Codex uses its workspace-write sandbox. `autonomy: "full"` uses each agent's bypass mode, with no sandbox.

### Run a local model

Start a tool-capable model on the worker with Ollama, llama.cpp, LM Studio or an OpenAI-compatible server. Download the model before going offline. List the models and configure Yardmaster with an ID returned by your server.

```sh
ym local models
ym local configure --provider ollama --model MODEL_ID --route --review
ym local status
ym doctor
```

The provider names are `ollama`, `llamacpp`, `lmstudio` and `openai-compatible`. Each defaults to a loopback endpoint. Use `--endpoint` for a different address or port. The `--route` and `--review` flags add the local adapter alongside your configured agents. To keep ordinary task routing, planning and review on the worker while disconnected, set these lists in the project's `yardmaster.json`.

```json
{
  "routing": { "cheap": ["local"], "standard": ["local"], "strong": ["local"] },
  "review": { "reviewers": ["local"] }
}
```

Run `ym plan "your goal" --agent local` to try the planner. Planning and review have read-only file tools. During implementation, shell commands run with the worker's OS permissions. Use a trusted local model and repository.

Usage records for local runs show `local` provenance and $0 API spend. Hardware and electricity costs are outside that figure. Cloud usage has actual, estimated, mixed or unknown provenance. Provider-reported dollar amounts are actual. Token-only usage uses list-price estimates where pricing is available. Override prices in `pricing`.

The Claude Code adapter passes its native `--max-budget-usd` option with the run's reserved allowance when that allowance is positive. Other adapters and custom clients rely on reported or estimated usage, and a run is stopped after its usage passes the reservation. Admission uses atomic reservations against recorded spend, so concurrent tasks cannot claim the same dollars, but delayed or missing usage can still overshoot. None of this is a provider billing cap. Optional JEV classifier charges are not in task totals; account for them separately. Details: [docs/BUDGETS.md](docs/BUDGETS.md).

To preserve manual effort and enforce a configured floor, set policy per agent, for example:

```json
{
  "agents": {
    "claude": { "minimumEffort": "high" },
    "codex": { "minimumEffort": "high" }
  }
}
```

Generated/routed defaults rise to the floor. An explicit lower manual effort causes a launch error instead of being silently changed. `effortOwnership: "native"` leaves effort to native configuration; with a floor, set `attestedEffort` to the effort you independently verified. This attestation is an operator statement, not telemetry. `ym doctor` reports configured policy and conflicts without claiming model-level enforcement. See [native effort policy](docs/JEV.md).

An optional, separately installed **JEV effort router** can lower reasoning effort for first-attempt Claude Code/Codex tasks after Yardmaster selects the agent and model. It is off by default, starts in shadow mode when enabled, preserves manual settings and retries, and falls back to normal effort on failure. Configuration is local to each worker; no router keys or private source are bundled. See [setup and limits](docs/JEV.md), including separate classification costs.

## Plugins

Agent adapters, notifiers and service providers are small plugins, the same shape as the built-ins. Let your agent write one:

```sh
ym plugin new aider --describe "drive the aider CLI non-interactively" --with claude
ym plugin test aider
ym hub restart
```

Notifier plugins can send updates to Slack, ntfy, or a webhook. See `~/.yardmaster/plugins/<name>/PLUGIN_GUIDE.md`.

Optional service providers use the tools/accounts you already have, with configured local commands
for account-free use. `ym providers list` shows configured providers; `ym providers plan <capability>`
explains routing without dispatching work; `ym providers run <capability>` executes explicitly.
Create a connector with `ym plugin new my-service --kind provider`. Service categories cover research,
builds, CI, browsers, devices, deployment, data, observability and notifications. Browserbase is a
built-in optional connector for your existing test command; other vendors use plugins. Opt capabilities
into `services.verify` to include them in task acceptance and integration checks. Availability and
results appear in dashboard activity/task details; unknown results stop for inspection. See
[provider setup and protocol](docs/PROVIDERS.md).

## Speed

Yardmaster stays out of your agents' way and cuts what each task costs:

- Claude Code background agents start with about 14k tokens of context instead of 61k; a real task measured 69% fewer tokens and 68% lower cost.
- A retry continues the agent's own session (measured on Claude Code: 71% cheaper and almost twice as fast as starting over).
- A 79k-file `node_modules` reaches a new worktree in 1.9 s instead of 17.4 s, and is deleted in milliseconds when the task merges.
- Hooks cost 3 to 5 ms when there's nothing to do; dependent tasks start the moment the previous one merges.
- `ym report` shows [recorded costs, token coverage and confirmed merges](docs/PERFORMANCE.md#reading-ym-report). `ym disk --scan` finds duplicate `node_modules` installs in common project folders under your home directory, or in folders you name (20 GB on the machine we measured), and the experimental `--dedupe` shares them, recoverably.

The measurements are in [docs/PERFORMANCE.md](docs/PERFORMANCE.md).

## How it works

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). For the research behind it (Gas Town, Symphony, Overstory, OpenWeft, DeepSeek Harness, and real developer complaints), see [docs/RESEARCH.md](docs/RESEARCH.md).

## Status

Early (0.13.0). Tested end to end with deterministic agents and real git repositories, including the CI gate, guard, budget and audit against a mock GitHub API and real git pushes, policies, cross-model review rounds, lessons, critical-path ordering, races, merge trains, import-graph coupling, hooks, the minimal MCP profile, parallel scheduling, scopes, dependencies, loops, budgets, retries, conflicts, edit-time overlap, approval, cleanup safety, two-machine execution (simulated on one host over real HTTP), the MCP server, pause/redirect, supervisor warnings, disk holds and artifact trimming. JEV tests cover routing, fallback, manual effort, retry escalation, shutdown/cancellation and worker-local configuration with fake subprocesses. Earlier releases were smoke-tested with real Claude Code and Codex; this JEV integration has no measured task-level savings claim.

Known gaps:

- The Cursor and Gemini adapters follow their documented stream formats but haven't been run against live sessions yet.
- Yardmaster is not on the npm registry. Install the standalone binary, or the npm package from the GitHub release with Node (see [Install](#install)).
- The cloud relay is tested in CI with stand-ins for Cloudflare and the browser, not against a live relay.
- CI runs on macOS and Linux only. Windows is not tested.
- Physical-device checks (`apple-device`) are tested against a stand-in `devicectl` in CI and were run by hand on a physical iPhone; CI has no iPhone. XCTest UI tests on a device need someone to enter the device passcode once after each restart. Only the Swift sample is exercised in CI; the Expo/React Native and Flutter recipes in docs/DEVICES.md are documented but not run.

## Help

Questions, bugs and ideas: open an issue at [github.com/g4m35/yardmaster/issues](https://github.com/g4m35/yardmaster/issues). Include the output of `ym --version` and `ym doctor`. Please report security problems privately, as described in [SECURITY.md](SECURITY.md). To contribute, see [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md).

## License

MIT
