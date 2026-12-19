/**
 * One adapter per cache tool: how to find its cache through the machine's shell environment, and
 * the single reviewed action for it. Discovery runs only read-only queries from `ctx.neutralCwd`;
 * actions are exact argv lists pinned to the discovered location.
 */
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Estimate, ToolId, ToolStatus } from "../../shared/model.ts";
import type { HostContext, ProcessInfo } from "../../shared/source.ts";
import { goCacheProblem, goCutoff, goTrim, oldGoEntries } from "./gocache.ts";
import { busyReason, invocations, usingPaths } from "./procs.ts";

export type StepPlan =
  | { type: "command"; args: string[]; env: Record<string, string>; timeoutMs: number }
  | { type: "remove"; root: string; paths: string[] };

/** A cache that exists on this machine, with its one action. */
export type Found = {
  label: string;
  detail: string | null;
  /** Paths the row covers; sized for the row and compared at plan time to catch a moved cache. */
  paths: string[];
  provenance: string[];
  notes: string[];
  /** Row estimate from the measured allocated bytes of `paths` (null when not measured). */
  gain(allocated: number | null): Estimate;
  action: { id: string; label: string };
  /** Why the action cannot run now (nothing old enough, an unsafe location). */
  blocked: string | null;
  busy(processes: readonly ProcessInfo[]): string | null;
  operation: {
    title: string;
    effects: string;
    step: StepPlan;
    /** Only values fixed by the plan itself; never a measured size that drifts between dry run and apply. */
    gain: Estimate;
    measurePaths: string[];
    fingerprint: Record<string, string>;
  };
};

/** The tool is installed but has nothing to show here; the message goes on its tool status. */
export type Absent = { absent: string };

/** A cache tool is both a runnable tool and a feature the machine settings can disable. */
export type CacheTool = Exclude<ToolId, "dust" | "dysk">;
export type Adapter = { tool: CacheTool; discover(ctx: HostContext, status: ToolStatus): Promise<Found | Absent> };

const minutes = (count: number) => count * 60_000;

