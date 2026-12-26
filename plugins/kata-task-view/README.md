# Kata task view for BB

Author: [mishamsk](https://github.com/mishamsk)

A **Tasks** page in BB's navigation for task-level Kata work across your
projects:

- **Decisions**: decision tickets from every Kata project, the questions only
  you can answer, split into **Needs you**, **Answered, awaiting the creator**
  and **Open, not asking you**, plus the ones closed recently. See
  [Decisions](#decisions).
- **Ready**: what `kata ready` offers, minus hidden projects and labels.
- **In progress**: open items with an owner, grouped by owner.
- **Blocked**: items flagged for attention and items with an open blocker, with
  the reason and the blocking items.
- **By initiative**: each initiative in your chosen lanes, from any Kata
  project, with its deliveries (reviews and fixes under them), its decisions,
  the totals Mission control shares, its lead thread, assignee, stage and
  target repository. See [By initiative](#by-initiative).
- **Recent**: items closed in the last few days, with the close reason,
  message, evidence kinds and who closed them.

Each initiative header links back to Mission control when that plugin is
installed, and Mission control links each initiative to its tasks here
(`initiatives/<ref>` under the page shows one initiative).

Every row shows priority, ref, title, owner, labels, the attention flag,
open blockers, the parent and when it last changed. Selecting a row opens its
detail: body, comments, links and recent activity. On every tab, a page 900px
wide or more gives the detail the room: the list becomes a column of 22rem
(24rem from 1200px) on the left, where rows switch to their stacked layout,
and the detail takes the rest, its text kept to a readable width. On a
narrower page the detail replaces the list as a full sheet with Back. The
detail's header has **Kata web UI ↗**, which opens the item in Kata's own web
UI in your browser. Rows group by project or by
initiative, someday items stay hidden unless you show them, and the page keeps
your grouping, toggles and density per browser. `j`/`k` or the arrow keys move
between rows, Enter opens one, and Esc closes the detail.

In the detail pane, web URLs in titles and attention messages open directly.
Selecting a list row still opens the item. Mission control
0.13.0 and later can also show this composer for ordinary `needs-human`
requests. Its **Review & resolve** dialog shares drafts with Tasks in the same
page. Comment and Resolve leave the issue open and send no notifications.

The page is read-only on Kata except for writes on items that need you:
**Comment** and **Resolve**, and **Reply** on decision cards (see
[Writes](#writes)). Without `writeActor` it
writes nothing at all.

## Data contract

Your Kata conventions are plugin settings; nothing about your projects is built
in.

| Requirement | Settings and Kata reads |
| --- | --- |
| Projects shown | Every active project except `excludedProjects`. Items there are never rows, but still count toward initiatives and name a row's parent or initiative. |
| Hidden items | Items with any of `excludedLabels`. Items whose `somedayKey` is set (to anything but `false`) are hidden until you turn on Someday. |
| Sorting | Priority ascending (0 first, unset last), then most recently updated. |
| Ready | `kata ready --all`. Kata already leaves someday items out. |
| In progress | Open items (`kata list --all --status open`) with an owner. |
| Blocked | Open items whose `attentionKey` is one of `attentionValues`, with the reason from `attentionMessageKey`, plus open items with a blocker Kata does not report closed. |
| By initiative | Every issue, open and closed, of every active project (`kata list --project <p> --status all`, up to 2,000 per project). Open issues labelled `initiativeLabel` whose `laneKey` is one of `initiativeLaneValues` are listed, in that order, then by `rankKey`. Totals follow the rules shared with Mission control (see [By initiative](#by-initiative)); a project that cannot be read or is cut off makes every total partial and is named in a warning. |
| Initiative of an item | Its nearest ancestor labelled `initiativeLabel`, in any project, following parent links by UID, with its stage (shown when rows group by initiative, and in the detail). Other tabs place rows with the open list, and with By initiative's read when it is cached. |
| Recent | Per shown project, every closed item (`kata list --status closed`, page by page with Kata's cursor, up to 2,000 per project) joined with `kata audit closes` for the reason, message, evidence kinds and actor. Kata cannot filter or sort by close time, so the whole list is read. An item is in the `recentDays` window by its close time, or else its latest close event, never by its last update; an item with neither, or with one that does not parse, is left out and counted in a warning. An item listed twice (a reimport can move it between pages) shows once. An item with a close event in the window that no page listed, because it closed while the pages were read, is read with `kata show`, with its parent from the links, and shown when it is still closed. Recent says so when such an item cannot be read (one Kata no longer finds was deleted, and is left out). Without a project's close log, Recent says it may be incomplete. A project with more than 2,000 closed items counts as cut off. The project list is read again once it is a cache period old, and on a refresh. Kata reports evidence kinds (commit, pr, test), not their values. |
| Exclusions | `excludedProjects` and `excludedLabels` filter what the lists show; they are not access control. A direct link to an excluded item still opens its detail, as do links from rows to their parents and initiatives. Writes stay limited to items flagged for attention. |
| Decisions | Open items in any project labelled `decisionLabel` (`kata list --all --label <l> --status open`), and closed ones whose close time is in the `recentDays` window (`--status closed`), up to 2,000 each, read apart: when the closed read fails, the open tickets still show and only the closed section says it could not be read. They are listed even when their project is in `excludedProjects`; that is the one exception. A ticket with any of `excludedLabels` stays hidden, and someday never hides one. |
| Detail | `kata show <ref>`, plus `kata digest --project-id <id> --since <recentDays>d` filtered to the item for Activity. The kata CLI cannot list one item's events, so Activity covers only the recent window. |

Each tab reads only what it needs when you open it. When part of a tab cannot
be read, the page says so instead of showing it as empty, and an empty list
from a read that was cut off, incomplete or an older copy says what was found, not that
nothing exists.

## By initiative

An initiative is the Kata ticket that carries `initiativeLabel` (default
`initiative`), in any project; the page finds it wherever it lives, so a ticket
moved straight from one project to another shows at its new place. The counting
rules live in the shared [`packages/initiative-rollup`](../../packages/initiative-rollup),
so Mission control shows the same totals:

- **Header**: lane, title and project-qualified ref, stage (`stageKey`), target
  repository (`targetKey`), the lead (the root's `threadKey` thread) and the
  Kata assignee shown apart. An initiative nested in another names it.
- **Deliveries**: the root's direct children, except tickets labelled
  `decisionLabel`, `reviewLabel` (`review-round`) or `fixLabel`
  (`review-fix`) and nested initiatives. Each counts once, by UID, as **done**
  (closed as done), **waiting** (an open blocked-by prerequisite; only
  blocking links set order), **in progress** (assigned by Kata owner or
  `threadKey` thread) or **ready** (neither). A delivery closed for any other
  reason (wontfix, duplicate) is **dropped**: left out of the total and shown
  apart. Its row shows the state, its target repository and its owner thread.
  Reviews, fixes and other work under it are listed under it.
- **Totals**: `1 of 4 done`, then in progress, waiting and ready, the open
  requests for you (`needs-human` with no recorded answer, each ticket once,
  anywhere in the initiative) and the stalls (a delivery flagged with any other
  attention value; waiting on a dependency never counts). A nested initiative
  has its own totals and none of its work counts in the outer one.
- **Gaps**: a project that cannot be read, or is cut off, or an older copy of
  Kata's project list marks every total **partial**, as does a ticket whose Kata child count is higher than the
  children the page could read. Work whose parent cannot be read is named in a
  warning. Unavailable work is never counted as zero. Work with no initiative
  stays on the other tabs, grouped under **No initiative**.

Rows show open work; **Closed in last N days** adds work closed in the
`recentDays` window. Totals always count everything read.

## Decisions

A decision is a Kata ticket labelled `decisionLabel` (default `decision`), in
any project, one ticket per question. It can sit under an initiative or a
delivery, or stand alone. Mission control has its own `decisionLabel` setting;
set both to the same label, so both plugins count the same tickets. Its state
comes from Kata metadata alone, never from comments:

- **Needs you**: open, with `attentionKey` set to `needs-human` (listed in
  `attentionValues`) and no `decision.answer_id`. `attentionMessageKey` holds
  the one-line question. The tab counts these.
- **Answered, awaiting the creator**: open, with `decision.answer_id` (the ID
  of the saved reply). The creator reads it, handles it and closes the ticket.
- **Open, not asking you**: open, with neither; for example flagged `stuck`.
- **Closed**: handled; listed for the `recentDays` window, collapsed at the bottom.

The card's detail shows the question, its options as A/B/C rows with the
recommended one marked, its links, and its body rendered as Markdown. Every
metadata field is optional; one that is missing is left out, and one that
cannot be read is named and left out, so the body always shows:

| Key | Value |
| --- | --- |
| `decision.options` | JSON list of `{"key": "A", "label": "..."}`. |
| `decision.recommendation` | An option's key, such as `B` (that option is marked), or free text. |
| `decision.links` | JSON list of links, each with a `label` and a `kind`: `thread` (`threadId`) opens the thread; `thread-storage` (`threadId`, a relative `path`) and `file` (an absolute `path`) open bb's file preview; `url` (`href`, http or https) opens the page. A `file` link opens on `decisionFileHost`, never on a host the card names; without that setting its path shows as text with Copy. Any other kind, or a link missing its fields, shows its label only. |
| `decision.round` | The round of the question, `1` when the key is absent. When it is set but blank or not a whole number, Reply is off for that card. |

On a decision card **Reply** replaces Comment and Resolve. Type an answer, or
tap an option to put its key in the box (`B`, or `B: <your text>` when you
wrote something), then Reply.

On a card you can reply to, the description shows as numbered source lines
(bb's code view, with light Markdown highlighting) under an **Annotate /
Rendered** toggle. Tap or drag the line numbers to pick one line or a range,
then **Add note**. Notes are part of the reply draft: Reply sends one reply
whose text is, for each noted region in the description's order, its lines
quoted with `> `, a blank line and your note, then whatever you typed in the
reply box, blocks separated by blank lines. A note left empty is not sent;
**Preview the reply** under the box shows the exact text. When the picked text
appears more than once (a line repeated under every item), the pick bar says
so and offers **Include heading**, which starts the pick at the item's heading
or numbered line. A note keeps quoting the lines you picked even if the
description changes: it moves to the nearest place they still appear, and when
they are gone or appear in two places equally near, it is listed under the
description, still sent after the others, and can be edited or removed there.
Without notes the reply is the box's text exactly, as before.

You can also note what the card's linked documents say. On a card you can
reply to, each linked Markdown or HTML file (a thread's stored file, or a file
on `decisionFileHost`) has **Annotate**, which opens it in bb's file preview
with the **Annotate for card** viewer: select text in the preview and add a
note. HTML shows as static markup in a sandboxed frame: none of the report's
scripts run, it loads nothing (images and fonts only when embedded as data),
and its links only move within it, so content a report builds with scripts
(charts, generated tables) shows blank. The note joins the reply draft of the
card whose Annotate opened the file; each Annotate binds that plugin's preview
tab anew, so the same file opened from a card in Tasks and another in Mission
control keeps each tab on its own card. When
no card opened it (after a reload, say), pick one of the cards you can reply
to that are shown in the page; nothing is picked for you. Notes never quote the document, only a compact
reference and a short excerpt (at most 200 characters):

```text
> Rollout report · reports/rollout.md:L10–L11
> "Ship to everyone at once."

Not before the flag has soaked a week.
```

A Markdown note names its source lines, found by matching the selected words
(the first and last may be cut) against the text that shows; when they are
not there, or appear more than once anywhere in the file (link targets and
code included), it says `(excerpt only: …)` instead. An HTML
note names the block the selection starts in with a short CSS selector, checked
to select exactly that element (or the excerpt alone when none does) (`Plan · /srv/plan.html @ #risks > p:nth-of-type(2)`). The
card lists them under **Notes on linked documents** (reference, excerpt,
note, Edit and Remove). Reply sends the notes on the description first, then these,
grouped by file in the order of the card's current links (each file's notes
in the order added), then the reply box's text;
the preview and the length check include them. The viewer is registered with
no file extensions, so bb never uses it for a file on its own.

A reply whose outcome is unknown is held as sent: a retry, a new request after
new write settings, or a review for a changed question in the same round sends
exactly that text again, never edits made since, until the task view has
checked the card for the earlier request's answer. Only a new round lets it
go. Those edits stay on the draft; when the earlier reply turns out to be on
the card (from a send's result, or a fresh read showing the round answered and
the flag cleared), the card says
"Your earlier answer is on the card; your later edits were not sent" (or
"An answer for this round is already on the card; …" when only a card read,
or a Finish under another answer, shows it) and keeps
them to copy, or to send as a new reply while the round still takes one.
**Reply: finish** sends no text, so it is never refused for length; Reply's
length check measures the comment Kata gets (answer line and quoting).

Reply writes as Resolve does, with these differences:

1. The preflight is `kata show <ref> --json`: the item must still be an open
   decision card, at the revision, flag, message and round the page showed.
   Otherwise nothing is written. It also looks for an answer for the round
   already on the card (a comment whose first line starts
   `answer r:<short>.r<round>`, from Reply or from the decision thread's
   chat). With one there, no second answer is posted: Reply clears what is left
   of the flag and message (a message of only spaces included) under the same
   guards, says whether the answer there is this reply's own, and refuses with
   "An answer for round N is already on the card." when nothing is left. Only
   this reply's own answer (one whose `req` tag is this request's, or one of up
   to three earlier requests of the same reply that a restart or new write
   settings replaced; the tag hashes the request id alone) counts as posted and can be delivered. Under any other answer,
   from chat or a Reply on another page, the flag clears, the page keeps your
   text (it was not posted), and nobody is told. When Kata cuts the card's comments off and
   none of those shown is an answer, Reply refuses rather than risk a second
   one.
2. The comment is the answer line
   `answer r:<short>.r<round> · src button · req <tag>` (`<short>` is the id
   after `#`; `<tag>` is 8 hex characters of the request id's hash), then your
   text, each line quoted with `> `.
   Its idempotency key comes from the original write scope, request id, card
   and round. If a comment times out and a fresh read confirms the round is
   still unanswered, **Start a new reply** can retry the identical submission
   with the original tag and key. This requires the same question, card and
   route, a complete ledger and no previous dispatch.
3. The two clears, exactly as Resolve's.
4. **Direct delivery** goes to the thread that created the card, and only
   there. Set `threadKey` to the metadata key in which the creator records its
   exact bb thread ID on each decision card (the route). When Kata's `author`
   for the card is a bb thread ID, it must be that route; if they differ,
   nothing is sent. An author that is not a thread ID, such as a legacy actor
   name, keeps the recorded route. Reply never falls back to the owner, a link,
   parent or caller. It checks the live thread, then verifies the card, round,
   requester, answer, actor and settings again before sending. A missing,
   invalid, archived or changed requester, or a creator that differs from the
   route, leaves the answer in Kata with a warning. Except for a changed
   requester, a retry cannot help, so once both clears are verified the card
   offers no delivery retry.
5. The requester gets `[decision] r:<id> <qualified-ref>`, the quoted answer
   from Kata including notes, and instructions to check the question, current
   round, sole matching answer and any `applied r:<id>` before acting.
   Here `<id>` means `<short>.r<round>`. After applying the answer, the
   requester describes the action in `applied r:<id> → <what>` with
   idempotency key `ap-<id>`.
6. Once bb reports sent or queued, Reply records
   `routed r:<id> → <requester-id>` on that card under the same actor guard.
   No other thread gets a copy or receipt.

The send queues behind an active turn. Reply checks the requester's provider
and host, including matching model limits when available. Codex threads
bypass subscription limits because credits may still be available. The latest
cached reading per account counts. If every matching account is limited,
delivery waits until two minutes after the first account clears all applicable
full windows. Unknown usage sends normally. Both pages show scheduled times
in local time and distinguish an ordinary busy queue from a scheduled send.

**Check uncertain deliveries before acting.** A partial clear can still
deliver a posted answer. Finish uses the original quote and skips a round
already marked routed or applied. Replies for the same card run one at a
time. A timeout (10 seconds per bb send) or unknown response never triggers
an immediate fallback. Marker failures are shown separately
from acceptance. For each reply the plugin saves digests of the
submission and question in its existing KV, along with the hashed request
tag and comment key for an unanswered retry. It marks dispatch pending before
calling bb, and removes the guard once Kata confirms the final clear and
a routing or application marker. Finish requires
the original proof for every button answer, even with a routing marker.
The writer looks up that proof by card UID and round, so changing the
answer's source or request tag cannot bypass verification.
No message content goes into this guard. An unresolved dispatch blocks
another delivery across restarts. Check the card, thread and queue and
reconcile the ledger manually. An external sweep can race the send,
so do not automatically relay button answers, even if a marker is missing.

When the answer posts but the flag or message is not cleared, the page keeps
your reply and its request, says the answer is posted, and Reply finishes the
remaining step without posting it again; a finish that fails again still says
the answer is posted. After a restart or new write settings, such a reply
offers **Start a new reply**, whose finish finds the answer on the card. A card whose answer for the round is
on it while its flag or question is still set offers **Reply: finish**
instead of the reply box. After a lost write response, the writer checks
Kata again. If both fields are already clear and the original answer is
verified, delivery can proceed. **Deliver posted answer** recovers a verified
answer when no dispatch began. It never posts another answer or clears fields.

A draft is bound to its card, round, question, requester and routing settings.
Changes require review. A submitted reply cannot be redirected on Finish,
even after a scope change. Finish verifies the original question and answer
before each clear, including from another page. A changed answer with the
same author and request tag fails verification too. Recovery requires the
expected revision of the guarded final clear. **Use for round N** starts a separate request
after you review a new round.

After installing a new version of this plugin or Mission control, install
both and **reload bb**: an earlier version still running in the page shares
the reply drafts but sends replies without their notes.

## Writes

Comment and Resolve (and Reply, on decision cards) show only on items flagged with one of `attentionValues`,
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
   written. Mission control uses `guardedComment`, which also checks that
   the revision, flag and message still match the request shown in the dialog.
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
- An answer the decision thread posts in chat after Reply's preflight reads the
  card and before Reply posts its own: the round then has two answers, the
  chat's and the button's. Reply checks the ledger again before sending
  and holds competing answers for review. A change after that check can still race delivery.

Recent can miss a close for one refresh, and still say it is complete: a close
Kata records only through provider sync (which logs no close event), or an item
reopened and closed again while a project's closed list is being read. The next
read finds it in the closed list.

## Settings

Every value about your setup defaults to empty, apart from the neutral labels;
a feature whose settings are empty hides itself. Without `kataServer` the page
shows a setup card; By initiative and Decisions show their own until their
settings are set.

| Key | Default | Meaning |
| --- | --- | --- |
| `kataExecutable` | `kata` | Path to kata. The bb server's PATH may not include your version manager, so an absolute path is safest. |
| `kataServer` | | Kata daemon address, set as `KATA_SERVER`: an `https://` URL, or `unix:///absolute/path` for a local daemon's socket. Required. |
| `kataAuthToken` | | Secret. Sets `KATA_AUTH_TOKEN` when set. |
| `kataEnv` | | Secret. Extra `KEY=VALUE` entries for kata, separated by `;`. |
| `kataTimeoutSeconds` | 20 | Time limit for each kata call (5–120). |
| `cacheSeconds` | 60 | How long Kata data is cached (5–3600). Projects are cached for 10 minutes. |
| `excludedProjects` | | Comma-separated projects never shown as rows. Their items still count toward initiatives. |
| `excludedLabels` | | Comma-separated labels; items with any of them are always hidden, and left out of initiative totals with everything under them. |
| `initiativeLabel` | `initiative` | Label that marks an initiative's own ticket, in any project. By initiative needs it. |
| `laneKey`, `initiativeLaneValues` | | Lane key, and the comma-separated lanes By initiative shows, in order. Both needed for By initiative. |
| `stageKey`, `rankKey` | | Keys for an initiative's stage (shown on its header) and rank (orders a lane, lowest first; unranked last). |
| `threadKey` | | Key holding a bb thread id: an initiative's lead, a delivery's owner, or on a decision card the thread that created it, which alone gets Reply's answer. |
| `targetKey` | | Key naming the bb project (repository) an initiative or delivery targets. |
| `reviewLabel`, `fixLabel` | `review-round`, `review-fix` | Labels of review rounds and fixes: listed under their delivery, never counted as deliveries. |
| `attentionKey`, `attentionValues`, `attentionMessageKey` | | Attention key, comma-separated values that count as blocked, and the reason key. `needs-human` asks you and counts toward Needs you; any other value counts as a stall. The only keys Resolve clears. Decisions needs `attentionKey`. |
| `somedayKey` | | Key that parks an item. |
| `recentDays` | 7 | Window for Recent, the closed toggle and Activity (1–30). |
| `decisionLabel` | `decision` | Label that marks decision tickets, in any project. Empty hides Decisions. Set Mission control's `decisionLabel` to the same label. |
| `decisionFileHost` | | bb host id where `file` links on decision cards open (`bb machine list`); a host named on the card is ignored. Empty shows such paths as text with Copy. |
| `writeActor` | | Kata actor that writes run as (`--as`). Empty keeps the page read-only. When the Kata token carries an identity, it must be this actor, or writes stay off. |

```sh
P=kata-task-view
bb plugin config $P set kataServer <https://kata-host or unix:///path/to/socket>
bb plugin config $P set kataExecutable /absolute/path/to/kata
bb plugin config $P set excludedProjects <project>
bb plugin config $P set excludedLabels <label>
bb plugin config $P set initiativeLabel <label>
bb plugin config $P set laneKey <key>
bb plugin config $P set initiativeLaneValues <value>,<value>
bb plugin config $P set stageKey <key>
bb plugin config $P set rankKey <key>
bb plugin config $P set threadKey <key>
bb plugin config $P set targetKey <key>
bb plugin config $P set attentionKey <key>
bb plugin config $P set attentionValues <value>,<value>
bb plugin config $P set attentionMessageKey <key>
bb plugin config $P set somedayKey <key>
bb plugin config $P set writeActor <actor>
bb plugin config $P set decisionFileHost <host-id>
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
echo '{"tab":"decisions"}' > /tmp/tab.json
bb plugin rpc call kata-task-view view --input-file /tmp/tab.json --json
```

Mission control checks `replyStatus` (no input) for both `reply: true` and
`directReply: true` before enabling Reply. This check never contacts Kata.
Update both plugins and reload bb if direct replies are unavailable on an
older version. The writer rejects requests missing the card's binding.
The modal reads a card with `detail` and answers
it with `reply`, the same calls this page makes, so every rule above applies
to a reply sent from there. The card's UI and its drafts are shared code
(`packages/decision-card` in this repository) that both plugins build in; the
drafts live in one store per page, so a reply started in either page shows,
with the same request, in the other.

## Requirements

- BB 0.51 or later.
- kata 0.24 or later on the bb server machine.
