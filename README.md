# BB Plugins

- [gt Worktrees](plugins/gt-worktrees) creates, reuses, and cleans up BB thread worktrees using the `gt` CLI.
- [Files](plugins/file-tree) adds a searchable tree of the current thread’s environment and opens files in bb’s preview.
- [Mission control](plugins/mission-control) shows Kata initiatives in flight, decision cards that need you, blocked work across Kata and bb threads, provider usage, and disk space on your machines on one page.
- [Kata task view](plugins/kata-task-view) browses task-level Kata work across projects: decisions, ready, in progress, blocked, by initiative, and recently closed, with a comment and resolve path for items that need you and a reply button for decision cards.
- [Disk Sweep](plugins/disk-sweep) reviews disk use on one machine at a time: main volume, caches, old tool releases, bb worktrees and thread storage, with an exact dry run before any manual cleanup.
- [Annotate](plugins/annotate) saves inline notes across a thread’s Changes review, respects Viewed marks, and exports one revdiff draft to the composer or clipboard. You can also annotate a single file or diff.

The [Justfile](Justfile) provides recipes for local development, installation, and BB Community releases. Run `just` to list them.

## Shared code

[`packages/file-tree`](packages/file-tree) provides a virtualized Pierre file tree with keyboard navigation, selection and optional Git status. Each plugin supplies its own Pierre import.

[`packages/decision-card`](packages/decision-card) is the decision card UI that Mission control and the Kata task view both build in: the card, its reply box and the reply drafts. It is a source-only local package; each plugin depends on it with `file:../../packages/decision-card`, and its `bb.pluginTailwindContent` lets the plugin build compile its Tailwind classes.

[`packages/provider-usage`](packages/provider-usage) reads bb's provider-usage contract for Mission control's usage cards and the task view's decision replies and receipts. It matches machines and checks provider limits. Each plugin passes its own `zod` to this source-only package.
