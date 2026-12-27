# Use Yardmaster on more computers

Your hub (Yardmaster on your main computer) can work with any other computer you own: a laptop, a desktop, a VPS, a container or a cloud sandbox. That computer can run tasks, and the coding agents on it can use Yardmaster as they do on the hub computer. Joining takes one command. The other computer connects out through your relay, so nothing needs an open port, a VPN or a certificate.

## Add a computer

1. On your hub computer, turn on remote access once. [CLOUD.md](CLOUD.md) shows how to run a relay.
2. On your hub computer, run:

   ```sh
   ym pair invite
   ```

   It prints a prompt to paste into a coding agent on the other computer, and the same command to run yourself. In the dashboard on your hub computer, **Settings**, **Computers, spending and history**, then **Create join link**, gives you both too.
3. On the other computer, go to its copy of the project and paste it. The command looks like this:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh -s -- start --join 'LINK'
   ```

   With Yardmaster already installed, `ym start --join 'LINK'` is enough. `ym pair join 'LINK'` does the same.

That computer now takes tasks, and the coding agents installed there get the Yardmaster tools. Restart open agent sessions to load them. It keeps taking tasks after you close the terminal, and after a restart where the system allows a service. Where it does not, as in most containers, the command says so: run `ym start` again after a restart, or make `ym worker` the container's main process.

Keep the link private. It works once, for 10 minutes, and whoever uses it first gets the access.

**What the computer may do** is part of the link, and the invitation says it:

| Command | The computer runs queued tasks | Its agents use Yardmaster |
|---|---|---|
| `ym pair invite` | yes | yes |
| `ym pair invite --only-work` | yes | no |
| `ym pair invite --only-agents` | no | yes |

A computer that joined before this existed only runs tasks. Give it a new link to let its agents in.

**No copy of the project there?** Add `--clone ~/code`. Yardmaster makes the copy from your hub, in a folder named after the project, so the computer needs no GitHub access. The copy starts at your hub's finished work and has no `origin`.

**Several projects?** A link covers all projects on your hub, or only those you name: `ym pair invite --project ID,ID`. Run `ym start` in each copy on the other computer. One process serves them all, with one limit on tasks at a time (`maxParallel` in that computer's `~/.yardmaster/config.json`).

**A shallow clone** has only part of the history, so Yardmaster cannot tell which project it is. Run `git fetch --unshallow` first. A link is never used up by a wrong folder.

Each computer needs its own coding agents, installed and signed in.

## Work from a joined computer

In a copy of a joined project, your agent has the same tools as on the hub computer: it sees the board, adds tasks, waits for them, reserves files, leaves notes and saves lessons. For you, `ym add`, `ym status`, `ym land` and `ym call` work there. Other commands say to run them on the hub computer. One agent can work in several projects, also when their hubs are on different computers.

- **Tasks its agents add run on that computer.** If a task asks for another one, or the computer runs no tasks, it waits for you: approve it with `ym approve ID` on the hub computer or in the dashboard. To stop being asked for one computer, run `ym machines allow NAME` on the hub computer. `ym machines ask NAME` turns that off. `ym show ID` prints all that it asks for, with characters that would not show, or would hide others, written out as codes such as `\u200b`. The dashboard does the same. When an agent there tries such a task again, you are asked again. Agreeing to where a task runs does not approve its change.
- **Handing in work.** An agent takes a task, commits to a local branch, and hands it in. Only its new commits go to your hub, which runs the usual checks, review and merge. If other work was finished meanwhile, the agent is told what to merge first.
- **Getting finished work.** `ym land` there gets the finished work from your hub and moves that copy's branch forward. It never changes your branch on the hub computer.
- **Files.** The same file on two computers is two copies, so nobody is stopped. Agents are told that someone else changes it too. On one computer, sessions still keep out of each other's way.

If the hub computer is away, the tools say so. They never start a second hub.

## Choose where a task runs

```sh
ym add "Build the iOS app" --on macos
ym add "Run the load test" --on vps
```

`--on` takes a name or an id from `ym machines`, `macos`, `linux`, `windows` or `any`. Agents use `on` in `yard_add_tasks`, and the dashboard has **Computer** under **Task options**. These words always mean the kind of computer, so use the id of a computer that is called `linux`. Such a task waits while that computer is away, and says so.

## Look after joined computers

| Where | Command | What it does |
|---|---|---|
| Hub computer | `ym machines` | Lists each computer: system, version, agents, what it may do, and why it is not starting work. The dashboard shows the same under **Settings**, **Computers, spending and history**. |
| Hub computer | `ym pair list`, `ym pair revoke ID` | Lists access, and ends it for one project. An open connection closes at once. |
| Joined computer | `ym worker status` | Says whether it takes tasks. |
| Joined computer | `ym worker stop`, `ym start` | Stops taking tasks, and starts again. |
| Joined computer | `ym leave` | Stops, and gives up its access. Your project folders stay as they are. |

Where the system allows a service, the worker runs as one: `yardmaster-worker.service` on Linux, `dev.yardmaster.worker.plist` on macOS. A file with that name that you wrote yourself is never changed or removed. `ym start` and `ym worker stop` and `restart` work through it, and `ym leave` says how to remove it. A service with a hub or options of its own (`ym worker --hub URL`, also through an `EnvironmentFile`) is left alone, and so is one that runs something else than this computer's worker. If your own service is just between two starts and its file does not show what it runs, `ym worker stop`, `restart` and `ym leave` may restart it once to find out, and `ym start` does so only when the worker has to start anyway. It then goes on. `ym start` never interrupts a background worker that serves everything to move it to your own service. `ym worker restart` does that, also after you repaired a service that could not start. One whose command is plainly `ym worker` stays stopped after `ym worker stop` and `ym leave`, also when it was failing. A file Yardmaster wrote and you changed is copied beside it before it is replaced or removed, and when a new file does not start the worker, the earlier one comes back. `ym worker restart` checks `~/.yardmaster/env` before it stops a working worker.

Keep versions in step: a computer that is older than its hub is marked, with the command that updates it.

A short break in the connection, such as a hub restart or another Wi-Fi, interrupts nothing: running tasks wait for it to return, usually a few seconds. A large download or upload goes on where it stopped. The computer says that the connection broke, and calls your hub computer offline only after a minute without it. The hub computer must be awake, though. When it sleeps, joined computers stop their current tasks within about 90 seconds, keep the work, and connect again by themselves. Finished work that was not delivered yet is delivered then.

## What a joined computer can do

Join only computers you trust, and trust your hub from them:

- **It can read** the code and history of the projects its link covers, and the tasks, prompts and lessons in them. Each project has its own credential, which opens nothing else.
- **It can deliver** finished work for tasks it was given. Your hub always runs the project's checks on that work itself before merging, so code from a joined computer also runs on your hub computer. A review is different: when the computer ran the task, it also ran the review, and your hub takes its word for that. To be sure, set `integration.requireApproval` and read the change before you approve it. When an agent there hands in work, the review runs on your hub.
- **Its agents can**, unless the link is only for work, add tasks that run on that computer, take tasks, reserve files, and leave notes and lessons, always under their own names. They can stop, retry or redirect only tasks that were added there.
- **It runs** what your hub sends: coding agents and check commands, as your user on that computer. Whoever controls your hub or a paired device can run code on every joined computer.
- **It cannot** open the dashboard, add or remove computers, change settings, approve work, set check commands, or see other projects, not even what they cost. It is told how much its own run may spend, which is less when little of today's budget is left. Your hub's owner key is refused on this path, even if someone has it.

Credentials last 90 days. Use a new link then, or earlier: running tasks go on, and the new access takes over. The newest link decides what the computer may do. With one that allows less, earlier access loses the rest, and a computer that may no longer run tasks delivers its finished work first.

A computer keeps one id, and your hub refuses a link for an id that another computer uses. That happens when a computer was copied, such as from a virtual machine image: delete the file `machine-id` in `~/.yardmaster` on the copy, and use the link again. A computer that lost its saved access joins again after you revoke its old entries with `ym pair revoke`.

**What a joined computer says stays there.** Agents that run by themselves on your other computers do not get its notes, lessons, task titles or file lists in their instructions, nor reports on tasks it had, also when your hub finished them. What your hub learns from fixing or reviewing work that was there, or that its agents asked for, counts as its words too, also when you agreed to run it elsewhere. A task that builds on work done there reads that the work is done, and finds the change in its copy. To share all of it, as for a server of your own, run `ym machines allow NAME`. That also lets its agents add tasks for your other computers.

**Joining a sandbox you trust less?** Do not allow it, and know what remains:

- Your hub computer checks the work it delivers, which runs that code there. For a task it ran, the review is its own word.
- A reviewer on your hub computer may read that work. If an agent on the sandbox added the task and you did not agree to it, the reviewer does not see the request, and Claude Code reviews without tools. Other reviewers keep their read-only mode, which can read files on your hub computer. Agents on the sandbox can read what the reviewer answers.
- An agent you chat with sees its notes, marked with its name, and its tasks on the board.
- If it runs your tasks, the error of a failed attempt is shown to the next attempt, which can run elsewhere. Use `--only-agents` for a computer that needs no tasks.

## What the relay can see

Everything a joined computer and your hub say to each other is encrypted between the two. The join link carries your hub's public key after the `#`, which is never sent to the relay, so the relay cannot pose as your hub.

