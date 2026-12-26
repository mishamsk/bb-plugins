# Decision card (shared)

The Kata decision card UI used by the [Kata task view](../../plugins/kata-task-view)
in an item's detail. Tasks is where a card is reviewed; other plugins link to
it there (see the task view's README, Links).
[Mission control](../../plugins/mission-control) still builds the card into its
card modal until that modal is retired.

Both plugins also use the task composer (`composer.tsx`), its confirmation
checks (`target.ts`) and the plain web link renderer (`web-text.tsx`).
Tasks handles Comment and Resolve from either page.

It holds the card (`panel.tsx`: the state badge, question, options,
recommendation, links, the recorded answer and its delivery, the reply box,
Finish, the draft checks and the write result), the description's annotate
view (`annotate.tsx`, loaded as its own chunk), the reply drafts and the reply
text they compose (`store.ts`), the "Annotate for card" viewer for linked
Markdown and HTML documents (`doc-viewer.tsx`, a `fileOpener` each plugin
registers with no extensions) with its reference building and card matching
(`linked.ts`), the write result with a queued delivery's local time
(`outcome.ts`), and the shapes it reads (`types.ts`). It writes nothing: a page
passes the card a `reply` function, which always calls the task view's `reply`
RPC (an empty body is Finish).

A card's state comes from its fields and status only: **needs you** (open,
flagged `needs-human`, no `decision.answer_id`), **answered** (open, with
`decision.answer_id`, awaiting its creator), **open** (neither) and
**handled** (closed). `replyMode` offers Reply only while it needs you, and
Finish while an answer is being saved, a flag is left behind, or a delivery is
pending or failed. Nothing reads comment text.

Drafts live in one store per page, kept on `globalThis` under one key
(`bb-kata-decision-card/writes@2`), so both plugins' bundles share it, and in
the browser's local storage, one entry per item, so a reload keeps unsent text
and the request of a send whose outcome is unknown. The key names the draft
shape: a bundle built for another shape keeps its own store. A reply draft is
bound to its write scope and to its card (UID) and question; one written for
another question or card waits for review. The viewer finds the card a note
joins in a second per-page registry (`bb-kata-decision-card/doc-notes@2`): a
card shown with Reply is listed in its picker while shown, and Annotate binds
the opening plugin's preview tab for a file to the card it came from.

**Reinstall both plugins whenever this package changes, then reload bb.** A
page keeps running the bundles it loaded until it reloads. `just install
<plugin>` refreshes the link (`just deps`) before it builds.

The annotate view draws the description with `@pierre/diffs/react`'s `File`
(line selection and line annotations), which bb provides as a shared runtime
module: each plugin lists `@pierre/diffs` as a type-only devDependency at
bb's version, and bb fetches it only for the chunk that imports it. bb's own
`experimental_SourceCode` has no line selection or annotations, so the view
passes bb's code theme (`experimental_useCodeTheme`) to Pierre itself.

It is source only, with no dependencies: `react` and `@get-bb/plugin-sdk/app`
come from bb at runtime, and each plugin's `tsconfig.json` sets
`preserveSymlinks` so `tsc` resolves their types from the plugin. The task
view's contract checks at compile time that `types.ts` matches it, and its
tests parse `fixtures/card.json` as a detail it sends.

**Kept only for Mission control's card modal, until it is retired:** the
legacy `replyInputOf` (the round-based reply input, which the task view now
refuses), the ignored `round` and `binding` fields of `DraftTarget`, the
optional `binding` of `ReplyInput`, the `routeRecorded`, `receipt` and
`receiptQueuedUntil` fields of `WriteResult`, the optional new fields of
`Decision` and `CardItem.uid`, and `fixtures/detail.json`, the older detail
shape its tests read. Remove them with the modal.
