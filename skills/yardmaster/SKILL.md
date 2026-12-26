---
name: yardmaster
description: Run work in parallel across several coding agents without collisions, using Yardmaster. Use when a request splits into independent parts, when the user asks to "parallelize", "fan out", "run in the background", "use other agents", or when you need to know what other agents are changing in this repo before editing shared files.
---

# Working with Yardmaster

Yardmaster runs background agents in their own copies of the repo, runs the repo's checks, reviews risky changes and
collects finished work on `yardmaster/integration`. It never touches the user's branch.

If the `yard_` tools are missing, run the same ones from the shell: `ym call yard_status`, or
`ym call yard_add_tasks -` with the JSON on stdin. `ym call` lists them.

## The loop
1. **Split.** Use it when parts touch different files and can be checked alone. Do the work here when the parts share
   a few files or each step needs the last one. Call `yard_add_tasks` once with all tasks.
2. **Keep one part** for yourself and do it while the others run.
3. **Wait.** `yard_wait` returns when any task finishes. Call it again with the ids it lists. Do not poll `yard_status`.
4. **Handle problems.** Read `yard_task`, then `yard_control` `redirect` with a note, once. If it fails again, ask the user.
5. **Review** what came back against the request.
6. **Tell the user** what changed in plain words, and **ask** before you run `ym land`. Until then nothing is in their
   branch. `approve` also needs their yes.
7. **Record** what would have saved time with `yard_learn`: a build step, a convention, a trap.

## A good task
```json
{"title": "Add CSV export", "files": ["src/reports/**"], "tier": "standard",
 "prompt": "Add GET /reports.csv in src/reports/routes.ts. Same columns as the table. Add tests.",
 "feature": "Owners can download reports", "outcome": "A download button on the reports page."}
```
- `prompt`: everything needed. The other agent cannot see this chat.
- `files`: what it will change. This prevents collisions, so be specific.
- `after`: tasks it needs first, by id or `key`.
- `feature` and `outcome`: plain words for a non-technical reader. Tasks for the same thing share a feature name.

| Field | Choose |
|---|---|
| `tier` | `cheap` for docs and small edits, `strong` for risky logic, else leave out |
| `review` | `always` for security, payments or data |
| `bestOf` | `2` to race two agents on a hard bug |
| `agent` | only if the user asks for one |
| `on` | a computer by its name in `yard_status`, or `macos`, `linux`, `windows`, when the work needs it. It waits while that one is away |

## Files
Files you edit are reserved for you when hooks are installed. Without hooks, `yard_claim_files` first and
`yard_release_files` after. If a file is held, do something else or ask. `yard_who` says who has it, `yard_send` leaves a note.

## When the hub is on another computer
`yard_status` then names "this computer". Everything works the same, except:
- Tasks you add run on this computer. With `on` for another one, they wait for the user to agree on the hub computer.
- You cannot `approve`, or steer tasks that were added elsewhere.
- `yard_finish_task` sends your committed branch to the hub. If it asks for a merge first, run the command it gives.
- `ym land` brings finished work into this copy.

## Pushing and CI
A push to a pull request can cost the user CI money.
- Run checks locally and push once, when the change is done. If the push gate stops a push, fix what it reports.
- If it is held for the CI allowance, stop and tell the user. Never bypass it (`YM_CI_SKIP`, `YM_CI_FORCE`,
  `--no-verify`) unless they ask.
- `ym ci ship` sends all finished work as one pull request.
