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

Set the item's `attentionKey` to one of `attentionValues` and its
`attentionMessageKey` to one short sentence saying what you need. The item can
be the initiative itself, a child or a grandchild; the board files it under its
initiative. Clear both keys once it is resolved.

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

You do not need to flag a pending question or approval in your own thread: the
board already shows coordinator threads that wait for input, failed, or end
their last reply with a question.

## Read the board

```sh
bb plugin rpc call mission-control missionSnapshot --json
```

The result has `now` (initiatives with `coordinator`, `children`, `blocked`),
`next`, `blocked` and `other` (entries with `source`, `signal`, `reason`,
`initiativeRef`, `threadId`), `decisions` (decision cards that need the user,
with `ref`, `question`, `initiativeRef`), `counters` and `summary`
(`summary.needsYou` counts the cards; `summary.waiting` counts only Now
coordinators waiting for input). `state` is `ok`,
`setup` (settings missing, listed in `missingSettings`), `stale` (Kata was
unreachable; the data is the last good board, from `fetchedAt`) or `error`.
`unavailable` lists parts that could not be read (`attention`, `coordinators`,
`children`); an empty `blocked` list then does not mean nothing is blocked.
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

For setup, restrict a fine-grained PAT to intended repositories with read-only
Pull requests, Commit statuses and automatic Metadata. Fine-grained PATs
lack a separate Checks grant. Verify the last commit's aggregate checks
badge on a known private PR. All board viewers can see private PR details.
With authorization, use `bb secret request GITHUB_TOKEN --host <machine> --write-env <absolute-path>`
on the bb server host. Set `githubTokenEnvFile` to that path and
`githubTokenEnvVar` to the chosen name (default `GITHUB_TOKEN`). Never put
the token in chat or settings. Refresh after rotation.
