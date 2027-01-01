# Disk Sweep internals

## Layout and ownership

| Path | Owner | What |
| --- | --- | --- |
| `src/shared/model.ts` | lead | Domain types and schemas: items, estimates, operations, steps, plans, runs, report |
| `src/shared/settings.ts` | lead | Settings descriptors, per-machine settings, `ResolvedMachine`, fixed limits |
| `src/shared/contract.ts` | lead | `hostContract` (server → host worker), `uiContract` (page → server), `stateChannel` |
| `src/shared/source.ts` | lead | `HostSource`, `ServerSource`, `HostContext`, `ServerContext`, `ToolEnv` |
| `src/shared/digest.ts` | lead | Canonical operation digest |
| `host.ts`, `src/host/` | lead | Shell environment, tool resolution, dust/dysk, Trash, snapshots, space macOS may free, uncovered space, Docker usage, scan/plan/apply, step execution |
| `server.ts`, `src/server/` | lead | Machines, scan and apply jobs, the held plan, CLI, free space and the badge (`freespace.ts`, background refresh) |
| `src/sources/caches/` | A | `cachesSource`: npm, pnpm, uv, ccache, Go build and module caches, Docker build cache, brew, mise, pip; `standalone.ts` adds caches found outside a tool's own folder |
| `src/sources/versions/` | A | `versionsSource`: old Codex, VS Code server, Zed server releases |
| `src/sources/images/` | lead | `imagesSource`: unused Docker images, bound to engine, full ID and names; shown in the Docker panel |
| `src/sources/artifacts/` | lead | `artifactsSource`: developer artifacts and app caches, report only; the known folders and the bounded search |
| `src/sources/agents/` | A | `agentsSource`: Claude Code's temporary folders; `live.ts` decides which sessions run |
| `src/sources/bb/` | B | `worktreesSource`, `threadStorageSource`; gt Worktrees pending items |
| `app.tsx`, `ui/` | C | The page, through `uiContract` only; selection, Select all and the archived shortcuts in `ui/logic.ts` |
| `tests/fakes.ts` | lead | Fake tools, host and server contexts, fixture roots |

Each owner edits only their paths and adds their own `tests/<area>.test.ts`. Changes to `src/shared/` go through the lead.

## Flow

1. **Scan** (server job): server sources inventory first; their item `paths` go to the host `scan` as `external`, with `bytes` when the source already measured a single-path item, so the host sizes only the rest and counts all of them as inventoried. The host runs every host source, Trash, snapshots, volume and uncovered space.
2. **Dry run** (`uiContract.dryRun`): for each selection the owning source's `plan` runs against a fresh read (sizes carried over from the report item) and returns one `DraftOperation`; lead checks it stays within the item and seals it with a digest. The server holds one single-use plan per machine in memory, bound to the requesting user and scan. It has no time limit. Discard, a new scan, a replacement review or a server restart invalidates it.
3. **Apply** (`uiContract.apply`): the token is consumed before anything runs. For each operation lead re-reads the item (`inventory` with a scope of its key), calls `plan` again and checks the reviewed operation. A refusal or digest mismatch skips it except for two scoped comparisons. Native cache commands must match the full command and cache target but may have different candidates. Go trim and the removal of ended agent sessions intersect current eligibility with reviewed paths and check each entry’s identity before deletion. Host operations run through `hostContract.apply`, which re-plans on the host and runs the freshly derived steps, never steps from its input. Server operations run `ServerSource.execute` for `server` steps, then `hostContract.runSteps` for `remove` steps.

## Rules for sources

- **Measurements.** `ctx.size` and `HostReads.sizePaths` return bytes only for a complete measurement. A missing path is `{ bytes: 0, missing: true }`; an unreadable or partial one is `{ bytes: null, error }`.
- **Fresh reads.** Each server context has its own view of bb's SDK, so a cache keyed on `ctx.sdk` never crosses machines, scans, or the final recheck. Apply re-plans twice per operation: before measuring and right before the change.
- **Branches.** `ctx.host.worktreeBranch(path)` reads the branch checked out at a worktree folder on the chosen machine, from its files.

- **Sizes.** Leave `allocatedBytes` null to have lead measure the item's `paths` (host) or take the size from the host scan (server). Set `gain` (on the item or the planned operation) to `{ kind: "exact" | "about" | "upTo", bytes: null }` to have lead fill bytes from the item's `allocatedBytes` (`fillGain` in model.ts); `unknown` stays unknown. In `plan`, the item already carries the filled sizes.
- **Digest.** It covers everything the user approves except `gain`, so a size that drifts or is missing at apply never counts as a change. For native cache commands, `recheck` compares the steps and the target fields extracted by `cacheTarget`.
- **Neutral folder.** `ctx.neutralCwd` is a stable private folder (`<plugin data>/neutral`), the same for the dry run and apply, so commands that use it digest identically.
- **Host checks.** A host operation may only run resolved tools (argv starting with a resolved launcher), from the neutral folder or inside the item's paths, and remove paths inside the item's paths and strictly inside the step root. Server sources may not use command steps.

- `inventory` and `plan` are read-only. Discovery may only call a tool in ways that do not write, update, start services or rotate logs.
- Run tools only through `ctx.tools`: fixed argument lists, no shell, no caller input. Use `ctx.neutralCwd` as the working directory.
- A tool that is missing or disabled (`ctx.isDisabled`) produces no items.
- `plan` must be deterministic for unchanged state. Put identities, versions and link sets in `fingerprint`; never sizes that drift.
- A row without actions and without `disabledReason` is report only. Host sources run in registry order, and `ctx.inventoried` holds the paths listed so far, so a later source can leave them out.
- `forceActionId` marks an action that overrides a block. Offer it only next to the disabled ordinary action, with `extraConfirm`. It stays out of bulk selection and of every total.
- `individual` on an action keeps it out of bulk selection; `command` is display only (`shortCommand`), and the dry run derives the one that runs.
- `unlock` on a `remove` step makes read-only folders inside the target writable first, as Go's module caches need. `identities` binds each path to the entry that was reviewed.
- `ctx.openPaths` and `HostReads.inspectFolders` return a gap as unknown. Unknown always blocks, force included. Reasons name a process id, never a command line.
- Never treat a word in a command line as proof that a release runs. Use a path or `ctx.executables`, and block when neither can tell.
- Busy checks use `ctx.processes()` and return a `busy` refusal. Never stop a process or elevate privileges.
- `remove` steps list exact paths strictly inside `root`; lead removes them without following symlinks or crossing filesystems.
- Estimates: `exact` when the action removes the measured bytes, `about` for a measured estimate, `upTo` when the tool decides the subset, `unknown` otherwise.

## Tests

`node --test` over `tests/*.test.ts`. Use `tests/fakes.ts`: `fakeTools` throws on any unscripted call, and `fixtureRoot` gives a temporary directory. Never run a real tool, scan a real cache or delete outside a fixture root. Never run a Docker removal, not even through a fake: assert the planned command instead.
