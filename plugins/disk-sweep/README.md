# Disk Sweep

Manual disk review for one bb machine (persistent machines only). Pick a machine, scan it, select what to remove, review the exact dry run, and confirm. The machine list shows each machine's free space before any scan, and the navigation badge counts machines low on space. See [Free space and the badge](#free-space-and-the-badge). Scans and cleanups never run on their own: the only automatic work is that read-only free-space check.

Fold sections or individual groups to keep their counts and controls in view. Select all eligible items across the inventory, within a section, or for one tool. Select **?** for what a section or figure means, and **Details** for what a row is and where it was found. Measured empty items are hidden. Unknown sizes and items with zero estimated gain stay visible.

**Upgrading to 0.5.1** — Run a fresh scan before choosing actions. Ended agent sessions from an older scan cannot be reviewed. Saved reports keep the older rows and reasons, without the separate caches, leftover storage folders or agent temporary files.

## Free space and the badge

- **Machine list:** each machine shows its free and total space on the volume holding your home folder, as dysk reports it. No scan is needed. Hover a machine for when it was read and its low-space threshold.
- **Badge:** the Disk Sweep entry in the navigation shows how many machines have less free space than their `lowSpaceGB` setting. A machine without that setting is never counted.
- **Refresh:** the bb server reads every online machine every **Free space refresh** seconds, also while the page is closed. It also reads when the page first opens after bb starts, and keeps the figure a scan or cleanup reads. An offline machine keeps its last reading. A failed read keeps the last good one and says so.
- **What it runs:** on each online machine, your login shell once to find tools (as a scan does), then `dysk --json` on your home folder. It never scans, cleans, prunes or measures folders.

## What it shows

