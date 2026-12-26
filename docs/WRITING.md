# Writing for Yardmaster

Yardmaster is for developers, but plain words work best. Someone reading an error on a phone or scanning `ym help` wants to know what happened and what to do next in seconds.

## Five rules

1. **Use short sentences and common words.** Say one thing per sentence.
   - Before: "Configure MCP servers, repository verification rules, or agent instructions directly in code so your team and CI share the exact same setup."
   - After: "Add the MCP config on each machine. Commit yardmaster.json and AGENTS.md so every machine and teammate shares them."

2. **Say what happened, then what to do next.** When work stops or fails, state what happened, whether the work is kept (only when the code keeps it), and the next step. Put internal details in the activity log or a Details fold.
   - Before: "An owned process may still be alive. This worktree is held until process recovery proves it stopped."
   - After: "A process from this task may still be running, so it is on hold. Its copy of your code was not deleted. You can try again now; the new attempt starts once that process is confirmed stopped."

3. **Write only what is true.** Do not promise always-on uptime for a hub on a laptop. Do not say sign-in or tests passed when they were not checked. Do not show a terminal command on a phone screen as if the phone can run it.
   - Before: "Always-on Live"
   - After: "On (while your hub computer is awake)"

4. **Use sentence case, verbs on buttons, and plain punctuation.** No hype, no all-caps headings, no em dashes. Every button names an action.
   - Before: "Agent & Yardmaster Onboarding" / Button: "Inspect"
   - After: "Connect your coding agents" / Button: "Open"

5. **Use one word for each idea.** Do not switch between runner, client, and CLI agent on the same screen.
   - Before: "No runners ready. Install a CLI agent or connect a native client."
   - After: "No coding agents ready. Install Claude Code, Codex, or another coding agent."

## Word list

Use the left column across the dashboard, command output, and docs. First time `hub` appears on a screen, explain it once as "the hub (Yardmaster on your main computer)".

| Use | Replaces |
|---|---|
| hub | local hub, owner hub, Yardmaster on this computer, private dashboard |
| machine | worker, worker machine, runner host, paired device (when meaning a computer) |
| device | paired device (only for a signed-in browser on a phone, tablet, or laptop) |
| coding agent | runner, task runner, CLI agent, CLI runner, client, native client, coding agent CLI |
| project | repo, repository, folder (use "GitHub repository" only for GitHub) |
| remote access | cloud, Always-On Cloud, always-on relay, paired HTTPS session |
| dashboard link | Always-on URL, Dashboard URL |
| access code | personal code, custom code, personal access code (the reusable code you choose) |
| one-time code | pairing code, invite, invitation, `ymdi_...` invite (single-use expiring code for a browser) |
| join link | pairing link, worker invitation URL (single-use link from `ym pair invite` for another machine) |
| needs you | needs attention, waiting on you, blocked |
| waiting | queued |
| ready to approve (only when the task waits for your approval; otherwise "ready to merge") | waiting for your approval (button: "Approve and merge") |
| checks | verify, verification, repo checks |
| reserved files | locks, claims, leases, reservations, file-lock |
| finished work | integration branch, artifact, native artifact |
| its own copy of your code | isolated git worktree, working copy (in dashboard copy) |
| connect | wire, register, pair (for coding agents) |

## Where technical words stay

Plain language never hides a word the developer has to type or match against their tools:

- **Commands and flags:** Keep `ym start`, `ym prompt`, `ym call`, `ym pair invite`, `ym start --join`, `ym machines`, `ym worker`, `ym cloud`, `ym doctor`, `ym verify`, `--no-hooks`, and `--private-network`. Describe what they do in plain words (for example, `ym worker` lets a machine run work, and `ym call` runs a Yardmaster tool from any shell).
- **Config keys and file names:** Keep `verify`, `worktree`, `yardmaster.json`, `AGENTS.md`, and `yardmaster/integration`.
- **Git terms a developer acts on:** Keep `branch`, `commit`, `git diff`, and `worktree` in docs, task Details, and terminal commands.
- **Network and relay terms:** Keep `relay`, `HTTPS`, and `private network` when telling the user what address to enter or what network access is required.
- **Text that code matches:** Some hub messages are parsed by `src/attention.ts`, `src/janitor.ts`, `dashboard/src/lib/derive.ts`, `dashboard/src/lib/scope.ts`, `dashboard/src/app/TaskDetail.tsx`, and `dashboard/src/app/StateBand.tsx`. Keep matching earlier strings when updating those messages so older hubs still work. An older hub or relay dashboard matches only the words it knows, so keep sending those for questions and changed files.
