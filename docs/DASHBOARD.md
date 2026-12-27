# Dashboard

## Three places, one list (0.15)

**Why.** The owner called the 0.14 page "really hard to use, hard to navigate". On a practice hub with seven projects its home was 4,040 px tall on a phone, with 64 buttons. The same work was counted twice, once as a task and once as its project. An approval did not say what the change does. Finished work reached a project only through a command in a terminal, so nobody could finish anything from a phone. The owner's own hub had 15 projects, and not one task had ever been added.

**Places.** Home, Projects and Settings, in the same order everywhere: a sidebar from 900 px, a bar under the thumb below that. "Ask an agent" is always beside them. All work (queue, warnings, pause) opens from Home; agents, bills, computers and history open from Settings.

**Home** answers three questions in this order: what needs me, what is being worked on, what is finished.

- **Your turn** (`dashboard/src/lib/turn.ts`) is the one list and the one count. The heading, the menu and the tab title show its length. Every row has what is going on at the left and **one** button that solves it at the right. Everything else is behind "More".
- **Order.** Harm that is happening now is first (a site is down, a certificate ends within 2 days). The rest is sorted by what waiting costs, divided by what it takes the owner: customers 5, a deadline 3, a failed release 2, failing checks 1.5, a stopped agent 1 plus 1 for each task behind it, finished work 0.5. A thought counts as two presses. Equal rows: the one that waited longest. The weights are our judgment. The rule (cost of delay by job size) comes from queueing theory.
- **Each thing once.** A project whose only need is its own tasks has no line of its own. A site that is down is not also a failed release. A fix that an agent is already making is not offered again (its task has the title from `fixTitle`).
- **Nothing is folded away** up to 12 rows. In the first trial, people took a folded row for done.
- **Fix with an agent** starts the task at once. **You decide** answers a question with "choose the simplest option that is easy to change later, and say what you chose". **Ask for a change** sends finished work back in plain words; `task.requestChanges` needs no file and line any more.
- **Proof.** An approval row says what was checked besides the agent's word: the project's checks, and a review of exactly this version (`proof` on `board.status`). With neither it says "Only the agent itself checked this".
- **Undo instead of "are you sure".** An approval waits 5 seconds in the page (`lib/later.ts`). Closing, reloading or hiding the page sends it at once, in a request that outlives the page. If the browser is killed in those seconds, nothing was approved and the row is still there.
- **Finished work goes out from the page** (`work.finished`, `work.deliver`, `src/deliver.ts`): one pull request when the project is on GitHub and this computer is signed in, else the project's branch moves forward as with `ym land`. It is never forced, uncommitted files stay as they are, and a second press joins the first.
- **Quiet, and provably alive.** The line under the heading says how much is being worked on, whether the page is live and when it last read.

**A project's page** has the same three parts, with "Ask an agent" first. Code, releases, pull requests and settings are read and shown only when asked for.

**Asking an agent** takes two answers: what should be done, and (optional) how you will know it worked. The second goes into the request as "It is done when: ...". The project is the one you name in the text, or the last one used. Agent, model size, files, computer and order are under "More choices".

**Evidence.** `outputs/` is not in the repository, so in short: 18 products for running coding agents and 6 for running other work, 43 sources on supervising many workers, and a study of speed and cost against this code. What shaped the page most: approving code that one cannot judge protects nobody, so the page asks for as little of that as it can; 3 to 5 fixed places; a list instead of a start page; undo instead of confirmation; and never an agent's "done" as proof.

**Trial.** Six everyday jobs, each done by a fresh AI user that got only the goal and a browser, on the 0.14 page and on this one, with practice data. What the hub received decided whether a job was done, not what the user said. These are not people, and the numbers are small: they find dead ends, they do not measure satisfaction. The dead ends they found in our first version are fixed (rows folded away, "New task" not read as "ask an agent", an approval lost by closing the page).

## Pull request checks and line feedback

Open a saved change and choose **Check pull request**. The hub looks for an open
GitHub PR whose branch and head commit match the task. For private repositories,
sign in to GitHub CLI on the hub or set a read token as for `ym ci`. The view
shows checks, review decisions, and comments on that commit. Open the PR for
older comments and the complete GitHub review.

While a managed task awaits approval, choose **Request changes** below a file
and enter an added line number. Yardmaster queues another attempt with the file,
line, commit and feedback. The first attempt needs an updated worker with a
clean checkout of the reviewed commit. If its checkout differs, the task
stops with instructions. Approve the revised commit when it is ready. Yardmaster
sends this feedback to the coding agent without posting a GitHub review.

On upgrade, previously approved work that has not landed asks for approval
again. New approvals apply to the commit shown in the dashboard.

The dashboard serves one trusted owner from their personal hub. Open it with `ym dashboard`. The design iterations are recorded here, newest first. Each later iteration replaced the layout of the one before it; earlier data and interaction contracts still hold unless a later section says otherwise.

