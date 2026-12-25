# Files

Open **Files** in the thread side panel to browse the current environment.
Expand a folder or search by path. Click a file
to open it in bb's preview with your configured file opener. With the tree
focused, use the arrow keys to move and expand folders, and Enter or Space to
open a file. **Refresh files** reloads the current listing or search.

When results include configured extra folders, the tree groups files under
**Main** and each extra folder's name. Folders with the same name include
their parent names. Results from the main folder alone appear directly.

The tab requests relative paths with `sdk.environments.paths`. It uses bb's
native preview with a workspace target for the main folder. For extra files,
it uses the absolute folder returned by bb and the current environment's
host ID from `sdk.environments.get`. It runs no shell commands and reads no
file contents. Switching environments discards the old listing.

- bb's workspace search includes tracked and non-ignored untracked files in a
  Git workspace. bb handles hidden files, ignore rules and exclusions.
  Empty directories do not appear.
- A request returns up to 10,000 files. If bb reports a partial list, narrow
  the search. Each search queries all configured folders, including files
  beyond the first 10,000. The [shared tree](../../packages/file-tree)
  renders only the visible rows and a small buffer.

## Development

From the repository root, run `just deps file-tree`, `just check file-tree`
and `just build file-tree`. The tests exercise the registered tab in bb's
frontend test host and the shared tree's path handling.
