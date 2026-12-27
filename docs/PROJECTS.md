# Projects

The **Overview** and **Project Workspace** views give one unified place for every project you care about: whether its build passes, what is open on GitHub, how its last deployment went, live production HTTPS uptime and SSL expiry, its interactive **Stack Map**, which chats and AI tasks are working on it, and what subscriptions renew soon.

Everything is fetched by the hub. The dashboard only talks to the hub, over owner-only API calls (`portfolio.*`); paired worker machines are refused. Tokens stay on the hub and are never sent to the page or written to the log. Background sync is read-only; explicit owner-initiated actions on GitHub are limited to **Rerun failed jobs** (`portfolio.rerunWorkflow`) and confirmed **Squash & merge** on pull requests (`portfolio.mergePullRequest`).

### Subscription detection, uptime, and capacity
- **Auto-detect subscriptions** (`portfolio.detectRenewals`) inspects detected project stacks, monorepo `package.json` files, `.env*` **key names only** (secret values are never read or returned), local MCP/shell config names, and custom domains. Custom domains query public RDAP (`rdap.org`) for real expiration dates and registrars. Dismissed suggestions are stored locally in SQLite (`portfolio.dismissDetected` / `portfolio.resetDismissed`).
- **CSV recurring-charge import** parses exported bank/credit-card CSV files 100% locally inside the browser; raw statements are never uploaded to the hub or any external service.
- **Uptime & SSL** (`portfolio.uptime`) probes detected custom domains over HTTPS for HTTP status, latency, and TLS certificate expiration (cached for 2 minutes).
- **Machine capacity** (`portfolio.capacity`) reads local CPU load and memory usage (using `memory_pressure` on macOS) and optionally probes a remote Linux CI runner over SSH when `YARDMASTER_REMOTE_CI_HOST` (or `DEV_CI_HOST`) is configured. When that host is the hub's own computer, it is listed once.

## Which projects are listed

- **Every project Yardmaster manages** appears automatically, with its GitHub repository read from the folder's `origin`
  remote. Its folder is scanned for its stack in the background after it is first listed, one project at a time and
  never while a request waits, so the first overview answers at once; until then it reads "No stack detected yet". A
  folder that cannot be scanned (gone, not readable, anything else) leaves the project listed with no stack
  and the reason; **Scan folder** tries at once. Removing one only hides it from Projects; add its folder again to bring it back with its
  links and renewals. Its renewals keep it as their project meanwhile, listed as "A hidden project", and editing one
  keeps that.
- **Watch-only projects** can be added by local folder or by GitHub repository (`owner/name` or a github.com address).
  You can rename them, change the linked repository or Vercel project, and remove them. Renewals of a removed project
  stay, marked as shared.
- **Discover** suggests child folders of your project folders that look like projects (they hold `.git`, `package.json`,
  `pyproject.toml`, `Cargo.toml` or `go.mod`), and, when GitHub is connected, your 50 most recently pushed repositories.
  A project folder Yardmaster is not allowed to read (macOS asks before an app reads Desktop or Documents) is skipped
  and named, as `~/Documents`, so the others are still suggested.
- **Folders on the page** are shown from your home folder, as `~/dev/site` (a folder outside it shows only its name).
  The hub keeps the real path for its own use; the page never shows it. Choosing a suggested folder fills in the same
  short form, which the hub reads as your home folder.

### Allowed folders

A folder can only be added when it is inside one of these, after following every symbolic link to where it really is:

- `~/dev`, `~/Developer`, `~/Desktop` and `~/Documents`;
- the folder of any project Yardmaster manages;
- folders you list under `portfolio.roots` in `~/.yardmaster/config.json`.

A link inside an allowed folder that points somewhere else is refused, and so is anything that is not a folder. Error
messages never repeat the path you sent, and a filesystem error never reaches the page in the system's own words (they
name absolute paths); it becomes a plain sentence.

Files read from a project folder (`package.json` files and `.vercel/project.json`) are opened without following a link
and without waiting on a pipe or device, must be regular files, and are read only up to 2 MB; anything else is listed as
unreadable instead. A broken `.vercel/project.json` only means the folder has no Vercel link.

## What each signal means, and its limits