async function isDir(path: string) {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

function lastLine(text: string) {
  return text.split("\n").map(line => line.trim()).filter(Boolean).at(-1) ?? "";
}

function absolute(path: string, what: string) {
  if (!path.startsWith("/") || path === "/") throw new Error(`${what} returned "${path}", not an absolute path`);
  return path.replace(/\/+$/, "");
}

/** A read-only discovery call through the machine's tool environment. Throws on failure. */
async function query(ctx: HostContext, tool: ToolId, args: readonly string[], env: Record<string, string> = {}) {
  const result = await ctx.tools.run(tool, args, { cwd: ctx.neutralCwd, env, timeoutMs: 30_000, maxOutputBytes: 1 << 20 });
  if (result.timedOut || result.exitCode !== 0) {
    const output = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ");
    throw new Error(`${[tool, ...args].join(" ")} ${result.timedOut ? "timed out" : `exited with ${result.exitCode ?? result.signal}`}${output ? `: ${output}` : ""}`);
  }
  return result.stdout;
}

/** "npm config get cache → /path (login shell)". */
function via(ctx: HostContext, status: ToolStatus, call: string, value: string) {
  const shell = status.source === "override" ? "configured launcher"
    : ctx.machine.shell === "login" ? "login shell"
    : ctx.machine.shell === "none" ? "bb worker environment"
    : `shell ${ctx.machine.shell}`;
  return `${call} → ${value} (${shell})`;
}

const sized = (kind: Estimate["kind"]) => (bytes: number | null): Estimate => ({ kind: bytes === null ? "unknown" : kind, bytes });
const unknownGain = (): Estimate => ({ kind: "unknown", bytes: null });

// ── npm ───────────────────────────────────────────────────────────────────────────────────────

/** npm subcommands that write the package cache. `run`, `exec` and npx servers read only at start. */
const npmWrites = new Set(["install", "i", "in", "isntall", "add", "ci", "clean-install", "ic", "install-test", "it", "install-ci-test", "cit",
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
    const root = absolute(lastLine(await query(ctx, "npm", ["config", "get", "cache", ...flags])), "npm config get cache");
    const cacache = join(root, "_cacache");
    if (!await isDir(cacache)) return { absent: `No npm package cache at ${cacache}` };
    return {
      label: "npm package cache",
      detail: cacache,
      paths: [cacache],
      provenance: [via(ctx, status, "npm config get cache", root)],
      notes: [`Keeps ${join(root, "_npx")}, npm logs and settings.`],
      gain: sized("exact"),
      action: { id: "clean", label: "Clean npm cache" },
      blocked: null,
      busy: processes => busyReason("npm", invocations(processes, ["npm"]).filter(match => match.subcommand !== null && npmWrites.has(match.subcommand))),
      operation: {
        title: "Clean the npm package cache",
        effects: `Removes ${cacache} (npm cache clean; --force is npm's required confirmation for a whole-cache clean). `
          + `Keeps ${join(root, "_npx")}, logs and settings. npm writes no log files and skips its update check. Packages download again when needed.`,
        step: { type: "command", args: ["cache", "clean", "--force", `--cache=${root}`, ...flags], env: {}, timeoutMs: minutes(5) },
        gain: { kind: "exact", bytes: null },
        measurePaths: [cacache],
        fingerprint: { root },
      },
    };
  },
};

// ── pnpm ──────────────────────────────────────────────────────────────────────────────────────

const pnpmWrites = new Set(["install", "i", "add", "update", "up", "upgrade", "remove", "rm", "uninstall", "un", "store", "fetch", "import",
  "prune", "dedupe", "rebuild", "rb", "link", "ln", "unlink", "patch-commit", "install-test", "it", "self-update"]);
/** pnpm reads settings from npm_config_* (up to 10) and pnpm_config_* (11+); unknown names are ignored. */
const pnpmQuietEnv = { npm_config_update_notifier: "false", pnpm_config_update_notifier: "false" };

const pnpm: Adapter = {
  tool: "pnpm",
  async discover(ctx, status) {
    const storePath = absolute(lastLine(await query(ctx, "pnpm", ["store", "path"], pnpmQuietEnv)), "pnpm store path");
    if (!/^v\d+$/.test(basename(storePath))) throw new Error(`pnpm store path returned ${storePath}, not a versioned store folder`);
    if (!await isDir(storePath)) return { absent: `No pnpm store at ${storePath}` };
    const storeDir = dirname(storePath);
    return {
      label: "pnpm store",
      detail: storePath,
      paths: [storePath],
      provenance: [via(ctx, status, "pnpm store path", storePath)],
      notes: ["Packages still linked from a project's node_modules stay."],
      gain: sized("upTo"),
      action: { id: "prune", label: "Prune pnpm store" },
      blocked: null,
      busy: processes => busyReason("pnpm", invocations(processes, ["pnpm", "pn"]).filter(match => match.subcommand !== null && pnpmWrites.has(match.subcommand))),
      operation: {
        title: "Prune the pnpm store",
        effects: `Runs pnpm store prune on ${storePath}: removes packages no project links to any more. `
          + "Packages linked from a project stay; a project installed later downloads what it misses. pnpm decides the exact set.",
        step: { type: "command", args: ["store", "prune", `--store-dir=${storeDir}`], env: pnpmQuietEnv, timeoutMs: minutes(10) },
        gain: { kind: "upTo", bytes: null },
        measurePaths: [storePath],
        fingerprint: { store: storePath },
      },
    };
  },
};

// ── uv ────────────────────────────────────────────────────────────────────────────────────────

const uv: Adapter = {
  tool: "uv",
  async discover(ctx, status) {
    const root = absolute(lastLine(await query(ctx, "uv", ["cache", "dir"])), "uv cache dir");
    if (!await isDir(root)) return { absent: `No uv cache at ${root}` };
    return {
      label: "uv cache",
      detail: root,
      paths: [root],
      provenance: [via(ctx, status, "uv cache dir", root)],
      notes: [],
      gain: sized("upTo"),
      action: { id: "prune", label: "Prune uv cache" },
      blocked: null,
      busy: processes => busyReason("uv", invocations(processes, ["uv", "uvx"])),
      operation: {
        title: "Prune the uv cache",
        effects: `Runs uv cache prune on ${root}: removes unused cache entries and centralized project environments, which uv recreates when needed. `
          + "Ignores uv config files (--no-config) and gives up after 20 s if another uv process holds the cache lock (UV_LOCK_TIMEOUT, uv 0.9.4+). "
          + "Never uv cache clean, --ci or --force. uv decides the exact set.",
        step: { type: "command", args: ["cache", "prune", "--cache-dir", root, "--no-config"], env: { UV_LOCK_TIMEOUT: "20" }, timeoutMs: minutes(5) },
        gain: { kind: "upTo", bytes: null },
        measurePaths: [root],
        fingerprint: { root },
      },
    };
  },
};

// ── ccache ────────────────────────────────────────────────────────────────────────────────────

const ccache: Adapter = {
  tool: "ccache",
  async discover(ctx, status) {
    const config = await query(ctx, "ccache", ["--show-config"]);
    const match = /^\(([^)]*)\)\s+cache_dir\s*=\s*(.+)$/m.exec(config);
    if (!match) throw new Error("ccache --show-config printed no cache_dir");
    const root = absolute(match[2]!.trim(), "ccache cache_dir");
    if (!await isDir(root)) return { absent: `No ccache cache at ${root}` };
    return {
      label: "ccache",
      detail: root,
      paths: [root],
      provenance: [via(ctx, status, `ccache --show-config (cache_dir from ${match[1]})`, root)],
      notes: [],
      gain: sized("upTo"),
      action: { id: "evict-7d", label: "Evict entries unused for 7 days" },
      blocked: null,
      busy: processes => busyReason("ccache", invocations(processes, ["ccache"])),
      operation: {
        title: "Evict old ccache entries",
        effects: `Removes entries in ${root} not used in the last 7 days. Recent entries and the configuration stay. Never ccache --clear.`,
        step: { type: "command", args: ["--dir", root, "--evict-older-than", "7d"], env: {}, timeoutMs: minutes(5) },
        gain: { kind: "upTo", bytes: null },
        measurePaths: [root],
        fingerprint: { root },
      },
    };
  },
};

