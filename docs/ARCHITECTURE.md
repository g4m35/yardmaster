# Architecture

```
  Your agent (Claude Code, Codex, Cursor,            Dashboard (browser)       CLI (ym ...)
  OpenCode, Gemini, T3 Code via its agents)               │ HTTP + stream            │
          │ MCP (stdio): yard_* tools                     │                          │
          ▼                                               ▼                          ▼
  ┌──────────────────────────── Hub (one per user, any machine) ─────────────────────────────┐
  │  API (one method table: HTTP, local, MCP and workers all call the same functions)        │
  │  Coordinator  ── SQLite (WAL) ── tasks, deps, locks, runs, events, messages, machines    │
  │  Scheduler: claimNext(): deps, file scopes, locks, budgets, agent routing (atomic)       │
  │  Integrator: merge queue → yardmaster/integration (own worktree), re-verify if base moved│
  │  Janitor: leases, orphan processes, blocked deps, safe cleanup                           │
  │  WorkerLoop (local machine)                                                              │
  └──────────────┬───────────────────────────────────────────────────────────────────────────┘
                 │ HTTP: worker.claim / run.* / task.* , git bundles both ways
        ┌────────┴────────┐
        ▼                 ▼
  ym worker (laptop)   ym worker (GPU box) ...   each: WorkerLoop → runAttempt()
```

## The dashboard

The dashboard is a small React app in `dashboard/`, built with Vite and Arc UI's free components into one self-contained HTML file (`src/dashboard/index.html`, copied to `dist/dashboard/index.html`; the standalone binary embeds it as the `dashboard.html` asset). The hub serves that one document with a Content-Security-Policy that allows only its own script by hash and requests only to the hub. The page uses the same owner API as everything else: `board.status`, `registry.list`, `task.*`, `events.since` over `/api/rpc`, and the event stream at `/api/stream`, which sends a keepalive every 0.7 seconds so the page can tell a live connection from a silent one. See [DASHBOARD.md](DASHBOARD.md).

## A task's life

```
queued ──claim──▶ running ──agent exits──▶ verifying ──checks pass──▶ ready ──merge──▶ done
   ▲                │  watchdog/budget stop        │ checks fail              │ conflict / re-verify fails
   │                ▼                              ▼                          ▼
   └──── retry (failure as context, stronger tier) ◀─────────────────── back to its agent
                    │ same failure twice / attempts used / needs info
                    ▼
               needs_human  (plain-language reason, one-click retry)
```

1. **Create.** `task.add` dedupes exact requests against open tasks (ordered instructions, case, scope, dependencies and acceptance options; similar wording is not automatically discarded), validates `after` links, rejects dependency cycles, infers a file scope from paths mentioned in the request, and infers a tier (cheap/standard/strong) from the wording.
2. **Claim.** `claimNext` runs inside `BEGIN IMMEDIATE`, so any number of processes and machines can call it. A task is skipped if a dependency isn't done, its retry backoff hasn't passed, it is paused behind another task (`wait_for`), its scope overlaps an active task's declared scope *or files that task has actually touched*, a reservation (lock) overlaps it, or today's budget is spent. The router then picks the first installed agent with a free slot from the tier's preference list, skipping agents that keep failing on this project.
3. **Run.** `runAttempt` creates `~/.yardmaster/worktrees/<repo>-<id>/<task>` (or under `worktreeRoot`) on branch `yardmaster/<task>` from the integration head, builds a short brief (task, owned files, files others are editing, summaries of finished prerequisites, notes, previous failure), and spawns the agent CLI in its own process group with leaky git variables removed. Output is normalized by the adapter into events: tool calls, results, text, usage, final result.
4. **Watch.** Every event goes through the watchdog and budget meter; a timer checks for silence, questions, runtime limits, cancel/stop requests, and polls the worktree diff to catch two agents editing the same file (the later one is paused and resumes after the first merges).
5. **Collect.** Commit (repo hooks still run), compute the real diff, reject "done but nothing changed", conflict markers, and (in `careful`) out-of-scope edits.
6. **Verify.** Run the repo's `verify` commands (plus any the task adds) with a separate concurrency limit.
7. **Integrate.** The integrator merges ready branches one at a time into `yardmaster/integration` inside its own worktree, re-runs checks only if the integration head moved since the task started, and sends conflicts back to the agent (the newer work is merged into its worktree first). `ym land` fast-forwards your branch when you want the results.
8. **Tidy.** Merged worktrees and branches are removed immediately; `ym clean` handles the rest with a dry-run plan by default.

