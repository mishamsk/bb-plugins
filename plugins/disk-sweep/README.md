# Disk Sweep

Manual disk review for one bb machine. Pick a machine, scan it, select what to remove, review the exact dry run, and confirm. Nothing runs on its own: no schedules, free-space triggers or automatic cleanup.

## What it shows

- **Main volume:** capacity, used and available bytes of the filesystem holding your home folder, from dysk.
- **Trash:** its size, report only. On macOS, reading it needs Full Disk Access for bb; without it the row says so.
- **Local Time Machine snapshots (macOS):** how many snapshots macOS can purge, and the space only they hold. See [Snapshots](#snapshots).
- **Caches:** npm, pnpm, uv, ccache, Go build cache, local Docker build cache, Homebrew and mise, each through the tool's own cleanup where one exists. Tools missing on the machine, or turned off in settings, are not shown.
- **Old tool releases:** Codex, VS Code server and Zed server releases that are not current.
- **bb worktrees and thread storage:** with every linked thread and its archive state, and worktrees gt Worktrees kept for a manual decision.
- **Uncovered space:** used space no row accounts for, with the largest folders in your home folder that no row covers.

## How cleanup works

1. **Scan** (read-only). Disk Sweep asks each tool on the chosen machine where its data lives, using that machine's shell environment, and measures the paths with dust.
2. **Dry run.** Lists every operation exactly: the full command line, working folder and environment changes, or the exact paths to remove. Sizes are labelled exact, about, up to or unknown.
3. **Confirm.** Applies that dry run once, within five minutes. Operations with a warning (such as saved thread files) need their own tick. Before each operation Disk Sweep reads the machine again and derives the operation anew; if anything it approved changed, or the target is in use, it skips it and says why. It never stops processes or asks for elevated privileges.

After a cleanup, scan again before the next review.

## Requirements

[dust](https://github.com/bootandy/dust) and [dysk](https://github.com/Canop/dysk) on each machine you scan. If either is missing, the scan says so and stops.

## Settings

- **Machines:** JSON keyed by machine id, machine name, or `*` for every machine. Later, more specific entries win; `disabled` lists add up.
  - `shell`: where tools are found. `"login"` (default) uses your login shell's environment, the way a new terminal starts. An absolute path, such as `"/bin/zsh"`, uses that shell as a login shell. `"none"` uses the bb worker's own environment.
  - `binaries`: per tool, an absolute path or a fixed launcher list. Disk Sweep appends its own arguments and never passes them through a shell.
  - `disabled`: tools or products to leave out on that machine: `npm`, `pnpm`, `uv`, `ccache`, `go`, `docker`, `brew`, `mise`, `codex`, `vscode-server`, `zed`.

  ```json
  {
    "*": { "shell": "login" },
    "<machine>": {
      "binaries": { "dust": ["/path/to/mise", "x", "--", "dust"], "dysk": "/path/to/dysk" },
      "disabled": ["brew"]
    }
  }
  ```
- **Scan time limit (minutes):** default 15.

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

## Uncovered space

Uncovered space is used space minus everything the rows measure, counting each folder once. Disk Sweep breaks down your home folder (a few levels deep) and lists the largest folders no row covers. The rest of the used space, outside your home folder or below the breakdown, is shown as one remainder. Uncovered space is for orientation: it is not a cleanup estimate.

## Command

`bb disk-sweep scan --machine <id-or-name> [--json]` scans one machine and prints the report. It is read-only. Cleanup is available only from the Disk Sweep page.

## Development

See [src/README.md](src/README.md) for the module layout and contracts. Tests use synthetic fixtures and fake tools only: `just check disk-sweep`.
