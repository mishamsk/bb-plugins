/**
 * Module boundaries. Lead-owned.
 *
 * A source module turns machine state into `Item`s and an `Item` + action into one exact
 * `DraftOperation`. It never runs a destructive step itself, except a server source's `server`
 * steps. Lead code owns scanning, sizing, digests, the held plan, revalidation and execution of
 * `command` and `remove` steps.
 *
 * Apply re-reads state the same way as the dry run: `inventory(ctx, { keys: [item.key] })`, then
 * `plan(ctx, …)`. Lead checks the digest (command binding or reviewed Go entries for caches); a refusal from `plan`
 * (busy, changed, unavailable) skips it with that reason. So `plan` must be deterministic for an
 * unchanged machine, and `fingerprint` must capture what makes the operation safe (identities,
 * versions, link sets), never values that drift on their own such as cache size.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { FolderCheck, SizeResult } from "./contract.ts";
import type { CommandSpec, DraftOperation, FeatureId, Operation, Item, Refusal, SourceId, SourceStatus, ToolId, ToolStatus } from "./model.ts";
import type { ResolvedMachine } from "./settings.ts";

export type Scope = { keys: readonly string[] };

export type SourceInventory = {
  items: Item[];
  /** Tools this source looked up. Missing or disabled tools produce no items. */
  tools: ToolStatus[];
  status: SourceStatus;
};

export type PlanResult = { ok: true; operation: DraftOperation } | { ok: false; refusal: Refusal };
export type PlanTarget = { item: Item; actionId: string };

// ── Host side ─────────────────────────────────────────────────────────────────────────────────

export type RunOptions = {
  /** Variables set on top of the resolved tool environment. */
  env?: Readonly<Record<string, string>>;
  /** Defaults to a private empty directory outside any project. */
  cwd?: string;
  timeoutMs?: number;
  /** Output kept per stream; the rest is dropped. */
  maxOutputBytes?: number;
};
export type RunResult = {
  /** The full argv that ran, launcher included. */
  argv: string[];
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
};

/**
 * Runs an argv list directly (no shell) with an explicit environment. The host's real runner spawns
 * processes; tests pass a scripted fake. All tool calls go through `ToolEnv`, which builds on it.
 */
export type Runner = (argv: readonly string[], options: { cwd: string; env: Readonly<Record<string, string>>; timeoutMs: number; maxOutputBytes: number; signal: AbortSignal }) => Promise<Omit<RunResult, "argv">>;

/** Tool lookup and invocation through the machine's configured shell environment and overrides. */
export interface ToolEnv {
  /** Override launcher, else PATH lookup in the captured shell environment. Disabled tools report `disabled`. */
  resolve(tool: ToolId): Promise<ToolStatus>;
  /** Run a resolved tool with fixed arguments. Throws if the tool is missing or disabled. */
  run(tool: ToolId, args: readonly string[], options?: RunOptions): Promise<RunResult>;
  /** The exact `CommandSpec` that `run` would use, for a reviewed `command` step. Null when the tool is unavailable. */
  command(tool: ToolId, args: readonly string[], options?: RunOptions): Promise<CommandSpec | null>;
  /** The captured shell environment (read-only), for tools that report their config from it. */
  readonly env: Readonly<Record<string, string>>;
}

export type ProcessInfo = { pid: number; ppid: number; user: string; command: string; args: string };

export type OpenPath = { pid: number; path: string; /** The process's working folder. */ cwd: boolean };

export interface HostContext {
  machine: ResolvedMachine;
  platform: NodeJS.Platform;
  home: string;
  tools: ToolEnv;
  /** dust allocated sizes, one filesystem; one entry per path, errors are per path. */
  size(paths: readonly string[]): Promise<Map<string, SizeResult>>;
  /** One process-table snapshot per call, for busy checks. Never signal these processes. */
  processes(): Promise<ProcessInfo[]>;
  /**
   * Real paths of the program files each process runs (symlinks resolved). A process that cannot be
   * read is missing from the map: treat it as unknown, never as unrelated.
   */
  executables(pids: readonly number[]): Promise<Map<number, string[]>>;
  /**
   * Files and working folders inside `roots` that your processes hold open. Null when that could not
   * be read: treat every folder as possibly in use then.
   */
  openPaths(roots: readonly string[]): Promise<OpenPath[] | null>;
  /** Folders for temporary files on this machine, for the artifacts and agent folder inventories. */
  tempRoots: readonly string[];
  /** Paths other sources already list in this scan, so a later source does not count them again. */
  inventoried: { host: string[]; bb: string[] };
  isDisabled(feature: FeatureId): boolean;
  /** Private empty directory to use as cwd for tool discovery and commands. */
  neutralCwd: string;
  signal: AbortSignal;
  now(): number;
  progress(text: string): void;
}

export interface HostSource {
  readonly id: SourceId;
  /** Read-only. With a scope, only those item keys need fresh data (used at apply). */
  inventory(ctx: HostContext, scope?: Scope): Promise<SourceInventory>;
  /** Read-only. Returns the exact operation for one item/action, or a refusal. */
  plan(ctx: HostContext, target: PlanTarget): Promise<PlanResult>;
}

// ── Server side ───────────────────────────────────────────────────────────────────────────────

/** Read-only host helpers available to server sources (they call this plugin's host worker). */
export interface HostReads {
  /** dust sizes on the chosen machine; see `SizeResult` for missing versus unreadable paths. */
  sizePaths(paths: readonly { id: string; path: string }[]): Promise<SizeResult[]>;
  /**
   * The branch checked out at a git worktree folder on the chosen machine (for example a gt
   * Worktrees pending path), or null when it is not a worktree or HEAD is detached.
   */
  worktreeBranch?(path: string): Promise<string | null>;
  /** Identity, owner and use of leftover folders; see `FolderCheck`. */
  inspectFolders?(paths: readonly string[]): Promise<FolderCheck[]>;
  sizeChildren(root: string): Promise<{ exists: boolean; children: { name: string; path: string; directory: boolean; bytes: number | null }[]; error: string | null }>;
}

export interface ServerContext {
  hostId: string;
  machine: ResolvedMachine;
  sdk: BbPluginApi["sdk"];
  /** `bb.sdk.plugins.callRpc`, e.g. gt-worktrees' `pendingItems` / `resolvePendingItem`. */
  callPluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
  host: HostReads;
  signal: AbortSignal;
  now(): number;
  log(text: string): void;
}

export interface ServerSource {
  readonly id: SourceId;
  /** Read-only. Items' `allocatedBytes` may be null: lead sizes `paths` on the host and fills it. */
  inventory(ctx: ServerContext, scope?: Scope): Promise<SourceInventory>;
  plan(ctx: ServerContext, target: PlanTarget): Promise<PlanResult>;
  /** Run the operation's `server` steps after lead matched the digest. Lead runs its `remove` steps on the host afterwards. */
  execute(ctx: ServerContext, operation: Operation): Promise<{ status: "done" | "skipped" | "failed"; reason: string | null; output: string }>;
}
