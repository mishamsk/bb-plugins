/**
 * One adapter per cache tool: how to find its cache through the machine's shell environment, and
 * the single reviewed action for it. Discovery runs only read-only queries from `ctx.neutralCwd`
 * (each checked against the tool's source or docs); actions are exact argv lists pinned to the
 * discovered location, and each fingerprint binds the tool version that answered.
 */
import { createHash } from "node:crypto";
import { lstat, readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Estimate, ToolId, ToolStatus } from "../../shared/model.ts";
import type { HostContext, ProcessInfo } from "../../shared/source.ts";
import { goCacheProblem, goCutoff, goModCacheProblem, goTrim, oldGoEntries } from "./gocache.ts";
import { anyOf, busyReason, invocations, naming, usingPaths } from "./procs.ts";

export type StepPlan =
  | { type: "command"; args: string[]; env: Record<string, string>; timeoutMs: number }
  | { type: "remove"; root: string; paths: string[] };

/** What one action does. */
export type Work = {
  title: string;
  effects: string;
  step: StepPlan;
  /** Bytes only when the plan itself fixes them (Go's exact list); lead fills the rest from the row. */
  gain: Estimate;
  measurePaths: string[];
  /**
   * State that must be unchanged at apply. Stable across time and sizes, but always with the
   * tool version: an in-place upgrade behind the same launcher path means a new review.
   */
  fingerprint: Record<string, string>;
};

/** A further action, such as clearing a whole cache. Always picked on its own row, with its own warning. */
export type Extra = { id: string; label: string; warning: string; blocked: string | null; gain(allocated: number | null): Estimate; operation: Work };

/** A cache that exists on this machine, with its action and any further ones. */
export type Found = {
  label: string;
  detail: string | null;
  /** Paths the row covers; sized for the row and compared at plan time to catch a moved cache. */
  paths: string[];
  /** `paths` only size the row (mise): a different list at plan time is not a change. */
  sizeOnly?: boolean;
  provenance: string[];
  notes: string[];
  /** Row estimate from the measured allocated bytes of `paths` (null when not measured). */
  gain(allocated: number | null): Estimate;
  action: { id: string; label: string };
  /** Why the action cannot run now (nothing old enough, an unsafe location, an old tool). */
  blocked: string | null;
  busy(processes: readonly ProcessInfo[]): string | null;
  operation: Work;
  /** The main action needs its own confirmation and is never picked in bulk. */
  warning?: string;
  more?: Extra[];
};

/** The tool is installed but has nothing to show here; the message goes on its tool status. */
export type Absent = { absent: string };

/** A cache tool is both a runnable tool and a feature the machine settings can disable. */
export type CacheTool = Exclude<ToolId, "dust" | "dysk">;
export type Adapter = { tool: CacheTool; /** The row's key when a tool has more than one row. */ key?: string; discover(ctx: HostContext, status: ToolStatus): Promise<Found | Absent> };

/** A discovery failure whose message is safe to show and keep: no tool output, no process arguments. */
export class ToolError extends Error {}

export const minutes = (count: number) => count * 60_000;

