# Changelog

## Unreleased

### Easier to use
- Three places instead of six: **Home**, **Projects** and **Settings**. On a phone they are always at the bottom, with "Ask an agent" beside them.
- Home is one list of what needs you, the most pressing first, each with one main button: approve, answer, fix with an agent, try again, send. The rest is under "More". Work is no longer counted again as its project.
- Get finished work into your project without a terminal. Yardmaster opens one pull request when the project is on GitHub, else it moves your branch forward like `ym land`. It never forces anything and leaves uncommitted files alone.
- **Fix with an agent** on a failed release, failing checks or a site that is down starts an agent with one press.
- Ask for a change in plain words. You no longer need to name a file and a line.
- A question from an agent can be answered with **You decide**. It asks the agent to take the simplest option that is easy to change later, and to say what it chose.
- Approvals show what will be different, what was checked besides the agent's own word, how long they wait and what they hold up. You can undo an approval for 5 seconds.
- Asking an agent takes one or two answers: what should be done and, if you like, how you will know it worked. Name a project in the text and it is picked.
- A project chosen under All work no longer hides the other projects on the first page.

### Faster and cheaper
- When a coding agent has used up its limit, Yardmaster stops starting it on that computer until the limit resets, and says when. Other agents take over work that allows them. A short overload is still tried again soon.
- When setup fails in the merge copy, finished work waits and setup is tried again. Before, it went back to a coding agent as if its change were wrong.
- Finished work is checked together with your own newest changes before it goes into your project. Before, that combination could go out without a check.
- A busy provider no longer uses up a task's attempts. Yardmaster tries again for over an hour, each time a little later, and then asks you.
- When merging is on hold, the reason stays on the dashboard until it is solved, also after a restart.

### Fixed
- `ym ci ship` opens its pull request into `main` when the project starts its work from `origin/main`.

## 0.14.0

- Use plain, consistent wording across the dashboard, `ym help` (four groups, with `ym help all` for every command), stopped-work reasons, README, and [docs/WRITING.md](docs/WRITING.md).

### Run tasks on any computer
- Add a laptop, a desktop, a VPS or a container with one pasted command. `ym pair invite` on your hub computer prints it, and a prompt for a coding agent. The computer connects out through your relay: no open port, VPN or certificate.
- It keeps taking tasks after the terminal closes, as a system service where possible, else in the background. The command says which.
- What a joined computer and your hub say to each other is encrypted between them. The relay sees addresses, sizes and times, never code, prompts or credentials.
- One link can cover all your projects or some of them (`--project`). One process serves them all, with one limit on tasks at a time.
- No copy of the project there? `--clone ~/code` makes one from your hub. A shallow clone or a wrong folder gets a clear message, and the link still works.
- `ym machines` and the System page show each computer's system, version, agents, whether it is older than the hub, and why it is not starting work. The System page on the hub computer can create a join link.
- `ym worker status`, `stop` and `restart` look after a joined computer, and `ym leave` ends it. `ym worker` alone uses what this computer joined.
- The worker's service follows the same rules as the hub's. A service file you wrote yourself is used and never changed, one you edited is copied before it is replaced, and when an update does not work, the earlier one comes back. `ym worker restart` checks your environment file first. When the system's service manager cannot be reached, Yardmaster says so and leaves the worker alone.
- Revoking a computer's access closes its open connection at once. Joining again with a new link brings it back, and new access replaces old access without interrupting tasks.
- A link is refused on a computer that has the id of your hub or of another computer, such as a copied virtual machine. The message says what to do, and the link still works.
- New work and stop requests reach a joined computer within a second or so. Idle, it sends the relay about 90 messages an hour.
- Large downloads and uploads go on where they stopped when the connection breaks, for tasks, `ym land`, `--clone` and work handed in by agents. The finished file is checked against its SHA-256 before it is used. No fixed time limit ends a transfer that moves, and one that brings nothing new for two minutes ends with the reason.
- Finished work that takes long to arrive is no longer called missing after 11 minutes. That time now counts from its last part, and starts again when the hub starts, when its computer wakes up, and when the relay is back after a break of more than a minute. Work that comes through the relay waits while remote access is off, and the task says so and what to do. Work that waits for your approval is checked too, so you are not asked to approve work that never came.
- After a break a computer sends all its finished work side by side, so a large upload no longer holds up a small one. One that fails is tried again while the others go on. Waiting for a place on a busy hub does not count as a failure, and new work is taken as soon as the uploads are through. Announced work that found no room, or no answer from the hub, is looked for again with the next report.
- When a computer's access ends before its finished work arrived, the task says so at once: where the work is, and what you can do.
- An upload that waits its turn while the hub stops is sent again once the hub is back.
- After a break a joined computer is back within seconds of its hub. It says that the connection broke, and calls the hub computer offline only after a minute.
- The hub's activity log and the worker's log note why each connection broke: the close code, and how much was sent.
- Several agents on one computer can hand in work at the same time. When the hub has no room for more, the upload says that it waits. An agent that calls `yard_finish_task` again while its work is still being sent gets the answer of the first call.
- `ym hub stop` and `ym hub restart` no longer wait for an agent that waits for tasks.
- A short break in the connection interrupts nothing. Running tasks wait for it to return, and work whose checks passed is delivered once it has, without being done twice. After a longer break the hub gives the task out again by itself.
- A computer whose copy is ahead of the hub downloads only new commits instead of the whole history each time.
- `ym pair invite` now covers every project unless you name one.

### Use Yardmaster from any computer
- Coding agents on a joined computer now have the Yardmaster tools: the board, tasks, reservations, notes and lessons. `ym start --join` connects the installed ones. One agent can work in projects whose hubs are on different computers.
- They can take a task, and hand in the finished branch from their own copy. Your hub runs the same checks, review and merge.
- `ym land` on a joined computer brings finished work into the copy there. `ym add`, `ym status` and `ym call` work there too.
- An invitation says what the computer may do. `ym pair invite` allows running tasks and agents, `--only-work` or `--only-agents` one of them. `ym machines` and the System page show it. Computers that joined before only run tasks until they get a new link.
- Tasks that agents on a joined computer add run on that computer. To run elsewhere they wait for your OK, unless you allow that computer with `ym machines allow NAME` or on the System page. `ym show ID` and `ym approve ID` print all that such a task asks for, with hidden characters written out, and one that an agent there tries again asks you again. Agreeing to where a task runs never approves its change.
- What a joined computer writes, such as notes, lessons and reports on finished tasks, is kept out of the instructions of agents that run by themselves on your other computers, unless you allow it.
- The newest link decides what a computer may do. One that allows less takes the rest away.
- Choose where a task runs: `ym add "..." --on NAME`, or `macos`, `linux` or `windows`. Agents and the dashboard's task form can choose too. A task for a computer that is away waits, and says so.
- `yard_status` and the session briefing list your computers with their system, agents and load.
- Reserving a file that someone changes on another computer now warns instead of refusing, because the copies are separate.
- A joined computer no longer downloads the whole history when the hub has nothing new.

