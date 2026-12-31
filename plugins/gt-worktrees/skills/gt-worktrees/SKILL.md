---
name: gt-worktrees
description: Create BB environments with the installed gt Worktrees provider, honoring gt configuration, and know what it cleans up when threads are archived.
---

Select **gt Worktree** in BB's environment picker for gt-managed creation.
The built-in **Worktree** provider still uses Git directly.

CLI creation (only spawn threads when requested by the user):

```sh
bb thread spawn --project <id> --environment-provider gt-worktree --prompt "..."
```

Optional `--environment-inputs '{"branch":"feature-name","baseBranch":"main"}'`.
Blank branch uses a BB-generated name. Blank starting revision uses origin's
remote default branch, then local main/master, then HEAD. Existing local
branches are reused. gt fetches and checks out branches found only on a remote
and ignores the starting revision in that case. A branch with an existing
worktree attaches that checkout or joins the BB environment already using it.

To check out an existing branch (for example to review someone's PR) and never
create one, add `"requireExisting":true`:
`--environment-inputs '{"branch":"their-feature","requireExisting":true}'`.
Creation then fails, creating nothing, unless the branch exists locally or on a
remote. Use it whenever the user names a branch they expect to exist.

To work in another Git repository that the project lists as an extra folder on
the same machine, add `"repo":"<folder-id>"` with the exact `id` from
`bb project folder list <project-id> --machine <machine> --json` (never a path).
The thread then gets its own gt worktree of that repository as its working
directory; omit `repo` for the project's checkout. Creation fails, creating
nothing and never falling back, when the ID is blank, unknown, ambiguous, from
another machine or project, or names a folder that is not another repository's
main checkout (subdirectory, symbolic link, linked worktree, submodule, or the
project's own repository), and when the branch is checked out in that main
checkout or in a worktree that is itself one of the project's folders (also
through a link). Ordinary worktrees, such as those under the repository's
.worktrees, are reused. Branch, base, requireExisting, reuse, setup (the
selected repository's own .bb-env-setup.sh), restore and cleanup all apply to
the selected repository. Restore refuses, changing nothing, unless the folder
ID still names the same repository, by on-disk identity, on the same machine;
retry, removal and pending-item cleanup also leave a repository replaced at the
same path untouched. The project's extra folders, including that repository's
main checkout, stay shared and writable, because BB does not accept the
primary worktree as an additionalPaths entry that replaces a project folder:
work only in the new worktree and never edit, switch branches in, or clean up
the shared checkouts.

The provider resolves the final branch and base before running
`gt <branch> <base-commit> -x true` (or `gt <branch> -x true`
for an existing local or remote branch) on the selected machine, from the
repository's main checkout. gt reads its normal configuration, including
worktree_dir, shell and post_create, and chooses the path; the provider reads it
from `git worktree list --porcelain -z`.

Cleanup: five minutes after an environment's last thread is archived or
deleted, bb retires it (unarchiving first cancels that). Remotes are never
changed.
- Only a worktree this environment created is removed (`git worktree remove`,
  no force). Attached worktrees and environments created before provenance was
  recorded keep their worktree and branch.
- A worktree with modified or untracked files is kept with its branch and
  listed as a pending item. Ignored files go with a removed worktree.
- A local branch that existed before the create is never touched. One the
  create made new, or that gt made from a remote branch, is deleted
  automatically when a remote has the same tip, or when its PR is merged or
  closed, the remote branch is gone and the tip is the PR head, or when its PR
  state is known and not open and the default branch already contains its tip,
  locally or on origin (merged locally, or by a merge, fast-forward or rebase
  push; re-checked right before deleting, unreachable origin keeps it; this
  decides on its own even if another remote is unreachable). Keep branches
  with open PRs when no GitHub login is configured, the author matches the
  configured login, or the author is unknown. An unknown PR state also keeps
  the branch. Other open PRs follow the same-tip rule.
- A differing remote or PR tip, or no PR and no remote branch, keeps the branch
  and adds a pending item. Items expire after seven days, keeping everything.
  Hourly, an unpublished-branch item is deleted and dropped once the default
  branch, locally or on origin, contains its recorded tip, if the branch is
  still at that tip, checked out nowhere, its PR allows it by the rules above
  and the item is still pending; an item whose branch is gone is dropped.
- Pending items: `bb plugin rpc call gt-worktrees pendingItems` lists them;
  `resolvePendingItem` with
  `{"id":"…","action":"keep|delete|force-delete|dismiss"}` resolves one (each
  item lists its allowed actions). Only resolve when the user asks; delete
  actions re-check that the branch is unchanged and checked out nowhere.

Restore (unarchive, then `bb thread restore-environment`) checks the branch out
again, and fails when the branch was deleted locally and on the remote.

A worktree the provider created runs the project's .bb-env-setup.sh before the
thread starts and .bb-env-teardown.sh at retirement, before the plugin decides
to remove or keep it (so teardown also runs on kept worktrees); restoring onto
a kept worktree runs setup again. An attached worktree runs neither. gt's
post_create hook, if configured, runs first, inside gt, and gt treats its
failures as warnings. Like the built-in Worktree provider, a worktree gt just
created first gets the untracked or ignored files matching the .worktreeinclude
at the source repository's root (the selected repository's with repo);
existing files and symlinks are skipped, problems are only reported, and
attached or restored kept worktrees get nothing.

Never run bare gt or gt <branch> without -x: these open interactive sessions.
Use the separate worktree skill when merging or cleaning up manually; merging
requires user authorization and gt --merge can switch the main checkout's
branch.

The executable setting defaults to gt:
`bb plugin config gt-worktrees set executable /absolute/path/to/gt`.
Paths apply to each selected machine; gt must be installed there.

The optional GitHub login identifies your open PRs for branch cleanup:
`bb plugin config gt-worktrees set githubLogin YOUR_GITHUB_LOGIN`.