export async function isDir(path: string) {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

export function lastLine(text: string) {
  return text.split("\n").map(line => line.trim()).filter(Boolean).at(-1) ?? "";
}

export function absolute(path: string, what: string) {
  if (!path.startsWith("/") || path === "/") throw new ToolError(`${what} did not print an absolute path`);
  return path.replace(/\/+$/, "");
}

export function parseJson<T>(text: string, what: string): T {
  try { return JSON.parse(text) as T; } catch { throw new ToolError(`${what} printed output this version of Disk Sweep cannot read`); }
}

/** A read-only discovery call through the machine's tool environment. Throws a `ToolError` on failure. */
export async function query(ctx: HostContext, tool: ToolId, args: readonly string[], env: Record<string, string> = {}, timeoutMs = 30_000) {
  const result = await ctx.tools.run(tool, args, { cwd: ctx.neutralCwd, env, timeoutMs, maxOutputBytes: 4 << 20 });
  const call = [tool, ...args.filter(arg => !arg.includes("/"))].join(" ");
  if (result.timedOut) throw new ToolError(`${call} timed out`);
  if (result.exitCode !== 0) throw new ToolError(`${call} failed (exit ${result.exitCode ?? result.signal})`);
  return result.stdout;
}

/**
 * The tool's own version, bound into each fingerprint so an in-place upgrade invalidates a reviewed
 * plan. Best effort: "unknown" when the tool does not answer, and capability checks then fail closed.
 */
export async function versionOf(ctx: HostContext, tool: ToolId, args: readonly string[], pattern: RegExp, env: Record<string, string> = {}) {
  return query(ctx, tool, args, env).then(text => pattern.exec(text)?.[1] ?? "unknown", () => "unknown");
}

export function atLeast(found: string, minimum: string) {
  const parts = (value: string) => value.split(/[.+-]/).map(part => Number.parseInt(part, 10) || 0);
  const [left, right] = [parts(found), parts(minimum)];
  for (let index = 0; index < right.length; index++) {
    if ((left[index] ?? 0) !== right[index]) return (left[index] ?? 0) > right[index]!;
  }
  return true;
}

/** "npm 11.2.0 · npm config get cache → /path (login shell)". */
export function via(ctx: HostContext, status: ToolStatus, toolVersion: string, call: string, value: string) {
  const shell = status.source === "override" ? "configured launcher"
    : ctx.machine.shell === "login" ? "login shell"
    : ctx.machine.shell === "none" ? "bb worker environment"
    : `shell ${ctx.machine.shell}`;
  return `${status.tool}${toolVersion === "unknown" ? "" : ` ${toolVersion}`} · ${call} → ${value} (${shell})`;
}

export const sized = (kind: Estimate["kind"]) => (bytes: number | null): Estimate => ({ kind: bytes === null ? "unknown" : kind, bytes });
export const unknownGain = (): Estimate => ({ kind: "unknown", bytes: null });
const hash = (values: readonly string[]) => createHash("sha256").update(values.join("\n")).digest("hex");

// ── npm ───────────────────────────────────────────────────────────────────────────────────────

/** npm subcommands (and aliases) that write the package cache. `run`, `exec` and npx servers do not. */
export const npmWrites = new Set(["install", "i", "in", "isntall", "add", "ci", "clean-install", "ic", "install-test", "it", "install-ci-test", "cit",
  "update", "up", "upgrade", "dedupe", "ddp", "rebuild", "rb", "uninstall", "un", "remove", "rm", "r", "link", "ln", "cache", "pack", "publish", "prune"]);

/**
 * npm writes a debug log on every run and, when it does, deletes older logs over `logs-max`. A
 * private `--logs-dir` keeps it away from the user's logs; `logs-max=0` writes no file there (and
 * would delete every log in the default folder if used alone). No update check either.
 */
export const npmQuietFlags = (ctx: HostContext) => [`--logs-dir=${join(ctx.neutralCwd, "npm-logs")}`, "--logs-max=0", "--no-update-notifier"];

const npm: Adapter = {
  tool: "npm",
  async discover(ctx, status) {
    const flags = npmQuietFlags(ctx);
    // `npm --version` returns before npm creates caches or log files.
    const toolVersion = await versionOf(ctx, "npm", ["--version", ...flags], /^(\d+\.\d+\.\d+)/m);
    const root = absolute(lastLine(await query(ctx, "npm", ["config", "get", "cache", ...flags])), "npm config get cache");
    const cacache = join(root, "_cacache");
    if (!await isDir(cacache)) return { absent: `No npm package cache at ${cacache}` };
    return {
      label: "npm package cache",
      detail: cacache,
      paths: [cacache],
      provenance: [via(ctx, status, toolVersion, "npm config get cache", root)],
      notes: [`Keeps ${join(root, "_npx")}, npm logs and settings.`],
      gain: sized("exact"),
      action: { id: "clean", label: "Clean npm cache" },
      blocked: null,
      busy: processes => busyReason("npm", naming(invocations(processes, ["npm"]), npmWrites)),
      operation: {
        title: "Clean the npm package cache",
        effects: `Removes ${cacache} (npm cache clean; --force is npm's required confirmation for a whole-cache clean). `
          + `Keeps ${join(root, "_npx")}, logs and settings. npm writes no log files and skips its update check. Packages download again when needed.`,
        step: { type: "command", args: ["cache", "clean", "--force", `--cache=${root}`, ...flags], env: {}, timeoutMs: minutes(5) },
        gain: { kind: "exact", bytes: null },
        measurePaths: [cacache],
        fingerprint: { version: toolVersion, root },
      },
    };
  },
};

// ── pnpm ──────────────────────────────────────────────────────────────────────────────────────

export const pnpmWrites = new Set(["install", "i", "add", "update", "up", "upgrade", "remove", "rm", "uninstall", "un", "store", "fetch", "import",
  "prune", "dedupe", "rebuild", "rb", "link", "ln", "unlink", "patch-commit", "install-test", "it", "self-update"]);
/** pnpm reads settings from npm_config_* (up to 10) and pnpm_config_* (11+); unknown names are ignored. */
export const pnpmQuietEnv = { npm_config_update_notifier: "false", pnpm_config_update_notifier: "false" };

const pnpm: Adapter = {
  tool: "pnpm",
  async discover(ctx, status) {
    const toolVersion = await versionOf(ctx, "pnpm", ["--version"], /^(\d+\.\d+\.\d+)/m, pnpmQuietEnv);
    // pnpm prints the versioned store (<store-dir>/v10); `--store-dir` takes its parent and pnpm appends the version.
    const storePath = absolute(lastLine(await query(ctx, "pnpm", ["store", "path"], pnpmQuietEnv)), "pnpm store path");
    if (!/^v\d+$/.test(basename(storePath))) throw new ToolError("pnpm store path is not a versioned store folder");
    if (!await isDir(storePath)) return { absent: `No pnpm store at ${storePath}` };
    const storeDir = dirname(storePath);
    return {
      label: "pnpm store",
      detail: storePath,
      paths: [storePath],
      provenance: [via(ctx, status, toolVersion, "pnpm store path", storePath)],
      notes: ["Packages still linked from a project's node_modules stay."],
      gain: sized("upTo"),
      action: { id: "prune", label: "Prune pnpm store" },
      blocked: null,
      busy: processes => busyReason("pnpm", naming(invocations(processes, ["pnpm", "pn"]), pnpmWrites)),
      operation: {
        title: "Prune the pnpm store",
        effects: `Runs pnpm store prune on ${storePath} (--store-dir ${storeDir}; pnpm adds ${basename(storePath)}): removes packages no project links to any more. `
          + "Packages linked from a project stay; a project installed later downloads what it misses. pnpm decides the exact set.",
        step: { type: "command", args: ["store", "prune", `--store-dir=${storeDir}`], env: pnpmQuietEnv, timeoutMs: minutes(10) },
        gain: { kind: "upTo", bytes: null },
        measurePaths: [storePath],
        fingerprint: { version: toolVersion, store: storePath },
      },
    };
  },
};

// ── uv ────────────────────────────────────────────────────────────────────────────────────────

const uv: Adapter = {
  tool: "uv",
  async discover(ctx, status) {
    const toolVersion = await versionOf(ctx, "uv", ["--version"], /^uv (\d+\.\d+\.\d+)/m);
    const root = absolute(lastLine(await query(ctx, "uv", ["cache", "dir"])), "uv cache dir");
    if (!await isDir(root)) return { absent: `No uv cache at ${root}` };
    // UV_LOCK_TIMEOUT exists from uv 0.9.4; older uv waits up to 5 minutes for the cache lock.
    const lockTimeout = atLeast(toolVersion, "0.9.4");
    return {
      label: "uv cache",
      detail: root,
      paths: [root],
      provenance: [via(ctx, status, toolVersion, "uv cache dir", root)],
      notes: [],
      gain: sized("upTo"),
      action: { id: "prune", label: "Prune uv cache" },
      blocked: null,
      busy: processes => busyReason("uv", anyOf(invocations(processes, ["uv", "uvx"]))),
      operation: {
        title: "Prune the uv cache",
        effects: `Runs uv cache prune on ${root}: removes unused cache entries and centralized project environments, which uv recreates when needed. `
          + `Ignores uv config files (--no-config). ${lockTimeout ? "Gives up after 20 s" : "Waits up to 5 minutes"} if another uv process holds the cache lock. `
          + "Never uv cache clean, --ci or --force. uv decides the exact set.",
        step: { type: "command", args: ["cache", "prune", "--cache-dir", root, "--no-config"], env: lockTimeout ? { UV_LOCK_TIMEOUT: "20" } : {} as Record<string, string>, timeoutMs: minutes(5) },
        gain: { kind: "upTo", bytes: null },
        measurePaths: [root],
        fingerprint: { version: toolVersion, root },
      },
    };
  },
};

// ── ccache ────────────────────────────────────────────────────────────────────────────────────

const ccache: Adapter = {
  tool: "ccache",
  async discover(ctx, status) {
    const toolVersion = await versionOf(ctx, "ccache", ["--version"], /ccache version (\d+\.\d+(?:\.\d+)?)/);
    const config = await query(ctx, "ccache", ["--show-config"]);
    const match = /^\(([^)]*)\)\s+cache_dir\s*=\s*(.+)$/m.exec(config);
    if (!match) throw new ToolError("ccache --show-config printed no cache_dir");
    const root = absolute(match[2]!.trim(), "ccache cache_dir");
    if (!await isDir(root)) return { absent: `No ccache cache at ${root}` };
    return {
      label: "ccache",
      detail: root,
      paths: [root],
      provenance: [via(ctx, status, toolVersion, `ccache --show-config (cache_dir from ${match[1]})`, root)],
      notes: [],
      gain: sized("upTo"),
      action: { id: "evict-7d", label: "Evict entries unused for 7 days" },
      // --evict-older-than exists from 4.0, --dir (formerly --directory) from 4.4.
      blocked: atLeast(toolVersion, "4.4") ? null : `Needs ccache 4.4 or later (found ${toolVersion})`,
      busy: processes => busyReason("ccache", anyOf(invocations(processes, ["ccache"]))),
      operation: {
        title: "Evict old ccache entries",
        effects: `Removes entries in ${root} not used in the last 7 days. Recent entries and the configuration stay. Never ccache --clear.`,
        step: { type: "command", args: ["--dir", root, "--evict-older-than", "7d"], env: {}, timeoutMs: minutes(5) },
        gain: { kind: "upTo", bytes: null },
        measurePaths: [root],
        fingerprint: { version: toolVersion, root },
      },
    };
  },
};