### Checks and capacity
- Your hub always runs the project's checks itself on work that a joined computer did, whatever that computer reports.
- `ym doctor` starts with what is ready and what to fix. Policies, cost coverage and routes moved to `ym doctor --details`. `--json` is unchanged.
- `ym doctor` compares free disk space with your own limit (`disk.minFreeGb`), and says on a computer whose access ended how to join again.
- On the System page, a remote CI host that is the hub's own computer is no longer listed a second time as offline.
- Disk use could stay too low on a busy Mac, because macOS can drop the notice that a task's copy of the dependencies changed. Copies are now also looked at again after ten minutes.
- A feature opened from a link shows its pieces instead of loading without end.

### Upgrade notes
- Update your relay too: run `npm run relay:deploy` again. An older one works, but joined computers come back more slowly after a break.
- The database gains migrations 22 (projects of an invitation), 23 (what a joined computer may do, and where tasks run) and 24 (which joined computers had a task). A database upgraded by this version cannot be opened by an older one, so update the hub and its other computers together, when no work is running.

## 0.13.0

### Set it up with one prompt
- Paste one prompt into any coding agent and it installs `ym`, starts the hub, adds your project and connects your agents. The prompt is at the top of the README, at the end of the installer and on the new **Connections** page. `ym prompt` prints it.
- `ym start` does that setup in one command that you can run again at any time. It never asks a question. It says what is ready, what you still need to do, what comes next and which files it changed. It does not test agent sign-ins, and prints a command that checks one.
- On the **Connections** page you can also connect installed agents (Claude Code, Codex, Cursor, Gemini CLI and OpenCode) with one click, or copy the settings to paste. A local project gets AI tasks in one click.
- `ym connect` leaves a finished connection alone. When it has to replace one, it keeps your own settings on it, such as `env`, and puts the earlier one back if the agent refuses the new one. It exits 1 when an agent you named could not be connected, and shows what to paste for an agent it does not know.
- `ym doctor` says for each installed agent whether it is connected and has hooks, warns when Claude Code background agents on Linux would run without a sandbox, and ends with "Ready" or a list of fixes. `ym doctor --strict --json` exits with an error when local setup is missing something.
- The installer runs the new program once before it says "Installed". It keeps an install that is newer or whose hub is running, and prints how to update it.
- `ym setup` prints less, and `ym demo` leaves nothing behind when it stops.

### Open your dashboard from any device
- See and manage your work from a phone or another computer, without opening a port. You run your own relay on Cloudflare, and your hub connects out to it. It is off until you run `ym cloud setup --url https://YOUR-RELAY`. [docs/CLOUD.md](docs/CLOUD.md) has the steps, what passes through the relay, and what counts toward Cloudflare's free plan.
- Add a phone with one scan: `ym cloud invite` prints a link that works once, for 10 minutes, and a QR code. You can also choose an access code to use again, of 12 to 64 characters.
- The page is live: new events and what each agent is doing arrive within seconds. When the hub computer is asleep or offline, a paired device shows its last saved board, clearly marked as not live, and updates by itself when the computer is back.
- A device you use stays paired: its 30 days start again about once a day, for up to 180 days. `ym dashboard devices` shows when each was last used, and `ym dashboard revoke` ends its access. Signing out while the hub computer is away says that it did not work.
- A paired device can manage work, projects and tasks. It cannot change access codes, create invitations or change remote access.

### Keep the hub running
- `ym start` and `ym service install` install a service that restarts the hub and starts it at login. `ym service` says whether it really runs. On Linux, Yardmaster prints the command that keeps it running after you log out.
- A service file you wrote yourself is never overwritten, disabled or deleted. `ym start` and `ym hub start`, `stop`, `restart` and `status` work through it and say so.
- When a new service file cannot be written, the running hub is left alone. When the new service does not start the hub, the earlier one comes back. If you had changed the file, a copy is kept beside it. Setting up again keeps the address the service was installed with.
- `ym hub restart` checks your environment file first, and leaves a working hub running when the file has a problem. When the system's service manager cannot be reached, Yardmaster says so and does not start a second hub.
- Agents that sign in through a variable work under the service too: put it in `~/.yardmaster/env`, a file only you may read. Setup names the variables that are missing, never their values.
- `ym hub status` exits 1 when no hub is running.

### Give work to agents
- `ym call` gives any agent the Yardmaster tools from its shell, before a restart and for agents Yardmaster cannot connect by itself.
- `yard_wait` returns when any task finishes or needs help, and names the ones still working. It waits 50 seconds by default instead of 120, so Codex no longer cuts it off.
- In Claude Code, an agent can edit the files it reserved or took a task for. If the session before `/clear` still holds them, the message says how to release them or hand the task back.
- Agents are told the whole routine: split the work, keep one part, wait, fix problems, tell you what changed, and ask before `ym land`.
- When adding a task in the dashboard, choose which coding agent runs it or start from a task template.

### See why work waits or failed
- A check that cannot run because its program is missing stops the task before an agent is paid for, and says what to install.
- When an agent is not signed in or not installed, the message ends with the command that tries the task again. `ym status` says why a queued task cannot start.
- The short summary of a failed check starts with the failure instead of npm's own lines.
- A task held because a Git or copy process could not be confirmed stopped says which command and why. A slow process listing is checked again before the task is held.
- When a project's folder cannot be scanned, its stack map says why. Setting up or pairing from a shallow clone says to run `git fetch --unshallow`.
- `ym version --json` and the hub report the build revision when available.

### Follow costs and bills
- `ym report` separates confirmed merges from report-only and branch-only completions, and flags missing or estimated costs. Hub usage shows how much of today's work has a recorded cost, including runs that cross midnight.
- Project scans and CSV imports tell apart service names, domains and project files, so one renewal name no longer hides another service.
- Combined bills no longer get a guessed billing link, and suggested links follow a rename. Links already saved stay as they are, including ones an older version filled in; correct them in Subscriptions.
- Before holding a push over the Actions budget, the check asks GitHub.com whether the repository is public now. Usage from another GitHub host can no longer overwrite cached GitHub.com usage.

### Other fixes
- Evidence from tests on a phone or simulator no longer keeps the phone's identifiers or your declared credentials in file and folder names, or in output past the recording limits. [docs/DEVICES.md](docs/DEVICES.md) lists what is not covered.
- Deployment environments named "Production / web" or "Production - web" count as production, and two long environment names that differ only at the end stay separate.
- A simulator screenshot that runs out of time is tried again for longer.
- On a phone, a waiting task's title and a project's run, pull request and issue links are easier to tap.

### Upgrade notes
- The database gains migration 21 (when a paired device was last used). A database upgraded by this version cannot be opened by an older one, so update the hub and its workers together, when no work is running.

## 0.12.0

