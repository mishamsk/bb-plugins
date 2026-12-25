# Files

Open **Files** in the thread side panel to browse the main folder of the
thread's current environment. Expand a folder or search by path. Click a file
to open it in bb's preview with your configured file opener. With the tree
focused, use the arrow keys to move and expand folders, and Enter or Space to
open a file. **Refresh files** reloads the current listing or search.

The tab requests relative file paths with `sdk.environments.paths` and opens
them with `experimental_openFilePreview` in the same environment. It runs no
shell commands and reads no file contents. Threads without an environment
show an unavailable state. Switching environments discards the old listing.

- bb's workspace search includes tracked and non-ignored untracked files in a
  Git workspace. bb handles hidden files, ignore rules and exclusions. Extra
  workspace folders and empty directories are outside this tree.
- A request returns up to 10,000 files. If bb reports a partial list, narrow
  the search. Each search queries the whole main folder, including files
  beyond the first 10,000. The [shared tree](../../packages/file-tree)
  renders only the visible rows and a small buffer.

## Development

From the repository root, run `just deps file-tree`, `just check file-tree`
and `just build file-tree`. The tests exercise the registered tab in bb's
frontend test host and the shared tree's path handling.