// ── Go build cache ────────────────────────────────────────────────────────────────────────────

export type GoEnv = Partial<Record<"GOVERSION" | "GOCACHE" | "GOMODCACHE" | "GOROOT" | "GOPATH", string>>;

/** GOTOOLCHAIN=local: never download or switch toolchains just to answer. */
export const readGoEnv = async (ctx: HostContext) => parseJson<GoEnv>(
  await query(ctx, "go", ["env", "-json", "GOVERSION", "GOCACHE", "GOMODCACHE", "GOROOT", "GOPATH"], { GOTOOLCHAIN: "local" }), "go env");

/** Busy unless clearly `go run`, which stays alive while the program runs; Go treats a removed entry as a miss. */
export const goBusy = (processes: readonly ProcessInfo[]) => busyReason("go", invocations(processes, ["go"])
  .filter(match => match.args.find(arg => !arg.startsWith("-")) !== "run")
  .map(match => ({ pid: match.pid, name: "go" })));

const goRebuild = "Go builds and tests that use this cache compile everything again.";
/** `go clean -cache` for exactly one folder: GOCACHE is pinned, and Go keeps the folder and its README. */
export const goClean = (cache: string, version: string, fingerprint: Record<string, string> = {}): Omit<Extra, "blocked"> => ({
  id: "clean-all", label: "Clear all with go clean -cache", warning: goRebuild, gain: sized("upTo"),
  operation: {
    title: "Clear a whole Go build cache",
    effects: `Runs go clean -cache with GOCACHE=${cache}: removes every compiled package and test result in that folder, whatever its age. `
      + "Keeps the folder, the module cache, GOROOT, GOPATH and every other Go cache. The next build takes longer.",
    step: { type: "command", args: ["clean", "-cache"], env: { GOCACHE: cache, GOTOOLCHAIN: "local" }, timeoutMs: minutes(10) },
    gain: { kind: "upTo", bytes: null }, measurePaths: [cache], fingerprint: { version, cache, ...fingerprint },
  },
});