### Unified portfolio command center, live operations, and subscription detection
- **Redesigned persistent sidebar & Overview command center**: replaces the old tab strip with a persistent project sidebar (live search, health dots, active-agent indicators, collapsed unconnected folders, and live machine capacity pill) and an **Overview** screen with four live summary metrics, a prioritized **Needs attention** queue, live **Running now** chats/tasks, and a filterable **Projects** table.
- **Full-screen Project Workspace & live Stack Map**: clicking any project opens a dedicated workspace with tabs for **Stack map**, **Issues & PRs**, **Deployments**, **Chats & Tasks**, **Subscriptions**, and **Settings**. The native zero-dependency SVG/HTML Stack Map overlays live GitHub build/PR status, deployment state, production uptime/latency, and tracked monthly service cost directly on architecture nodes.
- **1-click operational actions**: rerun failed GitHub Actions workflows (`portfolio.rerunWorkflow`), launch **Fix with AI** with a prefilled task prompt, and **Squash & merge** passing pull requests (`portfolio.mergePullRequest`) with confirmation.
- **Subscription & domain auto-detection + local CSV import**: scans project stacks, monorepo `package.json` files, `.env*` key names only (never secret values), MCP/shell configs, and custom domains with live public RDAP expiration and registrar lookup (`portfolio.detectRenewals`). Dismissed items persist in SQLite (`portfolio.dismissDetected` / `portfolio.resetDismissed`), and an in-browser bank/card CSV importer detects recurring SaaS bills without uploading statements.
- **Live production uptime, SSL expiry & machine capacity monitor**: checks custom domains for HTTPS status, latency, and TLS certificate expiration (`portfolio.uptime`), and monitors local CPU/memory (using macOS `memory_pressure` on Darwin) plus an optional SSH remote CI host configured via `YARDMASTER_REMOTE_CI_HOST` (`portfolio.capacity`).
- **Registry deduplication**: links managed projects to existing portfolio rows by folder path or case-insensitive repository name instead of creating duplicate entries.

### Upgrade notes
- The database gains migration 19 (`portfolio_dismissed_subscriptions`). A database upgraded by this version cannot be opened by an older one.

## 0.11.0

### Private remote dashboard, offline PWA, and local models
- **Private HTTPS remote device pairing**: open your Yardmaster dashboard from a phone or another device behind a private HTTPS proxy (`hub.dashboardOrigin`) using one-use codes (`ym dashboard invite`, `ym dashboard devices`, `ym dashboard revoke`). The hub issues a revocable `__Host-yardmaster-device` `HttpOnly` cookie, validates origin and `Sec-Fetch-Site` headers, and grants paired devices full access to Features, Projects, Deployments, Chats, Renewals, Work, Activity, T3 overview, and read-only Local Models status while blocking worker and owner-CLI-only endpoints.
- **Offline PWA startup, device-scoped storage, and queued actions**: serves `/manifest.webmanifest`, `/icon.svg`, and a shell-only `/sw.js` service worker (never caching `/api/*`). Snapshots and safe queued offline actions are scoped to each paired device identity in browser storage, replay automatically after session re-verification on reconnect, and are wiped immediately on sign-out, device switch, or HTTP 401 revocation.
- **Local models**: opt-in local model routing, execution, and zero-dollar usage accounting for Ollama and OpenAI-compatible servers (`ym local configure`, `ym local status`), plus a live Local Models status card in the Hub tab.

### Unified Project Hub + Yardmaster polish
- **GitHub-only stack detection & layered stack view**: Projects added by GitHub repository detect their stack from root `package.json` (respecting rate-limit pauses and caching misses) and group detected stack services by architectural layer (`Apps`, `APIs`, `Data`, `Services`, `Hosting & CI`, `Source`).
- **Cohesive navigation & quick actions**: one-click copy for Codex/T3 chat titles in Projects and Features, direct **Open Features** / **Open Work** jumps from managed Projects, and a Projects shortcut from the Features empty state.

## 0.10.1

### Projects: deployments from any host, with no extra token
- **Deployments** now come from GitHub's deployment records, read with the GitHub login Yardmaster already uses and in the same request as issues and pull requests. Vercel's GitHub app writes these records, and so does a GitHub Actions job that names an environment, such as a Cloudflare deploy. A Vercel token is optional: a project linked to Vercel with a token still reads Vercel's API for more detail, and falls back to GitHub's records when that read fails.
- An environment is production when "prod" or "production" is a whole word of its name and nothing in it says preview, staging, dev, test, qa, sandbox, canary or the like, so "Preview – productivity" and "staging-prod" are not production; GitHub Pages' `github-pages` is. In a monorepo with several production environments, the worst latest deployment of those that deployed in the last 30 days decides (the newest one when none did), and the reason names it: "The latest deployment to cloudflare-production failed." With no production environment, the latest deployment shows with its environment's name and never raises the label.
- A busy repository whose production deploys are older than its 20 newest records still shows production: Yardmaster reads the repository's environments in the same query and, when a production environment is missing, asks once more for its newest records. The panel says "No production environment is recorded" only when there is none.
- States read the same whatever the host: Live (production only), Ready (a working preview), Failed, Deploying, Waiting for approval, Replaced by a newer one, Removed, Canceled (including a deployment canceled from the Vercel dashboard). A deploy that never reported back for over a day reads "Never finished" and changes nothing. A state Yardmaster does not recognize is shown with its own word, never as healthy, and puts the project at risk. The host (Vercel, Cloudflare, Netlify, GitHub Pages) is named only from plain evidence, an address's own domain first.
- The project panel says where deployments were read ("From GitHub's deployment records." or "From Vercel."), says when a Vercel read failed and GitHub's records are shown instead, shows the deciding deployment once at the top and lists the other production environments of a monorepo. On a phone, a row's deployment link is a 40px tap target. Connections shows Vercel as optional instead of missing. A login that may not read deployments keeps issues, pull requests and builds and says what it could not read; the refusal is remembered for an hour so later reads cost one query, and an error inside one deployment record no longer hides the others.
- Vercel's "Skipped" records in a monorepo are not counted as deployments, and a live production environment is never outranked by one that was replaced, removed or canceled. A repository with more than 100 environments (one per pull request, say) still finds production by its common names, and otherwise says production could not be confirmed rather than that there is none. A production environment set up but never deployed to costs its extra query once an hour, not on every read. Records GitHub could not give in full are noted, and when none could be read the section says so instead of "No deployments". The project's reason carries one short sentence per problem, never a setting's name or a provider's error text.
- Stack detection also reads `wrangler.json` and `wrangler.jsonc` as Cloudflare hosting.
- The Projects contract is host-neutral: `Deployment`, `DeploymentData` and `DeploymentSection` replace `VercelDeployment` and `VercelSection`, and `GitHubData` gains `deployments`. Method names are unchanged, but two results change shape: the result of `portfolio.project` has `deployments` in place of `vercel`, and `OverviewRow.deployment` (in `portfolio.overview`) now carries `source`, `latestProduction` and `latest` as host-neutral `Deployment` records. `DeploymentData` has `productionEnvironments` and `note`, and `DeploymentState` includes `unfinished`.

## 0.10.0

### Features: see what is being built, in plain words
- The dashboard opens on **Features**. A feature is what a person will be able to do; tasks are its pieces. Each feature shows one stage (Planned, Being built, Being checked, Ready for your OK, Finished), "3 of 5 pieces done", and a flag when it needs you or is stuck. Stage and flags are computed from stored task state, so an agent cannot set them.
- What needs you comes first, with the answer box, approval and retry on each waiting piece. A band says what changed since you last looked. Five numbers show how work is going: finished in the last 7 days, typical time to finish, features waiting on you, worked first try, and cost per finished feature with the share spent on work that was thrown away.
- Name the feature when adding work: `ym add "..." --feature "Renters can pay a deposit" --outcome "A renter can pay by card from the listing page"`. The planner and the MCP `yard_add_tasks` tool send both. Tasks without a feature still appear and can be named from the page. `ym features` prints the list in the terminal.
- Plain-word explanations sit behind the technical words that remain on the page.