// ── Go build cache ────────────────────────────────────────────────────────────────────────────

const go: Adapter = {
  tool: "go",
  async discover(ctx, status) {
    // GOTOOLCHAIN=local: never download or switch toolchains just to answer.
    const env = JSON.parse(await query(ctx, "go", ["env", "-json", "GOCACHE", "GOMODCACHE", "GOROOT", "GOPATH"], { GOTOOLCHAIN: "local" })) as Record<string, string>;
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
      provenance: [via(ctx, status, "go env GOCACHE", cache)],
      notes: ["The module cache, GOROOT and GOPATH are never touched."],
      gain: () => problem ? unknownGain() : { kind: "exact", bytes: entries.bytes },
      action: { id: "trim-2d", label: "Trim entries unused for 2 days" },
      blocked: problem ?? (entries.paths.length ? null : "No build cache entries unused for 2+ days"),
      // `go run` keeps its process alive while the program runs; Go treats a removed entry as a miss.
      busy: processes => busyReason("go", invocations(processes, ["go"]).filter(match => match.subcommand !== "run")),
      operation: {
        title: "Trim the Go build cache",
        effects: `Deletes ${entries.paths.length} build cache entries in ${cache} last used before ${since} `
          + `(2 days plus Go's 1-hour refresh margin; the same rule as Go's own 5-day trim)`
          + `${entries.capped ? `: the oldest ${entries.paths.length} of ${entries.total}, run again for the rest` : ""}. `
          + "Keeps README, trim.txt and everything outside the 256 entry folders. Go rebuilds a missing entry when needed.",
        step: { type: "remove", root: cache, paths: entries.paths },
        gain: { kind: "exact", bytes: entries.bytes },
        measurePaths: [cache],
        fingerprint: { cache, cutoff: since, entries: String(entries.paths.length), maxEntries: String(goTrim.maxEntries) },
      },
    };
  },
};