export const goModWarning = "Every project that uses this cache downloads its Go modules again. A module that is no longer published, or needs access you no longer have, cannot be downloaded.";
export const goModClean = (cache: string, version: string, fingerprint: Record<string, string>) => ({
  action: { id: "clean-modules", label: "Clear all with go clean -modcache" },
  operation: {
    title: "Clear a Go module cache",
    effects: `Runs go clean -modcache with GOMODCACHE=${cache}: removes that whole folder with every downloaded module and toolchain in it. `
      + "Keeps build caches, GOROOT and the rest of GOPATH. Go downloads what a build needs.",
    step: { type: "command" as const, args: ["clean", "-modcache"], env: { GOMODCACHE: cache, GOTOOLCHAIN: "local" }, timeoutMs: minutes(10) },
    gain: { kind: "exact" as const, bytes: null }, measurePaths: [cache], fingerprint: { version, cache, ...fingerprint },
  },
});
/** Programs that run from the module cache, such as a downloaded toolchain, block it too. */
export const goModBusy = (cache: string) => (processes: readonly ProcessInfo[]) =>
  goBusy(processes) ?? busyReason("Go module cache", usingPaths(processes, [{ path: cache, label: "this module cache" }]));

const goModules: Adapter = {
  tool: "go", key: "go-modules",
  async discover(ctx, status) {
    const env = await readGoEnv(ctx);
    const cache = (env.GOMODCACHE ?? "").replace(/\/+$/, "");
    if (!cache.startsWith("/") || !await isDir(cache)) return { absent: "No Go module cache" };
    const { problem, identity } = await goModCacheProblem(cache, env, ctx.home);
    return {
      label: "Go module cache", detail: cache, paths: [cache],
      provenance: [via(ctx, status, env.GOVERSION || "unknown", "go env GOMODCACHE", cache)],
      notes: ["Downloaded Go dependencies, shared by every Go project."],
      gain: sized("exact"), blocked: problem, warning: goModWarning, busy: goModBusy(cache),
      ...goModClean(cache, env.GOVERSION || "unknown", { identity }),
    };
  },
};

