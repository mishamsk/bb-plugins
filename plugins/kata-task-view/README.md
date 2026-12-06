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
| Recent | Per shown project, `kata list --status closed` (newest updated first, 200 rows) joined with `kata audit closes` for the reason, message, evidence kinds and actor. An item is in the `recentDays` window by its close time, or else its latest close event, never by its last update; an item with neither is left out and counted in a warning. A refresh reads the project list again. Kata reports evidence kinds (commit, pr, test), not their values. |
| Exclusions | `excludedProjects` and `excludedLabels` filter what the lists show; they are not access control. A direct link to an excluded item still opens its detail, as do links from rows to their parents and initiatives. Writes stay limited to items flagged for attention. |
| Detail | `kata show <ref>`, plus `kata digest --project-id <id> --since <recentDays>d` filtered to the item for Activity. The kata CLI cannot list one item's events, so Activity covers only the recent window. |

Each tab reads only what it needs when you open it. When part of a tab cannot
be read, the page says so instead of showing it as empty, and an empty list
from a read that was cut off, incomplete or an older copy says what was found, not that
nothing exists.

## Writes

Comment and Resolve show only on items flagged with one of `attentionValues`,
and only when `writeActor`, `attentionKey` and `attentionValues` are set. The
plugin checks every kata call against a fixed table before it starts: the reads
above, `meta get`, and these writes. Nothing else can run.

**Comment**

1. `kata meta get <ref> --json`. If the item is no longer flagged, nothing is
   written.
2. `kata comment <ref> --body=<text> --as <writeActor> --idempotency-key bb-ktv-<id> --json`

**Resolve** first lists exactly what it will write and asks you to confirm.

1. `kata meta get <ref> --json`. If the revision, attention value or message
   differs from what the page showed, nothing is written.
2. The comment, as above. A comment does not change the item's revision R
   (checked against kata 0.24), so R still guards the next step.
3. `kata meta unset <ref> <attentionKey> --if-match <R> --if-value=<value> --as <writeActor> --json`
   returns R2. If anything changed the item since you opened it, including a
   new message under the same flag, this fails and nothing is cleared.
4. `kata meta unset <ref> <attentionMessageKey> --if-match <R2> --if-value=<message> --as <writeActor> --json`,
   when there was a message.

The `--if-value` guards send the values exactly as Kata stores them; the page
trims them only for display.

A Kata conflict (exit 5) means the item changed. Before the comment, nothing is
written; after it, the result names each step: what was written, what was not,
and what is not known. When Kata may have received a write but did not answer
(a timeout after connecting, a dropped connection, output that cannot be read),
the outcome is reported as unknown, never as not written; only a refused
connection or a timeout while connecting counts as nothing sent, and never when
kata's diagnostic says "mutation result may be unknown". The outcome is read from
kata's raw output before anything is redacted, and a connect failure only from
kata's error itself, not from earlier lines.

Every write carries the write scope the page was read under (`features.writeScope`
in the view): the Kata server, token, environment and conventions, the actor,
and whether writes are on. A write whose scope no longer matches the settings
writes nothing. Writes wait in the same queue as reads; right before each kata
process starts, retries included, the write checks the scope again, and stops
if the settings changed.

Each reply draft has one idempotency key. Retries reuse it, so Kata posts a
draft at most once; it changes only when you edit the text after a send that
certainly posted nothing. Once the comment is posted the draft is consumed and
the box starts empty. Kata remembers a key for seven days, so a reply whose
outcome is unknown is retried for six days from its first send; after that, or
when Kata says it already holds an earlier version of the reply under the key
(`idempotency_mismatch`), the page asks you to check the comments and then
start a new reply (a new key) or discard the draft. A reply that may have been
posted under another write scope (another server, token or actor) is never
sent again under its key either. The plugin enforces this too: it records when
and under which scope each request id first reached the comment step, and
refuses a retry after six days or under another scope (records are kept 90
days). Results stay on the item, also after Resolve hides the
composer. Writes run one at a time and are never cancelled
once started. Logs name the command, the item and the outcome, never the text.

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
| `writeActor` | | Kata actor that writes run as (`--as`). Empty keeps the page read-only. |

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
retried. kata does not inherit identity variables (`KATA_ACTOR`,
`KATA_AUTHOR`, `KATA_TEAMMATE` and the like) from the plugin host; `kataEnv`
can still set them. `kataAuthToken`, `kataEnv` and other credentials in kata's environment
are removed from any error text the page shows or the plugin logs. A value
shorter than 4 characters cannot be removed safely, so when one appears in an
error the text is dropped and only the kind of error, the command and kata's
fixed phrases about whether anything was sent remain. This applies only to
kata's own output; the plugin's own messages, such as where kata was not
found, always show.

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
