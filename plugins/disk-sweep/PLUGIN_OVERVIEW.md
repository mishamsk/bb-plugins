Disk Sweep shows where disk space goes on one bb machine at a time: the main volume, Trash and local Time Machine snapshots, tool caches, old tool releases, bb worktrees and thread storage, and the largest uncovered folders.

Cleanup is manual. Select rows, review an exact dry run with every command and path, and confirm once. Each operation is checked again just before it runs, and changed commands or targets are skipped. Native cache tools choose their candidates when they run. There are no schedules or automatic cleanups.

Requires [dust](https://github.com/bootandy/dust) and [dysk](https://github.com/Canop/dysk) on the machines you scan.
