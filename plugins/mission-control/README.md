# Mission control for BB

Author: [mishamsk](https://github.com/mishamsk)

One page in BB's navigation for what is in flight and what needs you:

- **Now**: the Kata initiatives in your Now lane, by rank, with stage, appetite,
  hill position, child-task progress, up to two Ready tasks and the coordinating thread.
- **Next**: a compact strip of what comes after.
- **[Needs you](#needs-you)** groups decision cards, direct requests for
  input and bb questions or approvals by initiative.
- **Blocked** shows reported stalls and failed coordinators. The navigation
  badge counts each issue or thread once across Blocked and Needs you.
- **[Inactive threads](#inactive-threads)** lists uncovered coordinators and
  PR owners separately, with their age and a link. They add nothing to the badge.
- **Counters**: ideas waiting for triage and decay candidates.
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

When the [Kata task view](../kata-task-view) plugin is installed, each Now
initiative's child-task bar and its **Tasks →** link, and the **Tasks →** link
on each Next card, open that initiative's tasks there, and a Kata item under
Blocked opens its detail there (its ref), with a small **Kata web UI ↗**
beside it for Kata's own web UI. Without the task view the ref opens Kata's
web UI.

Each widget loads on its own, so a slow Kata or Rex call never holds up the
rest. The refresh button in the header reloads everything; each disk card also
has its own refresh.

Mission control reads Kata through `kata list`, `kata ready` and `kata show`.
Tasks handles all writes from the review dialogs. `kataAuthToken`, `kataEnv` and `rexEnv` are secret settings: they stay on
the bb server, and their values are removed from any error text the page shows
or the plugin logs. A value shorter than 4 characters cannot be removed safely,
so when one appears in a kata error the text is dropped and only the kind of
error, the command and kata's fixed connection phrases remain. The plugin's
own messages, such as where kata was not found, always show, with every
configured secret removed however short: `kataAuthToken` (even when `kataEnv`
overrides it) and every `kataEnv` value. kata's error envelope is the last
balanced JSON object in its output with an `error` object, so neither a brace
in an earlier line, a prefix on its line nor text after it hides it.

## Data contract

The page reads your Kata conventions from settings. Nothing about your project
is built in.

- Initiatives are open items in `project` with the `initiativeLabel` label.
  Items with any of `excludedLabels` are always dropped.
- The lane is metadata `laneKey`: `laneNowValue` puts an item in Now and
  `laneNextValue` in Next. Now is sorted by `rankKey` read as a number,
  ascending; unranked items go last.
- `stageKey` and `appetiteKey` (S, M or L) are shown as is. `hillKey` shows a
  hill: `hillUphillValue` puts the dot uphill and `hillDownhillValue` downhill;
  any other value is shown as text.
- Children are the items linked to an initiative as its children, including
  ones in other projects. The bar shows closed out of total.
- `threadKey` holds the id of the bb thread coordinating an initiative. A Now
  initiative without one is unstaffed.
- Flags come from open items whose `attentionKey` matches one of
  `attentionValues`. The reason comes from `attentionMessageKey`. The board
  groups children and mapped grandchildren across projects under their Now
  or Next initiative. Unmapped flags appear in **Other** in their section.
- Use `stuck` when a current commitment cannot progress. Describe the cause
  and the action that would unblock it. A child stall leaves the initiative's
  color alone. Only a stall on the initiative itself or failure of its Now
  coordinator turns the whole row red. Custom attention values retain their
  stall meaning, except for `needs-human` and decision cards.
- Dependency edges (`blocked_by`) stay in Tasks and Kata's readiness rules,
  including initiative and cross-project edges. Routine sequencing needs no
  flag. A real stall without a flag can go unnoticed.
- Counters show open `ideaLabel` items whose `stageKey` is `triageStageValue`, and
  open items that have `decayKey` set to any value.

## Ready tasks

Each board refresh with Now work reads `kata ready --all --json` once, shared
by every row through the board cache. It uses the same parent links as flags,
including cross-project children and grandchildren whose parent is known
from the initiative's `kata show`. It makes no extra task reads. Hidden rows,
excluded labels, initiatives, decision-labelled items and flagged work are
skipped. The first two tasks by ascending priority (unset last), newest update,
then qualified ref link to the Ready tab in Tasks, with Kata web links as a
fallback. **Tasks →** still opens the initiative. An empty result leaves the
preview blank. Incomplete and failed reads are marked. Next has no preview.

## Needs you

A decision card is an open item in `project` with `decisionLabel` (default
`decision`) and a configured attention value. It appears once with its
question from `attentionMessageKey`. Web URLs in requests and titles open
directly. bb questions and approvals still open the waiting thread.

**Review & resolve** opens other `needs-human` tasks in the same dialog,
with the current request, description, comments, links and Tasks composer.
**Comment** leaves the flag in place. **Resolve** asks for confirmation,
posts the comment and clears the attention keys if the task still matches.
Both actions check the reviewed revision, flag and message in the Tasks write
queue. Neither closes the task or sends a notification. Both refresh the board.

Use Kata task view 0.8.0 or later with writes enabled and `needs-human` in
`attentionValues`. Otherwise the button reads **Review card**. A failed read,
closed task, changed request or unavailable writer leaves the dialog read-only.
The task ref and Kata web link remain available when configured.

**Now threads** counts distinct live coordinators and workers across the Now
trees already read, including hidden workers at every depth reached. Shared
threads count once. Archived branches and unstaffed initiatives add nothing.
The Now heading counts initiatives. Row chips describe coordinator subtrees.

Thread failures take priority, followed by pending bb input. A thread
waiting for its host counts as offline even if its stored status still says
active or its last background counters show work. An active turn takes
priority over cards and queued work. Failed queued work counts as failed
on an otherwise idle thread.

Idle owners of current Needs you cards count as waiting once per thread,
even with background commands or scheduled messages. Ownership comes from
the configured thread key or explicit decision thread links. Storage links,
inferred parents, Ready tasks and carried cards add no waits. Remaining
background work counts separately from queued work. Transitional or
unrecognized states show as unknown. Partial counts use confirmed rows
and current card evidence only.

Only a pending bb interaction creates a separate worker request, even if
the coordinator also needs input or failed. A card alone adds no request.
A coordinator that failed and has a pending
interaction itself gets one Blocked entry with both facts. Shared threads
appear under the first ranked relevant initiative, with a thread's own
coordinator entry taking precedence over a worker entry.

**Review & reply** opens the card in a modal over the board (full screen on a
phone), so you answer it without leaving the page. The modal shows the whole
card as the [Kata task view](../kata-task-view) reads it: its question,
options with the recommended one marked, recommendation, links, description
and comments, and the same reply box as the task view, including notes on
lines of the description: tap or drag its line numbers, add a note, and Reply
sends each note after the lines it quotes, then your reply (see the task
view's README). **Annotate** on a linked Markdown or HTML file closes the modal and opens it
in bb's file preview, where notes on selected text join the card's reply as a
compact reference (lines or a CSS selector) and a short excerpt, listed in the
modal under **Notes on linked documents**. Update both plugins and **reload bb**
to enable direct replies. Mission control
reads the card through the task view's `detail` RPC and uses its sole
`reply` writer. With delivery enabled, that writer sends the posted answer
and notes to the live requester identified by the **task view's** `threadKey`
on the card. It records accepted routes in Kata and sends only a routing
receipt to `decisionNotifyThread`. If the threads match, one reminder asks
the requester to read the card. An empty receipt setting disables both sends.
See [direct delivery](../kata-task-view/README.md#decisions).

After Reply the board reads Kata again. Answered cards leave Needs you and
the modal stays open on the result, including local queue times, partial
clears, and independent delivery, marker or receipt warnings. Esc, the close button or a click outside closes it; focus stays
inside while it is open and returns to the card's button.

A draft typed in the modal is kept when you close it and open it again. Both
plugins carry the same card code (`packages/decision-card` in this
repository), and its drafts live in one store per page that both share, so a
reply started in the modal shows, with the same request, in the task view
too. Drafts track the requester and routing settings. A submitted answer
cannot be redirected on Finish. If both flags cleared before delivery started,
**Deliver posted answer** can deliver the verified original. An uncertain
dispatch blocks another attempt across restarts until manually reconciled.

The button reads **Review & reply** when the task view says it can reply now
and explicitly supports direct delivery (`replyStatus` must return both
`reply: true` and `directReply: true`). The modal checks again at send time.
It replies only
then, and only when the card's own read has a writer: a card the task view
still cannot answer (an unreadable round, a token recorded as another actor)
says why in the modal. Otherwise the button reads **Review card** and the
modal is read-only, saying why. When reading the card again fails, the modal
keeps the copy it shows, says so with Retry, and turns Reply off until a read
succeeds. After a reply the board's read of Kata starts afresh rather than
joining one already running, so the answered card reliably leaves Needs you.
Focus and Esc stay with the modal only while you are in it: bb's own open
overlays (⌘K, a file link's menu) keep theirs, and the rest of bb stays
reachable. After a reply that took the card off the board, focus lands on
Needs you. Without
the task view the modal shows the board's own copy of the question and says
how to get the whole card. Its footer has **Open in Tasks** (the card's page
in the task view) and a small **Open in Kata web UI ↗**, which opens Kata's
own web UI in your browser; nothing else leaves bb. An empty `decisionLabel`
treats cards like any other flagged item.

The task view decides what a decision card is by the same rule: its
`decisionLabel` in its `initiativeProject`. Set both plugins' `decisionLabel`
to the same label, and the task view's `initiativeProject` to this plugin's
`project`, so both count the same cards. A labelled item in another project
follows the ordinary attention rules here.

## Coordinators

The Now row links to the coordinator in bb. A pending interaction means
**waiting**. An idle thread's unread last reply ending in a question mark
adds a possible-question hint only. It counts as idle and never creates an
alert.

The coordinator counts as running during a turn, background work or work by
a live descendant within three levels, even if the coordinator itself is
queued or offline. Pending input takes priority over running. Failure takes
priority on the coordinator chip. The board reads up to 200 descendants per
Now coordinator, including hidden workers and excluding archived branches.
It checks waits at every depth it reads. A larger tree leaves the aggregate
status uncertain and can omit waits beyond the cap.

bb lists coordinators, archived misses, descendants and worker rows in batches
of up to 200 IDs. A pending interaction or idle unread reply adds a detail
read for the coordinator.

When part of the board cannot be read, the page says so instead of showing it
as empty. Failed attention reads keep that value's entries from the last good
board. When bb cannot be read at all, the coordinators keep their last known
state for up to two cache periods (`cacheSeconds`) after that board without
creating fresh alerts, then show as unknown. The thread tile is unavailable
during a failed bb read or on older snapshots without thread counts. A
coordinator read only partly, such as one whose workers could not be
read, shows only what its own thread proves (its pending question, failure,
running turn or background work) and is otherwise unknown. A partial board
can replace the last good one when the only gaps are worker data or Ready
previews. The coordinator and Ready reads start together. A failed or partial
Ready read still lets the board save new alerts and clear resolved ones.

## Inactive threads

The board checks for a common parent of the linked Now coordinator threads.
When all those links are live and agree, it reads the parent's descendants,
reusing known rows and fetching the rest in batches of 200. Every live direct
child counts as a coordinator for this check, including siblings without
an initiative. Their direct children whose titles start with `PR owner:` or
`PR-owner:` (case insensitive) count as PR owners. This convention can include
unrelated siblings or miss owners with different titles. The extra discovery
only feeds this neutral list.

A thread qualifies strictly more than `inactiveHours` after its own bb
`updatedAt` (48 hours by default). This is approximate. Reading or renaming
a thread can advance its timestamp and postpone the warning.
The list skips archived threads, threads
already in alerts and subtrees with running, queued, pending or background work.
Displayed decision cards, human requests, waits and the two displayed Ready
tasks cover their exact thread and its ancestors. The board uses the item's
`threadKey`, thread and thread-storage references in a card's `decision.links`,
or the waiting thread's ID. With no specific reference, it uses the linked
initiative's coordinator. Coverage never flows down to a PR owner from its
parent or sideways from a sibling. Stalls alone and further Ready tasks
provide no coverage.

bb can return live descendants below an omitted archived parent. The board
checks missing parents in batches and skips branches confirmed archived for
worker activity and inactivity candidates. For a visible item referencing a
thread outside the live tree, it looks up ancestors in batches of up to 200.
This preserves coverage of the live PR owner and coordinator even after
the referenced worker is archived.

An absent or ambiguous parent, stale board, incomplete lane, attention,
ancestry, Ready or thread reads, or unreadable decision links suppress this
list. An empty list therefore gives no guarantee that every thread is active.

## Pull requests

The optional `prStatus` widget reads `work.pr_url` (one HTTPS GitHub PR URL)
and `pr.urls` (a native JSON array of additional URLs) on implementation
issues. It combines both lists across active projects, including closed issues,
and skips excluded labels. It ignores close evidence. Since Kata pages
`--all` by creation, the reader merges both cursor reads by qualified issue,
sorts by latest update, then keeps the newest 200 issues with a warning if cut
short. A PR appears once with all its issue links. Like Blocked, it follows
parents across projects up to two levels to find a Now or Next initiative.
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

Every value about your setup defaults to empty; a feature whose settings are
empty hides itself. Without `kataServer`, `project`, `laneKey` and
`laneNowValue` the page shows a setup card; Usage and Disk still work.

| Key | Default | Meaning |
| --- | --- | --- |
| `kataExecutable` | `kata` | Path to kata. The bb server's PATH may not include your version manager, so an absolute path is safest. |
| `kataServer` | | Kata daemon address, set as `KATA_SERVER`: an `https://` URL, or `unix:///absolute/path` for a local daemon's socket. Required. |
| `kataAuthToken` | | Secret. Sets `KATA_AUTH_TOKEN` when set. |
| `kataEnv` | | Secret. Extra `KEY=VALUE` entries for kata, separated by `;`. |
| `kataTimeoutSeconds` | 20 | Time limit for each kata call (5–120). |
| `project` | | Kata project. Required. |
| `initiativeLabel`, `excludedLabels` | | Initiative label; comma-separated labels to drop. |
| `laneKey`, `laneNowValue`, `laneNextValue` | | Lane key and its Now and Next values. The first two are required. |
| `rankKey`, `stageKey`, `appetiteKey` | | Field keys. |
| `hillKey`, `hillUphillValue`, `hillDownhillValue` | | Hill key and values. |
| `threadKey` | | Key holding the coordinator's bb thread id. |
| `inactiveHours` | 48 | Positive integer. List uncovered threads older than this many hours. |
| `attentionKey`, `attentionValues`, `attentionMessageKey` | | Attention key, comma-separated flag values (typically `stuck,needs-human`), and the reason key. |
| `decisionLabel` | `decision` | Label that marks decision cards in `project`; flagged ones show under Needs you. Must match the Kata task view's `decisionLabel`. Empty treats them as any other flagged item. |
| `ideaLabel`, `triageStageValue`, `decayKey` | | Optional counters. |
| `usageMachines` | | Comma-separated bb machines to read usage from, by machine id or name. `<provider>:<machine>` limits only that provider (such as `claude-code:<machine>`) and wins over plain entries for it. Only an empty value reads every machine; an entry with an empty half, or separators alone, is rejected, and the page reports entries that match no machine. |
| `ghExecutable` | `gh` | Path to the GitHub CLI on the bb server, logged in with `gh auth login`. A bare name is looked up on PATH, then in Homebrew's locations. Empty turns pull requests off. |
| `prLimit` | 10 | Positive integer, shared between Active and Merged. |
| `prMaxAgeDays` | 7 | Positive integer, rolling days of activity. |
| `cacheSeconds` | 60 | How long Kata, GitHub, bb and usage data are cached. |
| `rexExecutable` | `rex` | Path to rex. |
| `rexEnv` | | Secret. Extra `KEY=VALUE` entries for rex, separated by `;`, such as the `REX_HOME` your shell sets. |
| `diskMachines` | `[]` | JSON list of `{"label", "rexHost", "mounts"?}`. |
| `dyskCommand` | `dysk` | Command run on each host. |
| `diskTimeoutSeconds` | 20 | Time limit for each machine (5–120). |
| `diskCacheMinutes` | 30 | How long disk results are cached. |

```sh
P=mission-control
bb plugin config $P set kataServer <https://kata-host or unix:///path/to/socket>
bb plugin config $P set project <project>
bb plugin config $P set initiativeLabel <label>
bb plugin config $P set laneKey <key>
bb plugin config $P set laneNowValue <value>
bb plugin config $P set laneNextValue <value>
bb plugin config $P set rankKey <key>
bb plugin config $P set threadKey <key>
bb plugin config $P set attentionKey <key>
bb plugin config $P set attentionValues <value>,<value>
bb plugin config $P set attentionMessageKey <key>
bb plugin config $P set kataExecutable /absolute/path/to/kata
bb plugin config $P set diskMachines '[{"label":"Laptop","rexHost":"<rex-host>"}]'
```

### Kata connection

kata has no option to stop it from starting a daemon: with no explicit target it
falls back to an active or local daemon and may start or replace one. An
explicit `KATA_SERVER` is never replaced, so the plugin requires `kataServer`
and always sets it, over `kataEnv` too, and drops `KATA_DAEMON`. For a local
daemon, run `kata daemon locate` and use its `unix:///` address.

Kata calls run one at a time; with Go's own resolver, concurrent kata calls
time out while connecting. Once a call finds Kata unavailable, the rest of that
read stops waiting for it and those parts show as unavailable; a whole read
also stops after three kata time limits (at least 30 seconds). Each call runs kata with the environment above. `KATA_HTTP_TIMEOUT` is set under
the call's time limit (at most 5 seconds, kata's default) unless `kataEnv` sets
it. When kata fails with "timed out
while connecting", the call is retried once with `GODEBUG=netdns=go`, which
makes Go resolve names itself; the fallback is kept for that connection until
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
  counters. Lists are read in pages of 200 through `kata list --cursor`.
- rex on the bb server machine and [dysk](https://dystroy.org/dysk/) on each
  rex host, for Disk.
