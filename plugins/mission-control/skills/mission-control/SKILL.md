---
name: mission-control
description: Put a Kata initiative you coordinate on the Mission control board, flag it as needing the user, and read the board (Now, Next, Needs you, Blocked, counters) from the CLI.
---

Mission control is a page in bb that shows the Kata initiatives in Now and
Next, what is blocked, linked pull requests, provider usage and disk space. It reads Kata, GitHub and bb; it
never writes to Kata. The metadata keys and values below come from the plugin's
settings. Read them first instead of guessing:

```sh
bb plugin config mission-control --json
```

The keys are `values.threadKey`, `values.attentionKey`, `values.attentionValues`
(comma-separated) and `values.attentionMessageKey`. Use them with your normal
Kata workflow (see the `kata-tasks` skill); an empty value means the user has
not set up that part.

## Get onto the board as the coordinator

Set the initiative's `threadKey` metadata to your bb thread id (`$BB_THREAD_ID`,
or the id in `bb status`). The board then shows your thread on the
initiative's row with its live state, and a click opens it. An initiative in
Now without this key shows as unstaffed.

## Flag that you need the user

Use only configured `attentionValues`. Set the item's `attentionKey` to `stuck`
once when a current commitment cannot progress. Give the cause and unblock
action in `attentionMessageKey`. Use `needs-human` for direct input and a
decision card for choices. Custom values other than `needs-human` signal a
stall on ordinary items. Leave routine dependency sequencing to Tasks and
Kata readiness. Only a direct stall or failed coordinator turns an initiative
red. Flag the affected initiative, child or grandchild. Clear both keys
once it is resolved.

Mission control offers **Review & resolve** for ordinary `needs-human`
requests when Tasks supports that flag and writes are enabled. Comment
posts to Kata. Confirmed Resolve also clears the attention keys under
the Tasks revision guard. Neither closes the task or sends a notification.

A flagged item in the board's project that also has the
`values.decisionLabel` label (default `decision`) is a decision card: the
board shows it under **Needs you**, grouped by initiative, not under Blocked,
with a Review & reply button that opens the whole card in a modal over the
board and answers it through the Kata task view's reply (read-only when that
view cannot reply). The user may attach notes to lines of the card's
description, and to selected text in its linked Markdown and HTML files; the
answer comment then quotes each description region before its note, and gives
each document note as a reference line (file and lines or a CSS selector) and
a short quoted excerpt before the note. The
label must match the task view's `decisionLabel`.

Put the exact live requester thread id in the decision card's metadata
under the Kata task view's `threadKey`. Its Reply RPC handles all sends.
With `decisionNotifyThread` set, the requester gets the quoted answer and
that configured thread gets only a routing receipt. When they match, it gets
one reminder to read the card. Empty disables both. Never relay a receipt
or automatically resend an unmarked answer. Check the current question,
round, sole matching answer and any `applied r:<id>` before acting. Record
`applied r:<id> → <what>` with `--idempotency-key ap-<id>` on the card.
Older writers without `directReply` are read-only here. Update both plugins
and reload bb. Unconfirmed attempts stay blocked across restarts until
the requester thread, queue and ledger are reconciled.

Pending bb questions or approvals on Now coordinators and their workers
already appear in Needs you with a thread link. An unread question mark
is only a hint. Report a real stall explicitly.

## Read the board

```sh
bb plugin rpc call mission-control missionSnapshot --json
```

- `now` has `coordinator`, `children`, `blocked` and up to two linked `ready`
  tasks, ordered by priority, newest update and qualified ref. A null list
  means unreadable. Check `readyPartial` for incomplete results. Empty Ready
  work never creates a stall. `next` has no preview.
- `blocked` and `other` list reported stalls and coordinator failures.
  `decisions` holds cards with Reply and `requests` holds other human flags
  and thread waits. The badge adds `summary.blocked` and `summary.needsYou`,
  counting each item or thread once. `summary.waiting` separately counts
  waiting Now initiatives, including those sharing a coordinator.
- `summary.inFlight` and the flat activity counts describe initiatives.
  `summary.nowThreads` counts distinct live Now coordinators and workers by
  their own state. After failures and pending bb input, a disconnected
  host takes precedence over stored activity. An active turn outranks a
  card. Idle card owners count as waiting even with background or queued
  work. Only pending bb interactions create separate worker requests.
  Check `partial` for gaps. Missing counts mean unavailable.
- `inactive` lists unarchived coordinators and PR owners without active work
  or visible next steps, outside the badge. The linked Now threads must
  share a parent. Its live direct children count as coordinators and their
  direct children titled `PR owner:` or `PR-owner:` (case insensitive) count
  as owners. A candidate must be older than `values.inactiveHours` since
  `updatedAt` (default 48 hours). Reading or renaming a thread can postpone
  the warning. Decision cards, human requests, waits and displayed
  Ready items cover their exact thread and its ancestors, even when the
  referenced worker has been archived. Use `threadKey`
  or thread references in `decision.links` for precise ownership. Otherwise
  coverage falls back to the initiative's coordinator. Missing or ambiguous
  ancestry and incomplete reads can suppress the list.

Check `state` (`ok`, `setup`, `stale` or `error`), `fetchedAt`, `warnings`,
`truncated` and `unavailable` (`attention`, `coordinators`, `children`, `ready`)
before treating an empty list as conclusive.
Results are cached briefly; pass an input file containing `{"refresh":true}`
with `--input-file` to read Kata again.

## Read pull requests

Run `bb plugin rpc call mission-control prStatus --json` for `active` and
`merged`. The reader combines `work.pr_url` (main URL) and `pr.urls`
(additional URLs as a native JSON array) from the 200 most recently updated
matching issues, including closed work. `prLimit` defaults to 10 across both
groups and `prMaxAgeDays` to 7 since update or merge. Check `state`, `failed`,
`truncated`, `incompleteAncestry`, `fetchedAt` and `retryAt` before interpreting
an empty group. Refresh uses the same input as the board.

For setup, GitHub is read through `gh` on the bb server host with that host's
login: install `gh` there and run `gh auth login` on it. `ghExecutable`
defaults to `gh` (an absolute path also works); empty turns pull requests off.
A `setup` of `missing` or `login` in `prStatus` names which step is missing.
All board viewers can see private PR details that login can read. No token
belongs in chat or settings.