const go: Adapter = {
  tool: "go",
  async discover(ctx, status) {
    const env = await readGoEnv(ctx);
    const toolVersion = env.GOVERSION || "unknown";
    const cache = (env.GOCACHE ?? "").replace(/\/+$/, "");
    if (!cache.startsWith("/") || !await isDir(cache)) return { absent: cache === "off" ? "GOCACHE is off" : `No Go build cache at ${cache || "(unset)"}` };
    const problem = await goCacheProblem({ ...env, GOCACHE: cache });
    const cutoff = goCutoff(ctx.now());
    const entries = problem ? { paths: [], bytes: 0, total: 0, capped: false } : await oldGoEntries(cache, cutoff);
    const since = new Date(cutoff).toISOString();
    return {
      label: "Go build cache",
      detail: problem ? cache : `${cache} · ${entries.total} entries unused for 2+ days`,
      paths: [cache],
      provenance: [via(ctx, status, toolVersion, "go env GOCACHE", cache)],
      notes: ["The module cache, GOROOT and GOPATH are never touched."],
      gain: () => problem ? unknownGain() : { kind: "exact", bytes: entries.bytes },
      action: { id: "trim-2d", label: "Trim entries unused for 2 days" },
      blocked: problem ?? (entries.paths.length ? null : "No build cache entries unused for 2+ days"),
      busy: goBusy,
      more: [{ ...goClean(cache, toolVersion), blocked: problem }],
      operation: {
        title: "Trim the Go build cache",
        effects: `Deletes ${entries.paths.length} build cache entries in ${cache} last used before ${since} `
          + `(2 days plus Go's 1-hour refresh margin; the same rule as Go's own 5-day trim)`
          + `${entries.capped ? `: the oldest ${entries.paths.length} of ${entries.total}, run again for the rest` : ""}. `
          + "Keeps README, trim.txt and everything outside the 256 entry folders. Go rebuilds a missing entry when needed.",
        step: { type: "remove", root: cache, paths: entries.paths },
        gain: { kind: "exact", bytes: entries.bytes },
        measurePaths: [cache],
        fingerprint: { version: toolVersion, cache, cutoff: since, entries: hash(entries.paths), maxEntries: String(goTrim.maxEntries) },
      },
    };
  },
};

// ── Docker build cache ────────────────────────────────────────────────────────────────────────

type DockerContext = { Name?: string; Endpoints?: { docker?: { Host?: string } } };
const dockerBuilds = new Set(["build", "buildx", "builder", "bake"]);

/** The current Docker endpoint when it is a running local engine; anything else is `absent`. Starts nothing. */
export async function localDocker(ctx: HostContext): Promise<{ host: string; name: string } | Absent> {
  // Reads the CLI's context store only; does not contact or start an engine.
  const contexts = parseJson<DockerContext[]>(await query(ctx, "docker", ["context", "inspect"]), "docker context inspect");
  const current = contexts[0];
  const host = current?.Endpoints?.docker?.Host ?? "";
  if (!host.startsWith("unix:///")) return { absent: "The current Docker endpoint is not a local socket; its build cache is not offered" };
  const socket = host.slice("unix://".length);
  if (!(await stat(socket).catch(() => null))?.isSocket()) return { absent: `Docker is not running (no socket at ${socket})` };
  // A Linux socket may be systemd-activated: connecting would start the daemon.
  if (ctx.platform === "linux" && !invocations(await ctx.processes(), ["dockerd"]).length) return { absent: "Docker is not running (no dockerd process)" };
  return { host, name: current?.Name ?? "current" };
}

const docker: Adapter = {
  tool: "docker",
  async discover(ctx, status) {
    const local = await localDocker(ctx);
    if ("absent" in local) return local;
    const { host, name } = local;
    const client = await versionOf(ctx, "docker", ["--version"], /Docker version ([^,\s]+)/);
    // The buildx plugin answers from its own metadata, without the engine.
    const buildx = await versionOf(ctx, "docker", ["buildx", "version"], /v?(\d+\.\d+\.\d+)/);
    if (buildx === "unknown") return { absent: "Docker buildx is not installed, so the build cache cannot be pruned by age" };
    const rows = (await query(ctx, "docker", ["--host", host, "system", "df", "--format", "{{json .}}"]))
      .split("\n").filter(line => line.trim().startsWith("{")).map(line => parseJson<Record<string, string>>(line, "docker system df"));
    const build = rows.find(row => row.Type === "Build Cache");
    return {
      label: "Docker build cache",
      detail: `${host}${build ? ` · ${build.Size} in the engine, ${build.Reclaimable} reclaimable at any age` : ""}`,
      paths: [],
      provenance: [via(ctx, status, `${client}, buildx ${buildx}`, `docker context inspect (${name})`, host)],
      notes: ["Lives inside the Docker engine, not in a host folder this scan sizes."],
      gain: unknownGain,
      action: { id: "prune-7d", label: "Prune build cache unused for 7 days" },
      blocked: null,
      busy: processes => busyReason("Docker builds", [
        ...naming(invocations(processes, ["docker", "docker-compose"]), dockerBuilds),
        ...anyOf(invocations(processes, ["docker-buildx"])),
      ]),
      operation: {
        title: "Prune the local Docker build cache",
        effects: `Removes build cache records unused for 7 days from the engine's own builder at ${host} (--builder default with a pinned --host, so no remote or container builder is used). `
          + "--force skips buildx's prompt. Keeps images, containers, volumes and internal or frontend cache (no --all). "
          + "Space is freed inside the engine; the host sees it once the engine's disk shrinks.",
        step: { type: "command", args: ["--host", host, "buildx", "prune", "--builder", "default", "--filter", "until=168h", "--force"], env: {}, timeoutMs: minutes(10) },
        gain: unknownGain(),
        measurePaths: [],
        fingerprint: { version: `${client} buildx ${buildx}`, endpoint: host },
      },
    };
  },
};

