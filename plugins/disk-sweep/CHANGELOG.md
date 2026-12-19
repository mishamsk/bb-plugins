# Changelog

## Unreleased

- Scan one machine from the page or `bb disk-sweep scan`: main volume (dysk), Trash, purgeable local Time Machine snapshots on macOS, sizes with dust, and uncovered space with its largest folders.
- Per-machine settings: login or chosen shell, tool launchers such as `mise x -- dust`, and turning tools off.
- Dry run held by the server for five minutes and applied once; each operation is re-derived and compared before it runs, and changed or busy targets are skipped.
