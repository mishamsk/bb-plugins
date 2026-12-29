---
name: mission-control
description: Read project initiatives, delivery progress, owner activity, human requests and linked PRs on the Mission control board in bb.
---

Mission control reads Kata, GitHub and bb. Tasks handles ticket reviews
and writes. Check the plugin's conventions before interpreting a board.
Use the kata-tasks skill for authorized ticket operations.

```sh
bb plugin config mission-control --json
bb plugin rpc call mission-control missionSnapshot --json
```

Check `state`, `fetchedAt`, `warnings`, `truncated`, `unavailable` and
`totals.partial` before relying on counts. A stale board shows the last
good read. A partial board can include older tickets or miss work. To
refresh, pass a file containing `{"refresh":true}` with `--input-file`.

## Read initiatives

- `now` and `next` list open roots across accessible Kata projects.
  The root carries `initiativeLabel` (default `initiative`). Use
  `plan.lane`, `plan.rank` and `plan.stage` according to the configured
  lane, rank and stage keys. Always use project-qualified references.
- `site` comes from the root's `plan.site` key and shows as a Site link on
  the card. Only an absolute http or https URL counts; anything else reads as
  null. Set it with `kata meta set <ref> plan.site <url>` (for example
  `https://example.com/roadmap`).
- `lead` comes from the root's `bb.thread` and each delivery's `thread`
  from its own `bb.thread` (setting `threadKey`). `assignee` is the Kata
  assignee. Read the delivery's Kata `project` and its `target` repository
  separately. The target comes from `targetKey` (default `bb.project`).
  Leave missing assignments and targets explicit.
- Parent links group tickets under the nearest marked root. Each direct
  delivery counts once. Decisions, review rounds, fixes and nested roots
  have no effect on the delivery count. Check `members` for related work.
- `totals` gives `done` of `deliveries`, `inProgress`, `waiting`, `ready`,
  `needsYou` and `stalled`. Other closure reasons count as `dropped`.
  An open prerequisite means waiting. Otherwise assigned work is in
  progress and unassigned work is ready. The separate Now `ready` preview
  suggests up to two available Kata tasks, including subtasks.
- `standalone` includes open work without an initiative and rows with
  an unreadable parent. `missingParent` identifies the gap.
- On the board, **Tasks →** opens the Kata task view's All tasks page on
  that initiative's tree (`/plugins/kata-task-view/tasks/all/initiative=<project%23id>`);
  ticket links open the task there.

## Interpret requests

- Use `work.attention=needs-human` for direct input and `stuck` for a
  stalled commitment. Give the reason in `work.attention_msg`. Match the
  configured attention key, values and message key. Routine dependency
  waits need no flag. Clear resolved flags on the affected ticket only.
- Use one `decision` ticket per question. The creator records its own
  `bb.thread`. An open human request with no `decision.answer_id` appears
  once in Needs you. A human answer stores the saved reply comment's
  immutable UID in `decision.answer_id` and clears attention. Only the
  creator receives the answer. Open answered decisions appear in
  `awaitingCreator` until the creator records the outcome and closes
  the decision alone. A changed question gets a new linked decision.
  Close the old decision as superseded. Never infer state from comments.
- `decisions` holds pending decisions. `requests` holds ordinary requests
  and pending bb interactions. **Review in Tasks** uses the ticket's
  project-qualified `ref` (ordinary requests use `itemRef`) and `uid`.
  Use the Decisions tab for decisions and Blocked for ordinary requests.
  Tasks owns notes, replies and recovery. Comment leaves an ordinary
  request open. Resolve clears attention and leaves the task open.
  A bb interaction opens its thread.
- If Tasks is unavailable, enable the Kata task view plugin and reload bb.
  For a missing or inaccessible ticket, verify access and the current
  qualified reference by UID. Never substitute a matching short ID.
  Use browser Back to return to the board and refresh for current counts.
- `blocked` and `other` hold stalls and failed owner threads. The badge
  adds `summary.needsYou` and `summary.blocked` once per issue or thread.
  It shows `?` when Kata failed and no count is known.

## Check the background refresh

The bb server reads the board every `refreshSeconds` (default 300, 15 to
3600), also while the page is closed. If the last refresh still runs, the
new one is dropped. `bb plugin logs mission-control` has one line per event:
`mission-control refresh event=start id=…`,
`event=finish id=… ms=… result=ok|stale|error|setup|aborted` and
`event=drop running_id=… running_ms=…`. Many drops or long `ms` values mean
the interval is too short for this Kata. Propose a longer one, and change
the setting only when the user agrees.

## Check activity

`summary.nowThreads` counts distinct live Now leads, open delivery owners
and workers by their own activity. Check `partial` for gaps. A missing
tile means bb could not be read. `inactive` lists idle leads and owners
older than `inactiveHours` (default 48) outside the badge. Only explicit
thread IDs establish ownership. Leads may be unrelated or shared.

## Read pull requests

Run `bb plugin rpc call mission-control prStatus --json` for `active` and
`merged`. Record a delivery's PRs on that delivery in `work.pr_url` and
`pr.urls` (a JSON array). Never match by title. The widget checks the
200 most recently updated matching issues including closed work.
`prLimit` defaults to 10 rows and `prMaxAgeDays` to 7 days. Check `state`,
`failed`, `truncated`, `incompleteAncestry`, `fetchedAt` and `retryAt`
before interpreting an empty group. All viewers can see private PR
details available to the bb server's gh login. Keep tokens out of chat.
