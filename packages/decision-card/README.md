# Decision card (shared)

The Kata decision card UI used by two plugins in this repository:

- the [Kata task view](../../plugins/kata-task-view), in an item's detail;
- [Mission control](../../plugins/mission-control), in its card modal.

Both plugins also use the task composer (`composer.tsx`), its confirmation
checks (`target.ts`) and the plain web link renderer (`web-text.tsx`).
Tasks handles Comment and Resolve from either page.

It holds the card (`panel.tsx`: question, options, recommendation, links,
reply box, Reply: finish, the draft checks and the write result), the
description's annotate view (`annotate.tsx`, loaded as its own chunk), the
reply drafts and the reply text they compose (`store.ts`), the "Annotate for
card" viewer for linked Markdown and HTML documents (`doc-viewer.tsx`, a
`fileOpener` each plugin registers with no extensions) with its reference
building and card matching (`linked.ts`), the write result with local requester and receipt
queue times (`outcome.ts`), and the shapes it reads (`types.ts`). It writes nothing:
a page passes the card a `reply` function, which always calls the task view's
`reply` RPC.

Drafts live in one store per page, kept on `globalThis` under one key
(`bb-kata-decision-card/writes@1`), so both plugins' bundles share it: a reply
started in one page shows in the other with the same request id. Bundles of
different versions share it too (one plugin updated before the other, or a
page not reloaded since an update), so they see the same drafts, listeners and
send lock, and a reply never goes out twice from two copies. Never change the
key or the meaning of a field; add only optional fields, which an older bundle
leaves alone (notes, `annotations`, a reply's held text, `submitted`, and a
note's linked document, `source`, came this way). The viewer finds the card a
note joins in a second per-page registry under its own key
(`bb-kata-decision-card/doc-notes@1`), under the same rule: a card shown with
Reply is listed in its picker while shown, and Annotate binds the opening
plugin's preview tab for a file to the card it came from (a snapshot, so
Mission control can close its modal). A note
goes only to that card or to one picked for that open. A document note's
`quote` holds its reference line and excerpt, so an older bundle still sends
them.

**Reinstall both plugins whenever this package changes, then reload bb.** A
page keeps running the bundles it loaded until it reloads, and an earlier
bundle shares the drafts while ignoring fields it predates (notes, a reply's
held text), so a Reply from it would send without them. Both bundles share
one draft store per page, and the store's key names only its shape, not its
rules: a fix here installed into one plugin leaves the other applying the old
rules to the same drafts. `just install <plugin>` refreshes the link
(`just deps`) before it builds.

The annotate view draws the description with `@pierre/diffs/react`'s `File`
(line selection and line annotations), which bb provides as a shared runtime
module: each plugin lists `@pierre/diffs` as a type-only devDependency at
bb's version, and bb fetches it only for the chunk that imports it. bb's own
`experimental_SourceCode` has no line selection or annotations, so the view
passes bb's code theme (`experimental_useCodeTheme`) to Pierre itself.

It is source only, with no dependencies: `react` and `@get-bb/plugin-sdk/app`
come from bb at runtime, and each plugin's `tsconfig.json` sets
`preserveSymlinks` so `tsc` resolves their types from the plugin. The task
view's contract checks at compile time that `types.ts` matches it, and
`fixtures/detail.json` is a detail both plugins' tests parse.