// ── Docker build cache ────────────────────────────────────────────────────────────────────────

type DockerContext = { Name?: string; Endpoints?: { docker?: { Host?: string } } };

const docker: Adapter = {
  tool: "docker",
  async discover(ctx, status) {
    // Reads the CLI's context store only; does not contact or start an engine.
    const contexts = JSON.parse(await query(ctx, "docker", ["context", "inspect"])) as DockerContext[];
    const current = contexts[0];
    const host = current?.Endpoints?.docker?.Host ?? "";
    if (!host.startsWith("unix:///")) return { absent: `Docker endpoint ${host || "(none)"} is not a local socket; its build cache is not offered` };
    const socket = host.slice("unix://".length);
    if (!(await stat(socket).catch(() => null))?.isSocket()) return { absent: `Docker is not running (no socket at ${socket})` };
    // A Linux socket may be systemd-activated: connecting would start the daemon.
    if (ctx.platform === "linux" && !invocations(await ctx.processes(), ["dockerd"]).length) return { absent: "Docker is not running (no dockerd process)" };
    const rows = (await query(ctx, "docker", ["--host", host, "system", "df", "--format", "{{json .}}"]))
      .split("\n").filter(line => line.trim().startsWith("{")).map(line => JSON.parse(line) as Record<string, string>);
    const build = rows.find(row => row.Type === "Build Cache");
    return {
      label: "Docker build cache",
      detail: `${host}${build ? ` · ${build.Size} in the engine, ${build.Reclaimable} reclaimable at any age` : ""}`,
      paths: [],
      provenance: [via(ctx, status, `docker context inspect (${current?.Name ?? "current"})`, host)],
      notes: ["Lives inside the Docker engine, not in a host folder this scan sizes."],
      gain: unknownGain,
      action: { id: "prune-7d", label: "Prune build cache unused for 7 days" },
      blocked: null,
      busy: processes => busyReason("Docker builds", invocations(processes, ["docker", "docker-buildx", "docker-compose"])
        .filter(match => match.program === "docker-buildx" || match.args.some(arg => ["build", "buildx", "builder", "bake"].includes(arg)))),
      operation: {
        title: "Prune the local Docker build cache",
        effects: `Removes build cache records unused for 7 days from the engine's own builder at ${host} (--builder default with a pinned --host, so no remote or container builder is used). `
          + "--force skips buildx's prompt. Keeps images, containers, volumes and internal or frontend cache (no --all). "
          + "Space is freed inside the engine; the host sees it once the engine's disk shrinks.",
        step: { type: "command", args: ["--host", host, "buildx", "prune", "--builder", "default", "--filter", "until=168h", "--force"], env: {}, timeoutMs: minutes(10) },
        gain: unknownGain(),
        measurePaths: [],
        fingerprint: { endpoint: host },
      },
    };
  },
};

// ── Homebrew ──────────────────────────────────────────────────────────────────────────────────

/** `brew cleanup` also uninstalls unused dependency formulae unless HOMEBREW_NO_AUTOREMOVE is set. */
const brewEnv = { HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_AUTOREMOVE: "1", HOMEBREW_NO_ENV_HINTS: "1" };