- **Available cleanup:** what Select all eligible would free, in total and per section. See [Available cleanup](#available-cleanup).
- **Main volume:** capacity, used and available bytes of the filesystem holding your home folder, from dysk.
- **Space macOS may free (macOS):** an estimate of what macOS could release on demand. See [Space macOS may free](#space-macos-may-free).
- **Trash:** its size, report only. On macOS, reading it needs Full Disk Access for bb; without it the row says so.
- **Local Time Machine snapshots (macOS):** how many snapshots macOS can purge, and the space only they hold. See [Snapshots](#snapshots).
- **Caches:** npm, pnpm, uv, pip, ccache, Go build and module caches, local Docker build cache, Homebrew and mise, each through the tool's own cleanup where one exists. The row shows the command. Caches found outside a tool's usual folder, such as one an isolated agent made, have their own row. See [Separate caches](#separate-caches). Tools missing on the machine, or turned off in settings, are not shown.
- **Old tool releases:** Codex, VS Code CLI and server, and Zed server releases. A release that cannot be removed says why in its row. Unverified VS Code builds carry a risk warning.
- **bb worktrees and thread storage:** with every linked thread and its archive state, and worktrees gt Worktrees kept for a manual decision. Worktrees with an open thread are hidden behind a count you can expand. Thread storage is listed largest first and can be narrowed to **Idle** (open threads bb reports as idle), **Archived**, or **Leftover** (folders without a thread, shown when there are any).
- **Agent temporary files:** what Claude Code sessions left in its temporary folder. See [Agent temporary files](#agent-temporary-files).
- **Developer artifacts and app caches (report only):** virtual environments, node_modules, build output and caches found in your home, temporary and bb folders, plus known caches of package managers and apps, each with its purpose and why no action is offered. See [Developer artifacts](#developer-artifacts-and-app-caches).
- **Docker or OrbStack:** what a running local engine stores and what uses it. Images no container uses can be removed one by one; the rest is report only. See [Docker](#docker-and-orbstack).
- **Uncovered space:** used space no row accounts for, with the largest folders in your home folder that no row covers.

## How cleanup works

1. **Scan** (read-only). Disk Sweep asks each tool on the chosen machine where its data lives, using that machine's shell environment, and measures the paths with dust.
2. **Dry run** opens **Review and apply** for the selected machine. Check each operation, including the full command line, working folder and environment changes, or the exact paths to remove. Sizes are labelled exact, about, up to or unknown.
   **Back to selection** discards the dry run and keeps your choices. The server holds the review in memory. A new scan, a replacement review or a server restart invalidates it.
3. **Apply** opens a confirmation for the reviewed operations. Only the person who requested the dry run can apply it, once. Operations with a warning (such as saved thread files) need their own tick. Before each operation Disk Sweep reads the machine again and derives the operation anew, measures it, and checks once more right before the change; it skips changed commands or targets and reports why. Native cache tools choose candidates at execution time, so the list may differ from the preview. Disk Sweep itself never stops processes or asks for elevated privileges; bb's own worktree removal and storage clearing stop processes working inside the folder they remove, as they do anywhere in bb.

The outcome shows progress, skipped items and measured changes. When cleanup finishes, **Back to scan** returns to the scan controls with the same machine selected. Start a new scan when you're ready.

When you reopen the page and choose a machine, or switch machines, Disk Sweep resumes a report, review or result less than 15 minutes old. The page uses the scan finish, review creation or cleanup finish time for that screen. Older screens open at a blank scan form. This check runs only on entry. Open screens stay available, running work stays visible, and nothing is cleared on the server or in other tabs.

## What each cleanup does

Each row shows the actions it offers; the dry run shows the exact command or call.

| Row | Action | Notes |
| --- | --- | --- |
| npm | `npm cache clean --force` for the discovered cache | Removes the package cache (`_cacache`) only. Keeps `_npx`, logs and settings; npm writes no log file. |
| pnpm | `pnpm store prune` | Removes packages no project references. Size is an upper bound. |
| uv | `uv cache prune --no-config` | Removes unused entries. Waits up to 20 s for uv's cache lock (uv 0.9.4 or later; older uv waits until the 5-minute limit). Size is an upper bound. |
| Separate cache | `go clean -cache`, `go clean -modcache`, `uv cache prune` or `uv cache clean`, `npm cache clean --force`, `pnpm store prune` | Runs the tool's own command pinned to that one folder. Picked one by one, each with its own warning. See [Separate caches](#separate-caches). |
| pip | `pip cache purge` | Removes pip's downloads and built wheels. Picked on its own row. |
| ccache | `ccache --evict-older-than 7d` | Keeps entries used in the last 7 days. |
| Go build cache | Removes listed build entries unused for 2 days | Only reviewed entries still eligible and unchanged can be removed, up to 20,000 per run. Missing entries are skipped. |
| Go build cache, all of it | `go clean -cache` with `GOCACHE` set to the reviewed folder | Go builds everything again. Picked on its own row, never in bulk. Does not touch the module cache. |
| Go module cache | `go clean -modcache` with `GOMODCACHE` set to the reviewed folder | Go downloads modules again. Picked on its own row, never in bulk. |
| Docker build cache | `docker buildx prune --filter until=168h` on the local engine's default builder | Only for a running engine on a local socket. Images, containers and volumes stay. |
| Docker image | `docker image rm --no-prune <full image ID>` on the local engine | Only an image no container uses, stopped ones included, with a single name. Selected with its own checkbox and always **Risky**: an image built on the machine may have no other copy. Never forced. See [Docker](#docker-and-orbstack). |
| Homebrew | `brew cleanup` | The review lists the paths `brew cleanup --dry-run` reports with the same settings: old versions, old downloads, logs, staging, and folders whose old files it prunes. It also removes, without listing them, downloads no cached file refers to, stale lock files and similar leftovers. Auto-update and autoremove are off; offered only when Homebrew belongs to you and the preview uninstalls nothing. |
| mise | `mise prune --yes` | Review up to 200 lines from `mise prune --dry-run`. At Apply, mise chooses unused versions again, including linked tools, with no filters. It may run uninstall hooks and forget stale config records. Only ordinary install folders count toward the estimate. |
| Old releases | Removes the listed release folders | Codex, VS Code server and Zed server. Current, linked, newest and unrecognized releases stay protected. An older release that a running program uses, or may use, is blocked with the reason and offers **Force remove**: choose it on that row and tick its own warning. It is never selected in bulk and its size is in no total. An unverified VS Code build marked **Risky** may still be needed. Select its checkbox individually and acknowledge the warning to remove it. |
| Worktrees | bb removes the environment, as `bb environment delete` does | bb runs the project's teardown hook and stops processes working inside it. The provider settles the branch: bb's built-in worktrees delete a branch bb created only when its commits are elsewhere; gt Worktrees deletes branches that are merged or match their remote, and keeps the rest as decisions. Blocked while another bb environment uses a folder inside it, or while the checkout is detached or on another branch than the one it was created for. A gt worktree created without a named branch is not offered: gt keeps that branch in its own records, so Disk Sweep cannot confirm it. A worktree whose removal failed offers Recover, which you choose by name. |
| gt Worktrees decisions | The keep or delete choice gt Worktrees offers | Never selected in bulk. |
| Thread storage | Storage & retention clears the thread, as `bb storage clear-thread` does | Archived threads, or open threads that are idle with nothing queued or running in the background. bb is asked again right before the clear, and a thread that started working is skipped. Threads without an environment are not offered. Blocked while any bb environment uses a folder inside it. It stops processes working inside the folder. Saved files may be the only copy; a second tick is required. |
| Leftover storage folder | Removes that one `thr_…` or `.bb-trash-thr_…` folder | Only when bb answers that the thread does not exist, bb's lists are complete, no bb worktree is inside, and the folder is yours, unused and the same one as in the dry run. A trash folder must also be unchanged for an hour, because bb may still be deleting it. Picked one by one. |
| Agent temporary files | Removes the listed session or scratch folders | See [Agent temporary files](#agent-temporary-files). Picked one by one. |

Select all and the archived shortcuts (worktrees, storage, both) pick only routine actions: never a risky action, Recover, a gt Worktrees decision, a worktree you created to keep, or a worktree no thread uses, Force remove, a Docker image, clearing all of a Go cache, pip's cache or a separate cache, a leftover storage folder, agent temporary files, or the storage of an open thread. Those you tick one by one. The **Idle** view of Thread storage has its own Select all for idle threads.

## What a scan runs

A scan is read-only for your data, but it does start programs on that machine:

- **Your login shell**, once per scan, to read its environment. It runs your login files, as opening a terminal does.
- **Read-only tool queries**, from a private empty folder: each tool's `--version`, `npm config get cache` (npm with logging and the update check off), `pnpm store path`, `uv cache dir`, `pip cache dir`, `ccache --show-config`, `go env` (with `GOTOOLCHAIN=local`, so no toolchain download), `docker context inspect`, `docker buildx version`, `docker system df`, `docker system df -v`, `docker ps -a`, `docker info` (engine ID only), `docker image ls`, and `docker image inspect` and `docker container inspect` (for IDs and image names; all only for a local engine that is already running; it is never started), `brew --prefix`, `brew --cache` and `brew cleanup --dry-run` (without auto-update; skipped until Homebrew has its package data), `mise prune --dry-run` and `mise ls --prunable --json` (for sizing only).
- **dust** over each measured folder and your home folder, **dysk** for the volume, and **ps** to see which tools are running. For a running Codex, VS Code or Zed server, **lsof** (macOS) or `/proc` (Linux) names its program file, to tell which release it uses. The same source lists open files and working folders to tell which agent folders are in use. Only process ids are shown or saved.
- **Claude Code's session files** (`~/.claude/sessions`), for the process and session id of running sessions.
- **A bounded folder search** for developer artifacts and separate caches, which lists folder names and opens only cache marker files.
- **On macOS**, one `osascript` call that reads the home volume's capacity figures, `diskutil apfs listSnapshots`, and the snapshot helper, which is compiled into the plugin's own data folder the first time.

Tools keep their own state: for example, a query can refresh a tool's own metadata cache. Reading gt Worktrees' pending decisions lets gt drop decisions that have expired, as it does whenever they are listed.

## Limits

- Sizes come from dust and are allocated bytes on one filesystem. A dust configuration file in your home folder can change its output.
- The uncovered breakdown covers your home folder, four levels deep, up to its 80 largest entries.
- The search for developer artifacts stops after 60 seconds, 150,000 folders or 800 matches, goes 10 levels deep, and does not enter hidden folders or `Library` directly in your home folder except their known caches. The section says when it stopped early.
- Tool caches set only in one project's configuration are found only when the folder search meets them as a separate cache.
- Disk Sweep checks running releases and skips busy targets it detects. Native cache tools such as mise decide which entries to prune. Disk Sweep never asks for elevated privileges.
- A size is shown only when every path was measured completely. A path that no longer exists measures 0; a folder that could not be read fully has no estimate, and the row says which path.
- Tested with dust 1.2 and dysk 3.8. dust needs JSON (`-j`) and byte (`-o b`) output.
- Freed space can lag: some removals finish in the background, and macOS may take time to report space from snapshots and purged files.

## Requirements

[dust](https://github.com/bootandy/dust) and [dysk](https://github.com/Canop/dysk) on each machine you scan. If either is missing, the scan says so and stops.

## Settings

- **Machines:** JSON keyed by machine id, machine name, or `*` for every machine. Later, more specific entries win; `disabled` lists add up.
  - `shell`: where tools are found. `"login"` (default) uses your login shell's environment, the way a new terminal starts. An absolute path, such as `"/bin/zsh"`, uses that shell as a login shell. `"none"` uses the bb worker's own environment.
  - `binaries`: per tool, an absolute path or a fixed launcher list. Disk Sweep appends its own arguments and never passes them through a shell.
  - `disabled`: tools or products to leave out on that machine: `npm`, `pnpm`, `uv`, `pip`, `ccache`, `go`, `docker`, `brew`, `mise`, `codex`, `vscode-server`, `zed`.
  - `lowSpaceGB`: the badge counts the machine when its free space is below this many GB (1 GB = 10⁹ bytes, as shown). Not set: never counted.

  ```json
  {
    "*": { "shell": "login" },
    "<machine>": {
      "binaries": { "dust": ["/path/to/mise", "x", "--", "dust"], "dysk": "/path/to/dysk" },
      "disabled": ["brew"],
      "lowSpaceGB": 50
    }
  }
  ```
- **Scan time limit (minutes):** default 15, at most 30 (bb's limit for one call to a machine).
- **Free space refresh (seconds):** how often the server reads free space for the machine list and the badge. Default 900 (15 minutes), from 60 to 86400.

### Tools managed by mise

- If your login files activate mise (for example `mise activate` in `~/.zprofile`, or mise's shims on `PATH`), the default `"login"` shell finds mise tools with no settings.
- If mise is activated only for interactive shells (such as in `~/.zshrc`), a login shell does not see those tools. Give each one a launcher, such as `["/path/to/mise", "x", "--", "dust"]`, or the absolute path that `mise which dust` prints.
- A machine where a tool runs under another account (for example Homebrew owned by a different user) can turn it off with `disabled`.

### Why one query per tool is enough

Disk Sweep asks each tool for its paths (for example `npm config get cache`, `go env GOCACHE`) rather than guessing. By default these caches belong to your user, not to an installed version:

- Every Node version, whether from mise, Homebrew or nvm, uses the same npm cache (`~/.npm` unless `npm_config_cache` or an `.npmrc` sets another).
- Every Go version shares one build cache (`GOCACHE`, under `~/Library/Caches` on macOS or `~/.cache` on Linux) and one module cache.
- uv and pnpm keep one cache or store per user in the same way.

So asking the tool once, in the environment your shell sets up, covers every version. If you set a custom location through an environment variable or user config, that answer already reflects it. A location set only inside one project's configuration is not seen.

## Snapshots

On macOS, local Time Machine snapshots hold space that disk tools count as used, although macOS frees it when needed.

- Disk Sweep counts the `com.apple.TimeMachine.….local` snapshots that `diskutil apfs listSnapshots` marks purgeable.
- Their size is the space only those snapshots hold, read with the public `fs_snapshot_list` call. It is a lower bound: blocks shared between snapshots are not included. It is never added to free space.
- Reading sizes uses a small helper that Disk Sweep compiles once on that machine, only if Xcode or its Command Line Tools are already installed. Without them, the count is shown and the size is unknown.
- If the purgeable list cannot be read, no count or size is shown.

## Space macOS may free

On macOS, **macOS may free** is Apple's "available for important usage" figure minus its plain available figure, both read at the same moment for the volume holding your home folder.

- It is an estimate. It can include cached files and local snapshots, changes between scans, and macOS decides when to release the space.
- It can cover the same space as the snapshots, so it is never added to them, to free space or to the cleanup estimate.
- Without a positive, consistent pair of readings it shows **Unavailable**. Reading it needs no administrator rights, setup or settings, and changes nothing.

## Available cleanup

The estimate at the top adds up the rows Select all eligible picks, whatever is selected now. Nested folders count once.

- "Up to" means part of it is an upper bound: the tool decides what it removes. The line below splits the two.
- Listed apart and never added: rows without a size estimate or that partly overlap another row, storage of idle open threads, rows you decide one by one, releases that need Force remove, rows in use or protected, and report-only rows. Docker images are only in the Docker panel.

## Separate caches

Agents and test runs often point a tool at their own cache folder. A tool's usual cleanup never reaches these, and some, such as Go's module cache, are read-only and need the tool's own command.

- Disk Sweep recognizes Go build and module caches, uv and npm caches and pnpm stores by the files the tool itself writes, not by the folder's name.
- The command names that folder, so your shared cache stays as it is. The folder must be yours, reached without links, and the same one as in the dry run.
- When no command can clean a cache, its row says why. For example, a pnpm store of another format needs the pnpm version that made it, and a missing or disabled tool is named.

## Agent temporary files

Claude Code keeps task output and scratch files in `claude-<user id>` inside the temporary folder. Conversations are stored elsewhere and stay.

- **Ended sessions** share one row per project. The review lists each session folder and covers only sessions the scan offered: one that ended since needs a new scan. A session that starts again or changes before Apply is skipped.
- **Sessions in use** have their own row. A session counts as in use when Claude Code lists it as running, a process holds one of its files or names its folder, or it changed in the last 10 minutes. Removing it needs **Force remove** with its own warning. Disk Sweep never stops a session, so its commands can fail.
- **Scratch folders** are other folders that commands made there. Claude Code does not record whose they are, so one that changed in the last 24 hours while any session runs counts as in use. The 40 largest of at least 1 MB have a row; the rest share a report-only row.
- A folder that holds a Git repository is never removed, not even by force. A folder that holds a tool cache waits until you clear that cache on its own row. If Disk Sweep cannot read what is running, it offers nothing here.
- The temporary folder itself, project folders and loose files are never targets. Temporary files of Codex and bb are not listed: they are tiny and do not say which session they belong to.

## Developer artifacts and app caches

Disk Sweep never deletes these. Each row says why; clear them in the app, tool or project they belong to.

- A folder another section measures is left out here. Folders inside bb worktrees or thread storage are listed in their own group and not counted again.
- Generated folders are recognized by name or by a marker file, such as `pyvenv.cfg` or `CACHEDIR.TAG`. A folder merely called `target` is not enough.
- App caches cover known cache folders of VS Code, Chrome, Spotify, Notion, Todoist, JetBrains and bb's browser. Shared VS Code extensions are listed too, although they are not a cache.

## Docker and OrbStack

- Images, containers, volumes and build cache show used and reclaimable space as Docker reports it. Images are listed in view; open the other lists for names, sizes and what uses each entry.
- The engine's disk on macOS is a separate figure. It holds everything inside the engine, including OrbStack machines, and is never added to the sizes above.
- Commands, environment variables, labels, bind mounts and build steps are not kept, because they can hold secrets. The Compose project name is.
- To remove an image no container uses, tick **Remove this image** in the list, then review and confirm like any other cleanup. There is no bulk selection, and its gain is shown as unknown because images share parts and space is freed inside the engine first.
- The removal is tied to the engine, the full image ID and the names you reviewed. If a container, even a stopped one, now uses the image, its name moved, another engine answers, or Docker cannot be read, the removal is skipped.
- Images with several names cannot be selected. Remove the extra names in Docker first.
- Disk Sweep sees the containers Docker lists. If an engine hides some, such as its own Kubernetes containers, Docker still refuses to remove an image they use, because the removal is never forced.
- The build cache prune is under Tool caches. Disk Sweep never starts an engine and never removes containers or volumes. Turning `docker` off in settings hides all of it.

## Uncovered space

Uncovered space is used space minus everything the rows measure, counting each folder once. Disk Sweep breaks down your home folder (a few levels deep) and lists the largest folders no row covers. The rest of the used space, outside your home folder or below the breakdown, is shown as one remainder. Uncovered space is for orientation: it is not a cleanup estimate.

## Who can run a cleanup

The page talks to the Disk Sweep server through plugin RPCs. Any signed-in bb user can call those directly too (for example with `bb plugin rpc call`), so the same rules hold there:

- Other plugins can read reports but cannot scan, review or apply.
- A dry run is held on the server without a time limit and applies once, only for the user who requested it, and only with the exact operation count and every warning acknowledged.
- There is no cleanup command; `bb disk-sweep scan` only reads.

## Command

`bb disk-sweep scan --machine <id-or-name> [--json]` scans one machine and prints the report. It is read-only. Cleanup is available only from the Disk Sweep page.

`bb plugin rpc call disk-sweep freeSpace --json` prints each machine's last free-space reading, with its threshold, without a scan.

## Development

See [src/README.md](src/README.md) for the module layout and contracts. Tests use synthetic fixtures and fake tools only: `just check disk-sweep`.