## Features home and Projects (until 0.14)

**Who it is for.** The owner is not a developer. They open the page to learn what is being built, how far along each thing is, and what needs them. Pull requests, checks and merges stay one press away for anyone who wants them; the home speaks in features and plain words.

**Features home, in reading order.** The one h1 sentence; Needs you; Since you last looked; In progress; In agent chats; Worth a look; Planned; Finished recently; How work is going (the scorecard) last. What needs the owner comes first, so on a 390px phone the Needs you heading is on the first screen whenever anything needs them. With nothing needing them there is no Needs you group at all.

**One needs-you number.** Features flagged needs you or stuck, plus projects whose health is needs you, plus shared renewals that are overdue. The h1 spells it out ("3 features need you. 1 project needs you. 1 renewal is overdue"), the Needs you heading shows it, and so does the tab title, "(5) Yardmaster", on both Features and Projects. The title shows no number until the features list and the projects overview have each answered once, so it never flashes a task count first. A managed project whose only need is its own waiting features is not a project line and is not counted again (`OverviewRow.withoutFeatures` is its health without them). At-risk projects and shared renewals due within 3 days are never in it; they are under Worth a look. The Work view's title keeps its task count. The scorecard tile is "Features waiting on you" and counts features only.

**Acting in place.** Under each feature in Needs you, its waiting pieces show the same rows Work shows (`NeedRow`): the answer box for a question, "Try again", "Add a note" and "Cancel task" for stopped work, and approval. One waiting piece shows its controls directly; several each get a sub-row naming the piece. Drafts are shared with Work and the task detail (`answer:<id>`, `guide:<id>`). The first available control is the page's one primary action, and "New AI task" turns secondary. When "Try again" succeeds the feature leaves Needs you at once, before the next list read (a list read that started later says where it really is); the hub no longer calls a piece that is queued or running again stuck for having been sent back twice. When a row leaves after the owner acts on it, focus moves to the next row in the group, or to the group heading when none is left. The agent's summary is read once per task and commit, at most four reads at a time, and shared with the drawer and later visits. Approval leads with plain words: "Approving adds this finished work to your project.", then the agent's summary when the task has one, the screenshot when there is one, an "Approve" button (same `data-approve` attributes and the same two-press A rule that ignores a held key), and "See the code changes", which opens the task drawer. The old "Review" button is gone. The feature drawer shows the same controls at the top for its waiting pieces.

**Stages and flags** (from `src/features-types.ts`). Stages: Planned, Being built, Being checked, Ready for your OK, Finished. Flags sit on top of the stage so a stage can never hide trouble: Needs you, Stuck, Slow, Paused. A stuck row's second line gives the stopped piece's own reason, clipped to two lines; the drawer shows it in full beside the piece, labeled "Stopped after a problem", "Stopped making progress" or "Stopped and needs a look" instead of a bare "Stopped".

**Since you last looked.** A first visit records the time and shows nothing. Coming back after more than a minute away starts a new visit, unless a digest is still unread; "Mark as read" starts again from now. "Added" counts features whose first piece was created after the mark (the hub's `started` list), so it never claims work began.

**The scorecard.** Finished in the last 7 days, with the week before and four weekly bars. Typical time to finish (median, and the usual range). Features waiting on you, with the oldest wait. Worked first try, as a count of finished features whose every piece passed on its first attempt. Cost per finished feature averages the implementation attempts and reviews of every counted piece of features finished in the last 28 days. A race counts its winning copy. If any piece finished earlier, lacks a run or has incomplete cost records in the window, the average is unknown. Only estimates for those pieces mark the average as estimated. All-work spending includes planning, ongoing work and canceled tasks. Older hubs that divide that total by the finished count show “All spend per finished feature”.

**Projects.** One row per project, the ones that need the owner first, each with a health word and the hub's reason. Health: for a managed project, its own features waiting for the owner come first ("1 feature is waiting for you."); then a failing build, a failed production deployment (from GitHub's deployment records for any host, or from Vercel when a linked project has a token; "The latest deployment to cloudflare-production failed."), a chat waiting for an answer or an overdue renewal needs you ("Audit" was due 4 days ago.); a production deployment in a state Yardmaster does not recognize, a renewal within 3 days or a pull request waiting more than 3 days is at risk; anything connected with nothing wrong is on track. A project whose only signal is a renewal not due soon reads "Not connected" with "Nothing due soon. Nothing else is connected." A monthly or yearly renewal rolls to its next date and is never overdue; a one-time one can be. The drawer labels an overdue renewal "Overdue". Shared renewals that are overdue are their own line under Needs you on the home; ones due within 3 days are under Worth a look; the hub sends both lists in the overview. Managed projects are scanned in the background after they are first listed, one at a time, so the first overview answers at once; until then the stack says the folder has not been scanned yet, and a folder that cannot be scanned stays listed with no stack. Its scan is tried again the next time the list is read (once each time, never in a loop), unless the folder is gone; "Scan again" scans it at once and says why when it fails. The drawer shows the folder from the home folder ("Folder ~/dev/recipe-notes"), never the absolute path, and so do folder suggestions in Add project. A row's deployment signal reads "Failed 3 hours ago on Cloudflare (cloudflare-production): Fix the header", the title linking to the deployment; only production is called live, so a working preview reads "Ready 1 hour ago on Vercel (Preview)", and a deploy left deploying for over a day reads "Never finished". The drawer shows the deciding deployment once at the top with "From GitHub's deployment records." or "From Vercel." (and a note when Vercel could not be read), the other production environments of a monorepo and the recent deployments, each list under its own heading, with the one shown at the top marked "Shown above" in the history. On a phone a deployment's link in the drawer is a 40px target, and nothing in the drawer is wider than the screen: a long setting name scrolls inside its own box. Vercel shows as optional under Connections. Connections, and the drawer's notes on what is turned off, lead with a plain sentence, give the exact command in a code block with a copy button, and keep setting names behind "Details". A refused folder says which places are allowed and that more can be allowed in settings, with the setting name behind "Details".

