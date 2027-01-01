---
name: disk-sweep
description: Read a machine's disk report with the Disk Sweep plugin (bb disk-sweep scan). Use when asked what is using disk space on a bb machine. Cleanup is manual on the Disk Sweep page only.
---

# Disk Sweep

- `bb disk-sweep scan --machine <id-or-name>` scans one machine and prints its report: main volume, Trash and purgeable local Time Machine snapshots (macOS), caches, old tool releases, bb worktrees and thread storage, agent temporary files, developer artifacts and app caches, local Docker or OrbStack usage, and uncovered space. Add `--json` for the full report.
- For free space only, do not scan: `bb plugin rpc call disk-sweep freeSpace --json` returns each machine's last dysk reading (`volume.availableBytes`, `volume.totalBytes`, `readAt`), its threshold (`lowSpaceBytes`) and `low`. The server refreshes it in the background; it never scans or cleans.
- A scan is read-only, but it runs dust over caches and the home folder and can take minutes. Run it only when asked.
- There is no cleanup command. Point the user to the Disk Sweep page to select items, review the dry run and confirm. Do not call the plugin's page RPCs (`dryRun`, `apply`) yourself: a cleanup is the user's decision.
- After an upgrade, suggest a fresh scan before selecting actions. Saved reports retain the older action list.
- On page or machine entry, the page resumes reports, reviews and results less than 15 minutes old. Running work stays visible and open screens do not expire. Back to scan keeps the machine selected and waits for a manual scan.
- A held review is single-use and stays in server memory until applied, discarded, replaced or invalidated by a new scan or restart. Native mise prune chooses candidates again at Apply, including linked versions. Risky VS Code releases require individual selection and extra confirmation.
- Developer artifacts, app caches, Docker containers and volumes are report only. Removing an unused Docker image is an individual user decision on the page; never run `docker image rm` or a prune instead. Items in the group `bb-artifact` are already counted in worktrees or thread storage, and Docker sizes are inside the engine's disk; do not add them up.
- Force remove, clearing all of a Go cache, pip's cache or a separate cache, leftover thread storage folders, agent temporary files and the storage of idle open threads are individual user decisions on the page. Never run a row's `command` yourself.
- Snapshot size is a lower bound of space only those snapshots hold; never add it to free space. `extraCapacity` estimates what macOS may free on demand and can cover the same space; never add it to anything.
- If dust or dysk is missing, the scan stops and says so. Tools from mise may need a launcher in settings.
- Per-machine settings (`bb plugin config disk-sweep`): `machines` JSON with `shell`, `binaries` (absolute path or fixed launcher list such as `["/path/to/mise","x","--","dust"]`, dysk included), `disabled` tools and `lowSpaceGB` (the badge counts the machine below this many GB free); `refreshSeconds` sets how often free space is read. Change them only when the user asks.
