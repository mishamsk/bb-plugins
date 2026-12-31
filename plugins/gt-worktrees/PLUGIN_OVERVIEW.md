Choose **gt Worktree** when starting a BB thread to give it a checkout managed by your existing gt configuration.

## Worktree setup

Choose a branch and starting revision or let BB suggest a branch and use the repository's default. Attach an existing worktree or let gt create one using your configured worktree directory and post-create hook. Worktrees the plugin creates also run your project's BB setup and teardown scripts and, like the built-in Worktree provider, get the source checkout's `.worktreeinclude` files.

To work in another Git repository that the project lists as an extra folder on the same machine, enter that folder's ID as the repository. The thread then gets its own gt worktree of that repository. An ID that is blank, unknown, or points to something other than another repository's main checkout fails with a message instead of falling back to the project's checkout.

## Cleanup and restore

After a worktree's last thread is archived or deleted, BB removes clean worktrees created by the plugin. Branch cleanup checks the local branch's origin, remote tip, and pull request state. Worktrees with uncommitted changes and branches that need a decision are recorded as pending items. Restore a thread's environment to attach the kept worktree or check out the branch again if it is still available.

## Requirements

Use BB 0.51 or later and install [gt](https://github.com/melonamin/gt) on each Linux or macOS machine where you want to create worktrees. The plugin uses GitHub CLI for GitHub pull request details and keeps branches when their pull request state is unknown.
