# Spending less on CI

More agents means more pushes, and every push to a pull request runs your whole GitHub Actions suite. On private
repositories that drains the monthly allowance fast: GitHub Free includes $12 of Actions usage (2,000 Linux
minutes), Pro and Team $18 (3,000). One Claude Code session used up a 2,000-minute allowance in under three hours
([anthropics/claude-code#65944](https://github.com/anthropics/claude-code/issues/65944)).

Yardmaster attacks this from both ends: fewer pushes that start CI, and less CI per push. Nothing here needs the
Yardmaster hub, and it works for agents and people alike, because it sits in git and in your workflow, not in any
one agent.

## Where the minutes go

`ym ci audit owner/repo` reads up to 90 days of run history and shows it. In agent-heavy private repos we measured:

| Waste | Typical share | What fixes it |
|---|---|---|
| A file tree is tested again after an earlier run | 15 to 20% | Batch pushes and reuse only verified runs of the same PR merge |
| Failed runs, mostly an agent using CI to find out whether its change works | 10 to 25% | the **push gate** |
| Runs made pointless by a newer push to the same branch | 10 to 40% | push gate, push once |
| Each job is billed in whole minutes; many tiny jobs waste the remainder | 8 to 30% | fewer, longer jobs |
| macOS jobs on every pull request (about 10x the Linux price) | varies | run them on `main` only |
| Small jobs (classify, summaries, labels) on 2-core runners | a few % | `runs-on: ubuntu-slim` ($0.002/min, jobs up to 15 minutes) |

The audit prints the same breakdown for your repo, the workflows that cost most, and fixes ranked by value. Add
`--owner NAME` to cover every repo of an account, `--json` for scripts.

## 1. The push gate (your machine)

```sh
ym ci init
```

This installs a git `pre-push` hook in the repo (all worktrees share it, so every agent goes through it). On each
push it:

- **runs your checks first**, once per file tree. A failing push is stopped before it can start a failing CI run,
  and the agent sees the failure right away instead of minutes later. A tree that already passed (the same commit
  pushed to another branch, a rebase that changed nothing, or Yardmaster's merge train that already checked it)
  is never checked again. If you have stray files in your checkout, the exact pushed commit is checked in a
  temporary worktree that's removed afterwards.
- **warns when CI is still running** on that branch. The push restarts it, and the minutes already spent are lost.
  Set `ci.coalesce` to `block` to hold such pushes.
- **holds pushes to private repos** once the month's allowance is used up (see the budget below).

The checks are `ci.verify`, else `verify` from `yardmaster.json`, else what the repo obviously uses (`npm test`,
`cargo test`, `go test ./...`, `pytest`). An existing pre-push hook keeps running first; `ym ci uninstall` puts it
back. A repo that uses `core.hooksPath` (husky and friends) gets instructions instead of a silent change.

Escape hatches, for people: `YM_CI_SKIP=1 git push` skips the gate once; `YM_CI_FORCE=1 git push` pushes past a
budget or in-progress hold. `git push --no-verify` skips all hooks.

## 2. The guard (your workflow)

The guard can reuse a completed run of the exact pull request merge, base and workflow. Pin a release containing the
completed-evidence guard and list every required job, including each matrix leg. Use the read-only guard and
leave local signoff disabled when adopting it. A pre-push hook is a separate change.

```yaml
permissions:
  contents: read               # jobs get only what they ask for below

jobs:
  guard:                       # 1. decide (one 1-core job, about $0.002)
    runs-on: ubuntu-slim
    timeout-minutes: 5
    permissions: { actions: read, contents: read, statuses: read }
    outputs:
      skip: ${{ steps.guard.outputs.skip }}
    steps:
      - name: Yardmaster evidence ${{ github.sha }} ${{ github.workflow_sha }} ${{ github.run_attempt }}
        id: guard
        uses: g4m35/yardmaster@<commit sha>
        with:
          trust-local: 'false'
          recorder-job: done
          required-jobs: |
            guard
            test
            done

  test:                        # 2. every expensive job
    needs: guard
    if: needs.guard.outputs.skip != 'true'
    runs-on: ubuntu-latest
    steps:
      - name: Yardmaster evidence ${{ github.sha }} ${{ github.workflow_sha }} ${{ github.run_attempt }}
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.sha }}
          persist-credentials: false
      # ...your existing checks...

  done:                        # 3. the one check to require in branch protection; records what passed
    needs: [guard, test]       #    list every job here
    if: always()
    runs-on: ubuntu-slim
    timeout-minutes: 5
    permissions: { contents: read, statuses: write }
    steps:
      - if: needs.guard.result != 'success' || (needs.guard.outputs.skip != 'true' && needs.test.result != 'success')
        run: exit 1
      - name: Yardmaster evidence ${{ github.sha }} ${{ github.workflow_sha }} ${{ github.run_attempt }}
        if: needs.guard.outputs.skip != 'true' && !contains(needs.*.result, 'skipped')
        uses: g4m35/yardmaster@<commit sha>
        with: { mode: record }
```

The `done` job is both the required check and the recorder, so the guard costs two 1-core jobs per run (about
$0.004 on a private repo) and adds about 10 seconds before the tests start. Pin the guard to a full commit SHA, never
a tag: it decides whether your tests run, and a tag can be moved to other code. GitHub's Actions policy can require every action to
be pinned to a full commit SHA (repository or organization Settings, Actions, General).

- The guard requires a successful, completed attempt from this repository and workflow. GitHub must report
  every named job as successful. An explicitly optional skipped job may be listed in `allow-skipped`; it
  cannot satisfy a required job name. Missing, incomplete or oversized job listings run the suite.
- The PR recorder stores the tested merge commit, tree, base and run attempt on the head commit. Reuse needs
  the same PR head and base and matching merge parents. GitHub's linked PR can reflect a newer base, so
  the guard also checks each required job's successful evidence step in the recorded attempt. Put that
  name on the exact checkout step in every job that tests code, and on the guard and recorder steps.
  Use the workflow context expressions shown above. They expand to the merge SHA, workflow SHA and
  attempt that GitHub reports in its job metadata. Keep control of the workflow and run tests on that checkout.
  An old tree-only status, a missing or mismatched evidence step, or a status from someone other than the
  GitHub Actions bot leaves the suite enabled.
- Required tests must finish before the status is posted. The exact job named by `recorder-job` may finish
  after posting, but it must finish successfully before reuse. An unfinished workflow always runs the suite.
- With local signoff disabled, pushes and merge queue runs run the suite. GitHub's run history does not
  attest the base that triggered an earlier run. Manual and scheduled runs always run.
- Require the aggregate `done` check for branch protection. It must check every selected job, because GitHub
  may count a skipped individual check as passing.

Yardmaster's own simulator job can omit a PR only when the base revision's scope script verifies that
the tested merge edits existing regular files in its short standalone documentation list. Main pushes
and changes to code, dependencies, security, build or workflow files keep the simulator. A docs-only
run does not record full CI evidence.

### Trust local results (opt in)

For solo developers and small teams who trust their own machines (the idea behind
[basecamp/gh-signoff](https://github.com/basecamp/gh-signoff) and Rails 8.1's local CI): set `"ci": { "trustLocal":
true }` in `yardmaster.json`, and `trust-local: true` plus `trusted-users: alice, bob` on the guard. After the
gate's checks pass, Yardmaster posts a `yardmaster/verified` status for the pushed commit, and the guard skips the
suite if that status matches the tree being tested and was posted by a listed login. Without `trusted-users` the
guard ignores signoffs, and bot accounts never count. For a pull request a signoff only matches when the PR is up to
date with its base (otherwise the tested merge differs from what you checked), and the guard only waits for one
then. `ym ci signoff [commit]` posts one by hand (after checking, if the tree wasn't checked yet).

Be clear about what this trusts: any token belonging to a listed login (theirs, their `gh` login on a machine
running agents) can make a tree skip CI, without running anything. Local machines aren't CI machines either:
services, operating system and secrets differ. Keep `trust-local` off for anything where that matters.

## 3. The budget

```sh
ym ci budget            # this month's Actions spend against your allowance
```

With a token that can read billing (`gh auth refresh -s user` for a personal account, an admin token for an
organization) these are GitHub's own numbers. Otherwise Yardmaster estimates them from this month's job times in
your private repos at list prices. The gate reads the last result and refreshes it in the background, so a push
never waits on it.

```json
{
  "ci": {
    "budget": { "includedUsd": 18, "extraUsd": 5, "warnAt": 0.8, "blockPushes": true }
  }
}
```

`includedUsd` is your plan's allowance. Left unset, Yardmaster asks GitHub for your plan (your own account, or an
organization you own) and uses its allowance: Free $12, Pro and Team $18, Enterprise Cloud $300; otherwise it
assumes $12. Copilot cloud sessions draw from the same pool, so leave room for them. `extraUsd` is paid usage you
accept on top.
When this month's cached usage reaches the configured limit, the gate makes one short request to check the
repository's current visibility on `api.github.com`. A confirmed public repository clears the budget hold
and the configured checks still run, even if the visibility cache cannot be written. The gate treats a
redirect or an API override for another GitHub installation as an unavailable lookup. In that case, or if
the request fails, the last known private visibility still triggers a hold, and unknown visibility produces
a warning. Visibility is cached separately for each repository, including GitHub's case-insensitive owner
and repo names. Existing cached private entries can still protect pushes until a fresh result replaces them.

The CLI shows whether usage came from GitHub's billing API or a list-price estimate, along with the age of
stale data. Agents need your approval to override a hold. Run the `ym ci budget OWNER` command printed in
the hold message from a GitHub.com environment to refresh usage for the push destination's owner. A different
GitHub installation cannot update this cache. If a background refresh cannot start, Yardmaster still applies
the available budget evidence and runs the usual checks on any push that passes the budget gate.

GitHub also has budgets of its own that stop usage at a dollar limit (Settings, Billing, Budgets and alerts). That
stops CI outright; Yardmaster's hold prevents pushes that could start runs beyond your configured allowance.

## 4. One pull request per batch

Yardmaster already merges finished agent tasks onto `yardmaster/integration` and checks them together. Instead of
each agent opening its own pull request (one CI run per task, plus every fix-up push):

```sh
ym ci ship              # push the integration branch and open (or update) one pull request
```

CI runs once for the whole batch. The push gate doesn't re-check it, because the merge train already did. This is
a merge queue for accounts that don't have GitHub's (it's only available to organizations on public repos or
Enterprise Cloud).

## What else is out there

| Tool | What it does | How it relates |
|---|---|---|
| [fkirc/skip-duplicate-actions](https://github.com/fkirc/skip-duplicate-actions) | Skips a run whose tree matches an earlier successful run | Compares the PR head tree, not the merge that was tested. The guard records the tested tree instead. |
| [basecamp/gh-signoff](https://github.com/basecamp/gh-signoff) | Local CI: sign off a commit from your machine | Same idea as trust-local; Yardmaster only signs trees whose checks actually passed |
| [redwoodjs/local-ci](https://github.com/redwoodjs/local-ci), [peters/localci](https://github.com/peters/localci) | Run your real workflow locally before pushing | Complementary: use one as your `ci.verify` command |
| Ubicloud, Blacksmith, Namespace, WarpBuild, RunsOn, self-hosted runners | Cheaper or free minutes | Complementary: lowers the price of every minute that's left. The audit counts these jobs separately |
| GitHub merge queue, Mergify | Batch pull requests into one CI run | `ym ci ship` gives the same batching where those aren't available |

## For Yardmaster maintainers: temporary hosted verification

This section is about testing Yardmaster itself, not about your project's CI.

If GitHub Actions cannot start, an independently hosted Linux VM can run
`bash scripts/hosted-verification.sh <expected-head-SHA> <baseline-SHA>` from
a clean checkout with both commits available and Node 24 installed. This runs
typecheck, build, the Node 24 and Node 22 suites, package/binary smoke checks
and the interleaved benchmark. Receipts go to `/tmp/yardmaster-verification`;
copy them out before stopping the VM. The script refuses macOS and checks the
source identity before and after the run. It does not provision a VM itself.

Use a task-owned disposable environment with a hard lifetime limit. No personal
environment files or credentials are needed for the public source checkout.
Pay-as-you-go usage requires an authorized budget. A Linux pass does not claim
macOS matrix coverage and must not be relabeled as a GitHub Actions pass or used
to bypass required checks. Existing workflow/protection settings remain intact.

The script also creates `<receipt-dir>.tar.gz` and prints its byte count and
SHA-256. Download that archive **before** shutdown. Connector previews can
truncate base64 strings, and CLI display layers can corrupt raw binary. Use the
text-only exporter with an already authenticated Vercel CLI:

```sh
node scripts/export-hosted-verification.mjs SESSION_ID TEAM_ID \
  /tmp/yardmaster-verification.tar.gz REMOTE_SHA256 ./receipts.tar.gz
```

The collector rejects truncation, incorrect length and checksum mismatches
without replacing the archive. Stop/delete the task-owned VM only after the
collector succeeds and you have inspected its result receipt. A stopped,
nonpersistent Sandbox returns HTTP 410 for files and logs; it cannot recover a
download that was never saved. Remove the task-owned temporary response files
after collection. This does not authorize creating a paid VM or restarting one.
The exporter runs one bounded read-only Node command in the existing VM, reads
ASCII JSON from its command log and validates the remote byte count and digest.
It starts no VM and stops none. `collect-hosted-verification.mjs` also accepts
a full base64 API response or a binary download from a transport that preserves
its bytes; every path requires the same remote digest.
