# bb-file-tree

A virtualized Pierre tree for relative file paths. Give the parent a height
and set `min-height: 0` when it is a flex child. The tree fills that space.

Add `"bb-file-tree": "file:../../packages/file-tree"` and
`"@pierre/trees": "1.5.0"` to the consuming plugin's `dependencies`. Use
`"preserveSymlinks": true` in its TypeScript compiler options, then run
`npm install --include=dev` in the plugin. bb follows the symlink when it
bundles source, so the plugin imports Pierre and provides it to the tree.

```tsx
import * as Pierre from "@pierre/trees/react";
import { FileTree, FileTreeProvider } from "bb-file-tree";

<FileTreeProvider value={Pierre}>
  <FileTree paths={paths} selectedPath={current} onSelect={open}
    gitStatus={[{ path: "src/main.ts", status: "modified" }]} />
</FileTreeProvider>
```

- Pass unique slash-separated file paths. The tree deduplicates, ignores
  malformed or unsafe paths, and escapes controls and backslashes for display.
  A file sharing a directory's name gets a display suffix. Selection always
  returns the original string. `isFilePath` exports the same input check.
- `selectedPath` is optional. Changing it reveals that file without invoking
  `onSelect`. Click, Enter or Space activates a file, including a repeat open.
- Optional `gitStatus` accepts Pierre's status entries. Optional
  `initialExpansion` defaults to `"open"`. Use `"closed"` for large listings.

Run `node --test packages/file-tree/paths.test.mjs` from the repository root.
