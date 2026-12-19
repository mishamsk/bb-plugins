# Disk Sweep

Manual disk review for one bb machine. Pick a machine, scan it, select what to remove, review the exact dry run, and confirm. Nothing runs on its own: no schedules, free-space triggers or automatic cleanup.

> Status: in development. The contracts are in place; scanning and cleanup are not implemented yet.

## What it shows

- **Main volume:** capacity, used and available bytes from dysk.
- **macOS extras, report only:** Trash size, and local Time Machine snapshots (count, and the space only they hold as a lower bound, never added to free space).
- **Caches:** npm, pnpm, uv, ccache, Go build cache, local Docker build cache, Homebrew and mise, each through the tool's own cleanup where one exists. Tools that are missing on the machine, or turned off in settings, are not shown.
- **Old tool releases:** Codex, VS Code server and Zed server releases that are not current.
- **bb worktrees and thread storage:** with every linked thread and its archive state, and worktrees gt Worktrees kept for a manual decision.
- **Uncovered space:** used space that no row accounts for, with its largest paths.

## How cleanup works

1. A scan is read-only. It asks each tool on the chosen machine for its paths, using that machine's login shell environment (or the shell you configure), and sizes them with dust.
2. A dry run lists every operation exactly: the full command line, working directory and environment changes, or the exact paths to remove.
3. Confirming applies that dry run once, within five minutes. Each operation is checked again first; anything that changed or is in use is skipped and reported.

## Requirements

[dust](https://github.com/bootandy/dust) and [dysk](https://github.com/Canop/dysk) on each machine you scan.

## Settings

- **Machines:** JSON keyed by machine id, machine name, or `*` for every machine:
  - `shell`: `"login"` (default) uses the host user's login shell to find tools; an absolute path uses that shell; `"none"` uses the bb worker's environment.
  - `binaries`: per tool, an absolute path or a fixed launcher, such as `["/path/to/mise", "x", "--", "dust"]` for a tool only a version manager provides. Arguments are never run through a shell.
  - `disabled`: tools or products to leave out on that machine, such as `["brew"]`.

  ```json
  {
    "*": { "shell": "login" },
    "<machine>": { "binaries": { "dust": ["/path/to/mise", "x", "--", "dust"] }, "disabled": ["brew"] }
  }
  ```
- **Scan time limit (minutes):** default 15.

## Command

`bb disk-sweep scan --machine <id-or-name> [--json]` prints a read-only report. Cleanup is available only from the Disk Sweep page.

## Development

See [src/README.md](src/README.md) for the module layout and contracts. Tests use synthetic fixtures and fake tools only: `just check disk-sweep`.
