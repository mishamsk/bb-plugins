# BB Plugins

- [gt Worktrees](plugins/gt-worktrees) creates, reuses, and cleans up BB thread worktrees using the `gt` CLI.

## Install from a local checkout

Run from the repository root.

```sh
bb plugin install path:. --plugin gt-worktrees
```

## Release a plugin

Each plugin lives in `plugins/<name>` and has an entry in [the BB plugin collection](.bb/plugins.json). Run `bb plugin build` from the plugin directory and check the listing with `bb plugin publish --check plugins/<name>` from the repository root. [BB distribution guide](https://github.com/get-bb/bb/blob/main/plugins/bb-guide/skills/bb-plugin-authoring/references/distribution.md)

BB Community discovers public GitHub repositories with the `bb-plugin` topic. Push a stable tag matching the plugin directory and package version, such as `gt-worktrees/v0.1.0`, to release that plugin.
