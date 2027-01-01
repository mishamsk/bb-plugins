# Annotate

Choose **Annotate** in the thread header or thread menu to save notes in bb. The thread needs an environment. Git workspaces open **Changes**. Non-Git workspaces open **Files**. Export comments as [revdiff Markdown](https://github.com/umputun/revdiff#output-format). You don't need the revdiff CLI.

## Browse a project without a thread

1. Choose **Annotate** in the sidebar, then a project and one of its checkouts. The list has the project's own checkout on each machine and every ready bb environment. Worktrees that bb doesn't know about are not listed.
2. In **Files**, search or expand **Workspace**, the checkout's folder, and choose a UTF-8 text file. The tree works as in a thread, with the same toggles, paging and notes on hidden entries. Additional folders and thread storage are not shown.
3. In **Diff**, enter or pick two commits, branches or tags. Suggestions list the checkout's local branches, its latest 10 commits and **Current worktree**, the checkout's working state with uncommitted and untracked files. Annotate compares them directly, like `git diff <from> <to>`, and lists the changed files.
   - Commits are compared on the checkout's machine. When it is offline, Annotate uses the project's own checkout on the first machine that is online and names that machine in the title.
   - A ref that the checkout doesn't have is fetched once from its remote: the current branch's remote, else `origin`, else the only remote. The fetch takes no tags and changes no branch, files or index.
   - **Current worktree** needs the checkout's own machine to be online, and no unresolved conflicts. Untracked nested repositories are left out.
   - The tree lists every changed file. Patches load when you open a file, or right away for files that already have notes. If the worktree changes after you compare, a file you open later shows its newer state. Compare again to refresh the list.
   - bb sends at most 8 MB from a machine in one reply. A larger patch is not shown, but you can still comment on the file.
4. Comment as in a thread review and choose **Copy to clipboard**. Files copies the open file's notes and Diff copies the whole comparison's.

These notes stay in memory and are lost when bb reloads. **Share as file** and **Send to composer** need a thread.

## Review one file in Files

1. Choose **Files** and search or expand **Workspace**, a configured additional folder or **Thread storage · outside workspace**. Folders load as you expand them. Git-ignored entries appear with **Show ignored**, and a line in each folder says how many entries are hidden and why.
2. Choose a UTF-8 text file to open its full source. On narrow screens use **Browse** to switch files. **Refresh files** reloads the tree and the open workspace or thread storage file. For additional folders, select the file again after refresh because a folder may have been replaced.
3. Choose **Comment on file**, click or drag **+** in the gutter, or select line numbers and choose **Comment on selection**. On touch screens, tap a line number or drag across several.
4. All three export actions include only the open file's current notes. The heading includes the root name. Annotate checks the content again before export. For additional folders it also verifies the host and full path, even if a search hides the file. If the file changed, review the new source and recover previous comments under **Earlier notes**.

**Clear all** asks for confirmation and clears just this file, including earlier revisions. Other files and Changes reviews stay intact. Files has no Viewed marks.

The separate [Files](../file-tree) plugin has comments in its own viewer. It keeps its notes apart from Annotate's, even on the same file.

## Review Changes

1. Choose **Changes** in Annotate, or expand a patch in bb’s **Changes** and click **Annotate changes** beside **Annotate**. If several repositories have the same path, Annotate matches the patch or asks you to select the file. The tree shows parent folders as **↑**. Notes and exports keep bb’s original paths.
2. Check **Comparison**. bb keeps the Changes tab's selection private. The review opens **All changes** against the environment's merge base, or **Uncommitted changes** if there is no usable base. Choose uncommitted, committed branch changes, a listed commit, or enter a commit SHA. The review includes whitespace changes.
3. Select a path in the [shared Pierre tree](../../packages/file-tree). On narrow screens use **Browse** to switch files. **Viewed** marks or unmarks that revision in bb. Opening a file leaves its mark alone. **Show viewed** reveals files hidden by the default filter.
4. Click **+** beside a line number or drag it across a range on one side. **Comment on file** adds one file-level note, including for binary, unavailable or truncated patches. Edit any comment in place or choose **Remove**. Empty comments are skipped.
5. Export includes all current notes in path order, including notes on hidden files.

## Export a review

- **Copy to clipboard** copies the Markdown and keeps the review open. If clipboard access fails, select and copy the text manually.
- **Share as file** saves a new `annotations/review-<UTC timestamp>-<random>.md` in the opening thread's storage. It keeps the review open and appends only “Please review and address my annotations in `<absolute path>`” to that thread's draft. If the composer is unavailable after saving, copy the displayed path.
- **Send to composer** appends the Markdown directly to the matching on-screen draft and closes the review.

You decide when to submit. Sharing and sending need a thread, even for a temporary review. Without one, only **Copy to clipboard** is shown. Each click creates an independent snapshot of the current notes without the source, patch or earlier notes. Editing, clearing or closing the review leaves saved files intact. They follow bb's thread storage access and retention rules.

## Saving and clearing

Closing or exporting keeps your review. Annotate saves notes in bb thread plugin metadata, scoped to the environment and either a Git comparison or a single file. Files identifies the file by its source and path and the revision by a hash of its content. Source text and patches stay out of metadata. Saved comments follow the thread's access rules. Avoid secrets.

In Changes, if a file changes or disappears, open **Earlier notes** to copy comments from that revision. Those comments stay separate from the current patch and export. **Clear all** asks for confirmation and removes the selected comparison's notes, including earlier revisions and hidden files. Other comparisons and bb Viewed marks stay intact.

The thread has a 256 KiB limit for Annotate metadata across both modes. If saving fails, retry or copy the notes before reloading or leaving the window. Shorten comments or clear an unneeded review to free space. Edit a review in one window at a time. Concurrent saves to the same review can overwrite one another.

## Temporary file and patch reviews

Open a file link in chat and click **Annotate** below the file path or above **Preview / Raw** for Markdown. For a single patch, expand the file in **Changes** and click **Annotate**. Use the same comment and export controls. This dialog is temporary. Closing it discards its notes.

The single-file dialog uses bb's source text or supplied patch. A link to a line opens at that line. For live Markdown files, **Annotate** reads the source on click so line numbers refer to the Markdown source.

## File trees

All trees use the [shared Pierre tree](../../packages/file-tree), which renders only the visible rows.

| Tree | Where its list comes from | Limit |
| --- | --- | --- |
| Files, in a thread or a project | bb's file listings | bb returns up to 10,000 entries per request. Folders load one at a time and say what they hide. See [the limits](../file-tree#limits-in-bbs-sdk). |
| Changes | bb's Git plugin | bb can truncate the list or a patch. Annotate says so. |
| Diff | Annotate's own Git comparison | No limit on files. One patch must be under 8 MB. |

## Output

Each action generates the same Markdown with the current UTC time. Comments are numbered across the export, file comment first, then in line order. Numbers can change if you add or remove earlier comments.

File and temporary patch headers identify the path and a short SHA-256 of the displayed text or patch. A single patch has no Git target. Changes reports the selected comparison and available main repository revisions. Branch committed compares the merge base to HEAD. All changes compares the merge base to the working tree, including uncommitted changes. Uncommitted compares HEAD to the working tree. bb reads the file list and HEAD separately and does not supply extra repository endpoints. A single commit uses `git show <sha>`, which compares a single-parent commit to its parent and handles roots and merges specially.

```text
# Annotate review · 2026-01-15T12:30:00.000Z

Changes · Uncommitted changes · Main repo: HEAD abc1234 → working tree

Lines: (+) added/new, (-) deleted/old, ( ) context/new or source.

## src/parser.ts (file-level)
**#1** Keep the parser independent of the CLI.

## src/parser.ts:8 (-)
**#2** Keep this check.

## src/parser.ts:12-15 (+)
**#3** Can we reuse the existing helper?
```

## Install from this repository

Run `just check annotate` and `just install annotate` at the repository root. On a fresh checkout, run `just deps annotate` first.

Annotate uses bb's exclusive source and diff renderer slots and delegates the regular view to bb. If another renderer is selected, choose **Annotate** for the corresponding renderer in **Settings → Appearance**.

For live `.md` and `.markdown` links, Annotate wraps bb's normal preview through a file opener. Close any existing file tab and reopen the link after installation. If you use another opener, right-click the link and choose **Open with Annotate** for one open, or select **Annotate** under **Settings → Files → File openers**. In bb's built-in preview, including Git snapshots, switch to **Raw** to use the source renderer.
