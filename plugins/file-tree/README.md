# Files

Open **Files** in a thread's side panel. Expand a root to browse its files,
or search by path across all roots. Click or tap a file to open bb's native
preview with your configured file opener. With the tree focused, use the
arrow keys to navigate and expand folders. Enter or Space opens a file.

- **Workspace** contains files from the current environment's main folder.
- **Thread storage · outside workspace** contains this thread's files.
  An empty root has no children.
- Configured additional folders appear by name when bb returns files from
  them. A parent name or number distinguishes folders with identical names.

All roots require a thread environment, including thread storage. Git is optional.

**Refresh files** repeats the current search or listing. Search expands
matching paths and keeps known roots visible. If a listing fails, you can
still browse files from the other source and retry with **Refresh files**.

## How it works

The [shared browser](../../packages/file-tree) requests filenames with
`sdk.environments.paths` and `sdk.threads.storagePaths`. bb applies its own
hidden file, ignore and exclusion rules. In a Git workspace, results include
tracked and non-ignored untracked files. Empty subdirectories do not appear.

Each request returns up to 10,000 files, once for the workspace and its
additional folders together and once for thread storage. If either list
is partial, narrow the search. Each search queries bb again, including
files beyond the initial results.

Workspace and thread storage previews use the original relative path with
the environment ID or thread ID respectively. Additional folders use a host
target with the absolute folder returned by bb and the host ID from
`sdk.environments.get`. The tab runs no shell commands and reads no file
contents. Switching threads or environments clears the browser.

## Development

From the repository root, run `just deps file-tree`, `just check file-tree`
and `just build file-tree`. Tests exercise the registered tab in bb's
frontend test host and the shared tree's path handling.
