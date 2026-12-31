# gt Worktrees for BB

Author: [mishamsk](https://github.com/mishamsk)

Select **gt Worktree** when creating a BB thread. This provider invokes your gt
CLI, so its normal configuration controls worktree placement and its
post-create hook. Worktrees it creates also get BB's project setup and
teardown, and the source checkout's `.worktreeinclude` files. Optional controls let you choose a branch and starting revision.
The built-in Worktree provider remains separate.

```sh
bb thread spawn --project <project-id> --environment-provider gt-worktree \
  --environment-inputs '{"branch":"feature-name","baseBranch":"main"}' \
  --prompt "Work on the feature"
```

An empty branch gets a unique BB-generated name. An empty starting revision
prefers origin's default, then local main/master, then HEAD. Existing local
branches are reused; a branch that exists only on a remote is fetched and
checked out by gt (the starting revision is then ignored). Selecting a branch
with an existing worktree attaches it without rerunning gt hooks. If BB already
has an environment for that path in the project, the thread joins it.

To check out an existing branch, such as someone else's PR for review, without
risking a new branch from a typo, tick **Must already exist** in the options or
pass `requireExisting`. Creation then fails with a message, creating nothing,
unless the branch exists locally or on a remote:

```sh
bb thread spawn --project <project-id> --environment-provider gt-worktree \
  --environment-inputs '{"branch":"their-feature","requireExisting":true}' \
  --prompt "Review this PR"
```

### Another repository of the project

By default the worktree comes from the project's checkout. To give the thread
its own gt worktree of another Git repository that the project lists as an
extra folder on the same machine, enter the folder's ID under **Repository**
in the options, or pass `repo`. Get the ID from
`bb project folder list <project-id> --machine <machine> --json`:

```sh
bb thread spawn --project <project-id> --environment-provider gt-worktree \
  --environment-inputs '{"repo":"<folder-id>","branch":"feature-name"}' \
  --prompt "Work on the feature"
```

The ID must match exactly one extra folder of this project's checkout on the
selected machine, and that folder must be the main checkout of a Git repository
other than the project's: not a subdirectory, symbolic link, linked worktree,
submodule, or another path to the project's own repository. Anything else,
including a blank `repo`, fails with a message before anything is created; it
never falls back to the project's checkout. A branch is refused too when it is
checked out in the selected repository's main checkout, or in a worktree that
is itself one of the project's folders (directly or through a link). Ordinary
worktrees, such as the ones gt places under the repository's `.worktrees`, are
reused as usual. Leaving the field blank omits `repo`.

The new worktree is the thread's working directory. Branch names, starting
revisions, **Must already exist**, reuse of existing worktrees, BB setup (the
selected repository's own `.bb-env-setup.sh`), restore and cleanup all apply to
the selected repository, so the same branch name can have separate worktrees in
the project and in an extra repository. The project's extra folders, including
the selected repository's main checkout, stay shared and writable in the
thread: BB does not accept an environment's primary worktree as an
`additionalPaths` entry that `replaces` a project folder, so the provider
cannot swap the shared checkout out for the new worktree. Work only in the new
worktree and leave the shared checkouts alone.

The plugin records which machine, folder ID and repository each such
environment used, including the on-disk identity of the repository's Git
directory. Restore resolves the folder ID again and proceeds only if it still
names that same repository on that machine. Otherwise, for example when the
folder was pointed at another repository (even one with the same branch), the
repository was deleted and cloned again at the same path, or the record is
missing, restore fails with a message before changing anything: the kept
worktree, branch and pending items stay as they were. A retry, removal,
pending-item action or hourly re-check for such an environment likewise leaves
a replaced repository untouched.

## Cleanup after archive

Each environment records what its creation actually made: whether it made the
worktree, and where the local branch came from: **created** (it existed neither
locally nor on any remote), **fetched** (gt made the local branch from a remote
branch), or **existing** (it was already local, or a remote could not be reached).
Existing branches are never touched; created and fetched ones follow the table. Five minutes after an
environment's last live thread is archived or deleted, bb retires it;
unarchiving within that window cancels it. Remotes are never changed: nothing
is pushed and no remote branch is deleted.

| Situation | Worktree | Local branch |
| --- | --- | --- |
| Attached an existing worktree, or created before provenance was recorded | kept | kept |
| Created the worktree, it has modified or untracked files | kept, listed as pending | kept |
| Created the worktree, it is clean (ignored files don't count) | removed with `git worktree remove` | see below |
| Branch existed locally before bb | — | never touched |
| PR state unknown, remote unknown (unless the merged row below applies), or branch checked out elsewhere | — | kept |
| Open PR by your configured GitHub login, by an unknown author, or with no login configured | — | kept |
| PR state known and not open, tip already on the local default branch or origin's (merged locally, or by a merge, fast-forward or rebase push), even if another remote is unreachable | — | deleted |
| Open PR by someone else, remote branch not found | — | kept |
| On a remote with the same tip (`git ls-remote`), including someone else's open PR | — | deleted |
| On a remote with a different tip | — | kept, pending: keep / force delete |
| PR merged or closed, remote branch gone, tip is the PR head | — | deleted |
| PR merged or closed, remote branch gone, tip differs from the PR head | — | kept, pending: keep / force delete |
| No PR, on no remote (created) or remote copy gone (fetched) | — | kept, pending: keep / delete |

PR state comes from bb's GitHub pull request plugin, read before the worktree
is removed; the PR head commit, author (and the fallback state) come from the
machine's `gh`. The default branch is the one `git ls-remote --symref origin HEAD`
names. The tip counts as merged when the local branch of that name contains it,
or when origin's current tip of it does; if that commit is missing locally, the
plugin fetches its objects without changing any local ref. Both are checked
again right before deleting. An unreachable origin keeps the branch. Commits are
recoverable only while the default branch keeps them: a later reset or
force-push that drops them is yours to undo. A repository with a Git graft file is never judged
merged. Deletion is `git branch -D`, so Git also keeps a branch a worktree
still uses, such as one paused mid-rebase. Environments created before branch origins were recorded treat
their branch as created only if they recorded it as created.

By default, branches with open PRs are kept. Set your GitHub login to let the
plugin distinguish your PRs from reviews of someone else's work.

```sh
bb plugin config gt-worktrees set githubLogin YOUR_GITHUB_LOGIN
```

### Pending items

Kept items wait in the plugin's own list, persisted across reloads, until
resolved. An item left for seven days expires, which keeps everything. Other
plugins read and resolve the list through RPC:

```ts
bb.sdk.plugins.callRpc({ pluginId: "gt-worktrees", method: "pendingItems", input: null, outputSchema });
bb.sdk.plugins.callRpc({ pluginId: "gt-worktrees", method: "resolvePendingItem",
  input: { id, action: "keep" | "delete" | "force-delete" | "dismiss" }, outputSchema });
```

`pendingContract` and `pendingItemSchema` in [contract.ts](contract.ts) define
the shapes; `bb plugin rpc inspect gt-worktrees` prints them. Each item lists
the actions it accepts. Every change publishes a realtime `plugin-signal` on
channel `pending-items`.

Every hour the plugin re-checks unpublished-branch items of created or
fetched branches. It deletes the branch and drops the item only while the
branch is still at the item's recorded tip, is checked out nowhere, origin's
default branch contains that tip, its PR follows the rules in the table (an
unknown or protected open PR keeps it), and the item is still pending right
before the delete. An item whose branch is already gone is dropped. Local
checks come first, only origin is asked, and a run that hits its time limit
leaves the rest for the next hour. Listing items never contacts a remote.

- `keep` and `dismiss` leave everything and drop the item.
- `delete` on an unpublished branch deletes it if its tip is unchanged, it is
  checked out nowhere and it is still on no remote.
- `force-delete` on a branch that differs from its remote or PR deletes the
  local branch if its tip is unchanged and it is checked out nowhere.
- `delete` on a kept worktree removes it only if it is now clean;
  `force-delete` discards its changes. The branch is then settled by the table
  above, which may add a follow-up item.

Restoring a thread's environment (unarchive, then restore) checks its branch
out again with gt, from the remote if only the remote still has it, attaches a
kept worktree, and clears the environment's pending items. It fails with a
message when the branch is gone everywhere.

## Setup and teardown

A worktree the provider creates belongs to BB: BB runs the project's
`.bb-env-setup.sh` in it before the thread starts, and `.bb-env-teardown.sh`
when its environment retires, before the plugin decides what to remove.
Teardown therefore also runs in a worktree the plugin then keeps for its
uncommitted changes or pending branch, so it must not discard uncommitted
work. Restoring the thread onto a kept worktree runs setup again. If a daemon
restart loses track of a running teardown, BB keeps everything and marks the
environment for recovery (`bb environment cleanup <id> --recover`) instead of
asking the plugin. An attached worktree stays yours, and
BB runs neither script in it. A configured gt `post_create` hook runs too,
inside gt, before BB's setup. gt reports hook failures as warnings. Merging
remains an explicit operation through gt or Git.

Like the built-in Worktree provider, the plugin copies the untracked or ignored
files that match the `.worktreeinclude` at the source checkout's repository
root (gitignore syntax; the file itself may be untracked) into a worktree gt
just created for it, after gt and before BB's setup. That source checkout is
the selected repository's when `repo` is set. It copies regular files only,
skips symlinks, replaces nothing the worktree has and writes nothing outside
it. Skipped files and errors are reported in the provisioning transcript and
never fail the create. An attached worktree, or a kept one a restore attaches,
gets nothing.

Requires BB 0.51+, SDK 0.6.216 and [gt](https://github.com/melonamin/gt) on the selected Linux/macOS machine.
The provider resolves the branch and starting revision before it invokes gt.
gt chooses the directory from the final branch and its `worktree_dir` setting;
the provider reads the result from Git's worktree list and never predicts it.
BB claims an existing worktree before creation and a new one as soon as gt
returns. Git allows one worktree per branch, and gt derives the path from the
branch, so two environments cannot both create the same path. If BB refuses
the claim anyway, creation fails and removal cleans up what gt made. Shared
absolute worktree directories must have unique branch folder names across
repositories.

If the host daemon cannot find gt:

```sh
bb plugin config gt-worktrees set executable /absolute/path/to/gt
```

The [repo Justfile](../../Justfile) provides development and release recipes.
