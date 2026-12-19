---
name: disk-sweep
description: Read a machine's disk report with the Disk Sweep plugin (bb disk-sweep scan). Use when asked what is using disk space on a bb machine. Cleanup is manual on the Disk Sweep page only.
---

# Disk Sweep

- `bb disk-sweep scan --machine <id-or-name>` scans one machine and prints its report: main volume, Trash and Time Machine snapshots (macOS), caches, old tool releases, bb worktrees and thread storage, and uncovered space. Add `--json` for the full report.
- A scan is read-only, but it runs dust over caches and can take minutes; run it only when asked.
- There is no cleanup command. Point the user to the Disk Sweep page to select items, review the dry run and confirm.
- Per-machine settings (`bb plugin config disk-sweep`): `machines` JSON with `shell`, `binaries` (absolute path or fixed argv launcher) and `disabled` tools. Change them only when the user asks.
