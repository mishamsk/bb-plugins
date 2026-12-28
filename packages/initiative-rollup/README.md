# Initiative rollup (shared)

The counting rules that the [Kata task view](../../plugins/kata-task-view) and
[Mission control](../../plugins/mission-control) apply to initiatives owned by
Kata projects, so both boards show the same totals. It is pure TypeScript with
no dependencies and no I/O: each plugin reads Kata itself, turns each issue into
an `IssueRecord` and calls `rollup(records, rules, gaps)`. Source only; each
plugin links it as `file:../../packages/initiative-rollup` and its build bundles
it.

## Input

- `IssueRecord`: `project`, `shortId`, `uid`, `status`, `closedReason`,
  `labels`, `metadata`, `owner`, `parent` and `blockedBy` (links with a
  qualified `ref` and, when known, `uid` and `status`), and optionally Kata's
  `childCount` and `updatedAt`.
- `Rules`: the labels (`initiative`, `decision`, `review-round`, `review-fix`
  by default, see `DEFAULT_LABELS`), excluded labels, and the metadata keys for
  lane, stage, rank, thread (lead or owner), target repository and attention,
  with the attention values that count.
- `Gaps`: projects that could not be read, or only in part, and whether the
  project list itself is an older copy.

## Rules

- **Roots.** An issue with the initiative label, in any project. Lane, stage
  and rank come from their keys. The thread key names the lead; the Kata
  assignee is reported apart. The fixed `plan.site` key (`SITE_KEY`) is the
  root's site; any value that is not an absolute http or https URL reads as
  unset. A root nested under another root is its own initiative.
- **Membership.** Parent links lead to the nearest root. Its direct children
  are deliveries, except decisions, reviews, fixes and nested roots. Work under
  a delivery (reviews, fixes, subtasks) belongs to that delivery. Nothing is
  inferred from titles or thread hierarchy.
- **Identity.** Refs are always `project#short`. Records are one per UID, the
  newer one kept, and links resolve by UID before ref, so a root moved to
  another project is found at its new location and two projects with the same
  short ID never collide.
- **Delivery state.** `done` (closed as done); `dropped` (closed for any other
  reason, left out of the total); `waiting` (an open blocked-by prerequisite);
  `in-progress` (assigned by Kata owner or thread); `ready` (neither). Stalled
  means a counted attention value other than `needs-human` on the delivery; a
  dependency wait is never a stall.
- **Human requests.** Open items flagged `needs-human` with no
  `decision.answer_id`, each issue once. A decision is `needs-you`, `answered`
  (open with `decision.answer_id`, waiting for its creator), `open` (neither) or
  `closed`. Decisions without an initiative are listed too.
- **Gaps.** A project gap or an older project list makes every initiative
  partial (work can live in any project). An item whose Kata child count is higher than the records hold
  makes its initiative partial. Items whose parent cannot be read are
  `unplaced`, not dropped.

`fixtures/four-deliveries.ts` is the four-delivery example both boards check:
1 of 4 done, 1 in progress, 1 waiting, 1 ready, 1 human request and 0 stalls.
`rollup.test.ts` covers it, an answered decision, a moved root, matching short
IDs and unreadable work; the Kata task view's `npm test` runs it.
