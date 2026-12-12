# Mission control for BB

Author: [mishamsk](https://github.com/mishamsk)

One page in BB's navigation for what is in flight and what needs you:

- **Now**: the Kata initiatives in your Now lane, by rank, with stage, appetite,
  hill position, child-task progress and the bb thread coordinating each one.
- **Next**: a compact strip of what comes after.
- **Needs you**: decision cards, the questions only you can answer, grouped by
  initiative as "Needs you · N", each with its question and a **Review & reply**
  button that opens the whole card in a modal over the board.
  See [Needs you](#needs-you).
- **Blocked**: items Kata flags for attention, open blockers, and coordinator
  threads that wait for your input, failed, or asked a question. The navigation
  badge counts these plus the cards under Needs you.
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

The plugin is read-only on Kata: it runs `kata list` and `kata show` and never
writes. Reply in a decision card's modal is the Kata task view's own reply,
which writes the answer. `kataAuthToken`, `kataEnv` and `rexEnv` are secret settings: they stay on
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
- An item whose `attentionKey` is one of `attentionValues` is blocked, with the
  reason from `attentionMessageKey`. It is shown under its initiative when it is
  the initiative, its child or a grandchild (in either lane), and under
  **Other** otherwise. A flagged decision card shows under Needs you instead.
- An open blocker blocks an initiative in Now or Next, and any open child that
  `kata show` returns with the initiative. Closed and excluded items are
  skipped, and a blocker counts unless Kata reports it closed. Children known
  only through a link (`kata show` lists them in `links`, not `children`) count
  toward progress, but their blockers are not checked.
- Counters: open `ideaLabel` items whose `stageKey` is `triageStageValue`, and
  open items that have `decayKey` set to any value.

## Needs you

A decision card is a Kata item in `project`, labelled `decisionLabel` (default
`decision`) and flagged with one of `attentionValues`: a question only you can answer,
with the question in `attentionMessageKey`. Such an item **needs you**, which
is different from a coordinator that is **waiting**:

- **Needs you** comes from Kata. Each card counts once, in the Needs you tile
  and the navigation badge, and shows under Needs you instead of Blocked. A
  card under a Now or Next initiative (its child or grandchild) is grouped
  under it, and the initiative's row says "Needs you · N"; other cards are
  listed last.
- **Waiting** comes from bb: a coordinator thread with a pending question or a
  worker waiting for input. It counts in In flight's "waiting" tally and shows
  under Blocked with "Open thread".

Cards are counted apart from In flight rather than added to its "waiting"
tally, because that tally counts Now initiatives by their coordinator's state
and its parts add up to the number of initiatives. Once you answer a card, its
flag is cleared and it leaves Needs you, even while it stays open in Kata until
it is acted on.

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
modal under **Notes on linked documents**. After updating, install both plugins and **reload bb**: an
earlier version still running in the page sends replies without their notes. Mission control writes
nothing itself: the modal reads the card through the task view's `detail` RPC
and answers through its `reply` RPC, so the task view's preflight, answer
line, idempotency and notice to the thread that routes your decisions all
apply unchanged. When a reply settles, the board reads Kata again, so an
answered card leaves Needs you; the modal stays open on the result ("Replied
…", "Reply: finish" after a partial write, or the soft note when the thread
was not told). Esc, the close button or a click outside closes it; focus stays
inside while it is open and returns to the card's button.

A draft typed in the modal is kept when you close it and open it again. Both
plugins carry the same card code (`packages/decision-card` in this
repository), and its drafts live in one store per page that both share, so a
reply started in the modal shows, with the same request, in the task view
too.

The button reads **Review & reply** when the task view says it can reply now
(its `replyStatus`: writes on, decision cards set up). The modal replies only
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
is an ordinary flagged item here, under Blocked.

## Coordinators

The coordinator's state comes from bb: **waiting** (a pending question or
approval), **failed**, and **question** count as blocked. **Question** is a
guess: the thread is idle, has unread activity, and its last reply ends its
final paragraph with a question mark. It can be wrong in either direction.
Other states are running, queued (created but not started), idle, host
offline, archived, and a broken link when the thread no longer exists. The In
flight tile splits the total into running, waiting, failed, idle, unstaffed and
other (queued, offline, archived, broken or unknown).

A coordinator is often idle between turns while its workers do the work, so
its descendant threads count too, hidden ones included, down to three levels
(children, their children and theirs), leaving out archived threads and
anything below one. A coordinator is **running** while one of its workers runs
a turn or background work, or it runs background work itself (a subagent, a
command such as a thread wait, or a workflow); the tooltip says e.g. "2
workers running". Running workers also outrank a coordinator that is only
offline or queued ("coordinator offline · 2 workers running"). A worker
waiting for input makes its coordinator **waiting**: the reason names the
worker and Blocked opens the worker's thread. A worker that coordinates
another Now initiative can therefore appear twice in Blocked, once per
initiative. The coordinator's own pending question and failure come first, and
its own question comes before work that only runs elsewhere.

A refresh reads bb with a bounded number of calls, shared by all
coordinators: one list call per 200 coordinators, one archive lookup per 200
ids that list left out, one descendant listing per 200 coordinators, and one
list call per 200 distinct descendants, plus a call per coordinator with a
pending question or an unread last reply. bb returns each coordinator's whole
tree, so the depth limit and the cap of 200 descendants per coordinator apply
after the listing; a large tree costs more list calls, not more listings. A
coordinator with more than 200 descendants shows only what its own thread
proves, like one whose workers could not be read.

When part of the board cannot be read, the page says so instead of showing it
as empty. Failed attention reads keep that value's entries from the last good
board. When bb cannot be read at all, the coordinators keep their last known
state for up to two cache periods (`cacheSeconds`) after that board, counted
in the In flight tile but not added to Blocked, and show as unknown after
that. A coordinator read only partly, such as one whose workers could not be
read, shows only what its own thread proves (its pending question, failure,
running turn or background work, or question) and is otherwise unknown; an old
state is never carried over. Such a partial board never replaces the last good
one, except when only workers were unread, and the page never shows "All
clear" or "Nothing is blocked" for it.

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

All board viewers can see private PR details returned by this token.
Restrict a fine-grained personal access token to the intended repositories
under one owner. Use **Pull requests — Read** for [PRs and their commits](https://docs.github.com/en/rest/pulls/pulls#list-commits-on-a-pull-request)
and [reviews](https://docs.github.com/en/rest/pulls/reviews), **Commit statuses — Read**
for [statuses](https://docs.github.com/en/rest/commits/statuses), and the automatic
**Metadata — Read**. No write access is needed.

GitHub documents these permissions for the corresponding REST reads. Its
[GraphQL rollup](https://docs.github.com/en/graphql/reference/commits#statuscheckrollup)
combines statuses and check runs. The widget asks only for the last commit's
`statusCheckRollup.state`. [Fine-grained PATs cannot call the Checks API](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#fine-grained-personal-access-tokens-limitations)
and have no separate Checks grant. Verify the aggregate badge on a known
private PR after setup. Missing fields show as unknown.

Use bb's secure form on the bb server host. Replace the placeholders with
the machine and a dedicated absolute dotenv path outside the repository.

```sh
bb secret request GITHUB_TOKEN --host <machine> --write-env <absolute-path>
bb plugin config mission-control set githubTokenEnvFile <absolute-path>
```

Only the path and variable name belong in settings. The server reads the
assignment on each RPC, including refresh. An unreadable or missing assignment
shows Connect GitHub. A change of token discards cached rows. The server sends
serial GraphQL batches of up to 20 to api.github.com and respects rate limits.
A timeout can show dimmed cached rows with their age. Retry refreshes PRs.
The widget reports incomplete results and hides inaccessible rows.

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
| `attentionKey`, `attentionValues`, `attentionMessageKey` | | Attention key, comma-separated values that count as blocked, and the reason key. |
| `decisionLabel` | `decision` | Label that marks decision cards in `project`; flagged ones show under Needs you. Must match the Kata task view's `decisionLabel`. Empty treats them as any other flagged item. |
| `ideaLabel`, `triageStageValue`, `decayKey` | | Optional counters. |
| `usageMachines` | | Comma-separated bb machines to read usage from, by machine id or name. `<provider>:<machine>` limits only that provider (such as `claude-code:<machine>`) and wins over plain entries for it. Only an empty value reads every machine; an entry with an empty half, or separators alone, is rejected, and the page reports entries that match no machine. |
| `githubTokenEnvFile` | empty | Absolute path to the dotenv file on the bb server. |
| `githubTokenEnvVar` | GITHUB_TOKEN | Name of the token assignment. |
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
