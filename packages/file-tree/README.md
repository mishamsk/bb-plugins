# bb-file-tree

A virtualized Pierre tree and a file browser for bb plugins. Give the parent
a height and set `min-height: 0` when it is a flex child. Both components fill
that space.

Add `"bb-file-tree": "file:../../packages/file-tree"` and
`"@pierre/trees": "1.5.0"` to the consuming plugin's `dependencies`. Use
`"preserveSymlinks": true` in its TypeScript compiler options, then run
`npm install --include=dev` in the plugin. bb follows the symlink when it
bundles source, so the plugin imports Pierre and provides it to the tree.

## Browse a thread or a checkout

```tsx
import * as Pierre from "@pierre/trees/react";
import { FileBrowser, FileTreeProvider } from "bb-file-tree";

<FileTreeProvider value={Pierre}>
  <FileBrowser threadId={threadId} environmentId={environment?.id ?? null}
    selected={current} onSelect={(target, label) => open(target, label)}
    onRefresh={reloadCurrentFile} />
</FileTreeProvider>
```

- `FileBrowser` uses bb's `useSdk()` to list, search and refresh the workspace,
  configured additional folders and thread storage. It loads each folder when
  it opens, 200 entries at a time, and has toggles for ignored entries and dot
  files. Each folder says how many entries it hides and why. The
  [Files README](../../plugins/file-tree/README.md) covers the behavior and the
  limits of bb's SDK. A null `environmentId`
  shows an unavailable message because thread storage needs an environment
  host. Changing either ID resets the listing.
- Without a thread, pass `checkout` instead of `threadId` and `environmentId`.
  It holds the `hostId`, the absolute `path` and a `route` for bb's project
  calls: the `projectId` with an `environmentId`, or with a `hostId` for a
  checkout that has no environment. The browser then shows one open root,
  without additional folders or thread storage, and otherwise works the same.
  `onSelect` receives `{ kind: "checkout", checkout, path }` with a path
  relative to the checkout.
- bb names the Git repositories of an environment. For a checkout without one,
  the browser looks for `.git` in the checkout and the folders above it with
  `sdk.hosts.pathsExist`. It uses `sdk.projects.paths` in place of
  `sdk.environments.paths`.
- The parent owns selection. Pass the optional `selected` target
  or `null`. In a thread, `onSelect(target, label)` receives an `ExperimentalLiveFileTarget`
  from `@get-bb/plugin-sdk/app` and a root-qualified display path such as
  `Workspace/docs/guide.md`. Use the complete target for identity. The label
  can change when folders change and is only for display.
- For a selected host file, optional `onSelectedPath(label)` reports the
  current label for the same host and absolute path. It reports `null` only
  when a complete list of additional folders has none that contains the
  target. It does not check that the file still exists.
  `isCurrentExtraFile(sdk, environmentId, target, signal)` checks that
  a current additional folder contains the target before a read or export. The
  target can be an ignored file.
- Optional `onRefresh()` runs when the user requests a refresh. Clear a
  selected host target before reusing its label, as configured folders can
  change. Search alone does not invoke it.

## Supply a list of paths

```tsx
import * as Pierre from "@pierre/trees/react";
import { FileTree, FileTreeProvider } from "bb-file-tree";

<FileTreeProvider value={Pierre}>
  <FileTree paths={paths} selectedPath={current} onSelect={open}
    gitStatus={[{ path: "src/main.ts", status: "modified" }]} />
</FileTreeProvider>
```

- There is no limit on the number of paths. Pierre renders only the visible
  rows.
- Pass unique slash-separated file paths. The tree deduplicates, ignores
  malformed or unsafe paths, and escapes controls and backslashes for display.
  A file sharing a directory's name gets a display suffix. Selection always
  returns the original string. `isFilePath` exports the same input check.
- `selectedPath` is optional. Changing it reveals that file without invoking
  `onSelect`. Click, Enter or Space activates a file, including a repeat open.
- Optional `gitStatus` accepts Pierre's status entries. Optional
  `initialExpansion` defaults to `"open"`. Use `"closed"` for large listings.

## Development

Run `node --test packages/file-tree/paths.test.mjs` from the repository root.
The tests of both plugins cover the browser. They share `fake-listing.mjs`,
which lists like bb's `files.listPaths`.