The relay **can** see the network addresses of both computers, your hub's id, when they talk, and how much. It can block or slow the connection. It **cannot** read or change codes, credentials, prompts, logs or source code. A changed, repeated or missing message ends the connection. [ARCHITECTURE.md](ARCHITECTURE.md#connections-of-joined-computers) describes the encryption. The dashboard on other devices is different: the relay can read that ([CLOUD.md](CLOUD.md#what-passes-through-the-relay)).

# Reference: private networks, limits and recovery

The rest of this page covers hubs reached directly, over HTTPS or a private network, and the rules that apply to every setup.

Yardmaster coordinates one owner's trusted machines through a private hub. Keep using your editor and native agent session; connecting MCP tools and optional hooks lets that session join the workflow. A connection is not permission to scan every native process. The hub registry reports managed runs, observed bridge/hook sessions, stale records and unconnected machine advertisements. Installed/advertised agents are not evidence of active processes. Hosts without a connection remain outside that coverage.

For an existing installation, stop foreground workers with Ctrl+C and stop the hub with `ym hub stop` before upgrading. Upgrade the hub and every worker together, then restart them with their existing private home and local configuration. Database migration is transactional and retains uncertain process/budget holds. Older workers do not satisfy the new ownership contract; older binaries refuse a newer schema, so reinstalling one is not a database downgrade. Pending machine-wide journals need the explicit recovery procedure below.