**Offline and errors.** While the hub does not answer, Features and Projects show one band, "Your hub has stopped answering", which says Yardmaster may have stopped on this computer, that the page shows your last saved board, and how to start it, with the technical detail behind "Details"; Work keeps the hub's own words. A paired device shows the same band in every view: it names the hub computer ("studio.local is offline"), says what may be wrong, and gives the time of the board shown ("Not live: this is your board as of ..."). It never says "this computer". Every action that changes work is off, "New AI task" included. While offline, a section whose read fails (renewals, connections, the project drawer) says nothing more; once the hub answers the page reads again and a section that still fails says so. A drawing error, in the page or in a dialog, shows a calm message with "Reload" under the top bar instead of a blank page; another address (Back, a tab) draws the page again, and "Reload" opens Overview so an address that crashes cannot loop.

**Touch and keyboard.** Below 640px, small buttons, tabs, panel close buttons, "Cancel task" and "Remove project", the code block's copy button, the theme switch, the tab scroll arrows, the skip link and the sheet's grab handle are at least 40px; a link that leads its own line (Since you last looked, project and renewal lines) makes that line a 40px row, and a glossary word that is a whole label (a section heading such as "Build" or "Stack") is 40px. No box reaches over the line above or below. Desktop sizes are unchanged. A tab pressed with a pointer shows no focus ring; keyboard focus keeps Arc's ring (the root carries `data-input="pointer"` or `"keyboard"`). The ? help lists Enter (open the focused row) and Escape. After J or K moves an open panel to another feature or project, Escape returns focus to that row. The top bar says "Checking every 10 seconds" when the live stream is quiet.

**How it was verified.** Component tests (Vitest and Testing Library) for every rule above, including moving a piece both ways, the last piece, and to a new feature. Glossary words inside sentences keep their text size on phones; the minimum target size applies to standalone controls. Rendered in a cloud browser at 390, 768, 1024 and 1440 in light and dark against a seeded sandbox hub. GitHub, Vercel and chat connected states were not rendered and are covered by component tests only.

## 0.9.10: retry with a note

**What changed.** In Needs you, choose "Add a note" to open and focus the optional "Note for the next attempt" box. "Remove note" clears and folds it. An existing draft opens the box automatically. The box is always open at the top of a stopped, failed or canceled task's detail. "Try again" makes one hub call, `task.control` retry, carrying the note when the box has text. The hub applies the restart and the note in one transaction, so there is no partial state for the page to manage: a failed call leaves the task as it was, the error shows beside the button, and the note stays in its box. The 0.9.9 line "try it again, then send guidance here once it is queued" is gone. A native handoff gets no box (the hub refuses notes for it, as it refuses redirects) and keeps its native client instructions.

- The box shares its draft with the task's guidance box (`guide:<id>`), so the row and the detail show and send the same text, and words typed while the call is out are still there when the task comes back queued. A finished call clears only the revision it sent.
- A task stopped for the owner no longer shows a separate "Guidance for the next attempt" box beside "Try again". On the hub, a redirect of a `needs_human` task now goes through the same retry with a note, so answers in Needs you, `ym tell` and the box all apply guidance the same way.
- R focuses the note box in an open stopped task, as it does the answer and guidance boxes.
- Finished recently: under a minute an age reads "just now" instead of a seconds count that only moved every 30 seconds, and "ready ... ago" on a ready row follows the same rule. Places that tick every second (the data age in the top bar, agent connections) keep their seconds.
- Finished recently also lists recently canceled tasks, said as canceled, newest first, from a new additive `recentCanceled` field on `board.status`. `recentDone` still holds merged work only, so an older page never shows a canceled task as finished. An older hub sends no `recentCanceled`, and the page shows finished work as before.

