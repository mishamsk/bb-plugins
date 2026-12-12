# BB Plugins

- [gt Worktrees](plugins/gt-worktrees) creates, reuses, and cleans up BB thread worktrees using the `gt` CLI.
- [Mission control](plugins/mission-control) shows Kata initiatives in flight, decision cards that need you, blocked work across Kata and bb threads, provider usage, and disk space on your machines on one page.
- [Kata task view](plugins/kata-task-view) browses task-level Kata work across projects: decisions, ready, in progress, blocked, by initiative, and recently closed, with a comment and resolve path for items that need you and a reply button for decision cards.

The [Justfile](Justfile) provides recipes for local development, installation, and BB Community releases. Run `just` to list them.

## Shared code

[`packages/decision-card`](packages/decision-card) is the decision card UI that Mission control and the Kata task view both build in: the card, its reply box and the reply drafts. It is a source-only local package; each plugin depends on it with `file:../../packages/decision-card`, and its `bb.pluginTailwindContent` lets the plugin build compile its Tailwind classes.

[`packages/provider-usage`](packages/provider-usage) reads bb's provider-usage contract for both plugins: the RPC names and response schemas Mission control's usage cards and the task view's Reply notice parse, machine matching, and whether a provider is held by a usage limit. Also source only, with no dependencies of its own: each plugin passes its `zod` in.