### Projects: Project Hub moves into Yardmaster
- A **Projects** tab shows one row per project with a health word and its reason: default-branch build health, open issues and pull requests (draft, review and check state), Vercel deployments, Codex and T3 Code chat activity, and subscription renewals. Every Yardmaster project is listed; add others by folder or GitHub repository.
- Chat reading is off by default, reads titles and activity only, and runs in a separate process. Tokens stay on the hub. See [docs/PROJECTS.md](docs/PROJECTS.md), including what moved from Project Hub and what was left out.

### Upgrade notes
- The database gains two migrations (features, then projects). A database upgraded by this version cannot be opened by an older one.

## 0.9.14

- Add a visible **New AI task** button, show the target project, and link to the task after it queues.
- Show each cleanup target and revalidate the reviewed plan at confirmation.
- Keep keyboard skip links on the current tab, recover from malformed links, and wrap long paths in Activity.
- Expand or copy the complete task request and label hub-wide AI usage and project budgets.

## 0.9.13

- Add a private T3 overview to the owner dashboard. Read an owner-only snapshot for thread status, next actions, blockers, and links back to T3.
- Filter by project or assessment. Keep stale data labeled as last known until a read succeeds.

## 0.9.12

- Reuse GitHub Actions results only after the exact pull request merge, base, workflow and required jobs have passed. Missing evidence runs the full suite.
- Cancel superseded Yardmaster CI runs. Skip the simulator only for edits to the allowlisted standalone documentation files on a pull request.
- List the required job names, including matrix jobs, when configuring the CI guard.

## 0.9.11

- Refresh Activity when the live stream stalls. Show polling status in one place, simplify task instructions, and load long queues in pages.
- Show GitHub checks and review comments for a saved task commit. Request changes on an added line to send feedback to the task's next attempt.
- Sanitize device test output before applying evidence listing limits. Keep logs separate and redact physical-device identifiers from app metadata.

## 0.9.10

### Retry a task with a note, in one call
- `task.control` retry takes an optional `note`. With a note, the task is queued again and its next attempt starts with the note, in one transaction: both happen, or the call fails and nothing changes. Without a note, retry behaves exactly as before and the last attempt's notes are kept for the next one.
- The RPC accepts a nonblank note of up to 4000 characters. The next attempt gets the full note after trimming outer whitespace. Reusable lessons keep their separate 600 character limit.
- A task with a native handoff refuses a retry with a note the same way it refuses a redirect, and nothing changes; make the change in your native client. A retry without a note works as before.
- One code path for guidance: a redirect of a task stopped for you (`needs_human`) is now a retry with a note, so it gets the same checks and the same reset as "Try again". It is also refused, with nothing changed, while a provider request for the task is pending. A redirect of a done, failed or canceled task no longer records a lesson before it is refused.
- `ym retry <id> --note "..."` accepts a note that starts with a dash, such as `--note "-avoid the new API"`. A note that is nothing but an option name is still read as that option, so write it inline: `--note=--help`. The inline form, `--note="Use FOO=bar"`, preserves every equals sign in the note. No other flag changed how it reads the argument after it. The MCP `yard_control` tool already passed a note; its description now says retry takes one.

### Dashboard
- In Needs you, "Add a note" opens and focuses the optional note box, and "Remove note" clears and folds it. An existing draft opens it automatically. The box stays open in the task detail. "Try again" makes one call and includes the note when provided. Pending, success and error appear in place. A failed call keeps the note in the box. Native handoffs get no box and keep their native client instructions.
- Finished rows and "ready ... ago" say "just now" under a minute instead of "0s ago" for up to 30 seconds.
- Recently canceled tasks are listed in Finished recently as canceled. `board.status` sends them in a new `recentCanceled` field; `recentDone` is unchanged.
- New tests for "Try again": a double press while the call is out makes one call, the button stays off after success until the board refreshes, and it is off while the hub is offline.

### Repository maintenance
- Fix a critical Windows command injection advisory in the development dependency `cross-spawn`.
- Test Node 26 on Linux in CI, alongside Node 22 and 24 and the existing macOS checks.
- Add bug report and feature request forms with diagnostic details and a private security reporting link.
- Remove three unused, undocumented exports that were reachable through `yardmaster/dist/*`: `installClaudeHook` (`connect.js`), `_test` (`imports.js`) and `TERMINAL_RUN_REASONS` (`types.js`).

## 0.9.9

### A dashboard that tells the truth, rebuilt on React and Arc UI
- One screen answers "does anything need me, and what is running". A status sentence on top, then Needs you, Heads up, Working, Queued and Finished recently. Activity and Hub (machines, agent connections, spend, cleanup) are their own tabs, so housekeeping no longer competes with the work.
- Needs you is one list with one count, used by the sentence, the section and the page title. Each item is answered where it is shown: approve and merge, an answer box right under an agent's question ("Answer and restart"), try again, cancel. A running agent that asks something appears there before the watchdog stops it.
- Honest live status: "Live" only while the event stream delivers bytes and the last board read worked. When the stream goes quiet for 5 seconds (a buffering proxy, a sleeping laptop) the page says how old its data is, polls every 10 seconds and reconnects. When a board read fails, even while the stream still sends keepalives, a band says so with the hub's error, buttons that change work turn off, machines read "last reported" instead of "online", and the board is read again every 10 seconds until a read works. Elapsed times keep counting between events.
- An answer or guidance typed for a task is one draft, shared by its row and its detail, so the text sent is always the latest edit. Finishing a send clears only what was sent; words typed while it was on its way stay.
- A task's guidance box shows only while the hub acts on guidance (queued, running, or stopped for you), with a line that says when it applies. To try a failed task again with new instructions, try it again, then send guidance once it is queued.
- The change in a task's detail: an answer for one version of a task is never stored or shown as another (a task the merge train returns to ready keeps showing the change already read), a running task's working copy is read again every 10 seconds while its change is in view (in place, keeping the scroll position), and a read that fails is shown with "Read the change again" instead of being kept as the change.
- Closing Add work, the keyboard help or a task returns focus to what opened it.
- A paused project is shown as paused, with who paused it and when, and "Resume project". With one project, Pause and Resume act on that project rather than on every project.
- Warnings fold by kind with a count. Queued tasks fold into one line with the shared reason; the list in start order opens in place.
- A task opens beside the page (a sheet on phones) with its decision at the top and three panels: the change with its diff and allowed files, what happened, and details with device evidence. Routes live in the URL, so reload and back keep the open task.
- Light and dark themes follow the system and can be switched and remembered; `?theme=light` or `?theme=dark` forces one.
- Keyboard: J and K move through the work, A twice approves (a held key never does), R jumps to the answer or guidance box, N adds work, ? lists the keys.
- The hub reports more for the page: paused projects with who and since when, the kind of each item waiting on the owner and a question's text, a running agent's question, and a kind for each warning. The running agent's question is found in the whole message, so a question at the end of a long explanation shows in Needs you at once instead of when the watchdog stops the task; workers report it alongside the activity line (an optional `asking` field on `run.update`), and the activity line itself is unchanged. An agent that exits with an error now reports the error it gave instead of ending at "with an error:".