Graceful hub shutdown waits for admitted scheduling, heartbeat, graph and cleanup work before releasing ownership. A slow disk scan or Git operation can exceed a service manager's stop timeout (launchd defaults to 20 seconds). If the service is force-killed, startup recovery retains uncertain process and budget holds; it does not assume those children exited.

## Set up the owner machine

1. In a committed git repository, run `ym setup --dry-run`. To preview a particular connection, use `ym setup --agent codex --dry-run`.
2. Run `ym setup --agent codex` (or `claude`, `cursor`, `opencode`, `gemini`). This calls existing repo initialization and connects only your explicit selection. `--agent all` is an explicit request for all supported clients. `--agent none`, or a noninteractive run with no choice, initializes the repo and prints commands without editing native client settings. `--no-hooks` and `--no-skill` retain the existing connect controls.
3. Review and commit `yardmaster.json`, particularly `verify` and review policy. Setup detects possible checks; it does not prove they pass. Restart the selected client to load its tools.
4. Run `ym dashboard` for the local owner dashboard and `ym doctor --details` for configured checks, review requirement, effort conflicts and available connection/registry coverage. Setup prints these commands; it does not start a browser, alter services or create a network.

The existing `ym init`, `ym connect AGENT --dry-run` and `ym connect AGENT` still work independently. Connected interactive sessions keep their native editor workflow; managed background tasks use worker-local provider credentials. A joined computer's access serves `ym worker`, and its agents' tools and hooks when its invitation allows that. It never opens the dashboard or owner commands.