## Supervision and fencing

- **Watchdog** (per run, `src/watchdog.ts`): event-stream rules, deterministic.
- **Supervisor** (fleet, `src/supervisor.ts`): slow progress, unexplained queue stalls, abandoned reservations, budget burn-rate projection. Raises each warning once, clears it when the condition goes away.
- **Human controls**: `fleet.pause` / `fleet.resume` (global or per project; `stopRunning` parks agents through the same path as a hub shutdown: partial work committed, attempt not counted), and `task.control redirect` (guidance stored as the task's note; a running agent restarts with it and keeps its worktree).
- **Fencing**: runners write task state with `updateTaskIfOwner` (attempt number + assignee + running/verifying). Stale runners find out on their next poll and stop without writing. Uploaded bundles are accepted only from the owning machine and only if they contain the exact verified commit, and they land in `refs/yardmaster/incoming/*`, never in a checked-out branch.
- **Integration lock**: one mutex per project around every operation on the integration worktree; merges use the verified commit SHA; a marker in the database records the pre-merge head so an interrupted merge rolls back exactly; uncommitted changes without that marker are treated as a person's and are never reset.

## Connections of joined computers

Each credential is for one computer and one project, and says what it is for: running queued work (`authorizeWorkerRpc` in `src/pairing.ts`), its agents (`src/agent-access.ts`), or both. What agents add carries the computer it came from (`origin_machine`), taken from the credential. `src/placement.ts` decides from that where a task may run (`run_on`), and holds it for the owner (`place_pending`) when it would leave that computer. `wordsReach` there decides whether anything a joined computer wrote may be put in front of an agent that runs by itself: notes, lessons, titles, file patterns, and the report of a task (`summary_machine`). A task also keeps every joined computer that held it (`joined_by`), because its errors and its work can be theirs after the hub took over. Lessons get their origin from both, and the integrator always runs the checks itself on work that such a computer reported ready. `events.since` gives a joined computer only events of its own project: one without a project is about the hub or all projects together.

A computer that joined with a link talks to its hub through the relay (`src/machine-channel.ts` there, `src/machine-gateway.ts` on the hub, `relay/src/worker.ts` between them).

```
ym worker ── wss://RELAY/h/HUBID/connect ──> relay ── the hub's own tunnel ──> hub ── loopback HTTP ──> hub's API
        └────────────── Noise NK, AES-256-GCM ─────────────────┘
```

**The relay moves bytes.** It gives each socket a random 8-byte channel id, tells the hub's tunnel when a channel opens or closes, and puts the id before each binary message to the hub (and removes it on the way back). It accepts binary messages of 1 to 65,535 bytes, and refuses requests with a `Cookie`, `Origin` or `Sec-Fetch-Site` header, more than 16 open connections (an IPv6 /56 counts as one network) or 60 new ones in five minutes from one network, and more than 64 joined computers per hub. The hub says `machine_ready` once a channel has signed in. Channels that have not yet share 16 places of their own, where a new one replaces the oldest, so strangers cannot keep computers out. Sockets hibernate. A channel ends with the hub's tunnel. A computer that connects while the hub is between two tunnels is kept, with its first message, and offered to the hub when it returns. It asks for this with `?wait=1`, and only a hub that was there in the last two minutes is waited for. The relay sends to the newest proven tunnel only, because the platform can go on listing one that broke without a word. Before it closes a computer's connection it says so in a text message, `{"type":"closed","code":4503}`: Node reports a closed socket only once the network connection under it has ended, which can take many seconds. Hubs say `features: ["machines"]` when they connect and relays answer with the same, so either side being older gives a message that says what to update.

**Encryption** is `Noise_NK_25519_AESGCM_SHA256`, revision 34 of the [Noise specification](https://noiseprotocol.org/noise.html), written with `node:crypto` only (`src/noise.ts`) and checked against the published cacophony test vector:

- The hub has one long-lived X25519 key in `machine-key` in its owner-only home. The join link carries its public half, and the joined computer keeps that beside its credential.
- The prologue is `yardmaster-machine/1`, a newline and the hub id, so an answer for another hub or protocol version does not verify.
- First message, computer to hub: `e, es` with an empty payload. It can be replayed, so it carries nothing. A computer with the wrong hub key gets no further than this, before it sends its code.
- Second message, hub to computer: `e, ee`, with the hub's version as payload. Both temporary keys are now mixed in, so a hub key stolen later does not open recorded connections.
- After that, each direction has its own key from HKDF-SHA256 and a counter that starts at 0 and is never sent (96-bit nonce: 32 zero bits, then the counter, big-endian). A message that is changed, repeated, reordered, cut or missing fails to open, and the connection closes.

NK does not identify the computer. The credential does, inside the encrypted connection, exactly as it does over HTTPS. A channel that has not used a valid credential within 10 seconds is closed; a valid one-time code starts those 10 seconds again. It is also closed when its last credential ends, whether the computer left, was revoked or expired.

**Inside**, each message holds one or more frames: type (1 byte), stream (4), length (2), content (`src/channel-mux.ts`). A stream is one request and its answer. The receiver of a body grants credit as it uses it, so at most 1 MiB per stream is under way. Small parts are copied together while they wait, an empty one is an error, and what may still arrive for ended streams is limited, so the window also limits memory and work. At most 16 streams are open. A computer that resets a stream stops the request on the hub, even when it had sent all of it.

**On the hub**, each request must match its own list (`POST /api/pair`, `POST /api/rpc/METHOD`, `GET /api/projects/ID/base-bundle`, and `POST` and `GET` of `/api/tasks/ID/bundle` and `/api/sessions/ID/tasks/ID/bundle`, where `GET` says how much of an upload arrived) and carry a `ymw_` credential that is still valid. Only then is it repeated against the hub's HTTP server on loopback, which applies every check that a direct request gets. The owner token never passes. Revoking a credential closes the channels that used it, with everything the hub was doing for them. A computer cannot join under the id of the hub or of another computer: it shows a credential it still has for that id, or the id must be free. What a computer reports about itself is checked against a schema before it is saved.

**Dropped connections** are ordinary: a relay update, a hub restart, another Wi-Fi. Calls for a running task wait for the connection to return until the claim would end (`src/patience.ts`). A call the hub may already have acted on is repeated only when doing it twice changes nothing; `run.start` looks up the run it may have made. When the claim did end, the journal is one step ahead of the hub at most, and recovery says that step again before it proves that the processes stopped. Work that passed its checks is reported again if the hub had not heard it. Reports run on their own schedule and never wait for an upload. After a break the computer tries again within about a second, then at waits of up to three seconds for a quarter of a minute, then at growing ones. A command that asks again and again keeps such waits too, up to about ten seconds, because the relay counts the new connections of a whole network together.

**Transfers go on after a break** (`src/transfers.ts` on the hub, `src/transport.ts` on the other computer):

- A download with `resume=1` gets `x-yardmaster-transfer`, `x-yardmaster-sha256` and `x-yardmaster-size`. `?transfer=ID&from=BYTE` gives the rest of the same file. `from` equal to the size says that all of it arrived. The id is random and works only with the credential and project that asked; anyone else gets the same 410 as for a file that is gone.
- An upload names the SHA-256 and size of its file. `GET` with the same address answers `{"have":BYTES}`, or the commit when the work was taken and only the answer was lost. `POST` with `from=BYTE` appends. A part belongs to one credential, computer, task or session, claim generation, branch, commit and checksum.
- Only one request uses a kept file. A newer one ends the one before, which may hang on the broken connection. Work that arrived completely is taken to the end first. A claim has one kept file. Something else for the same claim, such as another commit or the same one packed differently, replaces it only once nothing arrived for ten seconds, and gets 429 until then.
- The hub hashes the finished file from disk, and only then imports it. The guards on the claim run before the transfer, after it, before Git reads the file, before the commit is kept and as it is kept, as for an upload in one piece. Two imports run at once, and only one of each computer, so nobody waits behind everything another computer sent.
- Every request that moves a file is known by its credential, whether its file is kept or not. Revoking the credential and stopping the hub end it. A stopping hub also ends calls that wait for tasks. Each renewal of the claim runs the guards first.
- For an upload only the hub's answer to `GET` counts as progress. When it has less than before, the upload starts again.
- A task is ready before its work arrived. The integrator asks the transfer store whether that work may still come (`awaited`), and reports it as missing only when it may not. It looks at every ready task, before approval and merging. The time counts by the hub's clock. The hub notes when a task was finished with a joined computer's own access, and whether that came through the relay (`ready_by`). For work that did, the time counts only from when the hub was last back at its relay after a long break (`reachableSince`). Only such work is reported at once when that access ends, because the owner's token can always send.
- A stopping hub ends an upload it has not taken yet without an answer, because any answer would be a refusal.
- An older hub ignores the new parameters on a download and answers 404 to the `GET`, and the file is sent whole. An older computer never sends them.

**Little traffic.** The hub nudges a computer when it has work it could start, or when one of its tasks was stopped or changed. An idle computer reports every two minutes and a working one every 25 seconds, within the 90-second claim. Reports from a running task go out together every five seconds. `test/joined-traffic.test.ts` measures about 90 messages an hour idle, for any number of projects, and about 5,500 while a task is constantly reporting.

## Making agents better (0.2)

- **Policies** (`src/policies.ts`) are applied when a task is created; the matched rule names are stored on the task and shown in `ym show`.
- **Review gate** (`src/review.ts`): after verification, `shouldReview` decides (strong tier, hot files, big diffs, or forced). `chooseReviewer` prefers a different model family. The reviewer runs read-only in the task's worktree and must answer with a JSON verdict; a selected review that fails or is unreadable holds acceptance by default. Blocking issues requeue the task with the issues as its note (a review round, not a failed attempt); explicit advisory policy can permit proceeding after the final round.
- **Lessons** (`src/lessons.ts`): created on success after a failure (`lessonFromFix`), from review points that were then addressed, from redirects (widened to the folder), and by agents (`yard_learn`). `lessonsFor` ranks by file overlap, word similarity, source and track record; runs record which lessons they were given, and `creditLessons` rewards first-try successes and retires lessons that keep appearing in struggling tasks.
- **Learned routing** (`chooseAgent`): Laplace-smoothed verified rate per agent and tier on this project, list order as a weak prior, divided by relative cost^costWeight, with epsilon exploration of agents with little history.
- **Critical path**: queued tasks are ordered by priority, then the length of the longest chain of open dependents, then age.
- **Races**: `bestOf` creates N tasks in one `race_group` (distinct agents where available). Race members don't block each other's scopes; dependencies on any member are satisfied by the first one done; the integrator cancels the rest when one is ready.
- **Merge trains**: when two or more ready tasks were verified against an older base, the integrator merges them together and runs checks once; a failed train falls back to one-at-a-time.
- **Coupling** (`src/imports.ts`): the hub rebuilds an import graph per project when HEAD moves; `coupling()` finds direct import edges between scopes. In `warn` mode briefs get a "keep these signatures stable" note; in `serialize` mode the later task waits.

## Disk management

`src/disk.ts` measures free space and directory sizes (`du`, cached). Workers gate new claims on `disk.minFreeGb` and `disk.maxWorktreesGb` and, on the hub, trigger a cleanup pass. The cleanup planner adds `artifacts` items: allow-listed directory names that `git check-ignore` confirms are ignored and `git ls-files` confirms are untracked, inside worktrees that are kept but idle. Remote workers remove their own worktrees once the hub reports the task done.

## Why these choices

- **No LLM supervisors.** Loops, stalls, budget, and conflicts are detected by code. Watching ten agents costs nothing.
- **The integration branch, not your branch.** Agents never move your checkout. You decide when to land.
- **Scopes are conservative.** A false overlap only costs parallelism; a missed one costs a merge conflict and tokens.
- **Leases, not locks forever.** Session reservations expire. Expired task leases detect missing owners; uncertain process exit retains a recovery hold until identity-checked exit or audited owner confirmation.
- **Plain-language state.** Every status, wait reason, and failure is written for a person who doesn't read stack traces.
- **Zero native dependencies.** Node ≥ 22.16 (`node:sqlite`), git, and whatever agents you already have. Runtime deps: `zod`, `yaml` and the official MCP server SDK.

## Safety rules for cleanup

Yardmaster deletes only things it can prove are its own and empty:
- worktrees under its worktree root, linked to a known task that is finished, with no uncommitted changes and no commits missing from the integration or base branch;
- `yardmaster/t-*` branches for finished tasks whose commits are all merged;
- expired reservations, inactive sessions, old logs and temp files.

Everything else (user worktrees, unknown branches, dirty or unmerged work, locked worktrees, missing worktrees that may be on an unmounted disk) is listed under "kept on purpose" with the reason.

## Extending

- **Adapters** (`src/adapters/`): `build(ctx) → { command, args, stdin }` and `parse(line) → events`. Built in: Claude Code, Codex, OpenCode, Cursor Agent, Gemini CLI, any plain-text CLI via `agents.<name>.command`, and a mock for tests.
- **Plugins** (`~/.yardmaster/plugins`): adapters, notifiers and service providers in plain ESM. `ym plugin new <name> --describe "..." --with claude` has an agent write one and then contract-tests it.
- **MCP tools** (`src/mcp.ts`): `yard_status`, `yard_add_tasks`, `yard_wait`, `yard_task`, `yard_claim_files`, `yard_release_files`, `yard_who`, `yard_take_task`, `yard_finish_task`, `yard_send`, `yard_inbox`, `yard_control`, `yard_learn`. `YARDMASTER_MCP_PROFILE=minimal` exposes one `yard` tool instead. Short text replies keep agents' context small.

## Process ownership and recovery

Owned launches receive a random inherited marker and a private fsynced receipt under `$YARDMASTER_HOME/process-owners`. After stopping the original process group, cleanup finds same-user descendants exposing that marker to OS inspection, including ordinary detached/new-session processes. UID, PID, start identity and marker are rechecked before signaling; uncertainty retains the receipt and worktree hold. Restart recovery uses the same receipt. Preserve this directory with the rest of the Yardmaster home. Process environment output is bounded transient memory and is never logged or persisted.

This is cooperative ownership tracking, not a hostile-code security boundary. Children clearing or hiding their environment, remote descendants and adversarial PID races are not contained. Unsupported or failed inspection cannot establish the marker-owned exit proof. Older receiptless records have only original-group evidence. A crash between OS spawn and receipt creation remains the existing spawning-window hold; lease expiry does not clear it. Use the native agent sandbox for its supported filesystem/network restrictions.

Native session identities are scoped by registration name, project and machine. Matching legacy identities remain stable; moving across projects cannot reassign their existing locks/claims. Hooks exempt only the canonical session returned by registration. MCP connections are independent unless the operator deliberately shares `YARDMASTER_SESSION` with that client's hooks.

Managed and native artifacts require configured verification commands before acceptance. A selected review that cannot complete or still objects stops for attention by default (`review.onUnresolved: "needs_human"`). Explicit `"proceed"` preserves advisory review; `review.required: true` additionally forces a review. Automatic selection and explicit `review: "never"` remain available when review is not required.

Explicit `allowNoChanges` tasks with no changed files can complete as reports when no checks apply, including file-scoped quick checks with no inputs. Configured applicable checks and selected reviews still run. Reports go directly to done without code integration or a claim that code passed checks; any changed file retains the artifact verification gate.

Report completion uses a narrow Hub transaction, available to scoped workers: matching task/run ownership, an explicit report flag, recorded empty changed-file set, matching head, stopped processes/utilities and pending controls are checked before completion and its event commit together. Replays do not duplicate the event. General worker `done` writes remain forbidden; this transition accepts a report, not a remotely asserted code artifact.

Code and report race winners share the same rival-cancellation operation. Report acceptance cancels unfinished best-of-N rivals in its completion transaction; running rivals stop through their existing worker controls and retain process/work recovery fences. A replay does not cancel again, and dependencies on the primary task can follow an accepted alternate report.

Learned routing groups outcomes by agent, tier and the configured model setting. Unknown native defaults and legacy agent-only aggregates do not count as current-model evidence. This is a configured identity, not proof of a provider alias's resolved revision or hidden client-profile configuration.