### Build and packaging
- The dashboard source lives in `dashboard/` and is built into one self-contained HTML file (scripts, styles and the Geist and Inter fonts inlined, about 0.9 MB). The hub, the binary and the npm package serve it exactly as before, and the page makes no request to any other origin.
- The page's Content-Security-Policy now allows only its own script by hash instead of `'unsafe-inline'`.
- `npm run build` builds the dashboard; `npm ci` does it through the `prepare` script. Installing from a git URL (`npm install -g github:g4m35/yardmaster`) now installs the dashboard's build tools as well, which takes longer. The release tarball is unchanged in this respect: it ships the built page and installs only the three runtime dependencies.
- Third-party notices for Arc UI, Geist, Inter and the bundled libraries are in `THIRD_PARTY_NOTICES.md`, which now reaches every install: the npm package ships it, the standalone binary embeds it, `ym licenses` prints it, and the dashboard's Hub tab links to it, served by the hub at `/licenses`.
- CI: the test job's time limit is 20 minutes (the suite takes about 6.5 minutes on Linux and 8 to 10 on macOS).

### Devices
- Retry a missed screenshot once on simulators and paired devices, and record why it is missing if the retry fails.

## 0.9.8

### iPhone apps on a real device
- Safety: validate the artifact's actual bundle ID before installing, reject unbound prebuilt apps for commit acceptance, detect unexpected app exit without a crash report, redact build transcripts before persistence, and guarantee app/console cleanup when evidence writes fail.
- New built-in `apple-device` provider (opt-in, `device.test`, macOS with Xcode): tests on a paired iPhone or iPad through `xcrun devicectl`, holding the machine-wide `physical` lease for the whole run. It finds the configured device (UDID or name) or the only paired one; a missing, unpaired, locked, unreachable or Developer-Mode-off device, several candidates, or a missing `devicectl` is unavailable with the reason, never a pass. It installs only a build you configure, from the run's own hashed copy, never over a copy it did not install unless `install.replaceExisting` is set, and removes only what it installed fresh, only with `install.uninstallAfter`. Without a build it tests the copy already installed. It launches the app attached to its console (stdout and stderr become `app-console.log`), confirms the process is running, takes screenshots, runs your smoke commands with the device's UDID, stops what it launched, and fails the run on a new crash report from the app, which it keeps. See [docs/DEVICES.md](docs/DEVICES.md#physical-devices).
- Physical evidence: `device.kind: "physical"`, model, model identifier, iOS version and build, and `physical: passed|failed|unknown|untested`, bound to the commit, artifact sha256 and Xcode version like simulator evidence. The device is identified by a stable hashed key; the UDID, serial number, ECID, CoreDevice identifier and the device's own name are redacted from every saved text file. New `deviceApp` field records the app's version on the device and whether the run installed it. Acceptance does not accept a physical pass of an app that was already installed, since it is not a build of the commit.
- Known limit: redaction covers the contents of text files. A file or folder a test tool names after the device keeps that name, and test output beyond the recording limits (80 files, six levels) is not scrubbed. See the Limits section of `docs/DEVICES.md`.
- A lease now records the device it uses, so two runs never share one device when `limits.physical` allows several.
- `examples/ios-device-runner`: a small XCUITest runner that drives any installed app by bundle ID (foreground, tap, find text with scrolling, permission alert, Home, screenshots), built once with your development team, plus `stays-running.mjs`, a smoke check that needs no UI automation.
- Dashboard Details show the app found on the device and whether it was built from the commit.

## 0.9.7
- Install with Node from the GitHub release, no build step and no npm account: `npm install -g https://github.com/g4m35/yardmaster/releases/latest/download/yardmaster.tgz`. Each release now carries the npm package as `yardmaster-<version>.tgz` and `yardmaster.tgz`, each with a `.sha256` file. The standalone binary and `install.sh` are unchanged. Yardmaster is not on the npm registry, so `npm install -g yardmaster` does not install it; `npm install -g github:g4m35/yardmaster` remains for unreleased commits.
- The released tarball has no `prepare` script, so recent npm versions don't flag it as an unapproved install script (or refuse it with `--strict-allow-scripts`).
- The release workflow packs that tarball from the tag, installs and checks it, and attaches the exact bytes it tested; a failed check stops the release. Pull request CI runs the same check.

## 0.9.6
- Fixed: a killed or crashed Yardmaster process left its dependency-reuse proof folders in `~/.yardmaster/clone-proofs`. Proof folders now carry their owner's process ID, and the next process to share dependencies removes folders whose owner is gone (including the unnamed ones earlier releases left behind).
- Docs: `docs/JEV.md` says that the JEV router this integration was built against is not publicly released.

## 0.9.5
- Fixed: a high load average held the first task too, so a busy machine with nothing running could wait indefinitely (GitHub's macOS runners report a load of 11 to 18 per CPU, and `ym demo` never started there). Memory limits still apply before the first task; the load limit applies once a task is running, as it did before 0.9.4.

0.9.4 was tagged but never published: its macOS binary failed the release smoke test on this bug. Its changes, listed below, ship in 0.9.5. CI now runs that smoke test on macOS as well as Linux before anything is tagged.

## 0.9.4

### iPhone apps on the simulator
- Device verification for iPhone apps with no account: the built-in `apple-simulator` provider (opt-in, `device.test`) builds with your existing command, takes a machine-wide simulator lease, creates its own simulator, installs, launches, screenshots and runs your smoke tests (any command, Maestro, `xcodebuild test` or agent-device), then deletes that simulator and releases the slot. Missing or broken tools are unavailable, never a pass. See [docs/DEVICES.md](docs/DEVICES.md) and `examples/ios-smoke`.
- Machine-wide leases for `build`, `simulator` and `physical` slots, shared by every project and Yardmaster process on the machine, in arrival order, surviving hub restarts. Holders are identified by PID and process start time; a slot is freed only once its holder's process is gone (a live holder that stops renewing keeps it), by the hub, the next request or `ym devices reap`, which first delete only the simulators that lease recorded. A failed cleanup keeps the slot occupied. Simulators Yardmaster did not create are never touched.
- A command under a lease that cannot be confirmed stopped keeps the slot until the reaper confirms its recorded process is gone.
- Device evidence binds each run to the commit, the artifact's sha256, machine and Xcode, device model, iOS runtime and the checks that ran, with screenshots and logs in the receipt. Code, simulator and physical-device results are separate: a simulator pass never satisfies a physical-device requirement, which stays untested. Acceptance rejects device evidence for a different commit or request, a lower requirement than the check or configuration asked for, or a physical pass without a physical device. Shown by `ym devices evidence`, the `yard_devices` MCP tool, `devices.status` and a task's Details tab in the dashboard.
- Build reuse only on an exact compatibility key your tool reports, with the stored artifact re-hashed before use; an unreadable key builds normally.
- New `ym devices status|evidence|reap|release|recover|lease`. `recover` is an owner-only way to free a stale claim whose holder cannot be identified; it still deletes only the simulators the lease recorded. `ym devices lease <pool> -- <command>` holds a slot for any tool.
- Admission checks load and memory before the first task, not only when one is already running (Linux reads `MemAvailable`, which counts reclaimable cache), and holds new tasks at macOS memory pressure `critical` (`resources.holdAtPressure`). Heavy device work waits from `warn` (`devices.holdAtPressure`).
- CI runs the sample app on `macos-latest`: acceptance, two projects contending for one simulator, a physical requirement, cancellation and a crashed holder.

### Security
- Remote CLI and hook connections require explicit credentials or a saved pairing credential for the exact hub, project and machine. The local owner token is used only for loopback or for the address this machine's own running hub published (an overlay IP it is bound to). Non-loopback HTTP requires `--private-network` (hooks: `YARDMASTER_PRIVATE_NETWORK=1`); authenticated RPCs reject redirects.
- Secret-shaped environment variables are removed from agents and shell checks by default; only the selected agent keeps its own sign-in. Configure `env.pass` for agent exceptions and `env.checks.pass` for setup and verification exceptions; see `docs/INTEGRATION.md`.
- Worker run telemetry is validated before storage; corrupt historical run JSON is read as empty values, with one durable warning per run.
- Scope matching uses bounded dynamic programming instead of backtracking, and new scope patterns are limited at RPC and config boundaries. Reported touched paths are literal file names (glob characters in a real name match only that name); lock checks and `yard_who` take patterns and folders. Stored oversized scopes use conservative matching and one durable task warning.
- Temporary base bundles are always removed after creation, authorization or streaming failures. Outstanding downloads are limited to four per hub and one per worker (HTTP 429 when busy); clients retry with bounded backoff and jitter, honoring Retry-After, within the transfer deadline.
- Release builds never restore or save an Actions cache, and CI and release checkouts no longer keep git credentials.

### Efficiency
- Runner usage and activity reports skip repeats the hub already acknowledged; one control polling loop remains, and ordinary usage growth is recorded from persisted run totals. The supervisor shares its reads within each pass. Task log reads and patch output are bounded, and immutable artifact diffs are cached with size and count limits.
- The dashboard uses its live stream while connected, polls only when disconnected, and pauses while the page is hidden. The hub shares one bounded event read and one serialized batch per group of clients at the same cursor, gives older cursors separate catch-up reads, and pauses writes to backpressured connections.
- Migration 14 adds a backward-compatible `(status, finished_at DESC)` index for recent completions.
- CI jobs compile and type-check once instead of three times; the OS and Node matrix and device checks are unchanged.

### Dependency reuse and disk accounting
- Fresh and rewritten dependency installs count toward worktree disk quotas. Only recorded copy-on-write clones whose source was verified unchanged through the copy, and that stay unchanged under continuous monitoring, are exempt. If the source disappears or changes, one surviving clone is charged for it. Concurrent clones of one source share one record.
- Warm start compares tracked root, nested and submodule lockfiles (submodule locks only where the new worktree has that submodule), ignoring untracked agent worktrees and shared directories. Unreadable tracked inputs never authorize reuse or deletion, and skipped reuse suggests a setup command such as `npm ci`.
- Projects with no lockfile refresh their dependencies only when a tracked manifest such as `package.json` changes, instead of on every merge. Lockless projects with no setup command keep reuse with an explicit warning.
- Disk measurement accepts the total `du` prints even when it reports an unreadable or vanished file, and its fallback walk no longer blocks the worker.

### Reliability
- Process cleanup retries a failed or slow ownership inspection (twice, with backoff) before calling cleanup unverified, and allows `ps` five seconds instead of two. On a busy machine a slow `ps` no longer holds finished work for recovery or keeps a device slot occupied.

### Docs
- Proofread README, docs, skill and installer text; corrected CLI help; added `SECURITY.md`, `CONTRIBUTING.md` and an iPhone section in the README.

Database migrations 12, 13 and 14 add the `resource_leases` and `device_evidence` tables and one index; no existing data changes. Workers that run device checks need this version too.

## 0.9.3
- Fixed: while a task merged newer work in to resolve a conflict, every merged-in file counted as changed by the task (994 files for a 9-file change). Those counts feed live overlap checks and the file reservations that keep tasks apart, so a conflict fix could block or pause unrelated work. Uncommitted edits now count only where they differ from the task's base, and the paths are compared in memory so very large merges cannot exceed the command-line limit.
- Dashboard: the Changes tab counts the change itself once read; the status line counts projects instead of listing folder names; feed events name tasks briefly; machines say "idle" or how many are busy; agents and connections sit above the feed.

No database migration.

## 0.9.2
- Dashboard rebuilt as a three-pane console after the owner rejected the first redesign as looking the same: a left rail with the stage counts, machines and today's spend; the work list in the middle with a filter; and on the right either an overview (what needs you, what just happened, cleanup, connections) or the selected task beside the list. Dark scheme. On narrow screens it becomes one column with what needs you first, and a task opens full screen. See [docs/DASHBOARD.md](docs/DASHBOARD.md).
- The selected task has tabs: Changes, Activity, Request, History and Details. Changes shows the actual diff, file by file, read from the hub with the new owner-only `task.diff` method: the saved commit once it exists (what approval merges), or the live working copy while the attempt runs. Large changes are cut at a line and say so.
- Keyboard: J and K (or the arrow keys) move through the list and open each task, A then A (or Enter) approves, R jumps to guidance, N adds work, / filters, Esc closes the task.
- Stopped tasks ("Needs you") are rows in the list too, not only a banner.
- "Approve and merge" now appears in the "Needs you" banner; it was only reachable from the task detail.
- When work is stopped for changing files outside its list, the task detail names the files and lets the owner allow them (`task.setScope`, owner-only), then retry.
- Task names are the first sentence of the request instead of its first 200 characters, from `ym add` and the dashboard. Activity lines drop the worktree path and the "cd there first" prefix before clipping.
- Fixed: the first changed file reported by a running task lost its first character when it was an unstaged edit (`rc/app.ts` for `src/app.ts`), so edit-time overlap checks could miss it.
- `board.status` rows add `budget`, `attempt`, `maxAttempts`, `phase`, `createdAt`, `startedAt`, `readyAt` and `needsApproval`.
- Optional service-provider plugins and project-local commands share capability routing across research, builds, CI, browsers, devices, deployment, data, observability and notifications. Existing coding-agent adapters and notifier plugins remain compatible.
- `ym providers list|plan|run` exposes provider prerequisites, ordered preferences, locality and cost policies. Fallback is pre-dispatch only; failed, interrupted or malformed service results never trigger automatic replay through another provider.
- `services.verify` and `ym verify` run providers through committed-artifact acceptance and integration checks. Private pending/completed receipts survive restarts; dashboard activity/task details report real plans and results. Unknown results stop automatic repair/replay, including merge trains.
- Optional built-in Browserbase support connects an existing test command to one bounded cloud session and confirms release. Local commands remain account-free; discovery checks prerequisites without claiming account/quota access. Public JavaScript provider APIs and checksum-validated hosted receipt collection are included.

No database migration. Upgrade the hub to get the new dashboard and the provider commands; workers that run service checks need 0.9.2 too.

## 0.9.1
- Malformed unauthenticated request targets return400; rejected asynchronous handlers no longer terminate the hub.
- Native hooks exempt only the exact canonical session. Session identities are scoped by project and machine, including MCP connections addressing multiple repositories; matching legacy claims remain intact. Native submissions retain the checkout captured at claim time across later nested-directory or linked-checkout status calls.
- Owned-process cleanup includes ordinary detached descendants retaining an OS-visible inherited marker, with private durable receipts and identity-checked restart recovery. Inspection uncertainty keeps recovery holds; children clearing/hiding their environment and hostile children remain outside this containment.
- Exact request deduplication preserves different scopes, instruction ordering and acceptance options; request edits invalidate stale identities. Learned routing keeps configured-model histories separate and never attributes legacy aggregate results to a replacement model.
- Managed code changes without configured checks wait for attention; native code cannot bypass artifact verification by reporting completion without a branch. Explicit allowNoChanges research/report tasks with no changed files complete without code integration, including when file-scoped quick checks have no inputs. Requested failed/missing/unresolved reviews stop by default; explicit advisory review remains available through onUnresolved=proceed.
- Scope lean-context savings to Claude Code and document connected-client, cache and containment limits.
- Commit report completion and its notification together behind owner/control/process fences for local and paired workers. Report winners cancel best-of-N rivals through the normal race controls. Cleanup planning skips a merged branch concurrently removed by integration tidy rather than aborting the whole plan.

Upgrade hub and workers together. Preserve the private process-owners directory with Yardmaster state. This release adds no database migration; old unverified ready work is held until checks are configured, and batch-local dependency keys are not treated as cross-request identity. Native hook/MCP cooperation now requires a deliberately shared unique YARDMASTER_SESSION value; shared cwd is never ownership.

## 0.9.0
- Durable claim generations fence reclaimed work, native handoffs, usage and bundle uploads. Worker channels on the same machine have independent hub/project-scoped journals and exclusive recovery owners, with preserved legacy migration records.
- Native branch submissions capture immutable committed artifacts for checks, review and integration. Reclaim/resubmit works after failure; stale cleanup preserves dirty, detached, locked, advanced, unmerged and process-held work, including ownership changes during artifact scans.
- Setup, coding, Git/copy/bundle utilities, checks, reviews and planning use supervised process lifetimes and proof-gated recovery. Cancellation stops owned groups; uncertain identities keep work and budget held for inspection.
- Atomic budget reservations prevent concurrent admission from spending the same allowance. Sequenced usage retains actual, estimated, mixed and unknown provenance, including failed/canceled work and omitted cache counters. Limits distinguish native caps, reactive stops and admission; no universal hard billing cap is claimed.
- Private, revocable project-scoped worker pairing, guided setup/doctor and a private agent dashboard distinguish managed, observed, stale and unconnected agents. Native/manual effort settings, floors, retry escalation and worker-local configuration remain under operator control; installed native routers are unchanged.

Upgrade the hub and workers together after stopping their existing processes. Existing data migrates transactionally; unknown process identities remain held rather than assumed stopped. Older workers fail clearly, and older binaries refuse newer database schemas. See [fleet setup and legacy journal recovery](docs/FLEET.md) and [budget migration/recovery](docs/BUDGETS.md).

## 0.8.0
- Optional JEV reasoning-effort integration for first-attempt Claude Code and Codex tasks. Uses a separately installed provider-neutral JSON CLI; no new dependency, credentials, or private router source. Disabled by default, shadow by default when enabled, with exact model/effort bindings and cache-policy gates.
- Preserves explicit effort settings, retry escalation, resumed sessions, agent/model selection, coding prompts, permissions and verification. Bound Claude launches suppress duplicate native JEV routing, including on recovery and fallback.
- Bounded router subprocess with strict response validation, output limits, timeout/cancellation cleanup and unchanged-effort fallback. Each worker uses its own local command/configuration and repository path. Routing latency/status appear in task logs and the run's phase timings; classification dollar usage is not reported by the external contract and remains outside Yardmaster budgets.
- Fixed shutdown/cancellation gaps during worktree preparation, remote base fetching, prelaunch bookkeeping and coding-process startup. Canceled/superseded tasks cannot start after a routing wait, and pending shutdown reaches an agent spawned during startup bookkeeping.
- Regression coverage uses fake router/agent subprocesses, real repositories and the remote-worker path; no live inference is required. Setup and limitations: [docs/JEV.md](docs/JEV.md).

## 0.7.0
The audit release: safer by default, cheaper per task, and fast at any amount of history. The full list of what was found and why is in docs/ROADMAP.md.

**Safety**
- One hub per Yardmaster home. A second `ym hub run` used to run startup recovery before failing on its port, killing the first hub's agents and resetting merges in progress. A lock (pid plus process start time, replaced atomically on takeover) now refuses it, the port is bound before recovery, and a hub that finds another took over its home stops.
- Background Claude Code agents that edit files run in Claude Code's sandbox: writes only inside the task's worktree and temp folders, network only to common package registries and GitHub (other hosts are refused, not prompted for), no unsandboxed escape hatch. `agents.<name>.sandbox` adds hosts or folders, or turns it off.
- Agents and check commands never get the hub's token or address in their environment, and `~/.yardmaster` is private to its owner (0700).
- A task's own checks run in addition to the project's, never instead of them, and `yardmaster.json` always gets a review when an agent changes it.
- The RPC endpoint accepts only the API's own method names; a worker's error report is fenced to the attempt it owns.

**Cost**
- Small tasks start cheap: with no tier given, a task that touches 1 to 3 specific files with a short ask starts on the cheap tier when the project has checks (Haiku 5.5 costs about a twentieth of Sonnet 5.5). `cheapFirst: false` turns it off.
- A task that fails the same way twice gets one try on a stronger model before it comes to you; `retry.escalate: false` is honored everywhere.
- `ym plan` is capped (10 minutes; 40 turns and the budget where the CLI supports them), refuses when today's budget is used up, stops on Ctrl-C, and its spend counts toward the daily budget and `ym report` even when planning fails.
- Codex spend: reasoning tokens were counted twice, and prices were from an older model. Codex now defaults to GPT-6.1 Sol prices, and its cheap tier uses GPT-6 Luna.
- Reviews leave lockfiles out, so a dependency bump no longer costs a large review; background Claude runs no longer load web search and fetch.
- Unknown settings are reported with the one probably meant ("budget.daily": did you mean "budget.dailyUsd"?), so a typo can't silently remove a spending cap.

**Speed and reliability**
- Scheduling and the board read only open work: with 20,000 finished tasks, picking the next task went from 253 ms to 0.5 ms and the board from 230 ms to 2.9 ms.
- One import graph per repo in memory instead of up to 20 (about 20 MB each on a big repo); the standalone binary's hooks skip a health check round trip.
- Fixed runs that stayed "running" forever when a fast agent exited before the runner was listening (mostly on remote workers).
- Hub calls time out (60 s; `task.wait` gets its wait plus 15 s) and worker bundle transfers after 10 minutes.
- Database upgrades no longer crash when several processes open it at once, and a database from a newer Yardmaster is refused.
- `ym connect` installs the zero-token hooks for Claude Code and Codex by default (`--no-hooks` skips them); the MCP server and CI commands load only when used.
- `ym disk --dedupe` is experimental: applying it needs `--experimental --yes`.

**Releases and tests**
- Release tags must match the version in the code and sit on main; pre-releases never become "latest"; npm publishes only after the GitHub release.
- A test file left with open handles is ended instead of holding the CI job; test jobs stop after 10 minutes; task waits in tests report where each task stopped.

## 0.6.0
CI guard hardening, plus cheaper and more accurate CI accounting. Upgrade the guard by pinning the new commit SHA that `ym ci init` prints.
- Security: a recorded pass now counts only when the run it links to backs it up: a run of the same workflow file in the same repo, for the commit the status is on, started before the status was posted, with every job passed by then (only the recording job may finish later). Before, any status from `github-actions[bot]` or anyone with write access counted, so another workflow, a write-scoped token or a run that skipped its own suite could make untested code skip CI. Costs two API reads, only when a candidate is found.
- Security: a pull request run vouches only for its own pull request and base (a pull request into another branch can run any workflow), and a push run only for the tree it tested.
- Security: only `push`, `pull_request` and `merge_group` runs can skip or record. `pull_request_target`, `workflow_run` and similar events test a different commit than the one they report.
- Security: a push run that matches the tree counts only if none of its jobs was skipped. New `allow-skipped` input for jobs that legitimately only run on some branches or events.
- Breaking: `trust-local` needs `trusted-users`; without it signoffs are ignored. Bot accounts never count.
- Security: `ym ci init` prints the guard pinned to the release's commit SHA instead of a tag, and the docs explain why. This repo's own workflows pin every action by SHA, scope release permissions per job, and record with the released guard, so code under review never runs with `statuses: write`.
- Faster guard: its API reads run in parallel, a push reads its tree from the event, and with trust-local it only waits for a signoff that could match (a pull request behind its base no longer sits out the 20-second wait).
- Cheaper guard layout: one final `done` job is both the required check and the recorder (two 1-core jobs per run in total). The audit flags small shell-only jobs that could run on `ubuntu-slim`.
- Costs: current runner labels (`xcode-27`, `windows-2025-vs2026`, `windows-11-vs2026-arm`) were counted as free; larger macOS runners are priced at their own rates ($0.077 and $0.102 a minute).
- Budget: the allowance follows your GitHub plan when the token can see it (Free $12, Pro and Team $18, Enterprise Cloud $300), and GitHub's own overage figure counts as over.
- The push gate checks every pushed branch for running CI at once, and the hook says when it falls back to a `ym` found on PATH.

## 0.5.1
- Fix: `ym disk --dedupe` treated installs as different when only tool caches inside node_modules differed (`.vite`, `.vitest-cache`, `.cache`, ...), so it shared nothing in Vite and Vitest projects. Caches are now left out of the comparison and each project keeps its own; packages and generated code (such as `.prisma`) must still match byte for byte. On a real machine: 0 copies shared before, 14 (9.8 GB) after.

## 0.5.0
Speed and cost per task. Measurements in docs/PERFORMANCE.md.
- Lean launch for background agents (default; `agents.<name>.context: "full"` to opt out): Claude Code runs without your MCP servers, skills or optional tools, so each turn re-reads about 14k tokens of context instead of 61k. A real task measured 69% fewer tokens and 68% lower cost. CLAUDE.md, hooks and permission rules still apply; `mcpConfig` keeps chosen MCP servers.
- Retries continue the agent's session (Claude Code `--resume`, Codex `exec resume`) with a short message instead of a fresh brief (measured: 71% cheaper, about twice as fast). A stuck agent starts fresh; a session that can't be resumed falls back to a fresh one without costing an attempt.
- Effort follows the tier (low, medium, high), the CLI enforces the remaining budget (`--max-budget-usd`), and reviews are capped (read-only tools, `review.maxTurns`, `review.budgetUsd`).
- Escalate to a stronger model after a second failure, not the first; an escalated retry no longer triggers review by itself.
- Fix: Claude spend was counted once per content block, about doubling mid-run estimates and tripping budgets early.
- Fix: the merge worktree had no dependencies, so combined checks in JavaScript repos failed and sent good work back. It's now prepared like task worktrees and refreshed when a merge changes a lockfile.
- Dependencies reach new worktrees with one `clonefile(2)` call per folder on macOS (79k-file node_modules: 17.4 s to 1.9 s), from a checkout whose lockfiles match the worktree's. Deletes move to a trash and finish in the background (5.3 s to 0.004 s on the merge path).
- No wait before retrying a failed check; check slots scale with CPU cores and merge checks have their own; routine cleanup no longer pauses scheduling; the import graph rebuild is incremental and no longer blocks the hub.
- `ym report`: spend per merged task, waste, resumed vs fresh retries, median time per phase. Each run records its phases.
- `ym disk --scan` finds duplicate dependency installs across your projects; `--dedupe` replaces provably identical ones (same lockfile, installed packages and native addons) with space-free clones, keeping originals for `--restore` until `--purge` or 3 days.

## 0.4.0
- CI cost control for GitHub Actions (`ym ci`, docs/CI.md). Works without the hub, for agents and people alike.
  - `ym ci audit`: where Actions minutes went (re-tested trees, failed runs, outdated runs, duplicate triggers, per-job rounding, Copilot and Dependabot runs) and workflow fixes ranked by value.
  - Push gate (`ym ci init`): a git pre-push hook that runs your checks once per file tree before anything reaches CI, warns (or holds) when a push would restart CI still in progress, and holds pushes to private repos when the month's Actions allowance is used up. Keeps any existing pre-push hook.
  - Guard Action (`uses: g4m35/yardmaster@v0.4.0`): skips a workflow's heavy jobs when the exact file tree already passed that workflow, using the tree a pull request run actually tested. Optional trust-local mode accepts `ym ci signoff` from someone with write access.
  - `ym ci budget`: this month's spend from GitHub's billing API, or an estimate from job times when the token can't read billing.
  - `ym ci ship`: push the integration branch as one pull request, so a batch of agent work costs one CI run.
- Yardmaster's runner and merge train record the trees they checked, so pushing that work through the gate doesn't check it again.
- GitHub API reads retry transient server errors.

## 0.3.0
- Faster hooks: 3-5 ms when there's nothing to do (no hub, unmanaged repo, inside background agents), 47 ms in managed repos (was 91-119 ms); the post-edit hook no longer blocks the agent.
- Scheduler and board reads about 14x faster on big boards (216 ms to 15 ms at 300 tasks) and linear in board size.
- Event-driven hub: dependent tasks start right after the previous one merges (5-step chain: 15.2 s to 1.9 s).
- Warm start: new worktrees get your installed dependencies by copy-on-write clone instead of reinstalling.
- `verifyQuick`: change-scoped checks per task, full suite at merge.
- Briefs start with a fixed block of rules (cache-friendly) and include an import-graph map of the task's files.
- Fix: a change that failed only the merge-time check could cycle until it ran out of attempts.
- Fix: hooks didn't recognize files reached through symlinked paths (for example /tmp on macOS).

## 0.2.1
- Standalone binaries for macOS (Apple Silicon) and Linux (x64, arm64): no Node or npm needed. Install with `curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh`.
- Release workflow: binaries attached to GitHub releases; npm publish when `NPM_TOKEN` is set.
- The mock agent is now part of Yardmaster itself (`ym __mock-agent`), so `ym demo` works from the binary.
- `ym demo` shuts down cleanly on SIGTERM as well as Ctrl+C, and its checks no longer need Node.
- Fix: merging failed on machines where git has no name/email configured ("Committer identity unknown"). Yardmaster now uses your git identity when set and a neutral one otherwise.

## 0.2.0
- Cross-model review, lessons, learned routing, policies, best-of-N races, merge trains, import-graph coupling, critical-path scheduling.
- Hooks for Claude Code and Codex, a Yardmaster skill, and a single-tool MCP profile.

## 0.1.0
- First release: hub, scheduler with file scopes and dependencies, watchdog and fleet supervisor, merge queue, safe cleanup and disk management, MCP server, CLI, dashboard, multi-machine workers.