**Tests.** "Try again" with and without a note is exactly one call; the draft revision rule; the error in place with the note kept; a native handoff shows no box and retries without a note; a double press while the call is out makes one call; the button stays off after success until the board shows the task queued; it is off while the hub is offline.

## Iteration 4: Arc (0.9.9)

**Evidence.** An audit of the 0.9.7 page (34 rendered captures against two sandbox hubs) found it misread state in ways that matter: a paused project looked idle and running, a stopped hub looked live, "Live" stayed green behind a buffering proxy while nothing updated, an agent's question had no answer box, Heads up printed one sentence per queued task, Needs you had three different counts, housekeeping cards outranked the work, failure reasons could be empty, phones buried the work list under a tall pinned header, and the first Tab stop was "Pause". The owner asked for the dashboard to be redone with Arc UI, simpler and smoother, keeping the look calm rather than new for its own sake.

**Direction.** One column that answers "does anything need me, and what is running", in reading order, with honest connection state above everything. Built from Arc UI's free components so controls, overlays, motion and both themes come from one system.

**Architecture.**
- Source in `dashboard/` (React, TypeScript, Vite, shadcn with the `@uiarc` registry). `npm run build:dashboard` writes one self-contained `src/dashboard/index.html`: script, styles and the Latin subsets of Geist and Inter are inlined. The hub, the binary and the package serve that file as before. It makes no request to any origin but the hub.
- The hub sends a Content-Security-Policy with the sha256 of the page's script (no `'unsafe-inline'` for scripts), `font-src data:`, `connect-src 'self'`, `frame-ancestors 'none'`. Styles keep `'unsafe-inline'` because overlays add a style element at runtime.
- The API and stream are unchanged. `board.status` gained additive fields: `pausedProjects`, `paused.since`, attention `kind` and `question`, active `asking`, warning `kind` and `detail`, and a `native` flag on attention and active rows.
- `asking` comes from the whole message. The activity line (`last_activity`) keeps a message's first 240 characters, and a question usually comes last, so the worker checks the whole message with the watchdog's own test and sends the question's last 300 characters (or '') as an optional `asking` field on `run.update`. The hub keeps it beside the run. Every way a run ends (its worker, exit confirmation, recovery, an owner's attestation) goes through one run update in the coordinator, which forgets the question there, and an ended run reports no question even when a late report from its worker arrives. Workers from before 0.9.9 send no `asking`; for them the hub reads the activity line as before.
- The page's bundled code and fonts keep their notices: the hub serves `THIRD_PARTY_NOTICES.md` as plain text at `/licenses` (no key needed, like the page itself), the Hub tab links to it, and `ym licenses` prints the same file from the package, the binary or a source checkout.