| Signal | Meaning | Limits |
| --- | --- | --- |
| **Build** | The latest run of each active GitHub Actions workflow on the default branch. "Recent builds passed" only when every active workflow's latest run passed. | Pull request runs and other branches are ignored. A workflow with no recent run makes coverage incomplete, so it never shows as passing. Only Actions is read, not other CI. |
| **Issues** | Count of open issues and the 50 most recently updated, with labels. | Pull requests are not counted as issues. |
| **Pull requests** | Open pull requests (up to 100, newest activity first) with draft flag, review decision and the combined check state of the latest commit. "Waiting for review" means not a draft and either GitHub says a review is required or a reviewer was requested. | The wait is counted from when the pull request was opened, not from when it was marked ready. |
| **Workflow runs** | The 10 most recent runs on any branch. | |
| **Deployments** | The latest production deployment and the 10 most recent deployments, from GitHub's deployment records for any host (Vercel, Cloudflare, Netlify, GitHub Pages or a deploy workflow), or from Vercel's API for a linked Vercel project when a Vercel token is set. See [Deployments](#deployments). | Only hosts that record deployments on GitHub show up without a token: Vercel's GitHub app does, and so does a workflow job with `environment:`. The 20 newest records are read, plus the newest records of any production environment missing from them. Read when you open the page or refresh; webhooks are not used. |
| **Stack** | Services found in the project folder (frameworks, databases, payment and email services, hosting such as Vercel from `vercel.json` or Cloudflare from `wrangler.toml`, `wrangler.json` or `wrangler.jsonc`) with the file that proved each one. | Reads up to 3 folders deep and about 600 folders, skips `node_modules`, build output, examples and fixtures, never follows links, and never runs anything. Projects added by repository only have no stack. Rescan after big changes. |
| **Chats** | Codex and T3 Code chats matched to the project (see below). | Off until you turn it on. |
| **Renewals** | Subscriptions and bills you enter. Monthly and yearly ones roll to their next date once the saved date passes, so they are never overdue; the saved date is kept as entered. A one-time renewal whose date has passed is overdue. A per-month total is shown for each currency (yearly ones count as a twelfth). | Amounts are not converted between currencies. |

GitHub and Vercel answers are kept for five minutes, and an open page reads again every five minutes, so background
reads ask GitHub about each linked repository at most 12 times an hour. Each read costs 3 REST calls (the default
branch's runs, the workflow list and the 10 most recent runs) and 1 GraphQL query, which carries issues, pull requests,
the 20 newest deployment records and the first 100 of the repository's environments, so deployments cost no extra
request. A read costs more in these cases:

- a REST call that meets a GitHub server error or gets no answer is asked once more (GraphQL queries are not);
- the repository has more than 50 open pull requests: one more query for the second page;
- a production environment has no deployment record among the 20 newest (see [Deployments](#deployments)): one more
  query for the newest records of those environments, never more than one per read. An environment that query finds no
  records of is left out of it for an hour;
- GitHub refuses to show deployments or environments and drops the whole repository from its answer: the repository is
  asked again without the refused part (once, or twice when environments were refused and then deployments too). Each
  refused part is remembered for an hour, and reads in that hour leave it out.

At worst one read costs 6 REST calls and 4 GraphQL queries (a refusal and the extra deployments query never happen in
the same read, since that query needs both parts). Over an hour of background reads that is at most 72 REST calls and
36 GraphQL queries per repository, and usually 36 REST calls and 12 queries. GitHub allows 5,000 REST calls an hour
and a separate GraphQL allowance, and Yardmaster's own CI features share both. **Read again** always asks afresh,
forgetting what was remembered for the last hour, and each press costs up to one more read.

A provider read that fails is not kept, so it is asked again on the next read, and it is never shown as healthy. A
GitHub answer that arrived without its deployments (GitHub could not answer that part, or refused it) is kept for five
minutes like any other GitHub answer, so its deployments are asked again after five minutes or on Read again; a refusal
is also remembered for an hour, as above. When GitHub says its request limit is used up, every project shows that with
the reset time GitHub gave, and GitHub is not asked again until that time, even by Read again: at least five minutes, and
never more than an hour. A refusal that is not the request limit (a login without access, for example) pauses nothing.

### Health

Each project gets one label, decided by the first rule that applies:

1. **Needs you**: for a project Yardmaster manages, work of its own waits for you (the features the Features view lists
   under Needs you, waiting for your answer or OK, or stuck: "1 feature is waiting for you."); the latest
   default-branch build failed; the latest production deployment failed ("The latest deployment to
   cloudflare-production failed." from GitHub's records, which name the environment; "The latest live deployment
   failed." from Vercel); a chat is waiting for your answer; or a renewal of this project is overdue. A deployment that
   is still deploying or waiting for approval does not raise the label, and neither does one outside production.
2. **At risk**: the production deployment that decides is in a state Yardmaster does not recognize ("Yardmaster does
   not recognize the state of the latest deployment to Production (SOMETHING_NEW)."), since an unknown state is never
   taken as healthy; a renewal of this project is due within 3 days; or a pull request has waited more than 3 days for
   review. A deployment that never finished (see [Deployments](#deployments)) is the one exception: it raises nothing,
   because a deploy that never reported back says nothing about the live site.
3. **On track**: at least one signal (GitHub, deployments, or chats matched to the project) answered and nothing above
   applies. Anything linked that could not be read is named in the reason ("Nothing needs you in what could be
   checked." and why), including a Vercel read that failed while GitHub's records answered. The reason stays one short
   plain line: it never carries a setting's name or a provider's own error text, which the project panel keeps (a
   setting behind Details).
4. **Unknown** (gray): nothing is connected for the project, or nothing connected could be checked. A project whose only
   signal is a renewal that is not due soon is unknown too ("Nothing due soon. Nothing else is connected."): an overdue
   or soon renewal still raises the label on its own.

The label always comes with a one-sentence reason. Chats that are still being read count as no signal, not as a problem.

On the home screen, projects that need you are listed under **Needs you** and counted in the heading ("1 project needs
you. 2 features in progress"); at-risk projects get short lines under **Worth a look**, after the work in progress. One
rule covers every renewal: overdue needs you. A shared renewal (one not tied to a project) that is overdue is its own
line under **Needs you** and counts in the same number ("1 renewal is overdue"); one due within 3 days is a line under
Worth a look. The hub decides which is which (`PortfolioOverview.sharedRenewals`). A managed project whose own features
are what need you is not repeated as a project line or counted twice, since its features are listed already; anything
else it needs or risks still shows (`OverviewRow.withoutFeatures`).

## Deployments

Deployments need no token beyond your GitHub login. GitHub keeps a record of each deployment of a repository: Vercel's
GitHub app writes one for every production and preview deployment (environments "Production" and "Preview", or
"Production – web" in a monorepo), and so does a GitHub Actions job that names an environment, such as a Cloudflare
deploy with `environment: cloudflare-production`. Yardmaster reads those records with the same GitHub login and in the
same request as issues and pull requests.

**Where they come from**: a project linked to a Vercel project, with a Vercel token set, reads Vercel's API, which adds
the deployment's own page and Vercel's view of its state. Otherwise, or when that read fails, a project with a GitHub
repository reads GitHub's records. The project panel says which ("From GitHub's deployment records." or "From
Vercel."). When a Vercel read failed and GitHub's records are shown instead, the panel says so under the deployments
("Vercel could not be read, so deployments come from GitHub's records." with Vercel's reason, and the setting to fix
behind Details), and the project's reason says that one sentence only. A project with neither a repository nor a working Vercel link says to link a GitHub repository. A
repository with no records says so.

**Production**: an environment is production when its name has "prod" or "production" as a whole word (any case; a word
ends at anything that is not a letter) and no whole word in it is a non-production marker: preview, staging, stage,
preprod or pre-prod, nonprod or non-prod, dev, development, test, testing, qa, uat, e2e, ci, pr, review, demo, beta,
alpha, nightly, integration, int, local, sandbox, canary. Where the host puts the project's name in the environment's
name, only the part that names the kind is read: the part before the dash in Vercel's "Production – web", the part in
brackets in Cloudflare Pages' "web (Preview)", and the last part when " / " separates them ("dev-portal / production").
The kind can also come first with a slash or a plain hyphen, as in "Production / web" and "Production - web", when it is
a word of its own; if both parts name a kind ("Production / staging"), it is not production.
So "Production", "prod", "Production – web", "Production – devtools", "Production / web", "dev-portal / production",
"cloudflare-production" and "prod-eu" are production; "Preview – productivity", "prod-site (Preview)", "web /
preview", "preprod", "non-prod", "uat-prod" and "staging-prod" are not. A plain name whose project part holds a marker
word, such as "dev-tools-production", cannot be told apart from "dev-production", so it is not production: name such
an environment "production", or separate the project's name with " – " or " / ". GitHub Pages' environment,
`github-pages`, is production too: it is the live site. The whole name decides, however long; the page may show it
shortened.

When a repository has several production environments (a monorepo), each one counts by its latest deployment, and the
worst of those that deployed in the last 30 days decides: failed, then a state Yardmaster does not recognize, then
waiting for approval or deploying, then live, then canceled, removed, replaced by a newer one and never finished, which
say nothing bad about the site and so never hide one that is live. The reason names the deciding environment. The panel
shows the deciding deployment at the top, lists the other production environments when there are two or more under
"Other production environments", then the history under "Recent deployments", where the one shown at the top is marked
"Shown above". When no production environment deployed in the last 30 days, the newest production environment's latest
deployment counts, however old.

**Skipped records**: in a monorepo, Vercel's GitHub app records each project a push did not affect as INACTIVE with a
status starting "Skipped" ("Skipped – Not affected"). Nothing was deployed, so such a record is not a deployment: it is
left out, and its environment counts by its last real deployment. An environment with only skipped records counts for
nothing.

**Quiet production in a busy repository**: the 20 newest records can all be previews. Yardmaster also reads the
repository's environments in the same query. GitHub lists every environment that is set up, whether or not anything was
ever deployed to it. When a production environment has no record among the 20 newest, Yardmaster asks once more for the
newest records of those environments. A production environment that query finds no records of (one set up but never
deployed to) is left out of it for an hour, so it does not cost a query on every read; it is asked for again as soon
as a record of it shows up among the newest, and **Read again** asks afresh. That extra query returns 20 records for
all the environments it asks about together, so in a monorepo one busy production environment can fill it; when an
environment known to exist still has no deployment after it, a note says older production deployments could not be
read and the latest one may be missing. The same note shows if the extra query fails; the newest records are still
shown either way.

A refusal of one field inside a record (who created it, say) leaves the record read. Only a record GitHub could not
give at all counts as one that could not be read.

**More than 100 environments**: GitHub lists environments by name, 100 at a time, and Yardmaster reads the first 100. A
repository with an environment per pull request can push "production" past them, so when the list is cut off the
production environments are unknown. The extra query then asks for the production environments among the 100 listed,
for the common names production, Production, prod, Prod, PRODUCTION and github-pages, and for the production form of
each monorepo environment among the newest records ("Production – web" for "Preview – web", "web (Production)" for "web
(Preview)"), still at most one query per read. When no production deployment turns up, the panel and the reason say
"This repository has more environments than Yardmaster reads, so production could not be confirmed." instead of
claiming there is none.

When nothing went to production, the latest deployment is shown with its environment's name and never raises the label;
the panel says "No production environment is recorded" only when GitHub's whole environment list has none, and
otherwise "No production deployment was found in GitHub's recent records."

**States in words**: Live (GitHub's ACTIVE or SUCCESS, Vercel's READY, for a production deployment), Ready (the same
states outside production, such as a preview: only production is called live), Failed (FAILURE, ERROR), Deploying
(IN_PROGRESS, QUEUED, PENDING, and Vercel's BUILDING, QUEUED, INITIALIZING), Waiting for approval (WAITING), Replaced by a
newer one (INACTIVE), Removed (DESTROYED, ABANDONED), Canceled (Vercel's CANCELED, and an INACTIVE record whose latest
status has a word starting with "cancel", such as "Canceled from the Vercel Dashboard" or "Deployment has been
cancelled", as Vercel's GitHub app writes for a deployment canceled in Vercel). A deployment still deploying or waiting more than 24 hours after
it started reads **Never finished**: a deploy that never sent its final status stays that way on GitHub forever. It
ranks below live, so it never hides another production environment's real state, and it does not change the label.
Any other state is shown as "Unrecognized state" with GitHub's or Vercel's own word exactly as sent (the badge and the
reason show the same word), and is never healthy: it puts the
project at risk.

**Where it is hosted** is named only from plain evidence, in this order: an address on a host's own domain
(`vercel.app` is Vercel, `workers.dev` and `pages.dev` are Cloudflare, `netlify.app` is Netlify, `github.io` is GitHub
Pages), the deployment's address first and its log's second; Vercel when Vercel's app made the record; an environment
named for a host as a whole word ("cloudflare-production", "netlify-prod", "Production (Vercel)"); GitHub Pages for the
`github-pages` environment. An address counts by its ending only, so `cloudflare-status.netlify.app` is Netlify.
Otherwise only the environment's name is shown.

**Links**: a deployment's log or page links only to `github.com`, `vercel.com`, `app.netlify.com`,
`dash.cloudflare.com` or an address under `vercel.app` (where Vercel's GitHub app puts its logs); "Open the site"
appears only for a host's own address under `vercel.app`, `workers.dev`, `pages.dev`, `netlify.app` or `github.io`,
never a custom domain. Every link is https, without a user name or password. From Vercel's API, only `vercel.com` pages
and `vercel.app` sites are linked.

**When GitHub refuses**: a fine-grained token without read access to deployments still shows issues, pull requests and
builds; the deployments section then says the login is not allowed to read them. When GitHub drops the whole repository
from its answer over that, the repository is asked once more without deployments. Each refused part is remembered for an
hour, together with any refused earlier, so reads in that hour leave them out and cost one query; Read again asks
afresh. Only a refusal is remembered: another error (GitHub being briefly unavailable, say) is asked again at the next
read. A login refused only the environment list keeps its deployments, without the quiet-production check. An error
inside one record (its creator, say) keeps every other record, and a record without the expected shape is skipped on
its own; the panel then notes "Some deployment records could not be read." When no record could be read at all, the
deployments section says "GitHub's deployment records could not be read." rather than that there are none.

## Connect GitHub

Yardmaster uses the GitHub login you already have, in this order: `YM_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, then the
GitHub CLI (`gh auth login`). Sign in, then restart the hub with `ym hub restart`. The token is sent only to the
GitHub API.

## Connect Vercel (optional)

Not needed for deployments: they come from GitHub's records without it. A token only adds Vercel's own detail for
projects linked to a Vercel project, and the Connections list shows Vercel as optional until one is set.

1. Make a token at vercel.com/account/tokens with access to the teams you want to see.
2. Set it as `YARDMASTER_VERCEL_TOKEN` in the environment the hub starts from, or as `portfolio.vercelToken` in
   `~/.yardmaster/config.json` (the environment wins). Restart the hub with `ym hub restart`.
3. Link each project to a Vercel project (the list comes from your token). A folder with `.vercel/project.json` is linked
   automatically when added.

The token is sent only to `api.vercel.com`, and redirects are refused so it cannot travel further. The Vercel CLI's own
login file is never read.

## Chat reading

Chat reading is **off** by default. To turn it on, add this to `~/.yardmaster/config.json` and reload the page:

```json
{ "portfolio": { "chats": { "enabled": true } } }
```

**What is read**: from Codex (`~/.codex/state_5.sqlite`, or `$CODEX_HOME`) and T3 Code (`~/.t3/userdata/statev2.sqlite`,
or the older `state.sqlite`), for the 200 most recently updated chats that are not archived and are not helper agents:
the chat id, its title (Codex uses the name you gave it, otherwise its title; at most the first line, 80 characters),
when it was last updated, its working folder and that folder's GitHub remote (read from the repository's git config),
whether T3 Code reports a run in progress, a failed run, or a question waiting for you, and for Codex the time its log
file last changed (file metadata only; the log is never opened).

**What is never read**: message text, prompts, previews, tool output or log contents. The databases are opened read-only.

**What a title may contain**: for a Codex chat you have not named, Codex stores the start of your first prompt as its
title, so that title shows up to 80 characters of that prompt. Name the chat in Codex to show your name instead. T3 Code
titles are the thread titles T3 Code shows.

**What the page sees**: only chats matched to a listed project, with id, app, title, state, last update time, the matched
project and a link to open it. Working folders are used for matching on the hub and are not sent. To also see chats that
match no project, set `"includeUnmatched": true` next to `"enabled"`.

**Matching**: a chat belongs to the project with the same GitHub repository; otherwise to the listed project whose folder
most closely contains the chat's folder. Chat titles are not used for matching.

**States**: *needs you* means T3 Code reports a question or approval waiting; *working* means the chat was active
recently (T3 Code reports a run in progress, or the chat changed in the last 90 seconds). It does not prove a task is
running right now. *error* means T3 Code reports the last run failed. Everything else is *idle*.

**How reads stay out of the way**: the T3 Code database can be many gigabytes, so each read runs in a separate,
short-lived Yardmaster process with a 20-second limit, and the hub only ever reads the last result. Reads happen at most
every 15 seconds, and only while a dashboard has asked in the last 2 minutes. After a pause the last result is not shown
as current: the page says chats are loading and asks again a few seconds later. The reader checks
`portfolio.chats.enabled` itself and reads nothing when it is off, whoever started it. If an app's database changes shape, that
app shows "The T3 Code chat database changed shape; update Yardmaster." instead of guessing.

When `~/.yardmaster/t3-overview.json` is present and less than 30 minutes old (see [DASHBOARD.md](DASHBOARD.md)), its goal,
next step, blocker and link are added to the matching T3 Code chat.

## Coming from Project Hub

Project Hub's useful parts now live here; Yardmaster is the place to use them.

**Moved**: the project list (now with remove), stack detection (as a list with evidence), GitHub build health, issues,
pull requests (now with draft, review and check states) and recent runs, deployments (now read from GitHub's records for
any host, so no Vercel token is needed; Vercel's API remains optional), Codex and T3 Code chat activity, and
subscriptions (now "renewals").

**Dropped or deferred**: cloud mode and its Neon database and sign-in; the stack graph; demo and setup scripts; Vercel
webhooks and the Mac chat uploader (deferred); reading the Vercel CLI login; the `gh api` fallback; matching chats by
title prefix; scanning a GitHub-only repository's files for its stack.

**Re-entering your data**: Project Hub's data is not imported automatically.

- Projects: Yardmaster-managed projects are already there. Add the rest with **Add project** by folder or repository
  (Discover lists likely folders). Deployments show from each project's repository; linking a Vercel project is
  optional.
- Renewals: for each subscription in Project Hub's `.data/hub.json` (or your Neon database), add a renewal with the same
  name, amount, currency, next due date and period, and choose its project or leave it shared.
- Chat reading: Project Hub's `HUB_ENABLE_CHATS` becomes `portfolio.chats.enabled`; including unassigned chats becomes
  `portfolio.chats.includeUnmatched`.
- Tokens: `HUB_GITHUB_TOKEN` becomes `YM_GITHUB_TOKEN` (or keep using the GitHub CLI); `HUB_VERCEL_TOKEN` becomes
  `YARDMASTER_VERCEL_TOKEN`, which is now optional. `HUB_PROJECT_ROOTS` becomes `portfolio.roots`.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `portfolio.roots` | `[]` | Extra folders projects may be added from. |
| `portfolio.vercelToken` | none | Optional Vercel token for projects linked to Vercel; `YARDMASTER_VERCEL_TOKEN` takes precedence. |
| `portfolio.chats.enabled` | `false` | Read chat titles and activity from Codex and T3 Code. |
| `portfolio.chats.includeUnmatched` | `false` | Also show chats that match no listed project. |

These are read from `~/.yardmaster/config.json` only, never from a repository's `yardmaster.json`.

## API

All owner-only. Results are typed in `src/portfolio-types.ts`.

| Method | Params | Result |
| --- | --- | --- |
| `portfolio.projects` | `{}` | `PortfolioProject[]` |
| `portfolio.addProject` | `{ path }` or `{ repo }`, optional `name` | `PortfolioProject` |
| `portfolio.updateProject` | `{ id, name?, repo?, vercel? }` (`null` unlinks) | `PortfolioProject` |
| `portfolio.removeProject` | `{ id }` | `{ removed: true, hidden }` |
| `portfolio.rescan` | `{ id }` | `PortfolioProject` |
| `portfolio.discover` | `{}` | `DiscoverResult` |
| `portfolio.vercelProjects` | `{}` | `VercelProjectsSection` |
| `portfolio.chats` | `{ projectId? }` | `ChatSection` |
| `portfolio.renewals` | `{ projectId? }` | `RenewalsResult` |
| `portfolio.saveRenewal` | `RenewalInput` | `Renewal` |
| `portfolio.removeRenewal` | `{ id }` | `{ removed: true }` |
| `portfolio.overview` | `{ refresh? }` | `PortfolioOverview` |
| `portfolio.project` | `{ id, refresh? }` | `ProjectDetail` |
| `portfolio.connections` | `{}` | `Connections` |

A change to a project or renewal, or a background stack scan that finished, adds a `portfolio.changed` event, so open
pages refresh. The event says only
"Projects changed." and which list changed (`{ kind: "project" | "renewal" }`), never a name or path, and paired workers
never receive `portfolio.*` events through `events.since` (the event stream is owner-only already).