## Submit work from a native session

Take a task with `yard_take_task`, keep coding in your preferred native client, commit the intended changes on a local branch, then call `yard_finish_task` with `id`, `summary` and `branch`. The connection must hold the generation returned when it took the task. A restarted MCP connection has no captured claims and cannot borrow a current generation. Plain completion without `branch` remains a reported done/failed outcome; it does not assert automated verification.

Branch submission captures a committed, attached, clean source checkout using owned Git processes with a five-second capture deadline and bounded process cleanup. It returns a queued task promptly; full checks and review run later in the existing hub worker, outside the default 15-second RPC window. A lost response can be retried with the original session generation: the API returns an already completed capture without starting another. In-progress and failed captures return explicit messages instead of a success acknowledgment. An incomplete capture waits for the native client to take the task again by id; it cannot become a coding run. The hub tracks in-flight captures through recovery ticks and aborts/joins them on shutdown.

The hub worker creates its own branch and isolated worktree under the configured worktree root at the captured SHA. It runs all project/task checks, enforces configured review, records reviewer usage through the ordinary run/budget ledger and uses ordinary integration/approval gates. It launches no implementation model or effort router for a handoff. Checks that mutate the verification HEAD/files, unavailable requested review, review changes, altered private capture refs, stale leases and cancellation cannot produce ready work. Capture creates an immutable private ref. After submission, you can edit, switch or remove your source branch without invalidating that snapshot. Review still consumes configured provider budget; the native client's earlier coding usage is unobserved, not measured as free. Fixes remain in the native client's hands: once the task needs changes, call `yard_take_task` with its id directly, commit the fix and resubmit. For a canceled task, retry it first. Retry of a native artifact waits for fresh native submission instead of automatically re-reviewing the old SHA. Redirect is refused with this same take-again guidance. The submitted commit must contain the integration base when verification starts; reconcile newer integration changes in the native client when required.

Yardmaster never commits, switches, resets or deletes the native source branch/worktree. Historical verification checkouts remain linked to their recorded native run and task. Only clean merged artifacts are eligible for ordinary guarded cleanup; retiring an older checkout never clears the current checkout pointer; dirty, detached and unmerged manual source work is retained. Submission releases only this task's unshared session scope reservations. Other task/manual reservations can continue to block verification safely.

On the hub computer this path takes a native checkout of the hub's Git repository (including linked worktrees). Its source must be outside Yardmaster-owned worktree roots and the reserved `yardmaster/` branch namespace, so another task's cleanup cannot own it. 

On a joined computer the client makes the same checks on its own copy (committed, attached, clean, outside `yardmaster/` and Yardmaster's worktrees, and containing the hub's finished work). It sends the branch's new commits as a bundle to `POST /api/sessions/SESSION/tasks/TASK/bundle`, which holds them in `refs/yardmaster/uploaded/TASK`. Then `session.finish` names the commit. The hub checks that this session of this computer still holds the task under the same generation before the transfer, after it, before keeping the commit, and once more in the step that takes the task from the session. A lost answer is safe to repeat. The hub is the verifying machine from then on. A bundle has at most 2 GB. Several sessions on one computer can send theirs at the same time, as far as its room on the hub allows (see below). When the connection breaks, it sends the rest and not the whole again.

## Choose private transport

Local loopback HTTP is accepted (`127.0.0.0/8`, `localhost`, `[::1]`). For a remote worker, use HTTPS with certificate verification, usually through a separately managed TLS reverse proxy. Yardmaster's built-in HTTP server does not terminate TLS. If a proxy mounts Yardmaster under a prefix, use that same canonical base URL on join and worker commands and ensure it forwards the API routes.

