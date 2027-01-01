# Kata task view for BB

Author: [mishamsk](https://github.com/mishamsk)

A **Tasks** page in BB's navigation for task-level Kata work across your
projects:

- **Decisions**: decision tickets from every Kata project, the questions only
  you can answer, split into **Needs you**, **Answered, awaiting the creator**
  and **Open, not asking you**, plus the ones closed recently. See
  [Decisions](#decisions). The page opens here.
- **In progress**: open items with an owner, grouped by owner. Every group
  folds, and **Expand all** / **Collapse all** fold the whole list.
- **Recent**: items closed in the last few days, with the close reason,
  message, evidence kinds and who closed them.
- **All tasks**, at the end of the tab strip: every Kata task, a page of its
  own with filters (text, project, status, labels, owner, thread, initiative,
  lane, stage, attention, priority, ready or blocked, closed within) and
  optional grouping by initiative, owner or project. One initiative shows as
  its tree: its deliveries (reviews and fixes under them), its decisions, the
  totals Mission control shares, its lead thread, assignee, stage, target
  repository and site link. See [All tasks](#all-tasks) and
  [Initiatives](#initiatives).

The Ready, Blocked and By initiative tabs are gone from the page; agents can
still read those views (see [Agents](#agents)). Links to Ready and Blocked
open Decisions, and links to By initiative open All tasks on the same
initiative and item.

Each initiative header links back to Mission control when that plugin is
installed, and Mission control links each initiative to its tasks here
(`all/initiative=<ref>` under the page shows one initiative's tree). Any item,
a decision card in any project included, opens from a link; see [Links](#links).

Every row shows priority, ref, title, owner, labels, the attention flag,
open blockers, the parent and when it last changed. bb threads show by their
name everywhere (owners, assignees, leads, delivery owners, closers, comment
authors and activity); a thread bb does not know shows its ID. A thread name
opens that thread in bb, an initiative name opens the initiative's detail, the
parent opens its detail, and a ref or title opens its item. Selecting a row opens its
detail: body, comments, links and recent activity. On every tab, a page 900px
wide or more gives the detail the room: the list becomes a column of 22rem
(24rem from 1200px) on the left, where rows switch to their stacked layout,
and the detail takes the rest, its text kept to a readable width. On a
narrower page the detail replaces the list as a full sheet with Back. The
detail's header has **Kata web UI ↗**, which opens the item in Kata's own web
UI in your browser. Rows group by project or by
initiative (In progress also by owner, and All tasks by owner or not at all),
someday items stay hidden unless you show them, and the page keeps your
grouping, folded groups, All tasks filters, toggles and density per browser. `j`/`k` or the arrow keys move
between rows, Enter opens one, and Esc closes the detail. Hover a ticket ID, or
tab to it, for a button that copies the qualified ID (`project#ref`).

In the detail pane, web URLs in titles and attention messages open directly.
Selecting a list row still opens the item. **Review in Tasks** in Mission
control [opens the same detail](#links) for decisions and ordinary
`needs-human` requests. Comment and Resolve leave the issue open and send
no notifications.

The page is read-only on Kata except for writes on items that need you
(**Comment** and **Resolve**, and **Reply** on decision cards) and the
one-click closes on any open item (see [Writes](#writes)). Without `writeActor` it
writes nothing at all.

## Data contract

Your Kata conventions are plugin settings; nothing about your projects is built
in.

| Requirement | Settings and Kata reads |
| --- | --- |
| Projects shown | Every active project except `excludedProjects`. Items there are never rows, but still count toward initiatives and name a row's parent or initiative. |
| Hidden items | Items with any of `excludedLabels`. Items whose `somedayKey` is set (to anything but `false`) are hidden until you turn on Someday. |
| Sorting | Priority ascending (0 first, unset last), then most recently updated. |
| Ready (agents only) | `kata ready --all`. Kata already leaves someday items out. |
| In progress | Open items (`kata list --all --status open`) with an owner. |
| Thread names | `bb.sdk.threads`, for owners, closers, comment authors and activity actors shaped like bb thread IDs (`thr_…`), and on All tasks the owners and threads its filters offer, read with each view and detail, 200 IDs per call. Kata is never asked for names. A thread bb does not return, or a read that fails, shows the ID; names never fail a read. |
| Blocked (agents only) | Open items whose `attentionKey` is one of `attentionValues`, with the reason from `attentionMessageKey`, plus open items with a blocker Kata does not report closed. |
| All tasks | Every issue, open and closed, of every active project (`kata list --project <p> --status all`, up to 2,000 per project), read once per cache period and filtered on the bb server, so a filter change never reads Kata again. The ready filter adds `kata ready --all`. A project that cannot be read or is cut off is named in a warning. See [All tasks](#all-tasks). |
| By initiative (agents only) | The same read. Open issues labelled `initiativeLabel` whose `laneKey` is one of `initiativeLaneValues` are listed, in that order, then by `rankKey`. Totals follow the rules shared with Mission control (see [Initiatives](#initiatives)); a project that cannot be read or is cut off makes every total partial and is named in a warning. |
| Initiative of an item | Its nearest ancestor labelled `initiativeLabel`, in any project, following parent links by UID, with its stage (shown when rows group by initiative, and in the detail). Other tabs place rows with the open list, and with All tasks' read when it is cached. |
| Recent | Per shown project, every closed item (`kata list --status closed`, page by page with Kata's cursor, up to 2,000 per project) joined with `kata audit closes` for the reason, message, evidence kinds and actor. Kata cannot filter or sort by close time, so the whole list is read. An item is in the `recentDays` window by its close time, or else its latest close event, never by its last update; an item with neither, or with one that does not parse, is left out and counted in a warning. An item listed twice (a reimport can move it between pages) shows once. An item with a close event in the window that no page listed, because it closed while the pages were read, is read with `kata show`, with its parent from the links, and shown when it is still closed. Recent says so when such an item cannot be read (one Kata no longer finds was deleted, and is left out). Without a project's close log, Recent says it may be incomplete. A project with more than 2,000 closed items counts as cut off. The project list is read again once it is a cache period old, and on a refresh. Kata reports evidence kinds (commit, pr, test), not their values. |
| Exclusions | `excludedProjects` and `excludedLabels` filter what the lists show; they are not access control. A direct link to an excluded item still opens its detail, as do links from rows to their parents and initiatives. Answers stay limited to items that need you; any open item can be closed from its detail. |
| Decisions | Open items in any project labelled `decisionLabel` (`kata list --all --label <l> --status open`), and closed ones whose close time is in the `recentDays` window (`--status closed`), up to 2,000 each, read apart: when the closed read fails, the open tickets still show and only the closed section says it could not be read. They are listed even when their project is in `excludedProjects`; that is the one exception. A ticket with any of `excludedLabels` stays hidden, and someday never hides one. |
| Thread Info tab | All tasks' read of every issue, from the same cache, and the parent of each bb thread up to a match (see [Thread Info tab](#thread-info-tab)). |
| Detail | `kata show <ref>`, plus `kata digest --project-id <id> --since <recentDays>d` filtered to the item for Activity. The kata CLI cannot list one item's events, so Activity covers only the recent window. |

Each tab reads only what it needs when you open it. When part of a tab cannot
be read, the page says so instead of showing it as empty, and an empty list
from a read that was cut off, incomplete or an older copy says what was found, not that
nothing exists.

## All tasks

**All tasks**, at the right of the tab strip, lists every Kata task the page
shows: not in `excludedProjects`, without an `excludedLabels` label, and
someday items only with Someday on. It opens on every open task, by priority
then most recent update, two hundred rows at a time (**Show more**).

- **Filters**: the box matches words in the title or ref. **Open**,
  **Closed** or **All** sets the status. Behind **Filters**, a picker per
  field adds a value: project, label, owner (Kata assignee, by thread name),
  thread (`threadKey`), initiative, lane (`laneKey`), stage (`stageKey`),
  attention (`attentionKey`: any flag, a value, or none) and priority, each
  offering the values the tasks in that status use, plus **none** where a task
  can lack one. **Ready** (Kata's `kata ready` list) or **Blocked** (open with
  an open blocker) sets the state, and with closed tasks shown, **Closed
  within** limits them to the last 1, 7, 30 or 90 days. Every filter must
  match; within one, any value matches, except labels, which must all be there
  (as with `kata list --label`). Lane and stage are the task's own, else its
  initiative's. An initiative filter matches the initiative's own ticket and
  everything under it, nested initiatives and their work included. Each picked
  value shows as a chip that removes it;
  **Clear** returns to every open task.
- **Kept and linked**: the filters live in the page's route, so a link, a
  reload and Back show the same list. The page also keeps the last filters set
  on it per browser, and **All tasks** opens with them. A link from elsewhere
  shows its own filters and leaves the kept ones alone until you change one.
- **Grouping**: none, initiative, owner (by thread name) or project. Groups
  start collapsed; **Expand all** and **Collapse all** cover them, and the page
  keeps each group's state. An item opened from a link opens its group. Grouped
  by initiative, an initiative's own ticket sits in its group.
- **Drill-down**: a task opens its detail. An initiative, from its row, its
  group header, a parent chip or a detail link, shows as its tree (see
  [Initiatives](#initiatives)) with its detail open, the other filters still
  applied to the tree's rows. **List** shows the same initiative as rows that
  can group; **Tree** goes back.

## Initiatives

An initiative is the Kata ticket that carries `initiativeLabel` (default
`initiative`), in any project; the page finds it wherever it lives, so a ticket
moved straight from one project to another shows at its new place. All tasks
shows one at a time as a tree, whatever its lane, open or closed. The counting
rules live in the shared [`packages/initiative-rollup`](../../packages/initiative-rollup),
so Mission control shows the same totals:

- **Header**: lane, title and project-qualified ref, stage (`stageKey`), target
  repository (`targetKey`), the lead (the root's `threadKey` thread) and the
  Kata assignee shown apart. An initiative nested in another names it.
- **Site**: when the root's `plan.site` key holds an absolute http or https
  URL, such as a status page or roadmap, the header shows a **Site** link that
  opens it in your browser. Any other value shows no link. Set it with
  `kata meta set <ref> plan.site <url>`.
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
  is grouped under **No initiative**.

Rows follow All tasks' other filters: open work by default, closed work with
**Closed** or **All**. Totals always count everything read. Agents reading the
`initiatives` view get each initiative in the configured lanes, with
`"closed":true` adding work closed in the `recentDays` window.

### Thread Info tab

A bb thread's Info tab shows **Initiative: <title> · Site ↗** for each
initiative the thread works on whose root has a valid `plan.site`. **Site**
opens that URL and the title opens the initiative in Tasks.

- The thread leads the initiative (the root's `threadKey`), or its ID is the
  `threadKey` of a ticket at any depth under it. The nearest initiative above
  the ticket counts. Open and closed tickets and initiatives count, in any
  lane and project; `excludedLabels` still applies.
- A thread with no such ticket shows the initiatives of its nearest ancestor
  thread that has one. A thread whose own initiative has no site, or whose
  ticket has a parent that could not be read, does not fall back.
- It needs `kataServer`, `initiativeLabel` and `threadKey`. Nothing shows while
  it loads, without a match, or when Kata, any one project or the parent
  threads cannot be read. That includes a project past the 2,000-issue read
  limit, which hides the row on every thread. An older copy is never used.
- The row reads when the Info tab opens and does not poll; open the tab again
  to pick up a new site or ticket, within the `cacheSeconds` cache.

## Decisions

A decision is a Kata ticket labelled `decisionLabel` (default `decision`), in
any project, one ticket per question. It can sit under an initiative or a
delivery, or stand alone. Mission control has its own `decisionLabel` setting;
set both to the same label, so both plugins count the same tickets. Its state
comes from Kata metadata alone, never from comments:

- **Needs you**: open, with `attentionKey` set to `needs-human` (listed in
  `attentionValues`) and no `decision.answer_id`. `attentionMessageKey` holds
  the one-line question. The tab counts these.
- **Answered, awaiting the creator**: open, with `decision.answer_id` (the UID
  of the comment that holds the answer). The creator reads it, handles it and
  closes the ticket with the outcome. The delivery it belongs to stays open.
- **Open, not asking you**: open, with neither; for example flagged `stuck`.
- **Closed**: handled; listed for the `recentDays` window, collapsed at the bottom.

A changed question is a new linked decision ticket, and the old one closes as
superseded; nothing about that is special here. Old comments, including the
`answer r:…`, `routed` and `applied` lines of earlier versions, show as plain
history and decide nothing.

The card's detail shows the question, its options as A/B/C rows with the
recommended one marked, its links, and its body rendered as Markdown. Every
metadata field is optional; one that is missing is left out, and one that
cannot be read is named and left out, so the body always shows:

| Key | Value |
| --- | --- |
| `decision.options` | JSON list of `{"key": "A", "label": "..."}`. |
| `decision.recommendation` | An option's key, such as `B` (that option is marked), or free text. |
| `decision.links` | JSON list of links, each with a `label` and a `kind`: `thread` (`threadId`) opens the thread; `thread-storage` (`threadId`, a relative `path`) and `file` (an absolute `path`) open bb's file preview; `url` (`href`, http or https) opens the page. A `file` link opens on `decisionFileHost`, never on a host the card names; without that setting its path shows as text with Copy. Any other kind, or a link missing its fields, shows its label only. |
| `decision.answer_id` | The UID of the comment that holds the human answer. Reply sets it; an answer saved from chat sets it the same way. |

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
card whose Annotate opened the file. Using Annotate again on the same file
sets the card for that preview tab anew. After a reload, pick a card from
the open cards that take replies. Notes include only a compact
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

An answered card shows its answer, the comment `decision.answer_id` names
(marked **Answer** in the comments too), and where its delivery to the creator
stands. An open card that is neither flagged nor answered shows **Open · not
asking you** with no Reply; a closed one shows **Handled** and needs nothing.
A card Kata could not read again shows the last copy marked as older, and every
write checks the card again first.

Reply writes as Resolve does, with these differences:

1. The preflight is `kata show <ref> --json`: the item must still be the same
   issue (its UID is the one the page showed), in the project its ref names
   (by Kata's project list, read when not cached), an open decision card, flagged
   `needs-human` with no `decision.answer_id`, at the revision, flag and message
   the page showed. Otherwise nothing is written. A card that already has an
   answer, or one another request is still saving, refuses a new answer.
2. `kata comment <ref> --body=<text> --as=<actor> --idempotency-key bb-ktv-<key> --json`.
   The comment is your answer exactly as written, with your notes: nothing is
   added to it. The key comes from the card's UID and the draft's request id,
   never the write scope, so a retry after a restart posts the same comment at
   most once.
3. `kata meta set <ref> decision.answer_id <comment-uid> --if-match <R> --as=<actor> --json`
   records the answer: the comment's UID from Kata's receipt, at the revision R
   the page showed (a comment does not change it), returning R2.
4. The two clears, exactly as Resolve's, from R2. The message is cleared only
   beside the `needs-human` flag or with no flag at all: one that came with
   another flag set since stays.
5. The answer goes once to the card's creator (see below).

Before the comment the plugin saves, in its own storage under the card's UID,
the request id, the key and the exact text it posts, and after it the comment's
UID. That record is the only thing that stops a second answer while one is
being saved; it is dropped once `decision.answer_id` holds the comment. Nothing
reads comment text to decide anything.

**Delivery** goes to the thread that created the card, and only there. Set
`threadKey` to the metadata key in which the creator records its exact bb
thread ID on each decision card (the route). When Kata's `author` for the card
is a bb thread ID, it must be that route; if they differ, nothing is sent. An
author that is not a thread ID, such as a legacy actor name, keeps the recorded
route. There is no receipt, copy or fallback to the owner, a link, parent or
caller. Before sending, the plugin reads the card again: the same UID, still
open, still a decision, `decision.answer_id` still the answer, and the live
thread found. The creator gets:

```text
[decision answered] <project#short> · <title>

> <the answer as recorded, notes included>

This is the answer recorded on <project#short> (decision.answer_id <uid>). Handle it, record the outcome and close the decision. Keep the delivery open; ask a changed question as a new linked decision.
```

The plugin keeps one delivery record per card UID and answer id: **pending**
(not sent yet), **sending** (written before bb is asked), **sent** or
**queued**, **failed** (certainly not sent: no valid route, a creator other
than the route, a missing or archived thread, an unreadable answer, an answer
Kata recorded as an actor other than `writeActor`) and
**unconfirmed** (a send started and its outcome is unknown, or one cut off by
a restart). Only pending and failed can be sent, so an answer goes to its
creator at most once. The send queues behind an active turn, and waits for the
creator's own usage limit: Reply checks its provider and host, including
matching model limits when available; Codex threads bypass subscription limits
because credits may still be available. If every matching account is limited,
the send waits until two minutes after the first one clears. Unknown usage
sends now. A bb send times out after 10 seconds and is never retried.

**Finish.** When a reply stops part way, the card offers **Finish** instead of
the reply box, and Finish completes what is left, posting nothing new: it
records an answer still being saved (posting its saved text under its saved key,
so at most once, from any page and after a restart), clears a flag or message
left behind, and sends a pending or failed delivery. It acts only on the card
as you read it (the same revision). A Finish with nothing left writes nothing.

A reply whose outcome is unknown is held as sent: a retry sends exactly that
text again under the same request, never edits made since. When the answer
turns out to be on the card, the edits stay as **not sent**, to copy or
discard, and so does any text in the box once the card stops asking. A draft
is bound to its card (UID) and question: one written for another question, or
another card at this ref, waits for your review (**Use for this question**).
Drafts are kept in the browser's local storage, so a reload keeps unsent text
and the request of a send whose outcome is not known.

## Writes

Comment and Resolve show only on items flagged with one of `attentionValues`,
Reply and Finish only on open decision cards, the one-click closes on every
open item, and all of them only when
`writeActor`, `attentionKey` and `attentionValues` are set and Kata would
record the writes as `writeActor`. The plugin checks every kata call against a
fixed table before it starts: the reads above, `meta get`, `status`, and these
writes: `comment`, `meta unset` of the two attention keys, `meta set` of
`decision.answer_id` with `--if-match`, and the three closes below, word for
word. Nothing else can run.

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
change), so right before every comment, clear and close, retries included, the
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

**Close as not doing**, **Close as duplicate** and **Close as already done**
close the item on one click: no confirmation and nothing to fill in. Each is
one call at the revision R the page showed:

`kata close <ref> <reason> --if-match <R> --as=<actor> --idempotency-key bb-ktv-<id> --json`

| Button | Reason | Message |
| --- | --- | --- |
| Close as not doing | `--wontfix` | Closed as not doing by the human, with one click in the Kata task view. No further work is planned. |
| Close as duplicate | `--wontfix` | Closed as a duplicate by the human, with one click in the Kata task view. No duplicate target was given. |
| Close as already done | `--done --evidence=external:<actor>` | Closed as already done by the human, with one click in the Kata task view. |

Kata's own `duplicate` reason needs the other issue, which the button does not
ask for, and `--done` needs evidence, so the write actor vouches for it. If the
item changed since you opened it, nothing is closed. When Kata refuses (the item
has open children, or needs a verified claim, say), its reason shows and nothing
is closed. The attention keys and labels are left to Kata; a closed item no
longer counts as needing you.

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
as the item, never from the list. Comment, Resolve and the closes send back the scope, actor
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

Each draft has one request id. For Comment and Resolve, Kata's idempotency key is derived from the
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
- An answer recorded from chat after Reply's preflight reads the card and
  before Reply records its own: `--if-match` on `decision.answer_id` refuses
  Reply's, so its comment stays as plain history and the chat's answer counts.

Recent can miss a close for one refresh, and still say it is complete: a close
Kata records only through provider sync (which logs no close event), or an item
reopened and closed again while a project's closed list is being read. The next
read finds it in the closed list.

## Settings

Every value about your setup defaults to empty, apart from the neutral labels;
a feature whose settings are empty hides itself. Without `kataServer` the page
shows a setup card; Decisions shows its own until its settings are set.

| Key | Default | Meaning |
| --- | --- | --- |
| `kataExecutable` | `kata` | Path to kata. The bb server's PATH may not include your version manager, so an absolute path is safest. |
| `kataServer` | | Kata daemon address, set as `KATA_SERVER`: an `https://` URL, `host:port`, or `unix:///absolute/path` for a local daemon's socket. Required. |
| `kataAuthToken` | | Secret. Sets `KATA_AUTH_TOKEN` when set. |
| `kataEnv` | | Secret. Extra `KEY=VALUE` entries for kata, separated by `;`. |
| `kataTimeoutSeconds` | 20 | Time limit for each kata call (5–120). |
| `cacheSeconds` | 60 | How long Kata data is cached (5–3600). Projects are cached for 10 minutes. |
| `excludedProjects` | | Comma-separated projects never shown as rows. Their items still count toward initiatives. |
| `excludedLabels` | | Comma-separated labels; items with any of them are always hidden, and left out of initiative totals with everything under them. |
| `initiativeLabel` | `initiative` | Label that marks an initiative's own ticket, in any project. Initiatives need it. |
| `laneKey`, `initiativeLaneValues` | | Lane key, and the comma-separated lanes, in order: All tasks' lane filter lists them first, and agents' `initiatives` view shows those lanes. |
| `stageKey`, `rankKey` | | Keys for an initiative's stage (shown on its header) and rank (orders a lane, lowest first; unranked last). |
| `threadKey` | | Key holding a bb thread id: an initiative's lead, a delivery's owner, or on a decision card the thread that created it, which alone gets Reply's answer. |
| `targetKey` | | Key naming the bb project (repository) an initiative or delivery targets. |
| `reviewLabel`, `fixLabel` | `review-round`, `review-fix` | Labels of review rounds and fixes: listed under their delivery, never counted as deliveries. |
| `attentionKey`, `attentionValues`, `attentionMessageKey` | | Attention key, comma-separated values that count as blocked, and the reason key. `needs-human` asks you and counts toward Needs you; any other value counts as a stall. The only keys Resolve clears. Decisions needs `attentionKey`. |
| `somedayKey` | | Key that parks an item. |
| `recentDays` | 7 | Window for Recent, agents' closed toggle on `initiatives` and Activity (1–30). |
| `decisionLabel` | `decision` | Label that marks decision tickets, in any project. Empty hides Decisions. Set Mission control's `decisionLabel` to the same label. |
| `decisionFileHost` | | bb host id where `file` links on decision cards open (`bb machine list`); a host named on the card is ignored. Empty shows such paths as text with Copy. |
| `writeActor` | | Kata actor that writes run as (`--as`). Empty keeps the page read-only. When the Kata token carries an identity, it must be this actor, or writes stay off. |
| `threadKataAuthor` | off | Sets `KATA_AUTHOR` to the bb thread ID in Claude Code and Codex agent sessions. See [Thread Kata author](#thread-kata-author). |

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

### Thread Kata author

With `threadKataAuthor` on, each Claude Code and Codex thread, in any project
and on any machine, gets `KATA_AUTHOR` set to its own bb thread ID, so `kata`
calls without `--as` are recorded as that thread:

```sh
bb plugin config kata-task-view set threadKataAuthor true
```

- It is a default, not an authenticated identity: `--as` wins, and a Kata token
  that carries an identity records that identity.
- Count on a change only in sessions started after it; running sessions can keep
  the environment they started with.
- A `KATA_AUTHOR` in bb's own environment variables, global or for the project
  (`bb machine env list`), is kept. So is one in the bb server's environment,
  for threads on the server machine only, unless it is a bb thread ID.
- bb puts plugin variables over a machine's shell environment, which the plugin
  cannot read. A `KATA_AUTHOR` set only there, such as in a shell profile, is
  replaced; save it with `bb machine env set KATA_AUTHOR` to keep it.
- When bb's environment variables cannot be read, nothing is set.
- Nothing else is set: `KATA_TEAMMATE` and the plugin's own Kata calls stay as
  they are.

### Kata connection

Tasks reads lists, Ready, projects, close logs, issue details and activity
directly from Kata. Status, write preflights and writes still use the CLI
so actor and teammate attribution, idempotency and revision checks stay
together. The server reuses one HTTP/2 connection per HTTPS origin when
available. HTTP/1.1 uses a keep-alive pool with up to four sockets. Node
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

The connection follows the same rules as Mission control. kata has no option
to stop it from starting a daemon, so the plugin requires `kataServer`, always
sets it as `KATA_SERVER` (over `kataEnv` too) and drops `KATA_DAEMON`. For a
local daemon, run `kata daemon locate` and use its `unix:///` address.

Up to four Kata reads run at once: a tab's parts, and each project of All
tasks and Recent (each project's close log right after its list), are read
together. Lists are read 1,000 rows a page. With the DNS fallback below, or a
`GODEBUG` in `kataEnv`, every call runs alone, as with Go's own resolver
concurrent kata calls time out while connecting; writes and the retry after a
connect timeout always run alone, the retry ahead of reads not yet started.
Once a call finds Kata unavailable, the rest of that part of the read stops
waiting for it. As the parts share the queue, a read stops after three kata
time limits (at least 30 seconds) for each part of the tab. `KATA_HTTP_TIMEOUT` is set under the call's time
limit unless `kataEnv` sets it. When the CLI fails with "timed out while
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

`replyStatus` takes no input and never contacts Kata. It returns
`directReply: true` and a `reply` flag indicating whether decision replies
are enabled.

## Links

Tasks is the one place to review a card. Another plugin or an agent opens an
exact item with the page's panel route, as a link or with
`toPluginPanel("tasks", { subPath })`:

```text
/plugins/kata-task-view/tasks/<tab>/<project%23short>[/<uid>]
/plugins/kata-task-view/tasks/all[/<key>=<value>[,<value>...]...][/<project%23short>[/<uid>]]
```

- `<tab>` is `decisions`, `in-progress` or `recent`; it picks the list
  beside the card. Decision cards open from `decisions`. The retired `ready`
  and `blocked` tabs still work: they open Decisions with the same item (In
  progress while Decisions is not set up). A path with no tab opens Decisions
  with no item; the tab segment is required to open one.
- `all` is All tasks. Each filter is one segment before the item; a missing
  filter takes its default (open tasks). Keys: `text`, `status` (`open`,
  `closed`, `all`), `project`, `label`, `owner`, `thread`, `initiative`,
  `lane`, `stage`, `attention`, `priority` (`0`–`4`), `state` (`ready`,
  `blocked`) and `closed` (days). `-` matches a task without the field, and in
  `attention`, `*` matches any flag. Percent-encode each value (`#` as `%23`,
  a comma in a value as `%2C`). For example, `all/initiative=acme%23i1` shows
  that initiative's tree, `all/state=ready/acme%23t1/<uid>` the ready tasks
  with that one open, and `all/label=bug,ui/status=all` every task labelled
  both `bug` and `ui`.
- The retired By initiative's `initiatives[/<initiative%23ref>|all[/<project%23short>[/<uid>]]]`
  still works: it opens All tasks filtered to that initiative, with the same
  item.
- The item is always a project-qualified ref, percent-encoded (`#` is `%23`).
  A bare short ID is never looked up: it could name a card in another project.
- `<uid>` is the issue's Kata UID. With it, the page shows that issue only:
  if the ref now names another issue, it says so and, when a read knows where
  the UID went, offers **Open it at <ref>**.
- A ref that is not in its project, or that this Kata token cannot read,
  shows **This card is not here**, never another card in its place. Writes
  check the card's UID and revision again in its own project.
- The route survives a reload and back and forward navigation; so do drafts.

For example, `decisions/acme%23d1x2/01EXAMPLECARD…` opens that decision card
from any page, with or without an initiative, whichever project owns it.

## Requirements

- BB 0.51 or later.
- kata 0.24 or later on the bb server machine.