// ── Homebrew ──────────────────────────────────────────────────────────────────────────────────

/**
 * Same environment for the preview and the cleanup. `brew cleanup` would also uninstall unused
 * dependency formulae without HOMEBREW_NO_AUTOREMOVE; HOMEBREW_NO_AUTO_UPDATE also stops it from
 * refreshing its package data; HOMEBREW_NO_BOOTSNAP stops the Ruby load cache write. The age rule
 * is pinned to the effective value so the preview and the cleanup use the same one.
 */
const brewEnv = (maxAgeDays: string) => ({
  HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_AUTOREMOVE: "1", HOMEBREW_NO_BOOTSNAP: "1", HOMEBREW_NO_ANALYTICS: "1", HOMEBREW_NO_ENV_HINTS: "1",
  HOMEBREW_CLEANUP_MAX_AGE_DAYS: maxAgeDays,
});
/** `Would remove: <path> (<size>)`, `Would remove (broken link): <path>`, `Would remove (empty directory): <path>`. */
const brewPreviewLine = /^Would remove(?: \((?:broken link|empty directory)\))?: (\/.+?)(?: \([^()]*\))?$/;
/** `Would prune 12 files from: <folder>`: old files inside a content-addressed cache folder, counted not listed. */
const brewPruneLine = /^Would prune .+ from: (\/.+)$/;

/** Homebrew downloads its package data during a dry run only when none is cached yet. */
async function hasPackageData(cache: string) {
  const names = await readdir(join(cache, "api")).catch(() => [] as string[]);
  for (const name of names) if (((await stat(join(cache, "api", name)).catch(() => null))?.size ?? 0) > 0) return true;
  return false;
}

const brew: Adapter = {
  tool: "brew",
  async discover(ctx, status) {
    // --version, --prefix and --cache are answered by brew.sh itself: no Ruby, update or API fetch.
    const toolVersion = await versionOf(ctx, "brew", ["--version"], /^Homebrew (\S+)/m);
    const prefix = absolute(lastLine(await query(ctx, "brew", ["--prefix"])), "brew --prefix");
    const cache = absolute(lastLine(await query(ctx, "brew", ["--cache"])), "brew --cache");
    const owner = (await stat(prefix).catch(() => null))?.uid;
    if (owner === undefined) return { absent: `No Homebrew installation at ${prefix}` };
    if (typeof process.getuid === "function" && owner !== process.getuid()) return { absent: "Homebrew here belongs to another user" };
    const configured = ctx.tools.env.HOMEBREW_CLEANUP_MAX_AGE_DAYS ?? "";
    const maxAgeDays = /^\d+$/.test(configured) ? configured : "120";
    const env = brewEnv(maxAgeDays);
    const provenance = [via(ctx, status, toolVersion, "brew --prefix, brew --cache", `${prefix}, ${cache}`)];
    const action = { id: "cleanup", label: "Run brew cleanup" };
    if (!await hasPackageData(cache)) {
      const blocked: Found = {
        label: "Homebrew", detail: cache, paths: [cache], provenance, notes: [], gain: unknownGain, action, busy: () => null,
        blocked: "No preview yet: Homebrew has no package data cached. Run brew update once, then scan again.",
        operation: { title: "Run brew cleanup", effects: "", step: { type: "command", args: ["cleanup"], env, timeoutMs: minutes(10) }, gain: unknownGain(), measurePaths: [], fingerprint: {} },
      };
      return blocked;
    }
    const preview = await query(ctx, "brew", ["cleanup", "--dry-run"], env);
    const lines = preview.split("\n").map(line => line.trim());
    const pruned = [...new Set(lines.map(line => brewPruneLine.exec(line)?.[1]).filter((path): path is string => !!path))].sort();
    // Listed removals plus folders Homebrew prunes inside; both are part of the reviewed scope and fingerprint.
    const paths = [...new Set([...lines.map(line => brewPreviewLine.exec(line)?.[1]).filter((path): path is string => !!path), ...pruned])].sort();
    if (!paths.length) return { absent: "Homebrew has nothing to clean up" };
    const uninstalls = /autoremov|would uninstall/i.test(preview);
    const oldKegs = paths.filter(path => path.startsWith(`${prefix}/Cellar/`) || path.startsWith(`${prefix}/Caskroom/`));
    return {
      label: "Homebrew",
      provenance,
      // Pruned folders are measured whole although only their old files go: an upper bound then.
      gain: sized(pruned.length ? "upTo" : "about"),
      action,
      detail: `${paths.length} paths in the brew cleanup preview`,
      paths,
      notes: [`Age rule: ${maxAgeDays} days (HOMEBREW_CLEANUP_MAX_AGE_DAYS${configured ? "" : ", Homebrew's default"}).`],
      blocked: uninstalls ? "The preview would uninstall formulae; brew cleanup is not offered" : null,
      busy: processes => busyReason("Homebrew", [
        ...anyOf(invocations(processes, ["brew"])),
        ...usingPaths(processes, oldKegs.map(path => ({ path, label: "an old Homebrew version" }))),
      ]),
      operation: {
        title: "Run brew cleanup",
        effects: `Runs brew cleanup for ${prefix}, which removes the ${paths.length} paths listed below (brew cleanup --dry-run with the same settings): `
          + `old versions of installed formulae (current, linked and pinned ones stay), downloads older than ${maxAgeDays} days, old logs, temporary staging, `
          + `broken links and empty folders${pruned.length ? `, and old files inside ${pruned.join(", ")}` : ""}. `
          + `It also removes, without listing them, downloads in ${join(cache, "downloads")} that no cached file refers to, empty API source folders, stale lock files, .DS_Store files and cache-database entries. `
          + "HOMEBREW_NO_AUTOREMOVE=1 keeps unused dependency formulae installed; HOMEBREW_NO_AUTO_UPDATE=1 skips the update. Never --prune=all or --scrub.",
        step: { type: "command", args: ["cleanup"], env, timeoutMs: minutes(10) },
        gain: { kind: pruned.length ? "upTo" : "about", bytes: null },
        measurePaths: paths,
        fingerprint: { version: toolVersion, prefix, cache, maxAgeDays, preview: hash(paths) },
      },
    };
  },
};

