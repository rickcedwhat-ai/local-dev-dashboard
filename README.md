# Local Dev Dashboard

A zero-dependency local dashboard to monitor, start, stop, and inspect dev servers across all your local projects.

## Features

- **No external dependencies**: Runs entirely on native Node.js (`http`, `net`, `child_process`).
- **Port detection**: Actively probes IPv4 (`127.0.0.1`) and IPv6 (`::1`) TCP sockets every ~2.5 seconds. Identifies servers whether started inside the dashboard, by Cursor/VS Code, or by agents.
- **Cross-platform process control**: On macOS/Linux uses `lsof` + process-group kill; on Windows uses `netstat`/`taskkill /T` so Vite/esbuild child trees exit cleanly.
- **Kill Port utility**: If a stale external process is holding a port, click "Kill Port" to inspect and terminate the process holding it.
- **Real-time logs**: Click "Logs" on any service to stream live terminal stdout and stderr via Server-Sent Events (SSE).
- **Hot-reloading configuration**: Edits to `projects.json` are picked up automatically without restarting the server.

## Quick Start

```bash
node server.mjs
# or: npm start
# or: ./start.sh
```

On Windows you can also double-click `start.bat`.

Open `http://localhost:4000` in your browser.

Copy `projects.example.json` → `projects.json` (done automatically on first run if missing) and point `directory` paths at your local repos.

## Up next

Open **Up next** to prioritize issues across registered GitHub repositories. Search the available list by title, project, label or issue number. **Assigned to me** uses the dashboard’s authenticated GitHub account. The same dropdown lists actual labels across repositories, including backlog when present. These filters leave the queue alone.

Use **+ Queue**, then drag or focus the grip and use up/down keys. Select a title to open GitHub in the project's browser profile, or the project name to jump to its dashboard. Removing a row only changes the local list. The local dashboard stores separate orders in ignored up-next.json. Opening Up next imports the existing browser order once per uninitialized repository. Codex suggestions are previews until accepted. Editing retires pending suggestions. After each change, Undo is available for eight seconds in the editing view. Undo offers Redo for another eight seconds. New edits replace this history. There are no GitHub writes or Projects synchronization.

The dashboard reads open issues through `gh` when the view opens and reuses results for five minutes. **Refresh issues** respects a 30-second minimum between reads per repository and pauses when GitHub quota is low. A load is capped at 20 batched requests including label pagination. Transient failures can reuse a snapshot for up to 15 minutes. Confirmed access loss clears cached issue details. Version checks reject stale edits. The view shows up to 1,000 newest open issues per repository and flags incomplete or stale results. When Up next loads or refreshes, the dashboard checks queued issues missing from a complete open-issue list. It removes an issue from both views only after GitHub confirms the same repository, issue number, closed state and completed reason. Closing as not planned, transferring an issue or losing access leaves the row in place. Each fresh snapshot allows one extra batched check of up to 40 missing issues per affected repository. Larger sets rotate on later refreshes. Cleanup keeps the remaining order and retires outdated suggestions and undo history. A reopened issue can be queued again.

## Environment checks

Select **Env** or **Infisical** beside a project name for the latest local comparison, missing template names, provider information and **Recheck**. Sidebar counts refer only to keys absent from local files. Even complete coverage cannot establish runtime availability. A linked provider may supply additional values.

The dashboard uses the offline Scaffold v1 doctor. It looks for a sibling `scaffold/packages/cli/bin/scaffold.mjs` by default. For another trusted installation, set `SCAFFOLD_CLI` to the absolute path of its CLI entry file in the dashboard process. Install Scaffold's dependencies in its own checkout. Keep the CLI separate from the projects it inspects.

The dashboard checks root file metadata every five seconds. It runs up to two doctors at once on startup, registration, explicit refresh, after edits settle, or after 15 minutes. Results stay in memory. If a check fails, the last Scaffold report stays visible as stale. Without a prior report, local-only mode compares `.env.example` against `.env` and `.env.local` without provider detection. Failed checks retry after a minute. Empty assignments count as present.

`GET /api/status` includes each project's `envHealth` with source, checkedAt (epoch milliseconds), stale and report. Only template names absent locally may appear. The widget reads a count-only projection from `GET /api/env-health?projectId=...` or an exact registered `projectDirectory`. Only an explicit `POST /api/env-health?projectId=...` with JSON content type forces a recheck. The dashboard never contacts secret providers.

