# Mission control for BB

Author: [mishamsk](https://github.com/mishamsk)

One page in BB's navigation for what is in flight and what needs you:

- **Now and Next** show initiatives across Kata projects, ordered by rank.
  Expand progress for deliveries, owners, repositories, dependencies, reviews and fixes.
- **[Needs you](#needs-you)** groups unanswered questions, ordinary requests
  and pending bb interactions. Answered decisions wait for their creator separately.
- **Blocked** shows explicit stalls and failed owner threads. The badge
  counts each issue or thread once across Blocked and Needs you. It
  [refreshes in the background](#background-refresh), even when the page is closed.
- **Standalone and unplaced work** lists open tickets outside initiatives
  and shows missing parents.
- **[Inactive threads](#inactive-threads)** lists idle Now leads and delivery
  owners. These add nothing to the badge.
- **Counters** show ideas waiting for triage and decay candidates across projects.
- **[Pull requests](#pull-requests)** shows active and recently merged GitHub PRs with checks, reviews and links to the work in Kata.
- **Usage**: provider usage windows for each account, merged across machines
  into one card per account. A reading joins a card only on an unambiguous
  identity: the same account key, or, without one, the same account email when
  exactly one card has it. A failure that cannot be placed is listed as a notice
  for its provider, and several accounts of one provider are numbered. Email
  addresses in provider labels and messages are masked, account emails are
  compared only as hashes on the bb server, and card keys are salted per
  installation. Resource ids, account keys and UUID-shaped ids are removed from
  provider messages. Known limit: a failed reading with no account key but the
  same email as exactly one card joins that card, even if it is a different
  account under the same email (say, a personal and a team plan).
  An account at its 5-hour limit is also listed in a strip at the top of the page,
  with the time until the window resets.
- **Disk**: free space on each machine's own disk, collected through Rex and dysk.

With [Kata task view](../kata-task-view) installed, **Tasks →** opens the
initiative's tree on its All tasks page, and ticket links open details there.
Kata web links work without Tasks. Hover a ticket ID, or tab to it, for a button that copies the qualified ID
(`project#ref`).

Each widget loads on its own, so a slow Kata or Rex call never holds up the
rest. The refresh button in the header reloads everything; each disk card also
has its own refresh.

Mission control reads the equivalent of `kata list` and `kata ready`.
All reviews and replies happen in Tasks.
`kataAuthToken`, `kataEnv` and `rexEnv` are secret settings. They stay on
the bb server, and their values are removed from any error text the page shows
or the plugin logs. A value shorter than 4 characters cannot be removed safely,
so when one appears in a kata error the text is dropped and only the kind of
error, the command and kata's fixed connection phrases remain. The plugin's
own messages, such as where kata was not found, always show, with every
configured secret removed however short: `kataAuthToken` (even when `kataEnv`
overrides it) and every `kataEnv` value. kata's error envelope is the last
balanced JSON object in its output with an `error` object, so neither a brace
in an earlier line, a prefix on its line nor text after it hides it.

## Initiatives and deliveries

Mission control reads open and closed issues with `kata list --all --status all`
and uses the [same rules as Tasks](../../packages/initiative-rollup). Match the
two plugins' labels, excluded labels, lane values and metadata keys.

- Label the root `initiative` in its owning Kata project. Set `plan.lane`
  to `now` or `next`, `plan.rank` for order (ascending, unranked last) and
  `plan.stage` for stage. Appetite and hill position are optional.
- Set `plan.site` on the root to an absolute http or https URL, such as a
  status page or roadmap, to show a **Site** link on its card that opens it in
  your browser: `kata meta set <ref> plan.site <url>`. Any other value shows
  no link.
- The root's `bb.thread` identifies its lead. A delivery's `bb.thread`
  identifies its owner. The Kata assignee is separate. Each delivery shows
  its Kata project and `bb.project` target repository even when unassigned.
  An unspecified target stays unspecified.
- Parent links group work under the nearest initiative. Each direct child
  counts once by immutable issue ID, except decisions, reviews, fixes and
  nested initiatives. A nested initiative has its own totals. Reviews,
  fixes and subtasks sit under their delivery. Excluded labels remove the
  issue and its descendants.
- Closed as done counts toward progress. Other closures drop out of the
  total. An open prerequisite means waiting. Otherwise an assigned delivery
  (Kata assignee or owner thread) is in progress and unassigned work is ready.
- Only an explicit stall flag on a delivery counts toward its initiative's
  stalled total. A dependency wait alone never triggers an alert. Blocked
  also lists stalls on other tickets and failed owner threads. Only a root
  stall or failed lead highlights the whole initiative.
- Optional counters include visible open ideas in the configured triage
  stage and visible open tickets with the decay key set, across projects.

For example, one completed delivery, one assigned delivery with a completed
review and open fix, one dependent delivery, one ready delivery and one
pending decision show **1 of 4 done, 1 in progress, 1 waiting, 1 ready,
1 request, 0 stalls**.

### Available tasks

A separate `kata ready --all` read suggests up to two unflagged tasks for
each Now initiative, including subtasks. They sort by priority, newest update,
then qualified reference. This preview follows Kata scheduling rules and
leaves the delivery counts unchanged. A failed or incomplete preview is marked.

## Needs you

Use one `decision` ticket per question in any accessible project. An open
ticket with `work.attention=needs-human` and no `decision.answer_id` counts
once, including standalone decisions and ordinary requests. Other configured
attention values indicate stalls. The reason comes from `work.attention_msg`.

A human answer sets `decision.answer_id` to the saved reply comment's immutable
UID and clears attention. An open answered decision appears under **Awaiting
the creator**, even if the old flag remains. Only the creator receives the
answer, records the outcome and closes that ticket. The delivery keeps its own
status. For a changed question, link a new decision and close the old one as
superseded. Comments never determine the state.

**Review in Tasks** opens the [exact ticket](../kata-task-view/README.md#links)
using its project-qualified reference and immutable issue UID. Decisions open
on the Decisions tab for notes, linked evidence, Reply and recovery. Ordinary
requests open on Blocked. Comment leaves the request open and confirmed
Resolve clears attention without closing the task. bb prompts still open
their own threads.

Use browser Back to return to Mission control. Refresh the board to see a
new answer immediately. If Tasks is unavailable, install or enable the Kata
task view plugin and reload bb. If a ticket moved or access changed, Tasks
shows the problem and offers the new reference when known. Check project
access and refresh the board before trying again.

## Thread activity

**Now threads** counts distinct live leads, open delivery owners and their
live workers. They can have independent roots. A shared thread counts once.
Thread ancestry is used only to show worker activity and pending interactions.
Ticket membership, ownership and delivery states come from Kata.

Owner chips summarize live activity, including background work and running
workers within three levels. Pending bb interactions at any depth read appear
in Needs you. A failed owner with a pending interaction appears once in
Blocked. The board reads up to 200 descendants per owner, including hidden
threads and excluding archived branches. Idle threads with an unread question
show a hint without generating a request.

The activity tile uses each thread's own state. Failures and pending input
come first. A disconnected host counts as offline. An active turn takes
precedence over a card. Idle threads explicitly named by a human request
count as waiting. Background and queued work appear separately.

## Inactive threads

Only Now leads and open delivery owners linked by `threadKey` qualify.
Idle threads older than `inactiveHours` (default 48 hours) appear unless
they have pending questions, worker prompts, dependency waits, displayed
Ready tasks or queued work. A human request covers its thread and any
explicit decision thread links. Without a thread on the ticket, the board
uses its delivery owner or initiative lead for this check only.
The age uses bb's `updatedAt`, so reading or renaming a thread may postpone
the warning. Incomplete thread, Ready or all-project reads hide this list.

## Partial data

A cut-off all-project list marks all totals partial. Missing tickets can
retain their last known state from the previous complete read in memory.
A child-count gap marks the affected initiative partial and suppresses
inactivity for its owners. Tickets with unreadable parents stay visible
with the missing reference. Both cases still allow saving the board.
When Kata fails,
the page shows the last good board for those settings as stale if available,
with partial totals in both lanes.
A failed bb read can retain owner chips for two cache periods without creating
fresh alerts. A partial worker read shows only what the owner's row confirms.

## Pull requests

The optional `prStatus` widget reads `work.pr_url` (one HTTPS GitHub PR URL)
and `pr.urls` (a native JSON array of additional URLs) on implementation
issues. It combines both lists across active projects, including closed issues,
and skips excluded labels. It ignores close evidence. Since Kata pages
`--all` by creation, the reader merges both cursor reads by qualified issue,
sorts by latest update, then keeps the newest 200 issues with a warning if cut
short. A PR appears once with all its issue links. Parent links identify the nearest
Now or Next root. A delivery shows only its own recorded PR URLs. Titles
and links on reviews or fixes cannot assign a PR to a delivery.
Other covers the rest.

Active includes drafts and open PRs updated in the rolling window. Merged
uses the merge time. Closed, unmerged PRs drop out. Both groups share one
limit, reserving one place each when possible (Active wins a single slot).
Remaining places go to the most recent activity.

### Connect GitHub

The server reads GitHub through the [GitHub CLI](https://cli.github.com/) on the
bb server host, with that host's own login. Install `gh` there and log in once:

```sh
gh auth login
```

`ghExecutable` defaults to `gh`. A bare name is looked up on the server's PATH,
then in Homebrew's locations; set an absolute path if `gh` lives elsewhere.
An empty value turns pull requests off. No token is stored in settings.

All board viewers can see private PR details that this login can read. Each
PR's checks badge is the last commit's
[`statusCheckRollup.state`](https://docs.github.com/en/graphql/reference/commits#statuscheckrollup),
which combines commit statuses and check runs. A field GitHub does not return
shows as unknown.

The server runs `gh api graphql --hostname github.com --include` in serial
batches of up to 20 PRs, with the query and each owner, repository and number
passed as separate fields, and a 12-second limit on each run. It reads the
HTTP status and rate-limit headers from `--include` to respect rate limits and
back off. A timeout or network error can show dimmed cached rows with their
age; Retry refreshes PRs. The widget reports incomplete results and hides
inaccessible rows. Before each read the server runs
`gh auth token --hostname github.com` (5-second limit) and keeps only a
SHA-256 fingerprint of the token in memory; the token itself is never stored,
logged or returned. Cached rows and rate-limit backoff belong to that login:
after an account switch they start over. When `gh` is missing the widget says
to install it on the bb server; when it is not logged in (the token read
fails, `gh` exits 4, or GitHub answers 401), it says to run `gh auth login`
there and drops earlier rows and backoff. `gh`'s own error output is never
shown, as it can echo request details.

## Settings

Set `kataServer`, `initiativeLabel`, `laneKey` and `laneNowValue` for
the board. Usage and Disk work independently. Set the other keys below
to match Tasks and your ticket metadata.

| Key | Default | Meaning |
| --- | --- | --- |
| `kataExecutable` | `kata` | Path to kata. The bb server's PATH may not include your version manager, so an absolute path is safest. |
| `kataServer` | | Kata daemon address, set as `KATA_SERVER`: an `https://` URL, `host:port`, or `unix:///absolute/path` for a local daemon's socket. Required. |
| `kataAuthToken` | | Secret. Sets `KATA_AUTH_TOKEN` when set. |
| `kataEnv` | | Secret. Extra `KEY=VALUE` entries for kata, separated by `;`. |
| `kataTimeoutSeconds` | 20 | Time limit for each kata call (5–120). |
| `initiativeLabel` | `initiative` | Required root label in any project. |
| `excludedLabels` | | Comma-separated labels to exclude with their descendants. |
| `reviewLabel`, `fixLabel` | `review-round`, `review-fix` | Review and fix labels. |
| `targetKey` | `bb.project` | Metadata key for the target repository. |
| `laneKey`, `laneNowValue`, `laneNextValue` | | Lane key and its Now and Next values. The first two are required. |
| `rankKey`, `stageKey`, `appetiteKey` | | Field keys. |
| `hillKey`, `hillUphillValue`, `hillDownhillValue` | | Hill key and values. |
| `threadKey` | | Metadata key for the initiative lead or delivery owner. |
| `inactiveHours` | 48 | Positive integer. List uncovered threads older than this many hours. |
| `attentionKey`, `attentionValues`, `attentionMessageKey` | | Attention key, comma-separated flag values (typically `stuck,needs-human`), and the reason key. |
| `decisionLabel` | `decision` | Decision label in any project. Match Tasks. |
| `ideaLabel`, `triageStageValue`, `decayKey` | | Optional counters. |
| `usageMachines` | | Comma-separated bb machines to read usage from, by machine id or name. `<provider>:<machine>` limits only that provider (such as `claude-code:<machine>`) and wins over plain entries for it. Only an empty value reads every machine; an entry with an empty half, or separators alone, is rejected, and the page reports entries that match no machine. |
| `ghExecutable` | `gh` | Path to the GitHub CLI on the bb server, logged in with `gh auth login`. A bare name is looked up on PATH, then in Homebrew's locations. Empty turns pull requests off. |
| `prLimit` | 10 | Positive integer, shared between Active and Merged. |
| `prMaxAgeDays` | 7 | Positive integer, rolling days of activity. |
| `cacheSeconds` | 60 | How long Kata, GitHub, bb and usage data are cached. The background refresh reads the board anyway. |
| `refreshSeconds` | 300 | Time between background refreshes of the board and badge (15–3600). See [Background refresh](#background-refresh). |
| `rexExecutable` | `rex` | Path to rex. |
| `rexEnv` | | Secret. Extra `KEY=VALUE` entries for rex, separated by `;`, such as the `REX_HOME` your shell sets. |
| `diskMachines` | `[]` | JSON list of `{"label", "rexHost", "mounts"?}`. |
| `dyskCommand` | `dysk` | Command run on each host. |
| `diskTimeoutSeconds` | 20 | Time limit for each machine (5–120). |
| `diskCacheMinutes` | 30 | How long disk results are cached. |

```sh
P=mission-control
bb plugin config $P set kataServer <https://kata-host or unix:///path/to/socket>
bb plugin config $P set initiativeLabel initiative
bb plugin config $P set laneKey plan.lane
bb plugin config $P set laneNowValue now
bb plugin config $P set laneNextValue next
bb plugin config $P set rankKey plan.rank
bb plugin config $P set stageKey plan.stage
bb plugin config $P set threadKey bb.thread
bb plugin config $P set targetKey bb.project
bb plugin config $P set attentionKey work.attention
bb plugin config $P set attentionValues stuck,needs-human
bb plugin config $P set attentionMessageKey work.attention_msg
bb plugin config $P set kataExecutable /absolute/path/to/kata
bb plugin config $P set diskMachines '[{"label":"Laptop","rexHost":"<rex-host>"}]'
```

### Background refresh

The bb server reads the board from Kata when the plugin loads and then every
`refreshSeconds`, so the navigation badge is current while the page is
closed. A refresh joins a read the page already has running. A changed
interval applies at once, counted from the change; no reload is needed.

If a refresh is still running when the next is due, the new one is dropped. The
interval never adapts: raise `refreshSeconds` if refreshes are dropped often.

Each refresh writes to the plugin log, which `bb plugin logs mission-control`
prints (add `-f` to follow). The file is
`<bb data dir>/plugins/mission-control/logs/plugin.log` (usually under
`~/.bb`), one JSON object per line with `ts` in milliseconds and the text in
`message`:

```text
mission-control refresh event=start id=3fa9c1-7
mission-control refresh event=finish id=3fa9c1-7 ms=812 result=ok
mission-control refresh event=drop running_id=3fa9c1-7 running_ms=30004
```

| `result` | Meaning |
| --- | --- |
| `ok` | The board was read. |
| `stale` | Kata failed; the last good board stays. |
| `error` | Kata failed and there is no earlier board, or the refresh itself failed. The line before it says why. |
| `setup` | Nothing was read, as a required setting is missing. |
| `aborted` | The plugin was reloaded, disabled or stopped during the refresh. |

Count starts, finishes and drops, and print every refresh over 10 seconds:

```sh
bb plugin logs mission-control -n 5000 | awk '/mission-control refresh event=/ { match($0, /event=[a-z]+/); n[substr($0, RSTART + 6, RLENGTH - 6)]++; if (match($0, / ms=[0-9]+/) && substr($0, RSTART + 4, RLENGTH - 4) + 0 > 10000) print } END { for (e in n) print e, n[e] }'
```

If Kata fails before any board was read with the current settings, the badge
shows `?` until a read succeeds, as the count is not known. Otherwise it keeps
the last known count.

### Kata connection

Mission control reads lists and Ready directly from Kata, including the
lists that supply pull request links. The server reuses one HTTP/2
connection per HTTPS origin when available. HTTP/1.1 uses a keep-alive pool with up to four sockets. Node
uses the system resolver. A settings change or plugin unload closes the pool.

Direct reads support HTTPS, loopback HTTP (including `host:port`) and Unix
sockets. Each read checks `/api/v1/health` for schema `0.130.0` (Kata
0.27.0) before sending queries. The bearer token comes from the same
environment as the CLI. A `KATA_AUTH_TOKEN` in `kataEnv` overrides
`kataAuthToken`, which overrides the inherited token.

Keep the CLI installed. It handles other schemas and endpoints, custom
executable names, token files (including `KATA_AUTH_TOKEN_FILE`), credentials
from Kata configuration, HTTPS proxy or certificate settings and overrides
for `GODEBUG` or `KATA_HTTP_TIMEOUT` in `kataEnv`. This preserves Kata's
credential checks and file rotation. If a direct request fails, the CLI
handles that read within the remaining time budget.
HTTP diagnostics and response headers stay out of logs and errors.
The next read checks the server again.

kata has no option to stop it from starting a daemon: with no explicit target it
falls back to an active or local daemon and may start or replace one. An
explicit `KATA_SERVER` is never replaced, so the plugin requires `kataServer`
and always sets it, over `kataEnv` too, and drops `KATA_DAEMON`. For a local
daemon, run `kata daemon locate` and use its `unix:///` address.

Up to four Kata calls run at once: the board's list and its Ready read, and
the two pull request link lists. With the DNS fallback below, or a `GODEBUG`
in `kataEnv`, every call runs alone, as with Go's own resolver concurrent kata
calls time out while connecting; so does the retry after a connect timeout,
ahead of calls not yet started. Ready failing never stops the list. Once a call
finds Kata unavailable, the rest of that
read stops waiting for it and those parts show as unavailable; a whole read
also stops after three kata time limits (at least 30 seconds). CLI calls use the environment above. `KATA_HTTP_TIMEOUT` is set under
the call's time limit (at most 5 seconds, kata's default) unless `kataEnv` sets
it. When the CLI fails with "timed out
while connecting", the call is retried once with `GODEBUG=netdns=go`, which
makes Go resolve names itself. The fallback is kept for that connection until
the plugin reloads, and a later connect timeout is retried once after a short
pause. A `GODEBUG` in `kataEnv` always wins. The resolver is not forced by
default because it bypasses macOS split DNS.

When Kata is unreachable the page keeps the last good board and says how old it
is. That board is tied to the Kata settings it was read with: after you change
them, it is never shown for the new ones. An open page reads again when the
cache runs out. A missing kata asks you to set `kataExecutable`.

## Disk collection

Per refresh, the `rex-dysk` collector:

1. Runs `rex hosts check --json` once for all hosts. Hosts rex reports as
   unreachable or down, and labels rex does not know, are shown as unreachable
   with rex's reason and are not tried further.
2. For each reachable host, two at a time, runs
   `rex -S <host> new <session> --json --keep-open -- <dyskCommand> --json`
   (`--json` is not added twice).
3. Waits for the command's block, captures its output, and parses the JSON
   only when rex finished in time with all of its output.
4. Always kills the session, even after a failure. A kill that fails is
   retried on the host's next collection, and unloading the plugin waits up to
   5 seconds for running collections to finish and kill their sessions.

Sessions are named `bb-mission-control-<installation>-<expires>-<random>`. The
installation id is random and kept in the plugin's storage, so a second bb
server using the same Rex hosts has its own namespace. The expiry is set when
the session starts, from the time limit it runs with plus 30 seconds. Before
collecting, a host's sessions in this installation's namespace that are more
than a minute past their expiry are killed as leftovers of a crashed run;
nothing else is touched. The collection's time limit starts after that cleanup.

dysk sizes come from its block counts. Used is what is not available to you,
as `df` reports it, so the percentage and the free space agree. Bound, remote
and unreachable mounts are dropped. Only the machine's own disk is shown and
counted: its root storage (`/`, and on macOS `/System/Volumes/Data`) is always
kept; removable media (disk images, such as the one a network Time Machine
backup mounts, SD cards, most flash sticks), Time Machine mounts and, on macOS,
everything under `/Volumes/` (external drives) are dropped. Mounts that share
free space are merged into one bar, keeping the shortest mount point: mounts of
one device, and APFS volumes of one container. `mounts` keeps only the listed
mount points, on any local disk; list an internal second drive or an external
one there to watch it. Network mounts are never shown.
Machine labels must be unique. Bars turn amber at 80% and red at 90%.

Results are cached per machine, keyed by its label, rex host and mounts. The
page shows cached results at once and collects machines older than
`diskCacheMinutes` in the background. Changing `rexExecutable`, `rexEnv` or
`dyskCommand` drops the cache; a collection still running finishes or times out,
and its results are discarded. Changes to other settings keep running
collections and their results. An
unreachable machine keeps its last data, dimmed, with its age.

A bare `rexExecutable` is looked up on PATH, then at `~/.local/bin/rex`, then
inside `Rex*.app` in `/Applications` and `~/Applications`. The bb server may not
have the `REX_HOME` your login shell sets; without it rex reads another home and
may not know your hosts, so copy it into `rexEnv`.

Collection sits behind a small interface (`disk/collector.ts`): a collector
takes the configured machines and returns one result per machine. Another way
to collect is a new collector and a server wiring change; the page and the RPC
contract stay the same.

## Agents

Coordinator agents get the `mission-control` skill. They read the board with:

```sh
bb plugin rpc call mission-control missionSnapshot --json
```

## Requirements

- BB 0.51 or later.
- kata 0.24 or later on the bb server machine, for Now, Next, Blocked and the
  counters. Lists are read in pages of 1,000 through `kata list --cursor`.
- rex on the bb server machine and [dysk](https://dystroy.org/dysk/) on each
  rex host, for Disk.
