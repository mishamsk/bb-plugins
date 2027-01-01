Choose **Annotate** in the header of a thread with an environment. Git workspaces open **Changes**. Non-Git workspaces open **Files**. Choose **Comment on file** or click or drag **+** beside a line number.

In **Files**, search the workspace, additional folders and thread storage. Select one text file to review. You can also select line numbers and choose **Comment on selection**. Export and clear apply only to this file. If the source changes, find previous comments in **Earlier notes**.

In **Changes**, check the comparison and pick a file. Viewed files are hidden until you turn on **Show viewed**. You can also start here with **Annotate changes** above an expanded patch.

In a Changes review, export includes comments on hidden files. **Clear all** clears just that comparison after confirmation.

Both modes save notes with the thread. **Copy to clipboard** copies numbered revdiff notes. **Send to composer** appends them to the draft. **Share as file** saves a new Markdown snapshot in thread storage and appends a short instruction with its path. You decide when to send. Clearing notes leaves snapshots intact.

To browse without a thread, choose **Annotate** in the sidebar. Pick a project and checkout, then open a file or compare two refs or the current worktree, on any machine. The file tree works as in a thread, and a comparison lists every changed file. A ref the checkout lacks is fetched from its remote first. These notes last until bb reloads. Copy them to the clipboard to keep them.

For a temporary review, use **Annotate** on a file preview or patch. You can share it the same way from a thread. Closing that dialog discards its notes.
