---
name: kata-task-view
description: Read the Kata task view (ready, in progress, blocked, by initiative, recent) from the CLI, flag a task so it shows as needing the user, and know what the Tasks page writes to Kata.
---

The Tasks page in bb (the `kata-task-view` plugin) shows task-level Kata work
across projects. The metadata keys and values it uses come from its settings.
Read them first instead of guessing:

```sh
bb plugin config kata-task-view --json
```

`values.attentionKey`, `values.attentionValues` (comma-separated),
`values.attentionMessageKey`, `values.somedayKey`, `values.threadKey`,
`values.initiativeProject`, `values.laneKey` and `values.initiativeLaneValues`
name your conventions; an empty value means that part is not set up. Use them
with your normal Kata workflow (see the `kata-tasks` skill).

## Read a tab

```sh
printf '{"tab":"blocked"}' > "$TMPDIR/tab.json"
bb plugin rpc call kata-task-view view --input-file "$TMPDIR/tab.json" --json
```

`tab` is `ready`, `in-progress`, `blocked`, `initiatives` or `recent`. Add
`"refresh":true` to read Kata again instead of the short cache, and
`"closed":true` with `initiatives` to include children closed recently.

The result has `items` (rows with `ref`, `title`, `priority` where 0 is the
highest, `owner`, `labels`, `attention`, `attentionMessage`, `blockedBy`,
`parent`, `initiative`, `someday`, and `close` on recent rows) or, for
`initiatives`, `initiatives` (each with `item`, `lane`, `coordinator`,
`counts` and `children`). `state` is `ok`, `setup` (settings missing, listed in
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

## What the page writes

Only on items flagged with one of `attentionValues`, and only when
`writeActor` is set and Kata would record writes as that actor (a Kata token
with another identity turns writes off). Writes run as that actor:

- **Comment**: `kata comment <ref>` with the user's text.
- **Resolve**: the comment, then `kata meta unset` of `attentionKey` and
  `attentionMessageKey`, each with `--if-match` and `--if-value`, only if the
  item has not changed since the user opened it.

It never closes, relabels, reassigns or moves items. A comment from that actor
on your flagged item is the user's answer; read it with
`kata show <ref>`. If the flag is gone, the user resolved it.
