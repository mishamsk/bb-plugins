# Files

Open **Files** in a thread's side panel. Expand a root to browse its files,
or search by path across all roots. Click or tap a file to open it in the
[Files viewer](#viewer). With the tree focused, use the arrow keys to navigate
and expand folders. Enter or Space opens a file.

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

## Viewer

Files opened from the tree get their own tab, whatever file opener you have
configured. Files opened elsewhere in bb keep bb's preview, and
[Annotate](../annotate) keeps its button there.

- Text files show highlighted source. Turn off **Line numbers** to hide the
  numbers in this tab. They are on again in the next tab.
- Markdown, HTML and CSV files open in bb's own **Preview**. Choose **Source**
  to see line numbers and comment.
- Images and other files that are not UTF-8 text show bb's preview.
- **Refresh** reads the file again. The viewer does not follow changes on its
  own.

Comment in the source without a separate dialog:

1. Hover a line and click **+**, or drag it across several lines. You can also
   select line numbers and choose **Comment on selection**, or choose
   **Comment on file**. On touch screens, select line numbers by tapping them,
   so keep them on.
2. Choose **Copy to clipboard**, **Share as file** or **Send to composer**.
   They export this file's notes as Annotate does, with the same Markdown.
   **Share as file** saves a snapshot under `annotations/` in thread storage.
   Nothing is sent until you submit the draft.

Notes save as you type in this thread's metadata, per environment and file,
with a hash of the file's text. The metadata holds no file path or source text,
but avoid secrets in comments. If the file changes, its old comments move to
**Earlier notes**, which are not exported. Export checks the file first and
stops if it changed. **Clear all** removes this file's notes, including earlier
ones. All notes that Files saves in a thread share 256 KiB. Edit a file's notes
in one window at a time, because the last save wins.

Files and Annotate keep separate notes, even on the same file. bb lets one
plugin write another's metadata, but it offers no way to detect that the other
one saved in between, so a shared store could lose comments.

## How it works

The [shared browser](../../packages/file-tree), which
[Annotate](../annotate) uses too, makes only bb SDK requests. It
runs no shell commands and reads no file contents. The viewer reads only the
file it shows. It uses the [shared annotation code](../../packages/annotation).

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

Workspace and thread storage files open with the original relative path with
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
- bb does not tell a plugin when a file changes, so the viewer has a
  **Refresh** button.
- bb's own preview has no line number setting for plugins, so **Line numbers**
  applies only to source in the viewer.

## Development

From the repository root, run `just deps file-tree`, `just check file-tree`
and `just build file-tree`. Tests exercise the registered tab and
viewer in bb's frontend test host, and the shared tree's path handling.