Alternatively, use an existing encrypted private overlay with application authentication retained. Non-loopback HTTP requires the explicit `--private-network` acknowledgment on every pair/worker/doctor command using that endpoint. The acknowledgment asserts that the transport is already encrypted by your overlay; it does not encrypt HTTP or verify your network. A plain Wi-Fi/Ethernet LAN is not sufficient. Do not expose the hub's HTTP listener to the public internet. Bind the hub to a private interface only after private access is configured.

These commands never provision certificates, DNS, tunnels, firewall rules, overlay membership or cloud infrastructure. TLS/private-network routing, remote browser access and real cross-machine transfer require separate deployment verification. A worker credential grants work execution within its project; project tasks and checks remain trusted code, not a sandbox against a hostile owner or OS account.

Hub URLs must be absolute `http://` or `https://` endpoints with no user/password, query or fragment. Put credentials in neither URL nor dashboard sharing links. Canonical URLs normalize host case/default ports and trailing slashes; a different scheme, host, port or base path identifies a different saved credential. Pair redemption and fleet RPC reject redirects so secrets cannot follow a redirect to another endpoint.

## Pair a second owner browser

1. Connect the hub host and the second device to your tailnet. Enable MagicDNS and HTTPS certificates, and limit access to the hub host on TCP 443 with your tailnet grants. Find the hub's full MagicDNS name, for example `yardmaster.example-tailnet.ts.net`. [Tailscale Serve setup](https://tailscale.com/docs/features/tailscale-serve)
2. On the hub host, merge this section into the global configuration at `$YARDMASTER_HOME/config.json` (default `~/.yardmaster/config.json`). Use your actual HTTPS origin. Restart Yardmaster with `ym hub restart`; it works through an installed service, also one you wrote yourself.

   ```json
   {
     "hub": {
       "host": "127.0.0.1",
       "port": 7777,
       "dashboardOrigin": "https://yardmaster.example-tailnet.ts.net"
     }
   }
   ```

