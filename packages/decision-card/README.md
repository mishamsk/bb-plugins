# Decision card (shared)

The Kata decision card UI used by two plugins in this repository:

- the [Kata task view](../../plugins/kata-task-view), in an item's detail;
- [Mission control](../../plugins/mission-control), in its card modal.

It holds the card (`panel.tsx`: question, options, recommendation, links,
reply box, Reply: finish, the draft checks and the write result), the
description's annotate view (`annotate.tsx`, loaded as its own chunk), the
reply drafts and the reply text they compose (`store.ts`) and the shapes it
reads (`types.ts`). It writes nothing:
a page passes the card a `reply` function, which always calls the task view's
`reply` RPC.

Drafts live in one store per page, kept on `globalThis` under a versioned
key, so both plugins' bundles share it: a reply started in one page shows in
the other with the same request id. Change the key when `WriteEntry` changes
shape.

**Reinstall both plugins whenever this package changes.** Both bundles share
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
