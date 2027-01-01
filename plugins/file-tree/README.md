# Files

Open **Files** in a thread's side panel. Expand a root to browse its files,
or search by path across all roots. Click or tap a file to open bb's native
preview with your configured file opener. With the tree focused, use the
arrow keys to navigate and expand folders. Enter or Space opens a file.

- **Workspace** contains files from the current environment's main folder.
- **Thread storage · outside workspace** contains this thread's files.
  An empty root has no children.
- Configured additional folders appear by name when bb returns entries from
  them. A parent name or number distinguishes folders with identical names.

All roots require a thread environment, including thread storage. Git is optional.

Folders load when you expand them, so every root starts with all of its
top-level entries. **Refresh files** reloads the open folders, or repeats the
current search. If a folder fails to load, select the line inside it to try
again.

## What is hidden

- **Show ignored** is off by default. In Git folders, this hides entries that
  Git ignores and folders that bb skips, such as `node_modules`. Folders
  outside Git show everything.
- **Show dot files** is on by default. Turn it off to hide files and folders
  whose names start with a dot.
- A folder shows 200 entries at first. **Load more** adds the next 200.

A folder that hides entries ends with a line such as "… 12 more hidden
(2 dot entries, 10 ignored)". Both toggles reset when the tab reloads.

Search covers all roots and follows both toggles. With **Show ignored** off,
it also leaves out folders that bb skips, in every root. The line below the
results says when they are partial. To find more, narrow the search.

## How it works

The [shared browser](../../packages/file-tree) makes only bb SDK requests. It
runs no shell commands and reads no file contents.

- `sdk.files.listPaths` lists a folder on its host, including thread storage.
  It always walks all subfolders and stops at 10,000 entries. The browser
  keeps the direct children, skips the largest subfolders and lists again
  until every child has appeared.
- `sdk.environments.experimental_repos` says which roots use Git. One
  `sdk.environments.paths` request for the workspace and one for the additional
  folders list what Git does not ignore. They run on each refresh, and again
  when a folder opened later has unlisted names that earlier checks did not
  leave out.
- Searches use `sdk.environments.paths` and `sdk.threads.storagePaths`, or
  `sdk.files.listPaths` on each root with **Show ignored** on.

Workspace and thread storage previews use the original relative path with
the environment ID or thread ID respectively. Additional folders use a host
target with the absolute folder returned by bb and the host ID from
`sdk.environments.get`. Switching threads or environments clears the browser.

## Limits in bb's SDK

- A request can skip at most 100 folders. A folder with more large subfolders
  than that, or with more than 10,000 files of its own, may be incomplete. Its
  last line says so.
- The Git list also stops at 10,000 entries. Entries missing from a partial
  list are hidden as "not checked for ignore rules", because they may or may
  not be ignored. **Show ignored** reveals them.
- Git rules apply per root. Ignored files of a repository nested inside a
  root are shown.
- bb does not list symlinks or `.git`.
- bb fails the whole listing if any subfolder cannot be read, or if the root
  itself is a symlink. The browser then uses `sdk.hosts.directory` to find the
  folder's entries, and says when some may be missing. A search with **Show
  ignored** on leaves out the top-level folders that fail, and everything else
  with the same names, and says so.
- An additional folder may be missing if it is empty or if the additional
  folders hold more than 10,000 entries.
- bb's preview has no line number setting for plugins.

## Development

From the repository root, run `just deps file-tree`, `just check file-tree`
and `just build file-tree`. Tests exercise the registered tab in bb's
frontend test host and the shared tree's path handling.