3. On the hub host, start the private HTTPS proxy with `tailscale serve --bg --https=443 http://127.0.0.1:7777` (use `sudo` if your Tailscale installation requires it). Run `tailscale serve status` and confirm the printed HTTPS origin matches the config and is available within your tailnet. Use Serve and keep Funnel disabled. [Tailscale Serve CLI](https://tailscale.com/docs/reference/tailscale-cli/serve)
4. On the hub host, run `ym dashboard invite`. On the second device, open that HTTPS origin and enter a device name and the one-use code. Share the code privately. It expires in 10 minutes by default, and the device session lasts 30 days. Those 30 days start again about once a day while the device is in use, for up to 180 days in all; a length set with `--session-ttl-ms` stays as it is. The invitation accepts optional `--ttl-ms` and `--session-ttl-ms` flags.
5. To end access, open **Paired device** in the dashboard and select **Sign out**. To revoke remotely, run `ym dashboard devices` on the hub host, then `ym dashboard revoke DEVICE_ID`. Use `ym dashboard revoke INVITATION_ID --invitation` to cancel an unused code. Revocation ends the device's live event stream on the next poll and blocks further requests.

The browser sends the session cookie only to the private HTTPS host. Yardmaster stores hashes of codes and session credentials. The paired browser can view and manage work from the dashboard, including adding ordinary tasks, requesting changes, approving work, pausing the fleet and running a reviewed cleanup plan. The hub host retains invitation management, configuration, arbitrary task check overrides and worker administration. The existing `ym dashboard` owner link is for loopback on the hub host.

An equivalent private HTTPS proxy must connect directly over loopback, serve the origin at its root, preserve its `Host`, and strip incoming forwarding headers before setting `X-Forwarded-Host` and `X-Forwarded-Proto: https` itself. Keep the Yardmaster listener on loopback and dedicate the configured HTTPS origin to Yardmaster. Forwarding is trusted only at that loopback boundary and exact origin. The TLS proxy should omit cookies and pairing bodies from its logs. The dashboard does not enable cross-origin requests.

`GET /api/dashboard/session` returns `{ "ok": true, "result": { "deviceId": "...", "label": "...", "expiresAt": 0 } }` for a valid session. `expiresAt` is in Unix milliseconds. The device ID is nonsecret and unique to the enrollment. The dashboard sends it as `X-Yardmaster-Device` on RPCs, streams and logout so a tab cannot silently switch partitions when its cookie changes. A missing, revoked, expired or mismatched session returns HTTP 401. The event stream can also emit `session-ended` before closing. `DELETE /api/dashboard/session` revokes the current device and clears the cookie. Session and authenticated private HTTPS responses use `Cache-Control: no-store`.

## Pair one worker project without a relay

1. On the owner hub machine, run `ym init` in the project, then `ym pair invite --project PROJECT_ID` and use the code it prints (with a relay it prints a join link instead; `--json` shows both). Optional `--ttl-ms N` changes invitation lifetime; `--credential-ttl-ms N` changes credential lifetime. The hub validates allowed ranges. Defaults are 10 minutes for the code and 90 days for the credential.
2. Give the one-use code to the intended worker. In a clone sharing the same initial root commit, run `ym pair join CODE --hub https://hub.example`. A shallow clone does not share it: run `git fetch --unshallow` first. Optional `--project PROJECT_ID` additionally checks the returned scope. For HTTP over an encrypted overlay, append `--private-network`.
3. Run `ym worker --hub https://hub.example --repo /path/to/clone`. The worker uses the saved credential when no `--token` or `YARDMASTER_TOKEN` is present. A scoped channel advertises and claims exactly one project; start a separate channel per project. It validates `fleet.identity` against this machine ID and repo's project ID, then validates project access using `task.list`, never owner-only `project.resolve`.
4. On the owner, use `ym pair list` (`--json` for metadata), then `ym pair revoke CREDENTIAL_ID` if access should end. `ym pair revoke INVITATION_ID --invitation` invalidates an unused invitation. Future authenticated requests fail after revocation; revocation is not a remote OS process kill and does not erase already downloaded data.

Each worker channel owns one private recovery journal, keyed by canonical hub URL, machine ID and the sorted project set. A lifetime process-identity lock prevents another live controller for that channel from recovering or overwriting its records. Separate projects or hubs on the same machine have independent journals. Stop the worker before changing its hub or repo set. A restart reloads pending usage, process identities and accepted uploads after acquiring that channel lock; inaccessible or mismatched hub records remain held without signaling a process.

When upgrading from a machine-wide journal, startup preserves any pending records and refuses to guess which channel owns them. Stop **all** older workers, wait for their task leases to expire, then run one explicit owner-token channel with every affected `--repo` and `--adopt-legacy-journal`. The hub must confirm every recorded task/project and run identity before adoption. The original journal bytes remain as an `.adopted-…` receipt. A mismatched or inaccessible hub, active lease, or conflicting scoped journal refuses adoption and keeps both records; do not delete either to bypass a hold. After recovery finishes, stop that privileged migration channel and return to ordinary project-scoped pairing. This flag does not grant worker credentials owner access.

Pairing exchanges only a project/machine-scoped worker credential, never an admin token or provider login. Only hashes of invitation codes and credentials are stored on the hub, with atomic one-use redemption. A failed response after successful redemption cannot recover the original token: create a new invitation and revoke any orphaned credential shown by `ym pair list`. Failed post-redemption scope/storage checks can likewise consume the code; the CLI never prints the returned token.

The worker stores a versioned JSON credential in `$YARDMASTER_HOME/worker-credentials/<sha256>.json` (default `~/.yardmaster`), keyed by canonical hub URL plus project ID. Credential files use `0600`; the home and credential directory must be owner-only (`0700`). Storage rejects symlink files/directories, foreign ownership, public permissions, oversized/invalid documents, expired credentials and mismatched hub/machine/project. Existing unsafe storage fails closed. Protect the OS account and do not copy the machine-id/credential pair to unrelated machines. A declared machine ID is not hardware attestation.

Explicit `--token` or `YARDMASTER_TOKEN` takes precedence over saved credentials. An invalid explicit credential fails; it never falls back to a saved or owner credential. An explicit legacy owner token still supports the previous multi-project worker path and prints a privileged-channel warning. `ym token` intentionally displays the owner secret for owner administration; use invitations for workers and keep that secret private. Remote owner pairing/list/revoke requires an explicit owner credential, or the known local hub endpoint. The normal onboarding path creates invitations locally on the owner.

## Diagnose coverage and policy

`ym doctor --strict --json` checks local prerequisites for code changes. For example, a newly initialized project with no agent or checks prints `{"scope":"local-setup","ready":false,"blockers":["agent","verification"]}` and exits 1. A pass returns `ready: true`, an empty blocker list and exit 0. Omit `--json` to see fixes. Without `--strict`, missing prerequisites are informational. Invalid configuration still exits 1.

Strict mode checks Node, Git, a first commit, the presence of `yardmaster.json` (run `ym init`), an enabled executable or reachable configured local model routed to at least one tier, and a nonblank `verify` command or `services.verify` check. Each service check needs an eligible provider. Conflicting effort or required-review settings also block readiness.

JSON skips hub diagnostics. Hub registration, worker availability, sign-in, quota, reviewer availability and actual test results remain unverified. An idle hub or unused local model is optional. Doctor leaves task admission, budgets and report-only workflows unchanged.

`ym doctor` starts with what is ready and what to fix. `ym doctor --details` also reports the configured verification commands, whether review is required, detected executables, and each enabled configured agent's effort policy. It uses the same resolver as launches to report explicit choices below the floor. It does not execute project checks, inspect native config files, call a model, infer current model effort, or certify native cache reuse.

For a configured agent, `minimumEffort: "high"` raises generated/routed defaults but rejects an explicit lower `effort`/`extraArgs` setting. `effortOwnership: "native"` avoids generated effort flags. Native/custom/unsupported effort paths with a floor require `attestedEffort` from the operator; it is not measured telemetry. Configure each agent separately. See [JEV.md](JEV.md) for supported values and limitations.

With owner access, `ym doctor --details --hub URL` reports `registry.list` state counts and the returned coverage/unknown signals, including passive inventory truncation. With a saved worker credential it validates only the project-scoped connection; global registry access remains owner-only. Without a running/accessible hub, registry coverage stays unknown. Registry freshness is persisted heartbeat evidence, not proof of OS liveness; stop-request capability is not an OS-stop acknowledgment.

Usage can be actual, estimated, mixed or unknown. Unknown usage is not free. Claude's supported native budget flag is distinct from the other adapters' admission/reactive limits; missing/delayed usage and concurrent work can overshoot. JEV classification charges are excluded from task totals. Concurrent reservations serialize admission, but no universal hard billing cap is claimed. Doctor reports available configuration/coverage, not a fabricated budget guarantee.

## Local evidence and remaining qualification

`node --test --test-timeout=30000 test/onboarding.test.ts` uses isolated homes/repos and a loopback fake hub with real PairingStore, authorization and RPC dispatch. It covers CLI invitation/join/list/revoke, a saved-credential worker heartbeat/claim, revocation refusal, one-project and machine identity checks, owner legacy compatibility, unsafe URL/storage rejection, redirects, expiration, first-run setup/dry-run and doctor. It exits naturally without `--test-force-exit`; no real provider, private hub or installed native configuration is accessed.

This is bounded onboarding evidence. These tests do not cover real TLS/overlay routing, two physical machines, artifact transfer/reconnect, process shutdown after revocation, supported native-host qualification, budget reservations, global tests/build/review and release. See [QUALITY-GATES.md](QUALITY-GATES.md); no complete-product readiness score follows from these tests.

## Remote CLI and hook credentials

`--hub` and `YARDMASTER_HUB` use the same URL validation as fleet workers. Only loopback endpoints discover the local owner token. For a remote CLI, set `YARDMASTER_TOKEN` explicitly or use an existing pairing credential for that exact hub URL, local machine and project (`--project ID`, or the current repository's project). A paired credential keeps what its invitation allowed; it does not grant owner dashboard or administrative access. Hooks can select a credential that lets agents use the hub with `YARDMASTER_PROJECT_ID`; projects this computer joined need no variable. Missing, expired or mismatched credentials fail without falling back to the local owner token.

Use HTTPS, or acknowledge an existing encrypted overlay using `--private-network`; hooks and environment-driven clients use `YARDMASTER_PRIVATE_NETWORK=1`. Authenticated RPCs never follow redirects. Update the hub URL to the final endpoint instead.

Worker telemetry accepts at most 2000 touched paths of up to 1024 characters each. They are file names, never patterns: `*`, `?`, `{`, `}` and brackets in a real name (`{{cookiecutter.slug}}/app.py`, `[id].ts`) match only that file. A lock check takes at most 50 patterns or folders per request. Scope declarations accept at most 200 patterns (lock claims: 100), each up to 1024 characters and 64 wildcard operators; the existing task scope editor retains its 300-character limit. The internal overlap matcher bounds collections at 4096 entries and runs dynamic programming rather than backtracking. Oversized legacy declarations hold their queued task for scope editing; active legacy scopes conservatively cover the repository. They emit one durable warning per affected task and never throw out of shared scheduling or matching. New policy-file and hot-file configuration lists use the same pattern limits.

Base-bundle downloads allow four outstanding requests per hub and one per worker machine, including creation and streaming. The hub ends a transfer in which nothing moves for a minute, so a stalled client cannot keep its slot. One that moves may take as long as it needs, and renews the claim on the task it is for while the access is valid. Removing the access or stopping the hub ends it at once. HTTP 429 with `Retry-After: 5` asks clients to retry once a current download has finished. Fleet clients retry with bounded exponential backoff and positive jitter for up to ten minutes. Retry-After is a minimum wait, including HTTP dates.

A transfer whose connection breaks goes on at the byte where it stopped, through a relay or directly. The computer checks the finished download against the SHA-256 that the hub gave with it, and the hub checks a finished upload the same way before it looks at the commit in it. If they differ, the transfer starts again, at most five times. It ends with a reason when two minutes of tries bring nothing new, and a command such as `ym land` ends at once when the relay has not seen your hub for two minutes.

For this, the hub keeps files in `transfers` in its private home. Each computer has room for 8 files and 4 GB, all together for 32 files and 12 GB, counted by the size a transfer announces. A computer makes room only by giving up its own unused files. Those of others go only when nobody came back for them for two minutes. Every upload needs a place, and work for one claim takes one. If other work for the same claim follows, such as a newer commit, it waits until the first was taken or nothing of it arrived for ten seconds. When an agent hands in work, the first hand-in counts: once the hub has taken it, a newer commit for the same claim is refused. The hub takes finished uploads of one computer one after the other, and those of other computers beside them. When there is no place, the hub answers 429 with `Retry-After: 5`, and the computer says so and waits up to ten minutes, counted anew each time more of the file has arrived. After that a command stops, and a worker tries again without counting it as a failed upload. A download without a place is sent, but cannot go on after a break. A file goes when its transfer is done, when nobody used it for five minutes, when the access it belongs to ends, and when the hub stops or starts. Then the transfer starts again and says so. Downloads under 1 MB are not kept. Both computers need a version with this. With an older one on either side, a broken transfer is sent again from the start.

Finished work counts as missing when nothing of it arrived for 11 minutes, and the task then needs you. The time starts again with each part that arrives, when the hub tells the computer to wait for a place, when the hub starts, and when the hub computer wakes up. Work of a computer that comes through the relay is never called missing while your hub has no connection to the relay or remote access is off. It waits, and its time starts again when that connection is back after more than a minute. While remote access is off, `ym status`, `ym show`, the dashboard and the task's activity say so: the finished work is still on that computer, and comes when remote access is on again. Run `ym cloud setup` on the hub computer to turn it on, or cancel the task. The message goes by itself once remote access is on. This also holds for work that needs your approval. Work that all arrived and waits to be taken is never missing. When the computer's access ended before the work arrived, the task says so at once, because the work is then only on that computer. Trying again does the task anew.

The hub's activity log and the worker's log have one line for each connection that broke, with the close code and how much was sent before. Many of them, each after a few megabytes, point to a network that cuts long connections.
