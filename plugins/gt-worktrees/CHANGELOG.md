# Changelog

## 0.4.0

Author: @mishamsk

- Honor `.worktreeinclude` like the built-in Worktree provider: a worktree gt creates for an environment gets the untracked or ignored files that match the `.worktreeinclude` at the source checkout's repository root (the selected repository's with `repo`), at the same repository-relative paths, after gt and before BB's setup. Git does the gitignore-syntax matching. Only regular files are copied; symlinks, files the worktree already has and destinations outside it are skipped. Skips and errors are reported in the provisioning transcript and never fail the create. Attached worktrees, and kept worktrees a restore attaches, get nothing.

## 0.3.0

Author: @mishamsk

- Add an optional `repo` input (**Repository** in the options) that takes the exact ID of one of the project's extra folders on the selected machine and creates the thread's gt worktree in that Git repository. Omitting it keeps the project's checkout, with no folder lookup. A blank, unknown or ambiguous ID, another machine's or project's folder, and a folder that is not another repository's main checkout fail without falling back, and so does a branch checked out in that main checkout or in a worktree that is itself one of the project's folders. Locate, setup, restore and cleanup use the selected repository. Each such environment records its machine, folder ID, repository and the repository's on-disk Git directory identity: restore fails before changing anything unless the folder still names that same repository on that machine, and retry, removal, pending-item actions and the hourly re-check leave a repository replaced at the same path untouched.
- Also delete a created or fetched local branch whose tip the local default branch contains, such as lane branches merged into `main` locally and never pushed on their own, instead of listing it as unpublished. The same PR rules apply, the hourly sweep and the pre-delete re-check include the local default branch, and a branch named like the default branch is only judged against origin.

## 0.2.0

Author: @mishamsk

- Use BB's v2 environment provider API. Resolve the final branch and starting revision before running gt, and reuse a project's existing BB environment when selecting its branch.
- Run the project's BB setup and teardown scripts in worktrees the plugin creates, and claim each one for its environment as soon as gt creates it.
- Take the worktree path from gt's result instead of predicting gt's naming rules.
- Report ready worktree inputs on mount so a new thread can submit without editing the options.
- Handle fresh provider creation when no previous environment is available.
- Build auto branch slugs from the request fallback when the generated title is an instruction to create a title.
- Resolve the selected base ref to a commit before invoking gt, preventing accidental upstream tracking from remote refs.
- Record in each environment whether its creation made the worktree and the branch; a branch found locally or on any remote, or with an unreachable remote, counts as existing.
- Check out a branch that exists only on a remote through gt instead of creating a new branch of the same name.
- Retire environments five minutes after their last thread is archived: remove clean worktrees bb created, and keep attached worktrees and environments created before this change.
- Delete a local branch bb created when a remote has the same tip, or when its pull request is merged or closed at that tip and the remote branch is gone. Never change a remote.
- Keep worktrees with uncommitted changes and branches that differ from their remote or pull request, or were never published, as pending items that other plugins list and resolve through the `pendingItems` and `resolvePendingItem` RPC methods. Unresolved items expire after seven days, keeping everything.
- Fail restore with a clear message when the thread's branch no longer exists locally or on a remote.
- Record whether a branch was created, fetched by gt from a remote, or already local; fetched branches follow the same safe-delete rules as created ones, and local branches stay untouched.
- Keep local branches with open pull requests by default. With a GitHub login configured, branches eligible for cleanup with open PRs by other authors follow the remote tip check.
- Add a "Must already exist" option (`requireExisting` input) that checks out an existing local or remote branch and fails instead of creating a new one.
- Delete a created or fetched local branch whose tip origin's default branch already contains, such as one merged by pushing it straight to the default branch, instead of listing it as unpublished, when its PR state is known and not open. Origin is re-checked right before deleting, a missing commit is fetched without changing local refs, and the delete only succeeds if the tip was unchanged just before deleting and the branch is checked out nowhere.
- Re-check unpublished-branch items in the hourly pending sweep: delete the branch only while it is still at the item's recorded tip, contained in origin's default branch, allowed by the same PR rules, and the item is still pending; drop items whose branch is gone. Each run is time-bounded and checks local state before contacting origin.

## 0.1.0

Author: @mishamsk

- Add gt-backed BB environment creation, reuse, and restoration.
- Honor gt worktree placement and post-create configuration.
- Retain worktrees and branches for explicit merging and cleanup.
- Add branch/revision controls and machine availability checks.
