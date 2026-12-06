# Kata task view for BB

Author: [mishamsk](https://github.com/mishamsk)

A **Tasks** page in BB's navigation for task-level Kata work across your
projects:

- **Ready**: what `kata ready` offers, minus hidden projects and labels.
- **In progress**: open items with an owner, grouped by owner.
- **Blocked**: items flagged for attention and items with an open blocker, with
  the reason and the blocking items.
- **By initiative**: each initiative in your chosen lanes, its children and
  grandchildren, open and closed counts, and the bb thread coordinating it.
- **Recent**: items closed in the last few days, with the close reason,
  message, evidence kinds and who closed them.

Each initiative header links back to Mission control when that plugin is
installed, and Mission control links each initiative to its tasks here
(`initiatives/<ref>` under the page shows one initiative).

Every row shows priority, ref, title, owner, labels, the attention flag,
open blockers, the parent and when it last changed. Selecting a row opens its
detail: body, comments, links and recent activity. Rows group by project or by
initiative, someday items stay hidden unless you show them, and the page keeps
your grouping, toggles and density per browser. `j`/`k` or the arrow keys move
between rows, Enter opens one, and Esc closes the detail.

The page is read-only on Kata except for two writes on items that need you:
**Comment** and **Resolve** (see [Writes](#writes)). Without `writeActor` it
writes nothing at all.

## Data contract

Your Kata conventions are plugin settings; nothing about your projects is built
in.

| Requirement | Settings and Kata reads |
| --- | --- |
| Projects shown | Every active project except `excludedProjects`. Items there are never rows, but still name a row's parent or initiative. |
| Hidden items | Items with any of `excludedLabels`. Items whose `somedayKey` is set (to anything but `false`) are hidden until you turn on Someday. |
| Sorting | Priority ascending (0 first, unset last), then most recently updated. |
| Ready | `kata ready --all`. Kata already leaves someday items out. |
| In progress | Open items (`kata list --all --status open`) with an owner. |
| Blocked | Open items whose `attentionKey` is one of `attentionValues`, with the reason from `attentionMessageKey`, plus open items with a blocker Kata does not report closed. |
| By initiative | Open items in `initiativeProject` (with `initiativeLabel`, when set) whose `laneKey` is one of `initiativeLaneValues`, in that order. Children and grandchildren come from parent links in the open list. Counts are Kata's child counts, shown as Kata's, as they include tasks the page hides. When the open or closed read failed or was cut off, the tree says so instead of showing no tasks. `threadKey` names the coordinating bb thread. |
| Initiative of an item | Its nearest ancestor in `initiativeProject`; without that setting, its topmost known ancestor. |
| Recent | Per shown project, every closed item (`kata list --status closed`, page by page with Kata's cursor, up to 2,000 per project) joined with `kata audit closes` for the reason, message, evidence kinds and actor. Kata cannot filter or sort by close time, so the whole list is read. An item is in the `recentDays` window by its close time, or else its latest close event, never by its last update; an item with neither, or with one that does not parse, is left out and counted in a warning. An item listed twice (a reimport can move it between pages) shows once. An item with a close event in the window that no page listed, because it closed while the pages were read, is read with `kata show`, with its parent from the links, and shown when it is still closed. Recent says so when such an item cannot be read (one Kata no longer finds was deleted, and is left out), and By initiative when its parent is not known. Without a project's close log, Recent and By initiative's closed children say they may be incomplete. A project with more than 2,000 closed items counts as cut off. The project list is read again once it is a cache period old, and on a refresh. Kata reports evidence kinds (commit, pr, test), not their values. |
| Exclusions | `excludedProjects` and `excludedLabels` filter what the lists show; they are not access control. A direct link to an excluded item still opens its detail, as do links from rows to their parents and initiatives. Writes stay limited to items flagged for attention. |
| Detail | `kata show <ref>`, plus `kata digest --project-id <id> --since <recentDays>d` filtered to the item for Activity. The kata CLI cannot list one item's events, so Activity covers only the recent window. |

Each tab reads only what it needs when you open it. When part of a tab cannot
be read, the page says so instead of showing it as empty, and an empty list
from a read that was cut off, incomplete or an older copy says what was found, not that
nothing exists.

## Writes

Comment and Resolve show only on items flagged with one of `attentionValues`,
and only when `writeActor`, `attentionKey` and `attentionValues` are set and
Kata would record the writes as `writeActor`. The plugin checks every kata call against a fixed
table before it starts: the reads above, `meta get`, `status`, and these
writes. Nothing else can run.

**The actor.** Replies post as `writeActor`, passed to kata as one argument
(`--as=<actor>`). The plugin follows Kata's actor rule (anything but blank or
`bootstrap` in any case), so `Alice Smith` and `-alice` work, but is slightly
stricter: it normalises full-width letters before comparing, so `ＢＯＯＴＳＴＲＡＰ`
is refused, and it refuses an actor with leading or trailing whitespace. When the Kata token
carries an identity, Kata records every write as the token's actor and ignores
`--as`, so writes are on only when that identity is `writeActor`; otherwise the
page says writes are off and names both. `kata status <ref> --json` reports the
identity. The page asks it when it shows the item (again after a cache period or
a refresh), and kata rereads its credentials on every run (a token file may
change), so right before every comment and every clear, retries included, the
plugin runs `kata status` again with the same environment, then checks the
write scope once more, and only then starts the step. Unless Kata would record
the step as the actor shown and the scope is still live, that step and the rest
are not launched, and the result says what was already written. When kata cannot say, writes are
off. After each step the plugin also compares the author or actor in Kata's
answer with the one shown: if Kata recorded someone else, the result says so
(and Resolve stops before its next step). A success message names only the
actor Kata reported.

**Comment**

1. `kata meta get <ref> --json`. If the item is no longer flagged, nothing is
   written.
2. `kata comment <ref> --body=<text> --as=<actor> --idempotency-key bb-ktv-<id> --json`

**Resolve** first lists exactly what it will write and asks you to confirm. It
then acts on exactly what the confirmation showed.

1. `kata meta get <ref> --json`. If the revision, attention value or message
   differs from what the page showed, nothing is written.
2. The comment, as above. A comment does not change the item's revision R
   (checked against kata 0.24), so R still guards the next step.
3. `kata meta unset <ref> <attentionKey> --if-match <R> --if-value=<value> --as=<actor> --json`
   returns R2. If anything changed the item since you opened it, including a
   new message under the same flag, this fails and nothing is cleared.
4. `kata meta unset <ref> <attentionMessageKey> --if-match <R2> --if-value=<message> --as=<actor> --json`,
   when there was a message.

The `--if-value` guards send the values exactly as Kata stores them; the page
trims them only for display.

A Kata conflict (exit 5) means the item changed. Before the comment, nothing is
written; after it, the result names each step: what was written, what was not,
and what is not known. When Kata may have received a write but did not answer
(a timeout after connecting, a dropped connection, output that cannot be read),
the outcome is reported as unknown, never as not written. Only kata's error
envelope can show that nothing was sent: a refused connection, a timeout while
connecting, or an error Kata answered with, and never when it says "mutation
result may be unknown". Plain-text output without the envelope stays unknown.
The outcome is read from kata's raw output before anything is redacted. The
envelope is the last balanced JSON object in kata's output with an `error`
object, so neither a brace in an earlier line, a prefix on its line nor text
after it hides it.

Every item detail carries its `writer`: a write scope (a random value the
plugin keeps in memory), the actor and the attention keys a write would use.
The composer and the Resolve confirmation show these from the same detail read
as the item, never from the list. Comment and Resolve send back the scope, actor
and attention key they showed; if any differs from the live ones, nothing is
written and the page reads the item again. An open confirmation closes, saying
why, when a newer read brings another scope, actor, key or item state. The
plugin issues a new scope when it starts, when a setting that decides where, as
whom or on what writes land changes (`kataServer`, `kataAuthToken`, `kataEnv`,
`kataExecutable`, `writeActor`, the attention keys and values, or the
`KATA_*` environment kata inherits), once a scope is three days old by either
the wall clock or a monotonic clock, and when the wall clock jumps back more
than a minute. Display settings such as `recentDays` keep the scope. Writes
wait in the same queue as reads; right before each kata process starts, retries
included, the write checks again that its scope is still live. A display
setting changed meanwhile does not stop it.

Each reply draft has one request id. Kata's idempotency key is derived from the
scope and the request id, so retries under the same scope post a draft at most
once, and as a scope lives at most three days, Kata's seven-day memory of a key
covers them with four days to spare for clock skew. A request id reused under a
new scope is a new comment. A draft is bound to the scope it was started under:
under a new one it is not sent until you keep it for the new settings (as a new
request) or discard it. The id changes only when you edit the text after a send
that certainly posted nothing. Once the comment is posted the draft is consumed and the box starts
empty. When a reply's outcome is unknown and its scope has since been replaced,
or Kata says it already holds an earlier version of the reply under the key
(`idempotency_mismatch`), the page asks you to check the comments and then
start a new reply or discard the draft. Results stay on the item, also after Resolve hides the
composer. Writes run one at a time and are never cancelled
once started. Logs name the command, the item and the outcome, never the text.

### Limits

The write scope assumes the Kata at the configured address stays the same
daemon, and that clocks are roughly right. Outside BB, it can be fooled by:

- A clock corrected while the machine sleeps for days: neither clock the plugin
  reads sees the time lost, so a scope can outlive Kata's seven-day memory of
  its keys, and a retry of an unknown reply could post it twice.
- A jump of Kata's own clock: Kata may forget a key early, with the same effect.
- Another daemon behind the same address (a restored or cloned one): writes
  under a live scope go to it.
- A token file replaced after `kata status` loads its credential and before the
  write it guards loads its own: Kata records that step as the new token's
  actor. When Kata's write receipt names that actor, the result reports it and
  Resolve stops there. If the receipt is lost, the outcome is unknown. A
  replacement token without an identity records the `--as` actor.
- A settings save that lands while a step is starting: BB's settings read is
  not atomic with its change notice, so that one step can complete on the
  previously configured server (the one whose item the confirmation showed).
  Later steps stop.

Recent can miss a close for one refresh, and still say it is complete: a close
Kata records only through provider sync (which logs no close event), or an item
reopened and closed again while a project's closed list is being read. The next
read finds it in the closed list.

## Settings

Every value about your setup defaults to empty; a feature whose settings are
empty hides itself. Without `kataServer` the page shows a setup card; By
initiative shows its own until its settings are set.

| Key | Default | Meaning |
| --- | --- | --- |
| `kataExecutable` | `kata` | Path to kata. The bb server's PATH may not include your version manager, so an absolute path is safest. |
| `kataServer` | | Kata daemon address, set as `KATA_SERVER`: an `https://` URL, or `unix:///absolute/path` for a local daemon's socket. Required. |
| `kataAuthToken` | | Secret. Sets `KATA_AUTH_TOKEN` when set. |
| `kataEnv` | | Secret. Extra `KEY=VALUE` entries for kata, separated by `;`. |
| `kataTimeoutSeconds` | 20 | Time limit for each kata call (5–120). |
| `cacheSeconds` | 60 | How long Kata data is cached (5–3600). Projects are cached for 10 minutes. |
| `excludedProjects` | | Comma-separated projects never shown as rows. |
| `excludedLabels` | | Comma-separated labels; items with any of them are always hidden. |
| `initiativeProject` | | Project that holds initiatives. By initiative needs it. |
| `initiativeLabel` | | Label that marks initiatives; empty takes every item in the lanes. |
| `laneKey`, `initiativeLaneValues` | | Lane key, and the comma-separated lanes By initiative shows, in order. Both needed for By initiative. |
| `threadKey` | | Key holding the coordinator's bb thread id. |
| `attentionKey`, `attentionValues`, `attentionMessageKey` | | Attention key, comma-separated values that count as blocked, and the reason key. The only keys Resolve clears. |
| `somedayKey` | | Key that parks an item. |
| `recentDays` | 7 | Window for Recent, the closed toggle and Activity (1–30). |
| `writeActor` | | Kata actor that writes run as (`--as`). Empty keeps the page read-only. When the Kata token carries an identity, it must be this actor, or writes stay off. |

```sh
P=kata-task-view
bb plugin config $P set kataServer <https://kata-host or unix:///path/to/socket>
bb plugin config $P set kataExecutable /absolute/path/to/kata
bb plugin config $P set excludedProjects <project>
bb plugin config $P set excludedLabels <label>
bb plugin config $P set initiativeProject <project>
bb plugin config $P set initiativeLabel <label>
bb plugin config $P set laneKey <key>
bb plugin config $P set initiativeLaneValues <value>,<value>
bb plugin config $P set threadKey <key>
bb plugin config $P set attentionKey <key>
bb plugin config $P set attentionValues <value>,<value>
bb plugin config $P set attentionMessageKey <key>
bb plugin config $P set somedayKey <key>
bb plugin config $P set writeActor <actor>
```

The Kata connection settings are this plugin's own: set them again even when
Mission control already has them.

### Kata connection

The connection follows the same rules as Mission control. kata has no option
to stop it from starting a daemon, so the plugin requires `kataServer`, always
sets it as `KATA_SERVER` (over `kataEnv` too) and drops `KATA_DAEMON`. For a
local daemon, run `kata daemon locate` and use its `unix:///` address.

Kata calls run one at a time. Once a call finds Kata unavailable, the rest of
that read stops waiting for it; a whole read also stops after three kata time
limits (at least 30 seconds). `KATA_HTTP_TIMEOUT` is set under the call's time
limit unless `kataEnv` sets it. When kata fails with "timed out while
connecting", the call is retried once with `GODEBUG=netdns=go`, and that
fallback is kept for the connection until the plugin reloads; a `GODEBUG` in
`kataEnv` always wins. The retry is safe for writes: kata had not reached the
daemon. A failure that kata marks "mutation result may be unknown" is never
retried. When a write's first try may have landed and its retry fails or is
refused, the first try's outcome stands, so it stays unknown. kata does not inherit identity variables (`KATA_ACTOR`,
`KATA_AUTHOR`, `KATA_TEAMMATE` and the like) from the plugin host; `kataEnv`
can still set them. `kataAuthToken`, `kataEnv` and other credentials in kata's environment
are removed from any error text the page shows or the plugin logs. A value
shorter than 4 characters cannot be removed safely, so when one appears in an
error the text is dropped and only the kind of error, the command and kata's
fixed phrases about whether anything was sent remain. This applies only to
kata's own output; the plugin's own messages, such as where kata was not
found, always show, with every configured secret removed however short:
`kataAuthToken` (even when `kataEnv` overrides it) and every `kataEnv` value.

When Kata is unreachable, each list keeps its last complete copy and the page
says how old it is. Copies are tied to the settings they were read with and to the version of
their stored shape; a copy from an older version is never shown.

## Agents

Agents get the `kata-task-view` skill. They read a tab with:

```sh
echo '{"tab":"blocked"}' > /tmp/tab.json
bb plugin rpc call kata-task-view view --input-file /tmp/tab.json --json
```

## Requirements

- BB 0.51 or later.
- kata 0.24 or later on the bb server machine.
