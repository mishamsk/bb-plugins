# Changelog

## 0.6.0

- See each machine's free and total space in the machine list before any scan, read with dysk.
- The navigation badge counts machines below their low-space threshold. Set `lowSpaceGB` per machine in the Machines setting; a machine without it is never counted.
- New setting **Free space refresh (seconds)**, default 900. The bb server reads free space on that cadence, also while the page is closed. The read only runs dysk: it never scans or cleans.

## 0.5.1

- Scan again after upgrading. Ended agent sessions from an older scan cannot be reviewed.
- A dry run of ended agent sessions covers only sessions the scan offered. Sessions that ended after the scan are never added, and the review says how many it includes.

## 0.5.0

- Scan again after upgrading to see the new rows and commands.
- See the tool's own command on each cache row. Rows with a single action now name it.
- Clear all of Go's build cache or its module cache, prune or clear caches that agents and test runs left elsewhere (Go, uv, npm, pnpm), and purge pip's cache. Each command is pinned to the reviewed folder. These are chosen one by one with their own confirmation. Caches without an action say why.
- Remove leftover thread storage folders, one by one: folders without a bb thread and trash of a delete bb did not finish. bb and the machine are asked again before each removal.
- Review Claude Code's temporary files: ended sessions per project, running sessions only with **Force remove**, and scratch folders. Folders with a Git repository are never removed, and no session is stopped.
- Docker images are listed in view on phones and desktop, each with **Remove this image**. Before, they were inside a closed list.
- Blocked rows no longer say they free space, in every section.

## 0.4.0

- Scan again after upgrading to see the new figure and to select Docker images.
- On macOS, see roughly how much more space macOS may free on demand, next to the available space. It is an estimate, kept apart from free space, snapshots and the cleanup estimate.
- Remove Docker images no container uses from the Docker or OrbStack panel. Tick each image yourself, review the exact command and confirm the warning. Images in use, stopped containers included, and images with several names cannot be selected.
- Blocked old releases no longer say they free their size.

## 0.3.0

- Scan again after upgrading to refresh the rows and reasons in older reports.
- See the available cleanup at the top, in total and per section, apart from what is selected, blocked, report only or unknown.
- List thread storage largest first, with All, Idle and Archived views. Storage of an idle open thread can be cleared from the Idle view or its own checkbox, after a warning about its saved files. bb is asked again right before each clear.
- Say why an old release is blocked. A process that only mentions Codex or VS Code no longer blocks one. An older release in use offers **Force remove**, chosen one by one with its own confirmation.
- Hide worktrees with open threads behind a count.
- Report developer artifacts and app caches with their purpose, without actions.
- Read less text: fixed explanations moved behind a **?** button or into a row's **Details**. Block reasons, warnings and confirmations stay in view.
- Report images, containers, volumes and build cache of a running local Docker or OrbStack engine, apart from the engine's disk.

## 0.2.1

- Keep **Back to selection** and **Back to scan** visible while scrolling on phones. Returning from results keeps the machine selected without starting a scan.
- On page or machine entry, show a blank scan form for inactive screens at least 15 minutes old. Running work and screens left open stay available.

## 0.2.0

- Scan again after upgrading to refresh the actions in older reports.
- Review and apply on a dedicated screen, then follow progress and results. Back keeps your selections. Long paths, warnings and commands wrap on narrow screens.
- Resume a held dry run without a countdown. Confirmation still applies once and changed commands and targets are skipped. Go trim skips missing, replaced or reused entries.
- Mark unverified VS Code releases as risky and require individual selection and extra confirmation.
- Show native mise prune output on separate lines and apply with `mise prune --yes`.

## 0.1.1

- Scan one machine from the page or `bb disk-sweep scan`: main volume (dysk), Trash, purgeable local Time Machine snapshots on macOS, sizes with dust, and uncovered space with its largest folders.
- Per-machine settings: login or chosen shell, tool launchers such as `mise x -- dust`, and turning tools off.
- Dry run held by the server and applied once; each operation is re-derived and compared before it runs, and changed or busy targets are skipped.
