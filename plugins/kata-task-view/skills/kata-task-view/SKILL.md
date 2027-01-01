---
name: kata-task-view
description: Read the Kata task view (decisions, in progress, recent, all tasks with filters, by initiative, plus ready and blocked) from the CLI, link the user to a filtered task list or card, flag a task so it shows as needing the user, and know what the Tasks page writes to Kata, including Reply on decision cards.
---

The Tasks page in bb (the `kata-task-view` plugin) shows task-level Kata work
across projects. The metadata keys and values it uses come from its settings.
Read them first instead of guessing:

```sh
bb plugin config kata-task-view --json
```

`values.attentionKey`, `values.attentionValues` (comma-separated),
`values.attentionMessageKey`, `values.somedayKey`, `values.threadKey`,
`values.initiativeLabel`, `values.laneKey`, `values.initiativeLaneValues`,
`values.stageKey`, `values.rankKey`, `values.targetKey`, `values.reviewLabel`,
`values.fixLabel` and `values.decisionLabel` name your conventions; an empty
value means that part is not set up. Use them with your normal Kata workflow
(see the `kata-tasks` skill).

## Read a tab

```sh
printf '{"tab":"blocked"}' > "$TMPDIR/tab.json"
bb plugin rpc call kata-task-view view --input-file "$TMPDIR/tab.json" --json
```

`tab` is `decisions`, `in-progress`, `recent`, `all`, `initiatives`, `ready` or
`blocked`. The page shows the first three as tabs and `all` as All tasks;
`initiatives`, `ready` and `blocked` are CLI-only. Add `"refresh":true` to read
Kata again instead of the short cache, and `"closed":true` with `initiatives`
to also list work closed recently (totals always count it).

`all` takes `"filters"`, every field optional; the default lists every open
task:

```sh
printf '{"tab":"all","filters":{"initiative":["<project>#<id>"],"status":"all","label":["bug"]}}' > "$TMPDIR/all.json"
bb plugin rpc call kata-task-view view --input-file "$TMPDIR/all.json" --json
```

Filters are `text` (words in the title or ref), `status` (`open`, `closed`,
`all`), `project`, `label`, `owner`, `thread` (`values.threadKey`),
`initiative`, `lane`, `stage`, `attention`, `priority` (`"0"`–`"4"`), `state`
(`any`, `ready` for Kata's ready list, `blocked` for an open blocker) and
`closedWithin` (days). The list fields are arrays: any value matches, except
`label`, which needs all. `"-"` matches a task without the field, and `"*"` in
`attention` any flag. Lane and stage are the task's own, else its
initiative's; an initiative matches its own ticket and everything under it,
nested initiatives included. The result has the matching `items`, `facets` (the values in use), and with one
initiative in `filters.initiative`, that initiative's tree in `initiatives`,
its rows filtered too.

The result has `items` (rows with `ref`, `title`, `priority` where 0 is the
highest, `owner`, `labels`, `attention`, `attentionMessage`, `blockedBy`,
`parent`, `initiative`, `someday`, `decision` on decision tickets, and `close`
on recent rows) or, for `initiatives`, `initiatives` (each with `item`,
`lane`, `stage`, `lead`, `target`, `site`, `parent`, `totals`, `deliveries`,
`members` and `nested`), or, for `decisions`, `decisions` (`needsYou`, `answered`,
`open` and `closed` rows). `threadNames` maps the bb thread IDs the result
names (owners, closers, leads) to their bb names; an ID missing from it is a
thread bb does not know, or not a thread. `detail` has the same map for its
owner, closer, comment authors and activity. `state` is `ok`, `setup` (settings missing, listed in
`missingSettings`), `stale` (Kata was unreachable; data from `fetchedAt`) or
`error`. `unavailable` lists parts that could not be read; an empty list then
does not mean there is nothing. `incomplete` and `warnings` name what may be
missing.

Initiatives come from every Kata project: an initiative is the ticket labelled
`initiativeLabel`, its lead is its `threadKey` thread (`item.owner` is the Kata
assignee). `totals` has `deliveries`, `done`, `inProgress`, `waiting`,
`ready`, `dropped`, `needsYou`, `stalled` and `partial`. Direct children are
deliveries except decisions, reviews (`reviewLabel`), fixes (`fixLabel`) and
nested initiatives; each delivery has a `state`, `owner` (its thread),
`target` (`targetKey`) and its `members`. `partial: true` means some work could
not be read; never read it as zero. Refs are always `project#short`.

An initiative's `site` (a status page or roadmap, say) comes from the root's
`plan.site` key and shows as a Site link on its group. Only an absolute http or
https URL counts; anything else reads as null. Set it with
`kata meta set <ref> plan.site <url>` (for example `https://example.com/roadmap`).

The site also shows on the Info tab of the bb threads working on the
initiative, as **Initiative: <title> · Site ↗**: its lead, and any thread named
by `values.threadKey` on a ticket under it. Threads with neither show their
nearest ancestor thread's initiatives. No row means no match, no site or a
failed Kata read. Read the same rows with:

```sh
printf '{"threadId":"<thread-id>"}' > "$TMPDIR/thread.json"
bb plugin rpc call kata-task-view threadInitiatives --input-file "$TMPDIR/thread.json" --json
```

One item, with body, comments, links and recent activity. The ref must be
project-qualified; add `"uid"` to get that exact issue or a `missing` result,
never another one:

```sh
printf '{"ref":"<project>#<id>","uid":"<issue-uid>"}' > "$TMPDIR/item.json"
bb plugin rpc call kata-task-view detail --input-file "$TMPDIR/item.json" --json
```

## Link the user to a card

Tasks is where the user reviews a card. Link to the panel route, in any
project (`#` percent-encoded as `%23`):

```text
/plugins/kata-task-view/tasks/<tab>/<project%23short>[/<uid>]
/plugins/kata-task-view/tasks/all[/<key>=<value>[,<value>...]...][/<project%23short>[/<uid>]]
```

Use `decisions` as `<tab>` for a decision card (`in-progress` or `recent` for
other work), and add the issue UID whenever you have it. `all` is All tasks:
each filter is one segment before the item, with the keys above (`closed`
for `closedWithin`) and each value percent-encoded. For example
`all/initiative=acme%23i1` shows that initiative's tree and
`all/label=bug/status=all/acme%23t1/<uid>` every task labelled `bug` with one
open. Older `ready` and `blocked` links still open the item, on Decisions, and
`initiatives/<initiative%23ref|all>/<project%23short>[/<uid>]` links open All
tasks on that initiative. A bare short ID never opens. A ref that is missing from its
project, or now names another UID, shows a fallback and never another card.

## Flag that you need the user

Set the item's `attentionKey` to `needs-human` and its `attentionMessageKey` to
one short sentence saying what you need. The item then reads as blocked (the
`blocked` view), shows its flag wherever it is listed, and counts toward its initiative's requests for the user, who can answer it. Any
other value in `attentionValues` (such as `stuck`) marks a stall, not a
request. Clear both keys yourself once it is resolved another way.

A decision ticket (labelled `decisionLabel`, in any project) is one question.
It shows under **Needs you** while it is open, flagged `needs-human` and has no
`decision.answer_id`. With `decision.answer_id` set it is answered and waits
for its creator. Open with neither, it is not asking anyone. The page never
reads a state from comment text.

When the user answers a decision in chat instead, record it the same way:
post their answer (with any notes) as one comment, set `decision.answer_id`
to that comment's UID (`kata show <ref> --json`, `.comments[].uid`, never the
numeric id) with `--if-match` on the revision you read, then clear
`attentionKey` and `attentionMessageKey`. The card stays open. As the creator,
handle the answer, then close only the decision with the outcome; the delivery
stays open. A changed question is a new decision ticket linked to the old one,
which closes as superseded.

