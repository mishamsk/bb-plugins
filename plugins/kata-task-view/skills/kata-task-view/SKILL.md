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
`values.initiativeProject`, `values.laneKey`, `values.initiativeLaneValues`,
`values.decisionLabel` and `values.decisionNotifyThread` name your conventions; an empty value means that part is not set up. Use them
with your normal Kata workflow (see the `kata-tasks` skill).

## Read a tab

```sh
printf '{"tab":"blocked"}' > "$TMPDIR/tab.json"
bb plugin rpc call kata-task-view view --input-file "$TMPDIR/tab.json" --json
```

`tab` is `decisions`, `ready`, `in-progress`, `blocked`, `initiatives` or `recent`. Add
`"refresh":true` to read Kata again instead of the short cache, and
`"closed":true` with `initiatives` to include children closed recently.

The result has `items` (rows with `ref`, `title`, `priority` where 0 is the
highest, `owner`, `labels`, `attention`, `attentionMessage`, `blockedBy`,
`parent`, `initiative`, `someday`, and `close` on recent rows) or, for
`initiatives`, `initiatives` (each with `item`, `lane`, `coordinator`,
`counts` and `children`), or, for `decisions`, `decisions` (`needsYou`,
`answered` and `closed` rows). `state` is `ok`, `setup` (settings missing, listed in
`missingSettings`), `stale` (Kata was unreachable; data from `fetchedAt`) or
`error`. `unavailable` lists parts that could not be read; an empty list then
does not mean there is nothing.

One item, with body, comments, links and recent activity:

```sh
printf '{"ref":"<project>#<id>"}' > "$TMPDIR/item.json"
bb plugin rpc call kata-task-view detail --input-file "$TMPDIR/item.json" --json
```

## Flag that you need the user

Set the item's `attentionKey` to one of `attentionValues` and its
`attentionMessageKey` to one short sentence saying what you need. The item then
shows under Blocked, where the user can answer it. Clear both keys yourself
once it is resolved another way.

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

- **Reply**, on decision cards only (items labelled `decisionLabel` in
  `initiativeProject`) instead of Comment and Resolve: an answer comment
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

For direct delivery, put the requester's exact live bb thread id in the
card's metadata under the key named by `values.threadKey`. Links and parents do not set the
destination. Leaving `decisionNotifyThread` empty disables all messages.

- A requester receives `[decision] r:<id> <qualified-ref>` with the quoted
  answer and notes. If it also receives receipts, it gets a single reminder
  to read the card instead. Check the question and sole matching answer,
  that `<id>` (`<short>.r<round>`) is current and that no `applied r:<id>`
  exists before acting. Describe the action in `applied r:<id> → <what>`
  with `--idempotency-key ap-<id>`.
- Once bb accepts the send or queue entry, Reply posts
  `routed r:<id> → <requester-id>`. A distinct `decisionNotifyThread`
  gets only `[decision receipt] <qualified-ref> r:<id> → <requester-id>`.
  Never relay this receipt or automatically forward button answers.
  A missing marker can mean an in-flight send, timeout or failed ledger write.
  Unconfirmed attempts stay blocked across restarts. Check the thread,
  queue and ledger before manual reconciliation. **Deliver posted answer**
  is for verified answers whose dispatch never began.
- The requester uses its own provider and host. Codex subscription limits
  alone never hold either message. `decisionNotifyProvider` applies only
  when it matches the receipt thread's live provider.
  Known limits queue messages until two minutes past reset.

The plugin never closes, relabels, reassigns or moves items. Read the user's
answer with `kata show <ref>`. On decision cards, distinguish the `answer`
comment from the same actor's `routed` marker.
