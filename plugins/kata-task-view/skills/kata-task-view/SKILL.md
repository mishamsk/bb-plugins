---
name: kata-task-view
description: Read the Kata task view (decisions, ready, in progress, blocked, by initiative, recent) from the CLI, flag a task so it shows as needing the user, and know what the Tasks page writes to Kata, including Reply on decision cards.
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

`tab` is `decisions`, `ready`, `in-progress`, `blocked`, `initiatives` or `recent`. Add
`"refresh":true` to read Kata again instead of the short cache, and
`"closed":true` with `initiatives` to also list work closed recently (totals
always count it).

The result has `items` (rows with `ref`, `title`, `priority` where 0 is the
highest, `owner`, `labels`, `attention`, `attentionMessage`, `blockedBy`,
`parent`, `initiative`, `someday`, `decision` on decision tickets, and `close`
on recent rows) or, for `initiatives`, `initiatives` (each with `item`,
`lane`, `stage`, `lead`, `target`, `parent`, `totals`, `deliveries`, `members`
and `nested`), or, for `decisions`, `decisions` (`needsYou`, `answered`,
`open` and `closed` rows). `state` is `ok`, `setup` (settings missing, listed in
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

One item, with body, comments, links and recent activity:

```sh
printf '{"ref":"<project>#<id>"}' > "$TMPDIR/item.json"
bb plugin rpc call kata-task-view detail --input-file "$TMPDIR/item.json" --json
```

## Flag that you need the user

Set the item's `attentionKey` to `needs-human` and its `attentionMessageKey` to
one short sentence saying what you need. The item then shows under Blocked and
counts toward its initiative's requests for the user, who can answer it. Any
other value in `attentionValues` (such as `stuck`) marks a stall, not a
request. Clear both keys yourself once it is resolved another way.

A decision ticket (labelled `decisionLabel`, in any project) shows under
**Needs you** while it is open, flagged `needs-human` and has no
`decision.answer_id`. With `decision.answer_id` set it is answered and waits for
its creator, who closes it after handling the answer. The page never reads a
state from comment text.

Mission control offers **Review & resolve** for ordinary `needs-human`
requests when Tasks supports that flag and writes are enabled. Comment
posts to Kata. Confirmed Resolve also clears the attention keys under
the Tasks revision guard. Neither closes the task or sends a notification.

## What the page writes

Only on items flagged with one of `attentionValues`, and only when
`writeActor` is set and Kata would record writes as that actor (a Kata token
with another identity turns writes off). Writes run as that actor:

- **Comment**: `kata comment <ref>` with the user's text.
- **Resolve**: the comment, then `kata meta unset` of `attentionKey` and
  `attentionMessageKey`, each with `--if-match` and `--if-value`, only if the
  item has not changed since the user opened it.

- **Reply**, on decision cards only (items labelled `decisionLabel`, in any
  project) instead of Comment and Resolve: an answer comment
  whose first line is `answer r:<short>.r<round> · src button · req <tag>`
  (the tag names the request; parse the line by its prefix), followed by
  the user's text quoted with `> `. The user can attach notes to lines of
  the card's description: the text then starts, for each noted region, with
  those lines quoted (`> `, so `> > ` in the comment), a blank line and the
  note about them, before any overall reply; read each note against the
  lines just above it. Notes on the card's linked documents follow, each
  as a reference line (`> <label> · <path>:L12–L15` for Markdown lines,
  `> <label> · <path> @ <css selector>` for an HTML element, or
  `(excerpt only: <why>)` when no place was found), a quoted excerpt
  (`> "<excerpt>"`, at most 200 characters), a blank line and the note:
  open the file at that place to read the context. Then the two clears, as in Resolve, only
  if the card is still open, on the same round and unchanged. A round gets
  one answer: when a comment starting `answer r:<short>.r<round>` is already
  there (yours from chat, or an earlier Reply), Reply clears what is left
  without posting a second answer. Finish can deliver its own posted answer.

For direct delivery, the thread that creates a decision card records its own
exact live bb thread id in the card's metadata under the key named by
`values.threadKey`. Only that thread gets the answer. When Kata's `author` for
the card is a bb thread id, it must be that same id, or nothing is sent. An
author that is not a thread id (a legacy actor) keeps the recorded id. The
owner, links and parents never set the destination. A missing, invalid or
archived creator leaves the answer on the card.

- The creator receives `[decision] r:<id> <qualified-ref>` with the quoted
  answer and notes, once. Check the question and sole matching answer,
  that `<id>` (`<short>.r<round>`) is current and that no `applied r:<id>`
  exists before acting. Describe the action in `applied r:<id> → <what>`
  with `--idempotency-key ap-<id>`.
- Once bb accepts the send or queue entry, Reply posts
  `routed r:<id> → <requester-id>`. No other thread gets a copy or receipt.
  Never automatically forward button answers.
  A missing marker can mean an in-flight send, timeout or failed ledger write.
  Unconfirmed attempts stay blocked across restarts. Check the thread,
  queue and ledger before manual reconciliation. **Deliver posted answer**
  is for verified answers whose dispatch never began.
- The creator's own provider and host decide when it is sent. Codex
  subscription limits alone never hold it. Known limits queue the message
  until two minutes past reset.

The plugin never closes, relabels, reassigns or moves items. Read the user's
answer with `kata show <ref>`. On decision cards, distinguish the `answer`
comment from the same actor's `routed` marker.