// ── mise ──────────────────────────────────────────────────────────────────────────────────────

/*
 * mise decides everything: the review is `mise prune --dry-run`, the apply is `mise prune --yes`,
 * both with no tool or config filter, from the neutral folder and the same environment. Disk Sweep
 * does not turn the preview into targets, filter candidates, or add process or symlink rules of its
 * own. `mise ls --prunable --json` only sizes the row from ordinary install folders; when it fails
 * or lists nothing measurable the row has no estimate, and the action is still offered.
 */

type MiseVersion = { version?: string; install_path?: string; symlinked_to?: string | null };
const miseEnv = { NO_COLOR: "1" };

// The same launcher can manage a different installation after the shell environment refreshes.
// Bind only the roots used by prune. Keep environment values out of the reviewed fingerprint.
function miseRoots(ctx: HostContext) {
  const env = ctx.tools.env;
  const home = env.HOME || ctx.home;
  return hash([JSON.stringify([
    env.MISE_DATA_DIR || join(env.XDG_DATA_HOME || join(home, ".local/share"), "mise"),
    env.MISE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "mise"),
    env.MISE_STATE_DIR || join(env.XDG_STATE_HOME || join(home, ".local/state"), "mise"),
    env.MISE_CACHE_DIR || join(env.XDG_CACHE_HOME || join(home, ".cache"), "mise"),
  ])]);
}

/** Preview lines shown in the review; the fingerprint covers all of them. */
const misePreviewShown = 200;

const ansi = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * mise's preview as a stable set of lines: color codes and redrawn progress dropped, blank and
 * glyph-only lines removed, duplicates folded and sorted, so a reordered but otherwise equal
 * preview reviews and rechecks the same. Kept only in the operation, never on the saved item.
 */
function misePreview(stdout: string, stderr: string) {
  const lines = `${stdout}\n${stderr}`.replace(ansi, "").split(/\r?\n/)
    .map(line => line.split("\r").at(-1) ?? "")
    .filter(line => /[\p{L}\p{N}]/u.test(line));
  return [...new Set(lines)].sort();
}

/** Ordinary install folders from `mise ls --prunable`, for the size estimate only. Never throws. */
async function misePrunable(ctx: HostContext) {
  try {
    const listed = parseJson<Record<string, MiseVersion[]>>(await query(ctx, "mise", ["ls", "--prunable", "--json"], miseEnv), "mise ls --prunable");
    const all = Object.entries(listed ?? {}).flatMap(([tool, entries]) => (Array.isArray(entries) ? entries : []).map(entry => ({ tool, entry })));
    const names = all.map(({ tool, entry }) => `${tool}@${entry.version ?? "?"}`).sort();
    const paths: string[] = [];
    for (const { entry } of all) {
      const path = entry.install_path;
      if (entry.symlinked_to || !path?.startsWith("/")) continue;
      const stats = await lstat(path).catch(() => null);
      if (stats?.isDirectory()) paths.push(path);
    }
    return { names, paths: [...new Set(paths)].sort() };
  } catch {
    return null;
  }
}

