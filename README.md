# BB Plugins

- [gt Worktrees](plugins/gt-worktrees) creates, reuses, and cleans up BB thread worktrees using the `gt` CLI.
- [Files](plugins/file-tree) searches the workspace, additional folders and this thread’s storage in one tree. Click a file to read it with optional line numbers and comment on it in place.
- [Mission control](plugins/mission-control) shows Kata initiatives in flight, decision cards that need you, blocked work across Kata and bb threads, provider usage, and disk space on your machines on one page.
- [Kata task view](plugins/kata-task-view) browses task-level Kata work across projects: decisions, in progress, recently closed, and all tasks with filters, grouping and initiative trees, showing bb threads by name, with a comment and resolve path for items that need you and a reply button for decision cards.
- [Disk Sweep](plugins/disk-sweep) reviews disk use on one machine at a time: main volume, caches, old tool releases, bb worktrees and thread storage, with an exact dry run before any manual cleanup.
- [Annotate](plugins/annotate) saves inline notes across Git changes or on one text file from the Files tree, even without Git. Browse any project's checkouts and two-ref diffs from the sidebar without a thread. Export to the composer or clipboard, or open a temporary review from a file or diff.
- [Project instructions](plugins/project-instructions) adds your own extra agent instructions to every session in a project, on every machine and with any provider, without committing them to Git.

The [Justfile](Justfile) provides recipes for local development, installation, and BB Community releases. Run `just` to list them.

## Shared code

[`packages/file-tree`](packages/file-tree) provides the searchable browser shared by Files and Annotate, for a thread or a project checkout, and a virtualized Pierre tree with keyboard navigation, selection and optional Git status. Each plugin supplies its own Pierre import.

[`packages/annotation`](packages/annotation) holds the comment editor, saved notes and exports shared by Annotate and the viewer in Files. Each plugin passes its own hash function and keeps its own notes.

[`packages/decision-card`](packages/decision-card) is the decision card UI that Mission control and the Kata task view both build in: the card, its reply box and the reply drafts. It is a source-only local package; each plugin depends on it with `file:../../packages/decision-card`, and its `bb.pluginTailwindContent` lets the plugin build compile its Tailwind classes.

[`packages/initiative-rollup`](packages/initiative-rollup) holds the initiative counting rules for the Kata task view and Mission control: roots in any Kata project, membership by parent links, delivery states, requests for you and partial totals. It is pure TypeScript, source only, linked with `file:../../packages/initiative-rollup`.

[`packages/provider-usage`](packages/provider-usage) reads bb's provider-usage contract for Mission control's usage cards and for the task view, which holds a decision answer for its creator until the creator's provider limit resets. It matches machines and checks provider limits. Each plugin passes its own `zod` to this source-only package.
