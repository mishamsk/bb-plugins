# Changelog

## 0.8.0

- **Files** in a project works like Files in a thread. Folders load when you expand them, so every top-level entry shows, 200 at a time with **Load more** for the rest. **Show ignored** and **Show dot files** choose what is hidden, and each folder says how many entries it hides and why.
- **Diff** lists every changed file, however many there are. Each patch loads when you open the file, so only a single patch over 8 MB is unavailable, and you can still comment on that file.

## 0.7.1

- A new line comment takes the keyboard focus, so you can type right away.
- The comment editor, saved notes and exports moved to a package shared with the Files plugin. Your saved notes stay as they are.

## 0.7.0

- **Files** in a thread loads each folder when you expand it, so large workspaces show every top-level folder. Folders show 200 entries at a time, with **Load more** for the rest.
- Git-ignored entries are hidden until you turn on **Show ignored**. Turn off **Show dot files** to hide dot entries. Each folder says how many entries it hides and why.
- A review of a file in an additional folder stays open while bb still lists that folder, even if the file itself is gone.

## 0.6.0

- Compare refs in a checkout on any machine. When its machine is offline, commits are compared in the project's checkout on the first machine online. A ref the checkout lacks is fetched from its remote first, without tags or working tree changes.
- Ref fields suggest local branches, the latest 10 commits and **Current worktree**, which includes uncommitted and untracked files.
- Comparisons larger than 8 MB are refused, down from 32 MB.

## 0.5.0

- Open **Annotate** in the sidebar to browse any project's worktrees and checkouts without a thread. Annotate a file, or compare two refs and annotate the diff.
- Reviews without a thread stay in memory and export with **Copy to clipboard**. **Share as file** and **Send to composer** are hidden there.

## 0.4.0

- **Share as file** saves a new Markdown snapshot in thread storage and adds a short instruction with its path to the draft. You decide when to send. Editing or clearing notes leaves snapshots intact.
- All three exports include a UTC timestamp, file or comparison details, a line legend and numbered comments under revdiff headings.

## 0.3.0

- Open **Annotate** from the thread header. Start in **Changes** for Git workspaces or **Files** without Git.
- Browse the workspace, additional folders and thread storage in the shared Files tree. Annotate one text file at a time, with autosave, earlier revisions and file-specific clear and export.
- Recheck the source before export, comment on selected lines on touch screens and copy manually when clipboard access fails.

## 0.2.0

- Open **Annotate changes** from the thread header or an expanded diff. Browse one comparison in the shared Pierre tree, reveal Viewed files, and update their marks in bb.
- Save notes per thread, environment, comparison and file revision. Recover older comments separately or clear the comparison with confirmation.
- Export current notes together, including hidden files. The original **Annotate** action still opens a temporary single-file review.

## 0.1.0

Author: @mishamsk

- Annotate a file or diff inline, edit or remove comments, and export them in revdiff format to the thread draft or clipboard.
- Open Annotate from Markdown previews and follow chat links to specific source lines.