const mise: Adapter = {
  tool: "mise",
  async discover(ctx, status) {
    // `mise --version` with no other argument prints and exits, without the update check `mise version` does.
    const toolVersion = await versionOf(ctx, "mise", ["--version"], /^(\d{4}\.\d+\.\d+)/m);
    const run = await ctx.tools.run("mise", ["prune", "--dry-run"], { cwd: ctx.neutralCwd, env: miseEnv, timeoutMs: minutes(1), maxOutputBytes: 4 << 20 });
    // The preview's own text can name private paths: only the exit status reaches the saved report.
    if (run.timedOut) throw new ToolError("mise prune --dry-run timed out");
    if (run.exitCode !== 0) throw new ToolError(`mise prune --dry-run failed (exit ${run.exitCode ?? run.signal})`);
    const preview = misePreview(run.stdout, run.stderr);
    const listed = await misePrunable(ctx);
    if (!preview.length && !listed?.names.length) return { absent: "mise prune --dry-run lists nothing to prune" };
    const names = listed?.names ?? [];
    const shown = preview.slice(0, misePreviewShown);
    const more = preview.length - shown.length;
    return {
      label: "mise prune",
      detail: names.length
        ? `${names.length} unused version${names.length === 1 ? "" : "s"}: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ` and ${names.length - 8} more` : ""}`
        : "Unused tool versions and stale config records, as mise prune decides",
      paths: listed?.paths ?? [],
      sizeOnly: true,
      provenance: [
        via(ctx, status, toolVersion, "mise prune --dry-run", `${preview.length} preview line${preview.length === 1 ? "" : "s"}`),
        listed ? `mise ls --prunable → ${names.length} versions, ${listed.paths.length} ordinary install folders sized` : "mise ls --prunable did not answer: no size estimate",
      ],
      notes: [
        "mise prune also forgets tracked, trusted and ignored config records whose files no longer exist.",
        "The estimate counts only ordinary install folders; linked versions and caches mise removes too are not measured.",
      ],
      gain: sized("about"),
      action: { id: "prune", label: "Run mise prune" },
      blocked: null,
      busy: () => null,
      operation: {
        title: "Run mise prune",
        effects: "Runs mise prune --yes with no filters, from an empty folder. mise alone decides what goes: "
          + "it uninstalls every tool version no tracked config requests (linked versions included, with their caches; a tool plugin may run uninstall hooks), "
          + "and it forgets tracked, trusted and ignored config records whose files no longer exist. "
          + "The versions may change before Apply. A project that needs a removed version installs it again with mise install.\n\n"
          + (preview.length
            ? `mise prune --dry-run preview\n${shown.join("\n")}${more ? `\n… and ${more} more lines` : ""}`
            : "mise prune --dry-run printed nothing."),
        step: { type: "command", args: ["prune", "--yes"], env: miseEnv, timeoutMs: minutes(10) },
        gain: { kind: "about", bytes: null },
        // Not the sized folders: a size-only listing must not change what was reviewed.
        measurePaths: [],
        fingerprint: { version: toolVersion, miseRoots: miseRoots(ctx), preview: hash(preview) },
      },
    };
  },
};

// ── pip ───────────────────────────────────────────────────────────────────────────────────────

const pip: Adapter = {
  tool: "pip",
  async discover(ctx, status) {
    const quiet = ["--disable-pip-version-check", "--no-input"];
    const toolVersion = await versionOf(ctx, "pip", ["--version"], /^pip (\d+\.\d+(?:\.\d+)?)/m);
    const root = absolute(lastLine(await query(ctx, "pip", [...quiet, "cache", "dir"])), "pip cache dir");
    if (!await isDir(root)) return { absent: `No pip cache at ${root}` };
    return {
      label: "pip cache", detail: root, paths: [root],
      provenance: [via(ctx, status, toolVersion, "pip cache dir", root)],
      notes: ["Other Python installations of yours share this cache."],
      gain: sized("upTo"),
      action: { id: "purge", label: "Purge pip cache" },
      warning: "Python packages download or build again when an environment needs them.",
      blocked: null,
      busy: processes => busyReason("pip", anyOf(invocations(processes, ["pip", "pip3"]))),
      operation: {
        title: "Purge the pip cache",
        effects: `Runs pip cache purge on ${root}: removes downloaded packages and locally built wheels. Installed packages and environments stay. Ignores pip's configuration (--isolated).`,
        step: { type: "command", args: ["--isolated", ...quiet, "--cache-dir", root, "cache", "purge"], env: {}, timeoutMs: minutes(5) },
        gain: { kind: "upTo", bytes: null }, measurePaths: [root], fingerprint: { version: toolVersion, cache: root },
      },
    };
  },
};

/** In scan order. Each yields at most one item, keyed by its tool id unless it names another key. */
export const adapters: readonly Adapter[] = [npm, pnpm, uv, ccache, go, goModules, docker, brew, mise, pip];
export const adapterKey = (adapter: Adapter) => adapter.key ?? adapter.tool;