Tests use a snapshot of Scaffold's `packages/cli/doctor-fixtures.json` from commit `58d90a3`. Copy that file to the dashboard root when updating the contract. Set `TEST_SCAFFOLD_CLI` to the absolute CLI entry path to compare all fixtures against a real installation during `npm test`.

## One-shot tasks

Add `taskScripts` to a project in `projects.json` to show its **Tasks** tab. Use names from that project's root `package.json`. For example, a project with no services can look like this.

```json
{
  "id": "tools",
  "name": "Tools",
  "directory": "/absolute/path/to/tools",
  "services": [],
  "taskScripts": ["lint", "test:unit", "build"]
}
```

Choose **Run** to execute `npm run <name>` in the project directory, including npm's usual pre/post scripts. Only enable trusted, noninteractive scripts that exit on their own. Use Processes for servers and watch commands. The dashboard never starts tasks automatically or counts them as running services.

Script names can contain letters, numbers, underscores, dots, colons and hyphens. Start with a letter, number or underscore. Missing scripts are disabled. Each script can run once at a time per project. **Logs** shows the latest run's combined output, including while it runs. The dashboard keeps the last 65,536 characters in memory. Rerunning replaces the previous output, and restarting the dashboard clears task history.

`GET /api/status` returns each project's task summaries without output. `POST /api/task-run` accepts a JSON object containing only `projectId` and `taskId` (the script name). Pass those two fields and the returned `runId` as query parameters to `GET /api/task-logs` to read that run.

## Process autostart

In the Processes tab, click the lightning bolt on a process. Blue means it will
start the next time the dashboard starts; toggling it does not start or stop the
current process. Everything is off by default. The dashboard skips itself and
any process whose port is already in use. Preferences are local to the checkout
in the ignored `service-autostart.json` file.

To start the dashboard itself at macOS login, use a per-user LaunchAgent running
`start.sh` with `DASHBOARD_LOGIN_MODE=1` and `CR_AUTOFIX=0`. The processes you
select then start at login without opening a browser. All launch modes bind
to loopback and check the request host and origin. Local tools can still
connect directly without a browser origin.

## GitHub polling

The dashboard schedules one read at a time on a four-second timer. It targets
a 20-second interval for the selected PR in a visible project, PRs in visible
widget refreshes, running CI or CodeRabbit, and recently changed PRs. Visibility
expires after 35 seconds without another hint. Changes keep a PR in the faster
rotation for 90 seconds. Hints only prioritize known PRs on registered projects.

Each repository is due for discovery every two minutes. At least every other
available slot goes to an overdue repository, oldest first. New PRs on a quiet
repository may therefore take longer to appear. Slow GitHub calls, many active
PRs and API backoff can extend either interval. Use **Refresh** for a specific PR.
Overlapping reads share work on the same commit. Actions still verify the target
independently.

REST and GraphQL track their own remaining quota and retry headers. Low quota
slows background reads. A hard pause also defers affected interactive reads.
A CodeRabbit retry keeps its separate schedule and waits for GitHub availability
before checking the PR again.

## PR actions

Refresh an older dashboard tab after updating. Each GitHub action requires
a registered project, the displayed PR number and commit, and an explicit
action. The server verifies the current PR before writing. Concurrent actions
on the same repository and PR are blocked across tabs, widgets and the retry
worker. A repeated comment request is suppressed for 30 seconds. If GitHub
times out, the next attempt checks for delivery before trying again. The
local ignored file `pr-command-receipts.json` records command keys and times.

After Autofix, use **Choose threads** to review individual findings. Only
select threads you verified as fixed. The preview expires after five minutes
or when the findings change. Use GitHub directly if the list is incomplete
or contains more than 100 review threads.

## CodeRabbit retries

While the dashboard runs with CodeRabbit actions enabled, it watches review
requests from the dashboard and plugin even after you close the card. A rate
limit schedules another review 60 seconds after the reset, with at least three
minutes between queued submissions for the same repository. The CR menu shows
the scheduled time in your local time zone. Cancel skips that limit window.

The worker checks every 15 seconds, catches up after sleep or restart, and
verifies the PR and its head on GitHub before posting. Transient failures get
up to three retries after 30, 60 and 120 seconds. Check GitHub before manually
retrying a failed job. The local `cr-review-queue.json` file stores attempts
and cancellations. Jobs from older versions without a saved head require a
fresh confirmation. The login configuration above disables CodeRabbit actions.

## Configuration (`projects.json`)

