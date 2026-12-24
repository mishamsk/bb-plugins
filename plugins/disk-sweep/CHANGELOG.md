# Changelog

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
