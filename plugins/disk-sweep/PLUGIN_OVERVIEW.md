Disk Sweep shows where disk space goes on one bb machine at a time: the main volume, Trash and local Time Machine snapshots, tool caches (separate ones included), old tool releases, agent temporary files, bb worktrees and thread storage, developer artifacts and app caches, local Docker or OrbStack usage, and the largest uncovered folders.

An estimate at the top says how much routine cleanup is available. Cleanup is manual. Unused Docker images can be removed one by one. Select rows, review an exact dry run with every command and path, and confirm once. Each operation is checked again just before it runs, and changed commands or targets are skipped. Native cache tools choose their candidates when they run. There are no scheduled scans or automatic cleanups.

The machine list shows each machine's free space from dysk without a scan, and the navigation badge counts machines below a low-space threshold you set per machine.

Requires [dust](https://github.com/bootandy/dust) and [dysk](https://github.com/Canop/dysk) on the machines you scan.