```json
{
  "projects": [
    {
      "id": "my-project",
      "name": "My Project",
      "directory": "/Users/cedrick/Documents/Projects/my-project",
      "description": "Short description",
      "services": [
        {
          "id": "my-service-dev",
          "name": "Dev Server",
          "command": "npm",
          "args": ["run", "dev", "--", "--port", "5173"],
          "port": 5173,
          "url": "http://localhost:5173"
        }
      ]
    }
  ]
}
```

### Project links

Each project has a `links` array. Entries marked `pinned` render as chips on the card
(up to three); the rest collapse into a `•••` menu. `repo` and `liveUrl` are kept in
sync with the GitHub and Live entries for avatar and git auto-detection.

```json
"links": [
  { "label": "GitHub", "url": "https://github.com/example/my-app", "pinned": true },
  { "label": "Linear", "url": "https://linear.app/example" },
  { "label": "Sentry", "url": "https://example.sentry.io/issues/", "space": "Personal" }
]
```

### Opening links in a specific Dia profile

Links open in Dia via AppleScript, targeting a named profile (Dia's "space of tabs").
Config keys still use the legacy `defaultArcSpace` / `space` names — they map 1:1 to
Dia profile titles.

Which profile a link uses resolves in three steps, most specific first:

1. `space` on the link itself
2. `defaultArcSpace` on the project
3. `defaultArcSpace` at the top level of `projects.json` (defaults to `Me`)

Set these from the project's settings gear; the dropdowns list the profiles of your
front Dia window. Choose "System browser" to bypass Dia targeting entirely. Cmd-click
always opens with the OS default browser.

## Register a project

```bash
node register.mjs "My New App" "/Users/cedrick/Documents/Projects/my-app" 5180
```

Or POST to `http://localhost:4000/api/register` while the dashboard is running (see `AGENT_INSTRUCTIONS.md`).

## PR activity

Expand **Activity** on a PR with recorded events to see its 12 most recent updates, newest first in local time. Dashboard and widget requests are separate from GitHub confirmations. Queue entries show scheduled retries, and agent entries show work reported for that PR. A prepared Codex handoff only confirms that the instructions were prepared.

History starts with what the dashboard observes. It uses existing GitHub reads and can miss transitions between polls. Both `/api/status` and `/api/pr-card` return the same per-PR `activity` array in chronological order. The local `pr-activity.json` file keeps up to 32 events per PR for 128 recently updated PRs. It excludes comment text, prompts, credentials and chat identifiers.

## Review options

On a current, open PR, the review menu keeps the CodeRabbit bot and its GitHub retry queue. **CodeRabbit CLI** and **Codex Review** prepare review-only instructions for the exact PR head. The dashboard checks for idle Codex chats, then copies the prompt and opens your choice. Paste and send it there. The matching widget sends one follow-up in the current chat. Neither path starts a review on display or refresh.

The dashboard checks its own PATH and `~/.local/bin` for `coderabbit`. A chat may have a different PATH, so an undetected tool can still be checked there. Install and authenticate the chosen CLI separately. An accepted handoff indicates delivery of instructions only.

Agents report CLI cooldowns using the protocol in AGENT_INSTRUCTIONS.md. The dashboard stores a single local CLI reset time and estimate flag in ignored `review-limits.json`. The limit applies across projects on this dashboard. An exact reset supersedes an estimate. No automatic CLI retries. GitHub bot scheduling is independent.

## Fix with Codex

Open the PR card’s CR menu to choose a specific fix for failed CI, conflicts,
an outdated branch, human change requests, unresolved CodeRabbit threads or an
Autofix result. CodeRabbit Autofix is a separate action.

The dashboard previews the instructions and asks you to pick a chat when there
is no unique PR match. Confirm to copy the instructions and open the chat, then
paste and send. The Arc widget sends to its own chat on an explicit click.
Check that chat before retrying an unconfirmed delivery.

Both clients use the local POST endpoint `/api/codex-fix`. The dashboard
rechecks the repository, PR, head commit and blocker with GitHub. It blocks
busy targets and duplicate requests during validation and for 30 seconds
after preparing a handoff. This reservation is in memory and does not confirm
delivery. Previews do not start a cooldown. Update the dashboard first and
reload existing pages before using the updated widget.

## Recent project chats

Each project detail view shows its three most recently updated chats. Codex chats
are discovered from local App Server metadata every 30 seconds while the dashboard
is being viewed. Chat titles and timestamps are read without resuming sessions. Working/waiting
indicators inspect lifecycle event names and timestamps from a bounded local session
tail; message contents are neither retained nor exposed to the browser. Archived chats and subagents are excluded. Matching is
by the registered project directory; projectless chats are not assigned by guesswork.
Click a row to open the exact chat with `codex://threads/<id>`.

The activity endpoint also accepts editor-neutral `agent`, `chatId`, `chatTitle`,
and optional `openUrl` fields. Send the same agent/chat ID with both start and finish.
Cursor and Antigravity records are supported now; their automatic discovery adapters
and verified native chat links can be added later. Legacy activity clients still work.
Recent activity records persist locally in ignored `recent-chats.json`; Codex discovery
is refreshed from its metadata service. Set `CODEX_BIN` to override the CLI executable.
If Codex is unavailable, activity-fed chats and the last successful in-memory results
remain visible. Run `npm test` for persistence, routing, and concurrent activity checks.

Chat status uses blue **Working**, amber **Waiting for you**, and muted **Paused**
or **Status unavailable** labels. Completed turns are Idle. Waiting for you means a structured input or approval
request is still pending; ordinary completion never implies a question. Blocking
input/permission calls get a more specific tooltip when present in local events.
Unfinished turns without fresh events for two minutes become unknown rather than
remaining falsely active after a crash. Missing or inaccessible session files are
also unknown. This is local lifecycle evidence, not a desktop runtime subscription;
these adapters deliberately do not open chats, answer prompts, or resume turns.
Other editors can report `chatStatus` through the existing activity endpoint; those
reports expire after 45 minutes. Status refreshes with the dashboard poll (file
reads are cached for up to five seconds).

## Needs me

The **Needs me** tab (`/?view=inbox`) groups open PRs across projects.
Select the project name to jump to its PR card, or use the action on the
right to open a chat, feedback, checks or a diff. The list uses the dashboard
snapshot (up to ten PRs per repository), so it adds no GitHub polling.

Explicit chat input and approval requests come first. The inbox uses a current
PR association reported by an agent and shows all matching chats when there
is more than one request. Finished or expired activity cannot claim new work.
Reviews in progress, quiet PRs and unverified results stay in the lower section.
When several projects track the same PR, their quiet settings are combined.

## Shared PR controls

**Refresh** checks one PR on GitHub. It also updates the matching dashboard row.
Use `GET /api/pr-card?repository=owner%2Frepo&number=42&fresh=1` for a manual
check. Omit `fresh` for a cached lookup. Concurrent requests for the same PR
share one read, including for PRs outside the dashboard list.

`observedAt` records the lifecycle read. `checkedAt` records the last detailed
check or terminal state. A null thread count means unknown. A partial result can
retain earlier counts from the same commit. Hover over the age for the reason
and timestamp. A rate limit disables retry until the dashboard backoff expires.

The dashboard and widget use `public/pr-card-shared.js` for PR state, labels,
review actions and freshness. Drafts and soaking PRs are quiet. When GitHub
data is partial, unavailable or at least five minutes old, refresh before
acting. A queued local retry can still be canceled before sending.

After changing the shared JS, CSS or `pr-presentation-fixtures.json`, run
`LOCAL_DEV_DASHBOARD=/path/to/dashboard node scripts/sync-arc-pr-assets.mjs`
from the plugin repository. Run `npm test` in each repo with the same
`LOCAL_DEV_DASHBOARD` setting to check both renderers and asset parity.

Waiting-on-author and quiet marks persist in ignored `pr-marks.json` and travel
with `/api/status`. `/api/pr-marks` accepts per-field patches; old localStorage
marks import once per page without overwriting server records. Empty server
records act as tombstones to prevent old browser imports restoring cleared marks.
LocalStorage remains a cache and migration source. Project tab selections still
live only in localStorage.

The widget uses the existing CR action endpoints only after a user selects an
available menu action. It refreshes status every 15 seconds while visible, pauses
while hidden/offscreen, and backs off during outages. No mutation or review is
triggered by polling. Menu actions and network errors are tested with mocks.

## Cross-project Board

Use **Board** in the top view switcher to coordinate cards across registered projects. Cards have
Now, Next, Waiting, and Done columns, a next action, an optional due date, and an optional
source task URL, optional context notes, and an optional reference link. Source links
accept web URLs or a Codex thread link; reference links accept web URLs. Cards keep the
board scannable; select a card to see the next action, context, links, due date, reward,
edit, and move controls. Drag a card between columns or
use **Move to** in its detail view. Filter by project from the board toolbar; project names use
distinct accent colors. Choose **Personal / no project** for tasks that do not belong to a
registered development project; those cards can also be filtered on their own.
Done card details offer **Archive task**. Archived cards leave the normal columns but
remain in local storage; open **Archived** in the board toolbar to view them and use
**Restore to Done**. Restoring never earns a reward again. Existing cards remain visible
until you choose to archive them.

Cards are stored locally on the server in ignored `board-cards.json`, using the same
atomic JSON file pattern as other dashboard state. The board starts empty and does not
sync with project tools. Its `GET /api/board` and `POST /api/board` endpoints only manage
board records; they do not launch local processes. Board data is available only through the local,
same-origin dashboard.

### Rocket League rewards tracker

Choose **Unassigned**, **1**, **2**, or **3 games** in a card editor. A card needs an
assigned reward before moving to Done. The first completion earns its reward once;
reopening and completing it again does not award more games. Existing Done cards
receive no retroactive award. Earned reward amounts are fixed; card titles and other
fields remain editable.

A floating Rocket League button shows the signed earned-credit balance in its center;
the circular ring shows actual games logged against the daily cap. Open it for
playable games today after both caps, daily and weekly play totals, and **Played a game**, which records
one game without launching Rocket League. Settings, history, and logging several
games are in **Details & settings**. Defaults are 20 games
per day and 100 per week, with earned credits carrying over. All calendar
calculations use `America/New_York`. The settings let you change caps or switch
to a daily credit reset. Daily reset counts only today's earned and played games toward
the displayed balance; switching back to carryover recalculates from the complete
preserved history. Caps always count actual logged games independently of credits.
Available games are limited by the nonnegative credit balance and both remaining caps. The tracker still
accepts play logs past any limit and shows an over-limit status. **Undo** corrects a
mistaken play log with a reversal event; history is never silently erased.

Cards, settings, and the event ledger share the ignored `board-cards.json` file.
Writes use atomic replacement and a local file lock. Board POST actions other than
legacy deletion require a `requestId` for retry safety. `BOARD_DATA_PATH` can point
to another file for an isolated instance or future hosting setup. This feature is
manual tracking only; it does not control the game.

### Local dashboard changes

A visible dashboard listens to same-origin `GET /api/events` using EventSource. Each named `change` carries a small JSON hint with a kind (prs, queue, agent or services) and an optional projectId. No PR descriptions, chat messages, queue titles or logs are sent. Clients reread authoritative snapshots, coalesce bursts and reconcile on each connection. Hidden pages release the stream. The existing polls remain available for missed events and older clients.

The loopback request guard also applies to this stream. Each connection gets a heartbeat every 25 seconds. The stream keeps no history, drops stalled writers and caps concurrent subscribers at 32. The service log stream is separate. GitHub changes still arrive through the existing budgeted poller.

Local producers can [publish a project change](docs/project-events.md) through `POST /api/project-events`. Subscribers receive kind `project` with a registered project ID, event, entity ID and status. A notification is a hint to check the owning service. It does not run any commands or update a task.

### Workspace chat receipts

Deploy this dashboard before updating the Dia Profile Widget. The widget can confirm a selection through local POST `/api/chat-actions` and check it once from the receiving Codex chat. Only a widget PR request that passed the existing repository, head and blocker checks gets a preparation ID. The final selection consumes that ID and creates a separate receipt tied to a plugin-derived chat scope. Queue selections and draft requests enter at confirmation. No receipt triggers execution in the dashboard.

Receipts expire in five minutes and are lost when the dashboard restarts. Storage is a bounded in-memory map with no listing endpoint. Entries contain only action metadata and a scope digest. No draft text, review bodies, PR prompts or chat IDs are saved in it. This assumes trusted local software. The plugin and the user's own agent instructions enforce chat scope and permitted actions. Normal dashboard copy-and-open actions are unchanged.

### Local widget snapshots

GET /api/status advertises localPrSnapshots. Visible widgets supply scoped priority hints to the existing scheduler. GET /api/pr-card with snapshot=cached only reads local exact results. snapshot=visible also starts a coalesced lookup when necessary, subject to cooldown, registration and the existing GitHub budget. A missing entry returns 202, never an inferred closure. Up next display reads with X-Dashboard-Snapshot set to 1 return saved ordering and cached titles while refreshing issues asynchronously. Confirmations and edits still use full reads.