**What changed.**
- Top bar: product name, the project (a switcher only with several), the live status, spend today against budget, Pause (asks beside the button; not offered while paused), the theme switch, keyboard help and Add work. It scrolls away on phones.
- State band, when it applies: the hub stopped answering (actions off, machines say "last reported"), live updates not arriving (the data's age, polled every 10 seconds), work paused (who and since when, with Resume).
- The status sentence is the only h1. Tabs: Work, Activity, Hub.
- Work, in order: Needs you (an answer box for an eligible question, native client instructions for a question on a native handoff, "Approve and merge" for approvals, and "Try again" and "Cancel task" for stopped or failed work, with an optional "Add a note" action), Heads up (warnings folded by kind), Working (phase, agent, activity, elapsed time that ticks, cost against budget), Queued (one line with the next task and the shared reason; the full list folds open), Finished recently.
- One primary button per surface: the first available Needs you action, or Add work when no decision can be made from the page.
- A task opens in a drawer beside the page, or a bottom sheet below 640px, with its decision at the top and three panels: Change (allowed files and the diff; long lines scroll inside each file), What happened (the agent's summary, its activity log, history), Details (facts, the full request, the `git diff` command, device evidence). The chosen panel is kept per task. Routes are in the fragment (`#/work/task/<id>`), so reload and back keep it open.
- Add work is a dialog; its result (queued, already queued, refused) shows in the dialog.
- Hub: spend against the daily budget, machines, agent connections with the `ym connect all` command, cleanup with an in-place confirmation.
- Light and dark themes follow the system until the owner picks one; `?theme=light|dark` forces one.
- Guidance is its own box and its own call (`task.control` redirect), available for queued, running, verifying and needs-human tasks without a native handoff. Its help text says when the agent reads it. Answers in Needs you use the same call and follow the same rule. For a native handoff, make the change in the native client, then take the task again by ID and resubmit.
- Keyboard: J and K move through the work (with a task open they move the open task), A twice approves (a held key never does), R focuses the open task's answer or guidance box when available, N opens Add work, ? lists the keys, Escape closes overlays and returns focus.

**Live, stale, offline.** Live only while bytes arrive on the stream (a keepalive counts) and the last board read worked. After 5 seconds of silence the stream is dropped and reopened, the top bar shows the data's age, and the board is read every 10 seconds. When a board read fails the page is offline, whatever the stream does, since keepalives prove the connection and not the board: the last board stays, marked as old, the band gives the hub's error, buttons that change work are disabled, and the board is read every 10 seconds until a read works.

**A request changes only what it was started for.** A completion may change the exact thing it was started for and does nothing once that thing has been replaced. Each place that applies it:

- Drafts. An answer, guidance or retry note box has one draft per task and box, shared by the row and the task's detail, so whichever is sent carries the latest edit. Every edit is a new revision; a send that finishes clears the box only if it still holds the revision that was sent, so words typed on either surface while the send was out stay. Add work keeps its request the same way.
- The change. Each read belongs to the version (status, saved commit, attempt) it asked about. Showing a version, from the cache or by reading it, makes any read still out for another version obsolete, so a late answer is dropped and is never stored or shown as another version. A task the merge train returns to ready shows the change already read. While a running task's change is in view it is read again every 10 seconds, updating the same file boxes so the scroll position stays. A failed read is shown with "Read the change again" and is not kept as the change.
- Buttons. A button's pending, done and error state belongs to its latest press. A task or agent record opened in the side panel starts with its own buttons, so an action still out for the one shown before never reports on it.
- Snapshots, the open task and the feed. Board reads for a project the owner has left are dropped; a task read answers only while that task is open; only the latest feed read answers, and events the stream delivered while it was out are kept.

Closing Add work, the keyboard help or a task puts focus back on what opened it (or on the task's row, or the page, when that is gone).

**Contracts kept.** One row per task with a short name, plain phase, cleaned activity, time and cost; approval counted once and offered where asked; two-press keyboard approval that ignores a held key; drafts, caret and focus across live updates; the chosen panel per task; a change read once per task version and never shown next to a newer version; the allowed-files repair; connection records named literally, stop offered only when the hub reports it and checked again at the click; unconfirmed exits kept in the default view; device evidence as three separate answers; an expired key clears itself without a reload loop; one serialized snapshot pair with one trailing refresh; fallback polling that stops while live and pauses while hidden.

**Dropped.** The work-list filter (`/`): the queue folds to one line and the remaining lists are short. The stage track and stage counts: the section a task is in says the same thing.

**Known limits.**
- The page stores nothing in `sessionStorage`; its settings (access key, project, theme) are in `localStorage`.

**Verification.** Component and behavior tests run with Vitest in jsdom (`npm run test:dashboard`); hub-side tests check the build has no external origin and that the served policy matches the page's script (`test/dashboard.test.ts`). Rendered in a cloud browser at 390, 768, 1024 and 1440 px, light and dark, against two sandbox hubs run from source: one project paused with nothing queued and no agent connected, and `ym demo` with the mock agent (a question, approvals, a failure that gives its real reason, a stuck loop, 22 queued tasks). The hub was stopped with the page open and restarted to check the offline band and recovery. A quick tunnel holds back the event stream, so those captures show the honest "Not live" state; live updates are proven by the store tests instead.

## Iteration 3: console (0.9.2)

**Evidence.** The owner opened the departure-board build and said it "looks the same" as the old dashboard. The structure had changed, but the colors, header, type and cards had not, so at a glance nothing had. Three rendered directions were shown (Console, Tracks, Briefing); the owner picked Console.

**Direction.** A three-pane operator console, dark, with no page scrolling on wide screens. The list stays in place while the right pane switches between the hub overview and the selected task, so reading one task after another is J, J, J rather than open, close, open.

**What changed.**
- Left rail: brand, project, stage counts, machines, today's spend, pause and the live indicator.
- Middle: the work list. Groups: Needs you (stopped work), In progress (closest to merging first), Up next, Finished. A filter matches task names, agents and ids.
- Right: the overview (status sentence, Needs you with its buttons, heads up, what just happened, cleanup, agents and connections), or the selected task.
- Task: status pill and stage track, the facts that decide the next click (agent, time, cost, attempt, reviews), the actions, then tabs. The default tab follows the state: Changes once there is a change or the task was stopped, Activity while it runs or is checked, Request while it waits. The chosen tab is kept per task across refreshes.
- Changes reads `task.diff`: per-file added and removed counts, then the patch with additions and removals marked. The committed artifact is shown once it exists, so what the owner reads is what approval merges. Before that, the working copy is shown, with a note that it can still change and that new files appear once saved.
- Narrow screens: one column in the order status, Needs you, the list, then history and housekeeping. A task opens as a full-screen dialog with the same tabs.

**Contracts kept.** Every behavior covered by the iteration 2 tests stays: one row per task, approval counted once, approve from Needs you, folded connections that open on trouble, the allowed-files editor, kept drafts, log position and focus across refreshes, the feed toggle, registry rules and owner-only RPCs.

## Iteration 2: departure board (0.9.2)

### Evidence

The first real task run through a private hub (one repository, one task at a time, approval before integration) showed what the owner actually met:

- The first screen was two cards for agents that were only installed, with registry vocabulary (managed, observed, unconnected, fresh) above everything else. The one running task sat below them.
- The task's name was 200 characters of its request, and its activity line was a shell command prefixed by the worktree path, so the visible part of both was noise.
- A row had no elapsed time, no phase inside its stage (setup, coding, checks, review) and no cost against its budget.
- "Approve and merge" was missing from the "Needs you" banner. The banner's items carry their reason as `why`, and the approve action looked for `attention`.
- The attempt was rejected for changing derived files outside its declared list. Nothing on the page could allow them; it took a raw API call.

### Direction

Hypothesis: an owner supervising a handful of tasks should be able to answer "what is happening, does anything wait on me, what did it cost" from one sentence and one row per task, without reading connection diagnostics. Putting the stage on each row, rather than giving each stage a column, keeps that true at any width and with one task or twenty.

1. **Departure board (selected).** A plain status sentence, then "Needs you", then one list of tasks. Each row carries its status and phase, a short name, who is working, a five-stop stage track, time and cost against budget. The five stages keep their counts in a compact line above the list. Connection records fold into "Agents and connections", which opens itself once when a record is stale or the registry cannot refresh. Activity, machines and cleanup sit in a side rail. Wrong if the core job becomes comparing many machines, or if stage throughput matters more than individual tasks.
2. **Refined five-column board (rejected).** Keep a column per stage and polish the cards. With one or a few tasks, four of five columns are empty, the cards are narrow, and below 1000px it already collapsed into a list. It answers "how many are in each stage", which the count line now does in one row.

The owner's earlier override stood until iteration 4 replaced it: one framework-free HTML file, no external assets, native `button`, `dialog`, `details`, `select` and form controls; no component library is used for this utility surface. Both color schemes are authored (`prefers-color-scheme`), and every text and background pair is checked against WCAG AA in the rendered page.

### What changed

- **Status sentence.** "1 task in progress. Nothing needs you." A task waiting for approval is counted once, as needing the owner.
- **Rows.** Ordered nearest-to-merging first, then waiting, then finished. The phase comes from the latest run (`prepare`, `setup`, `route`, `agent`, `collect`, `verify`, `review_wait`, `review`); unknown phases show nothing.
- **Short names.** `taskTitle()` (first sentence, at most 96 characters) names new tasks from `ym add` and the dashboard; the page applies the same rule to titles stored by older versions. The full request stays in the task and in its detail.
- **Readable activity.** New activity lines drop the "cd into the worktree" prefix and the worktree path before they are clipped. The page also tidies lines written by older versions.
- **Task detail.** Status and phase, the five stages, then agent, time, cost against budget, attempt and files. Below: files changed so far, the full request, guidance, the activity log, history and technical details (branch, artifact SHA, working copy, and a `git diff` command for the exact change). Opened sections, the log's scroll position and unsent text survive the snapshot refreshes that rebuild the detail.
- **Allowed files.** When work is stopped for changing files outside its list, the detail names those files, adds them to the list in one click, and saves through `task.setScope`. The owner then chooses "Try again". A running attempt keeps the list it started with, so while one is in flight files can be added to the list but not removed.
- **Approval.** "Approve and merge" appears in the "Needs you" banner as well as in the detail.
- **Activity feed.** The latest eight events, with older ones opened in place by a button instead of a scroll box inside the page.

### Contracts added

`board.status` rows gain `budget`, `attempt`, `maxAttempts`, `phase`, `createdAt`, `startedAt`, `readyAt` and `needsApproval`. All are optional to the page, which still renders against a hub that omits them. `task.setScope({id, scope, by})` is owner-only (paired workers are refused like any unlisted method), normalizes and de-duplicates patterns, refuses finished and canceled tasks, refuses to take files away from an attempt in flight (its list is what keeps overlapping tasks from starting), clears the request identity like any request edit, and records an event.

Kept from iteration 1: every owner action (add, retry, approve, cancel, redirect, pause, resume, cleanup), the registry's literal states and unknown signals, stop gated on `capabilities.requestStop` and rechecked at click time, serialized refreshes with one trailing refresh per burst, stale-snapshot handling, focus containment and restoration in dialogs, and no pairing controls.

### Verification

`node --test test/dashboard.test.ts` runs the page's real script against a small DOM fixture, with tests for row content and order, the status sentence, approval from the banner, folded connections, detail sections surviving refresh, and the allowed-files flow. Unit tests cover `taskTitle`, `activityText`, the new board fields and `task.setScope`.

Rendered evidence is in `design-verification/dashboard/`: `desktop.png`, `mobile-390.png`, `console.json`, `geometry.json` and `rendered-checks.json`, plus dialog, dark-scheme and 390px captures. It was captured in a hosted Chromium against a disposable fixture hub with invented data through an ephemeral tunnel; no personal hub, key or repository was exposed. The checks cover no horizontal overflow at 1440px and exactly 390px in every state, keyboard open, focus containment and return, contrast in both schemes, reduced motion and console output. Two limits: the capture browser cannot emulate operating-system settings, so the dark and reduced-motion captures force those media rules on rather than toggling the setting; and no screen reader was run.

### Still open

- Review runs do not record their effort, so the detail cannot show whether a review ran at the configured floor.
- A redirect is also stored as a repository lesson, which is more durable than a one-off instruction usually deserves.
- The detail lists changed files and gives a diff command; it does not render the diff. (Resolved in iteration 3: the Changes tab shows the diff.)

## Iteration 1: registry and task detail (0.9.0)

The dashboard serves one trusted owner from their personal hub. Its reader wants to find a blocker, understand which connected agent owns work, inspect that exact task, and request a supported stop. Machines advertise installed clients; that alone is not evidence of a running agent. The 2026-11-07 audit screenshots (kept outside this repository) showed a useful task board with incomplete process visibility and unverified dialog keyboard behavior.

### Direction and acceptance

Two bounded directions were considered before implementation:

1. **Task-first control view (selected).** Keep attention and the five existing task stages. Add a compact, readable registry above the task board; disclose detailed process facts in the same native detail dialog. This fits an owner checking a few machines, preserves task actions, and avoids making unknown telemetry dominate the first screen. Needs registry identity/capabilities and exact task ids. Risk: large inventories become long; current/history filtering and compact rows contain that. Wrong if the core job becomes managing hundreds of simultaneous machines.
2. **Machine-first fleet table (rejected).** Group processes under machines with model, effort, PID, phase and cache columns. Better for a fleet operator comparing machines, but sparse native signals would produce a wide table of unknowns. Mobile would require another layout and the owner's next task action would be buried. Needs reliable machine grouping and much richer telemetry. Wrong for this small personal hub and current evidence.

Hypothesis: retaining attention-first task actions while placing truthful current-agent summaries immediately above work will let the owner identify an agent's state and reach its exact task without interpreting installation inventory or fabricated progress. A two-step path (Inspect agent → Open task) exposes process context without cluttering the board.

Acceptance contract: preserve add/retry/approve/cancel/redirect/pause/resume/cleanup/feed/project flows; fetch `registry.list` from the authenticated same-origin RPC; show managed/observed/stale/unconnected and freshness literally; expose unknown model/effort/phase/PID/cache in detail; gate stop on `capabilities.requestStop`; never claim stop acknowledgment from a successful request. Coalesce SSE refreshes, serialize refresh requests, ignore old-project responses, and preserve form drafts/selection/focus. Detail is a labelled native modal dialog with Escape, focus containment and restoration. Desktop and exact 390px viewports must remain legible without horizontal overflow, with visible focus and reduced motion. Errors must preserve the last snapshot and show its age, plus a retry/setup path. No external assets, telemetry, inference, or owner-hub connection.

The frozen machine contract is `design-verification/dashboard/acceptance-contract.json`. The contract and rendered artifacts are evidence, not release approval; the final verification and delivery gates still apply.

### Components and scope

The owner's explicit override preserves the framework-free single HTML file with no component library. Native `button`, labelled `select`, `details`, `dialog`, `fieldset` and form controls provide semantics and keyboard mechanics; source-owned layout/CSS supplies composition. Adding libraries would increase runtime and dependency cost without solving an unmet interaction need. No framework, CDN, external asset, or new dependency is introduced. Existing small lamp/meter motion has reduced-motion fallbacks; no new animation is needed.

### Data and interaction contracts

`board.status({projectId: null|string})` remains the source for task actions, supervision, machines, spend and setup. `registry.list({})` covers all projects; a selected project passes `{projectId}` (not null, because the registry schema accepts an optional string). Each refresh reads those two endpoints concurrently; refreshes themselves serialize, with one trailing 250ms refresh for an SSE burst. The existing 10-second fallback snapshot and 2-second open-task log refresh remain. Log requests do not overlap; late logs and late detail/project responses are discarded. DOM fixture tests exercise these behaviors without a live hub.

Current connections exclude completed run history, retain stale sessions/runs and unconnected machine advertisements, and never infer that installation means connection. "Include recent runs" includes the registry's bounded run history. The snapshot receipt age, heartbeat age/freshness, truncation limits and unknown-signal coverage are explicit. An API failure retains the previous snapshot, labels its age, and suppresses stop buttons until the registry recovers. Stream reconnect status remains separate from successful snapshot reads. Unknown model/phase/effort/PID/cache values are visible in Inspect. Process identity and exact task ids stay linked; a task's artifact SHA is shown when supplied.

The task detail uses a native labelled `<dialog>` to provide browser modal semantics, background inertness, focus containment and Escape. The close handler restores the trigger by node or stable focus key after a refresh, with a top-level fallback. Guidance drafts live only in page memory per task, including caret selection; refresh snapshots preserve the most recent edits made while a request is pending. Add-work fields are not rebuilt by snapshot refresh. A successful redirect clears that task's submitted draft. Form controls are labelled; size choices remain a native fieldset/radio group.

`capabilities.requestStop` is rechecked via a fresh registry read when clicked. The control calls the existing task-scoped `task.control({id,action:'stop',by:'dashboard'})`; it does not kill a selected PID or promise native stop. Registry entries lacking capability do not get stop controls. Cancellation retains its existing two-click guard; retry, approve, redirect, pause, resume, cleanup, add work and event inspection remain. Pause-and-stop and request-stop acknowledgments explicitly say a stop was requested; later state is required to establish completion.

Pairing UI is deliberately deferred to keep this iteration bounded. `fleet.invite({projectId})`, `fleet.devices({})` and `fleet.revoke({id,invitation?})` are known owner RPCs, but this dashboard does not invoke them or claim paired-device configuration. It never automatically creates an invitation or stores a pairing code in the DOM. A future pairing control must create only on explicit click, require a selected project, display the returned secret once in a short-lived modal, clear it on close/expiry/visibility loss, and show metadata-only inventory/revocation. Remote private transport still requires separate configuration.

Remaining backend contracts: request-stop capability and mutation are separate requests; there is a read/mutation race because task.control has no expected run/generation field. The backend must remain authoritative about current ownership and stop semantics. Per-record acknowledgment/exit, native stop, attested effective phase/effort, native model identity, activity timestamps and cache counters cannot be manufactured in the UI. Registry read freshness is a heartbeat projection, not OS liveness. Rich accepted check/review evidence needs a typed backend contract before the UI can promise it. Fleet inventory metadata is not connection or transport health.

### Verification handoff

Deterministic checks execute actual dashboard JavaScript with a limited DOM/RPC fixture (`node --test test/dashboard.test.ts`). They verify controls, source data, refresh ordering and draft/focus preservation; they do not prove CSS layout or native keyboard behavior.

Rendered evidence is saved in two directories:

- `design-verification/dashboard/` contains the frozen contract, desktop/390px/dialog/error PNGs and console/geometry assertions for managed/observed/stale/unconnected states, Enter/Tab/Escape focus, SSE guidance/caret preservation, reduced motion and stale-registry handling. Explicit boundary wrapping fixes an observed native-dialog focus escape.
- `design-verification/real-hub/` binds the tested server to `22f76b8` and its source-tree object, and the dashboard bytes by sha256. Two actual `ym mcp` child processes use stdio SDK clients and real Hub HTTP. Browserbase verifies empty onboarding and zero counts, two-project isolation, 1440/390px rendering, dialog keyboard/focus, accessible labels and the explicit coding/checks/review pause policy. Sessions render as observed, with unknown model/process details.

The real HTTP 401 case removes the saved owner key and private controls. A separate auth-only stage passes; the combined-flow reload timeout is retained as a harness diagnostic and never counted as a passing check. No physical screen reader, installed editor window, native coding model or provider cache hit was tested by this browser fixture.

All browser work used disposable homes/repos, fake names and a narrowly scoped ephemeral tunnel, with no personal hub or installed settings changes. Both MCP clients, fixture hubs, tunnels and Browserbase sessions were closed. Release approval still requires the independent review, full verification and delivery gates.

Inspect facts include bounded persisted utility-child records (command basename, registration state and PID), without inferring OS liveness. Passive sessions keep unknown child information. Empty station counts explicitly display zero, rather than map callback indexes.

## T3 overview

Run `ym dashboard --open` and select **T3 overview**. It uses the existing owner access key.
Follow **Open in T3** to message an agent or manage a thread in T3.

Place a version 1 snapshot at `~/.yardmaster/t3-overview.json` (under `YARDMASTER_HOME` if set).
Use a regular file owned by the hub user, with mode 0600 or stricter. Keep it under 1 MiB.

- `projects` lists the allowed `id` and `title` of each T3 project.
- `threads` stores `id`, `projectId`, `title`, `link`, `runState`, `settled`, `pinned`,
  `updatedAt`, and `openPullRequestCount` from the T3 metadata export.
- `nextActions` stores one owner annotation per `threadId`, with a `state` of `working`, `blocked`, `done`,
  `follow-up`, or `unknown`. Add `goal`, `priority`, `owner`, `nextAction`, `blocker`, `recommendation`,
  `evidence`, and `verifiedAt` as needed. Use ISO 8601 times for `generatedAt`, `updatedAt`, and `verifiedAt`.

Export the thread metadata from T3, replace the private file, and select **Read snapshot**.
Yardmaster reads the file because the T3 CLI can resolve an unknown project ID as a workspace path.
A snapshot older than 30 minutes, or one shown after a read fails, is marked stale.
A thread without an annotation shows Unknown. A settled working or blocked thread shows Follow-up.
A Done annotation stays Done unless it has an open blocker.

Keep messages, commands, access keys, and credentials out of the snapshot.