const brew: Adapter = {
  tool: "brew",
  async discover(ctx, status) {
    // `brew --cache` is answered by brew.sh itself: an echo, no Ruby, update or API fetch.
    const cache = absolute(lastLine(await query(ctx, "brew", ["--cache"])), "brew --cache");
    if (!await isDir(cache)) return { absent: `No Homebrew cache at ${cache}` };
    return {
      label: "Homebrew",
      detail: cache,
      paths: [cache],
      provenance: [via(ctx, status, "brew --cache", cache)],
      notes: ["brew cleanup also removes old versions of installed formulae outside this folder."],
      gain: unknownGain,
      action: { id: "cleanup", label: "Run brew cleanup" },
      blocked: null,
      busy: processes => busyReason("brew", invocations(processes, ["brew"])),
      operation: {
        title: "Run brew cleanup",
        effects: "Runs brew cleanup with Homebrew's default 120-day rule: removes old versions of installed formulae (current, linked and pinned ones stay), "
          + `outdated and old downloads in ${cache}, and stale lock files. HOMEBREW_NO_AUTOREMOVE=1 keeps unused dependency formulae installed; `
          + "HOMEBREW_NO_AUTO_UPDATE=1 skips the update. Never --prune=all or --scrub.",
        step: { type: "command", args: ["cleanup"], env: brewEnv, timeoutMs: minutes(10) },
        gain: unknownGain(),
        measurePaths: [cache],
        fingerprint: { cache },
      },
    };
  },
};

// ── mise ──────────────────────────────────────────────────────────────────────────────────────

type MiseVersion = { version?: string; install_path?: string; symlinked_to?: string | null };
const miseWrites = new Set(["install", "i", "upgrade", "up", "use", "u", "uninstall", "rm", "remove", "prune", "self-update", "sync", "reshim"]);

const mise: Adapter = {
  tool: "mise",
  async discover(ctx, status) {
    // The same list `mise prune` uses (both call mise's prunable_tools).
    const listed = JSON.parse(await query(ctx, "mise", ["ls", "--prunable", "--json"])) as Record<string, MiseVersion[]>;
    const versions = Object.entries(listed)
      .flatMap(([tool, entries]) => (Array.isArray(entries) ? entries : [])
        .filter(entry => entry.version && entry.install_path?.startsWith("/") && !entry.symlinked_to)
        .map(entry => ({ name: `${tool}@${entry.version}`, path: entry.install_path! })))
      .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    if (!versions.length) return { absent: "No unused mise tool versions" };
    const names = versions.map(version => version.name);
    const paths = versions.map(version => version.path);
    return {
      label: "mise unused tool versions",
      detail: names.join(", "),
      paths,
      provenance: [via(ctx, status, "mise ls --prunable", `${versions.length} versions`)],
      notes: ["Versions any tracked config requests, and versions a running process uses, stay."],
      gain: sized("about"),
      action: { id: "prune", label: "Prune unused versions" },
      blocked: null,
      busy: processes => busyReason("mise", [
        ...invocations(processes, ["mise"]).filter(match => match.subcommand !== null && miseWrites.has(match.subcommand)),
        ...usingPaths(processes, paths),
      ]),
      operation: {
        title: "Prune unused mise tool versions",
        effects: `Runs mise prune --tools, which uninstalls ${names.join(", ")}: versions no tracked config file requests. `
          + "mise keeps any version a running process uses. A project that needs a removed version installs it again with mise install. Config tracking is unchanged.",
        step: { type: "command", args: ["prune", "--tools", "--yes"], env: {}, timeoutMs: minutes(10) },
        gain: { kind: "about", bytes: null },
        measurePaths: paths,
        fingerprint: { versions: names.join(" "), paths: paths.join(" ") },
      },
    };
  },
};

/** In scan order. Each yields at most one item, keyed by its tool id. */
export const adapters: readonly Adapter[] = [npm, pnpm, uv, ccache, go, docker, brew, mise];