Mission control's **Review in Tasks** opens the same item by qualified ref
and UID. Decisions and ordinary `needs-human` requests open on Decisions. Use browser Back to return to the board. Comment and
Resolve leave the task open and send no notification.

## What the page writes

Answers only on items flagged with one of `attentionValues` (and open decision
cards), the one-click closes on any open item, and both only when
`writeActor` is set and Kata would record writes as that actor (a Kata token
with another identity turns writes off). Writes run as that actor:

- **Comment**: `kata comment <ref>` with the user's text.
- **Resolve**: the comment, then `kata meta unset` of `attentionKey` and
  `attentionMessageKey`, each with `--if-match` and `--if-value`, only if the
  item has not changed since the user opened it.

- **Reply**, on decision cards that need the user, instead of Comment and
  Resolve: one comment holding the user's answer exactly as written; then
  `kata meta set <ref> decision.answer_id <comment-uid> --if-match <revision>`;
  then the two clears, as in Resolve, only if the card is still the same
  issue (UID), open and unchanged. The user can attach notes to lines of the
  card's description: the text then starts, for each noted region, with those
  lines quoted (`> `), a blank line and the note about them, before any
  overall reply; read each note against the lines just above it. Notes on the
  card's linked documents follow, each as a reference line
  (`> <label> · <path>:L12–L15` for Markdown lines, `> <label> · <path> @ <css selector>`
  for an HTML element, or `(excerpt only: <why>)` when no place was found), a
  quoted excerpt (`> "<excerpt>"`, at most 200 characters), a blank line and
  the note: open the file at that place to read the context.
- **Finish**, on a card a reply left part way: records an answer still being
  saved (at most once), clears a flag or message left behind, and sends a
  pending or failed delivery. It posts nothing new.

- **Close as not doing**, **Close as duplicate**, **Close as already done**, on
  any open item: one `kata close <ref> --if-match <revision>` with a fixed
  message that starts `Closed as … by the human, with one click in the Kata task view`.
  Not doing and duplicate close as `wontfix` (a duplicate names no target);
  already done closes as `done` with evidence `external:<writeActor>`. Such a
  close is the user's decision, not a claim that the work was verified. These
  buttons are for the user; close your own work with `kata close` and real
  evidence.

A card takes one answer: a recorded `decision.answer_id`, or an answer the
plugin is still saving for that card UID, refuses another. The plugin's own
records (per card UID, and per card UID and answer id for delivery) stop
duplicates across pages and restarts; nothing is read from comment text.

For direct delivery, the thread that creates a decision card records its own
exact live bb thread id in the card's metadata under the key named by
`values.threadKey`. Only that thread gets the answer. When Kata's `author` for
the card is a bb thread id, it must be that same id, or nothing is sent. An
author that is not a thread id (a legacy actor) keeps the recorded id. The
owner, links and parents never set the destination. A missing, invalid or
archived creator leaves the answer on the card.

- The creator receives `[decision answered] <project#short> · <title>`, the
  quoted answer and notes, and the `decision.answer_id`, once. Read the answer
  on the card by that id, handle it, record the outcome and close the decision.
- Delivery is sent at most once per answer: a send whose outcome is unknown
  shows as unconfirmed on the card and is never repeated. Check the creator
  thread and queue before acting on it by hand.
- The creator's own provider and host decide when it is sent. Codex
  subscription limits alone never hold it. Known limits queue the message
  until two minutes past reset.

Apart from those one-click closes, the plugin never closes, relabels, reassigns or moves items. Read the user's
answer with `kata show <ref> --json`: on a decision card it is the comment
whose `uid` equals `decision.answer_id`.
