/**
 * Host worker logic (lead). Every handler builds a session for one machine configuration: the
 * shell environment, tool resolution, a memoized dust sizer and a stable neutral working folder
 * (`<plugin data>/neutral`, so a dry run and its apply derive identical commands).
 *
 * Apply never runs steps from its input: it re-reads the item, re-plans it and runs the freshly
 * derived steps, after checking they stay within the item's own paths and tools. They must match the
 * reviewed digest, except that a cache command may run when its command is unchanged and a cache
 * removal may run on the reviewed paths the fresh plan still lists (see `recheck`).
 */
import { lstat, mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { HostScan, SizeResult } from "../shared/contract.ts";
import { canonicalJson, digestOperation, sealOperation } from "../shared/digest.ts";
import {
  fillGain, itemSchema, operationId, removeEndedActionId, toolIdSchema, type Item, type Operation, type Outcome, type Refusal, type SourceStatus, type Step, type ToolStatus,
} from "../shared/model.ts";
import { limits, type ResolvedMachine } from "../shared/settings.ts";
import type { HostContext, HostSource, Runner } from "../shared/source.ts";
import { readExtraCapacity } from "./capacity.ts";
import { readDocker } from "./docker.ts";
import { tail } from "./exec.ts";
import { dustChildren, dustSize, dustTree, dyskVolume } from "./measure.ts";
import { removeInside, snapshotEntries, treeIdentity, within } from "./remove.ts";
import { computeUncovered, listExecutables, listOpenPaths, listProcesses, sameVolume, trashItem, trashPath } from "./reports.ts";
import { inspectFolder } from "./inspect.ts";
import { readSnapshots } from "./snapshots.ts";
import { captureShellEnv, MachineTools, type ShellEnv } from "./tools.ts";

export type HostDeps = {
  runner: Runner;
  sources: readonly HostSource[];
  dataDir: string;
  home: string;
  platform: NodeJS.Platform;
  workerEnv: Readonly<Record<string, string | undefined>>;
  loginShell: string | null;
  /** Temporary folders to look for leftover caches in. */
  tempRoots?: readonly string[];
  now(): number;
};

const dustTimeoutMs = 10 * 60 * 1000;
const breakdown = { depth: 4, lines: 80 };

type Session = {
  ctx: HostContext; tools: MachineTools; shell: ShellEnv;
  measure(paths: readonly string[]): Promise<number | null>;
  /** Record a size measured elsewhere so this session does not run dust for it again. */
  seed(path: string, bytes: number): void;
};
type PlanOutcome = { ok: true; operation: Operation } | { ok: false; refusal: Refusal };

/** Run at most `size` tasks at once. */
export function pool(size: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    while (active >= size) await new Promise<void>(resolve => waiting.push(resolve));
    active += 1;
    try { return await task(); } finally { active -= 1; waiting.shift()?.(); }
  };
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
/** Sum of complete measurements only: any missing value makes the total unknown. */
export const total = (values: readonly (number | null | undefined)[]): number | null =>
  values.every((value): value is number => typeof value === "number") ? values.reduce((sum: number, value) => sum + value, 0) : null;
/** Partial sum for orientation (uncovered space), never for estimates. */
const known = (values: readonly (number | null | undefined)[]) => {
  const present = values.filter((value): value is number => typeof value === "number");
  return present.length > 0 ? present.reduce((sum, value) => sum + value, 0) : null;
};

export class HostService {
  private readonly shells = new Map<string, { at: number; value: Promise<ShellEnv> }>();
  private readonly deps: HostDeps;
  constructor(deps: HostDeps) { this.deps = deps; }

  private shellEnv(machine: ResolvedMachine, cwd: string, signal: AbortSignal): Promise<ShellEnv> {
    const key = JSON.stringify(machine.shell);
    const cached = this.shells.get(key);
    if (cached && this.deps.now() - cached.at < 60000) return cached.value;
    const value = captureShellEnv(machine, { runner: this.deps.runner, workerEnv: this.deps.workerEnv, loginShell: this.deps.loginShell, cwd, signal });
    this.shells.set(key, { at: this.deps.now(), value });
    // Only a captured environment is reused: a fallback (cancelled or failed shell) is retried next time.
    void value.then(result => { if (!result.captured) this.shells.delete(key); }, () => this.shells.delete(key));
    return value;
  }

  async session(machine: ResolvedMachine, signal: AbortSignal, progress: (text: string) => void = () => {}): Promise<Session> {
    const neutralCwd = join(this.deps.dataDir, "neutral");
    await mkdir(neutralCwd, { recursive: true, mode: 0o700 });
    const shell = await this.shellEnv(machine, neutralCwd, signal);
    const tools = new MachineTools({ machine, shell, runner: this.deps.runner, neutralCwd, signal });
    const memo = new Map<string, Promise<SizeResult>>();
    const limit = pool(4);
    const ctx: HostContext = {
      machine, platform: this.deps.platform, home: this.deps.home, tools, neutralCwd, signal,
      now: () => this.deps.now(), progress,
      isDisabled: feature => (machine.disabled as string[]).includes(feature),
      tempRoots: this.deps.tempRoots ?? [], inventoried: { host: [], bb: [] },
      executables: pids => listExecutables(this.deps.runner, pids, { platform: this.deps.platform, cwd: neutralCwd, env: { ...shell.env }, signal }),
      openPaths: roots => listOpenPaths(this.deps.runner, roots, { platform: this.deps.platform, cwd: neutralCwd, env: { ...shell.env }, signal }),
      processes: () => listProcesses(this.deps.runner, { cwd: neutralCwd, env: { ...shell.env }, signal }),
      async size(paths) {
        const unique = [...new Set(paths)];
        for (const path of unique) if (!memo.has(path)) memo.set(path, limit(() => dustSize(tools, path, dustTimeoutMs)));
        return new Map(await Promise.all(unique.map(async path => [path, { ...await memo.get(path)!, id: path }] as const)));
      },
    };
    const measure = async (paths: readonly string[]) => paths.length === 0 ? null : total(await Promise.all(paths.map(async path => (await dustSize(tools, path, dustTimeoutMs)).bytes)));
    const seed = (path: string, bytes: number) => { if (!memo.has(path)) memo.set(path, Promise.resolve({ id: path, bytes, error: null })); };
    return { ctx, tools, shell, measure, seed };
  }

  /** Fill sizes a source left empty: allocated bytes from its paths, and gains without bytes (see `fillGain`). */
  private async fill(item: Item, ctx: HostContext, carry?: Item): Promise<Item> {
    let allocatedBytes = item.allocatedBytes;
    if (allocatedBytes === null && carry?.allocatedBytes != null && JSON.stringify(carry.paths) === JSON.stringify(item.paths)) allocatedBytes = carry.allocatedBytes;
    let notes = item.notes;
    if (allocatedBytes === null && item.paths.length > 0) {
      const sizes = [...(await ctx.size(item.paths)).values()];
      allocatedBytes = total(sizes.map(result => result.bytes));
      const problems = sizes.filter(result => result.error).map(result => `${result.id}: ${result.error}`);
      if (problems.length > 0) notes = [...notes, `Not fully measured, so no estimate: ${problems.join("; ")}`];
    }
    return { ...item, allocatedBytes, gain: fillGain(item.gain, allocatedBytes), notes };
  }

  async probe(machine: ResolvedMachine, signal: AbortSignal) {
    const { tools, shell } = await this.session(machine, signal);
    return { platform: this.deps.platform, shell: shell.info, tools: await Promise.all(toolIdSchema.options.map(tool => tools.resolve(tool))) };
  }

  async scan(input: { scanId: string; machine: ResolvedMachine; external: { id: string; path: string; bytes?: number | null }[] }, signal: AbortSignal, progress: (text: string) => void): Promise<HostScan> {
    const session = await this.session(input.machine, signal, progress);
    const { ctx, tools, shell } = session;
    const errors: string[] = [];
    const statuses = new Map<string, ToolStatus>();
    const required = await Promise.all((["dust", "dysk"] as const).map(tool => tools.resolve(tool)));
    required.forEach(status => statuses.set(status.tool, status));
    const base = { platform: this.deps.platform, shell: shell.info, snapshots: { state: "not-applicable" as const, count: null, privateBytes: null, message: null } };
    const missing = required.filter(status => status.state !== "found");
    if (missing.length > 0) {
      return {
        ...base, volume: null, uncovered: null, tools: required, sources: [], items: [],
        external: input.external.map(entry => ({ id: entry.id, bytes: null, error: "Not measured" })),
        errors: missing.map(status => `${status.tool} is required: ${status.message ?? status.state}. Install it or set its launcher in Disk Sweep's Machines setting.`),
      };
    }

    progress("Reading the main volume");
    const { volume, error: volumeError } = await dyskVolume(tools, this.deps.home);
    if (volumeError) errors.push(volumeError);

    const items: Item[] = [];
    const sources: SourceStatus[] = [];
    const gaps: { path: string; reason: string }[] = [];
    const trash = trashPath(this.deps.platform, this.deps.home, shell.env);
    if (trash) {
      progress("Measuring the Trash");
      const result = await trashItem(trash, ctx.size, this.deps.platform);
      if (result.item) items.push(result.item);
      if (result.gap) gaps.push(result.gap);
    }
    progress("Reading local snapshots");
    const snapshots = await readSnapshots(this.deps.runner, {
      platform: this.deps.platform, mount: volume?.mount ?? null, dataDir: this.deps.dataDir, cwd: ctx.neutralCwd, env: { ...shell.env }, signal,
    });

    const extraCapacity = await readExtraCapacity(this.deps.runner, { platform: this.deps.platform, home: this.deps.home, cwd: ctx.neutralCwd, env: { ...shell.env }, signal });

    ctx.inventoried.bb.push(...input.external.map(entry => entry.path));
    for (const source of this.deps.sources) {
      progress(`Inventory: ${source.id}`);
      const started = this.deps.now();
      try {
        const inventory = await source.inventory(ctx);
        inventory.tools.forEach(status => statuses.set(status.tool, status));
        for (const raw of inventory.items) {
          const parsed = itemSchema.safeParse(raw);
          if (!parsed.success || parsed.data.source !== source.id || parsed.data.id !== `${source.id}:${parsed.data.key}`) {
            errors.push(`${source.id} returned an invalid item`);
            continue;
          }
          const item = await this.fill(parsed.data, ctx);
          if (item.paths.length === 1 && item.allocatedBytes !== null) session.seed(item.paths[0]!, item.allocatedBytes);
          items.push(item);
          ctx.inventoried.host.push(...item.paths);
        }
        sources.push(inventory.status);
      } catch (error) {
        sources.push({ source: source.id, state: "error", message: errorText(error), durationMs: this.deps.now() - started });
      }
    }

    progress("Reading Docker usage");
    const docker = await readDocker(ctx).catch(() => { errors.push("Docker usage could not be read"); return null; });

    progress("Measuring bb folders");
    for (const entry of input.external) if (typeof entry.bytes === "number") session.seed(entry.path, entry.bytes);
    const externalSizes = await ctx.size(input.external.map(entry => entry.path));
    const external = input.external.map(entry => ({ ...externalSizes.get(entry.path)!, id: entry.id }));

    let uncovered = null;
    if (volume) {
      progress("Looking for uncovered space");
      const inventoriedPaths = await sameVolume([...items.flatMap(item => item.paths), ...input.external.map(entry => entry.path), ...(docker?.physical ?? []).map(entry => entry.path)], this.deps.home);
      const sizes = await ctx.size(inventoriedPaths);
      const { tree, error } = await dustTree(tools, this.deps.home, { ...breakdown, timeoutMs: dustTimeoutMs });
      if (error) gaps.push({ path: this.deps.home, reason: error });
      uncovered = computeUncovered({
        usedBytes: volume.usedBytes, tree, gaps, limit: limits.uncoveredLargest,
        inventoried: inventoriedPaths.map(path => ({ path, bytes: sizes.get(path)?.bytes ?? null })),
      });
    }
    return { ...base, snapshots, extraCapacity, volume, uncovered, docker, tools: [...statuses.values()], sources, items, external, errors };
  }

  /** Re-read one item and derive its operation. `carry` supplies sizes from the report the selection came from. */
  private async planOne(session: Session, target: { source: string; id: string; actionId: string }, carry?: Item, sizeFresh = true): Promise<PlanOutcome> {
    const refuse = (status: Refusal["status"], reason: string): PlanOutcome => ({ ok: false, refusal: { itemId: target.id, actionId: target.actionId, status, reason } });
    const source = this.deps.sources.find(candidate => candidate.id === target.source);
    if (!source || !target.id.startsWith(`${source.id}:`)) return refuse("unsupported", "This item cannot be planned on the host");
    const key = target.id.slice(source.id.length + 1);
    let fresh: Item | undefined;
    try { fresh = (await source.inventory(session.ctx, { keys: [key] })).items.find(item => item.id === target.id); } catch (error) {
      return refuse("unavailable", `Could not read it again: ${errorText(error)}`);
    }
    if (!fresh) return refuse("changed", "It is no longer on the machine");
    // The selection covers what its scan offered, not what became eligible since.
    if (carry) fresh = { ...fresh, members: carry.members };
    if (sizeFresh) fresh = await this.fill(fresh, session.ctx, carry);
    if (fresh.disabledReason) return refuse("unavailable", fresh.disabledReason);
    const offer = fresh.actions.find(action => action.id === target.actionId);
    if (!offer) return refuse("changed", "This action is no longer offered");
    if (offer.disabledReason) return refuse("unavailable", offer.disabledReason);
    const result = await source.plan(session.ctx, { item: fresh, actionId: target.actionId });
    if (!result.ok) return result;
    const problem = await this.validate(result.operation, fresh, target.actionId, session);
    if (problem) return refuse("unsupported", `Refused: ${problem}`);
    const trim = trimRemoval(result.operation);
    if (carry && trim) trim.identities = result.operation.source === "agent-temp" ? await Promise.all(trim.paths.map(treeIdentity)) : await snapshotEntries(trim.paths);
    const operation = sealOperation({ ...result.operation, gain: fillGain(result.operation.gain, fresh.allocatedBytes) });
    if (offer.mode === "preview") return refuse("preview-only", `Preview only. ${operation.effects} ${describeSteps(operation.steps)}`);
    return { ok: true, operation };
  }

  /** A host operation may only run resolved tools from the neutral folder or the item's paths, and remove inside the item's paths. */
  private async validate(operation: Omit<Operation, "digest">, item: Item, actionId: string, session: Session): Promise<string | null> {
    if (operation.id !== operationId(item.id, actionId) || operation.itemId !== item.id || operation.source !== item.source || operation.actionId !== actionId) return "operation identity does not match the item";
    const insideItem = (path: string) => item.paths.some(root => within(root, path));
    const launchers = (await Promise.all(toolIdSchema.options.map(tool => session.tools.resolve(tool)))).flatMap(status => status.state === "found" && status.argv ? [status.argv] : []);
    for (const step of operation.steps) {
      if (step.type === "server") return "server steps are not allowed for host sources";
      if (step.type === "command") {
        const argv = step.command.argv;
        if (!launchers.some(launcher => launcher.every((part, index) => argv[index] === part))) return `${argv[0]} is not a resolved tool`;
        if (step.command.cwd !== session.ctx.neutralCwd && !insideItem(step.command.cwd)) return "the working folder is outside the item";
      } else if (!step.paths.every(path => insideItem(path) && within(step.root, path) && path !== step.root)) return "a removal is outside the item";
    }
    return null;
  }

  async plan(input: { machine: ResolvedMachine; selections: { item: Item; actionId: string }[] }, signal: AbortSignal) {
    const session = await this.session(input.machine, signal);
    const operations: Operation[] = [];
    const refused: Refusal[] = [];
    for (const { item, actionId } of input.selections) {
      const result = await this.planOne(session, { source: item.source, id: item.id, actionId }, item);
      if (result.ok) operations.push(result.operation); else refused.push(result.refusal);
    }
    return { operations, refused };
  }

  async apply(input: { machine: ResolvedMachine; operation: Operation }, signal: AbortSignal): Promise<Outcome> {
    const reviewed = input.operation;
    const skipped = (reason: string, beforeBytes: number | null = null): Outcome => ({ operationId: reviewed.id, status: "skipped", reason, beforeBytes, afterBytes: null, output: "" });
    if (digestOperation(reviewed) !== reviewed.digest) return skipped("The operation does not match its digest");
    const session = await this.session(input.machine, signal);
    const first = await this.recheck(session, reviewed, "since the dry run");
    if (typeof first === "string") return skipped(first);
    // Measuring can take minutes. Revalidate again immediately before execution.
    const beforeBytes = await session.measure(first.measurePaths);
    const final = await this.recheck(session, reviewed, "while it was being measured");
    if (typeof final === "string") return skipped(final, beforeBytes);
    // A changing preview can drop paths between rechecks. Never subtract different scopes.
    const samePaths = canonicalJson(first.measurePaths) === canonicalJson(final.measurePaths);
    return this.execute(session, final, true, samePaths ? beforeBytes : null);
  }

  private async recheck(session: Session, reviewed: Operation, when: string): Promise<Operation | string> {
    const target = { source: reviewed.source, id: reviewed.itemId, actionId: reviewed.actionId };
    const result = await this.planOne(session, target, undefined, false);
    if (!result.ok) return result.refusal.reason;
    const fresh = result.operation;
    const changed = `It changed ${when}. Scan and review again.`;
    if (fresh.id !== reviewed.id || fresh.source !== reviewed.source || fresh.extraConfirm !== reviewed.extraConfirm) return changed;

    // Native tools decide their own candidates. Bind the complete command, never the preview
    // or sizing paths. Only the freshly validated adapter supplies executable steps and paths.
    if (fresh.source === "caches" && fresh.steps.every(step => step.type === "command")) {
      if (canonicalJson(fresh.steps) !== canonicalJson(reviewed.steps) || cacheTarget(fresh) !== cacheTarget(reviewed)) {
        return "The command or its target changed since the dry run. Scan and review again.";
      }
      return fresh;
    }

    const trim = trimRemoval(reviewed);
    const current = trimRemoval(fresh);
    if (!trim || !current) return fresh.digest === reviewed.digest ? fresh : changed;
    if (trim.root !== current.root || !trim.identities) return changed;
    // Intersect even after the cutoff rolls forward. Check identity at the point of deletion.
    const approved = new Map(trim.paths.map((path, index) => [path, trim.identities?.[index]]));
    current.paths = current.paths.filter(path => approved.has(path));
    if (fresh.source === "agent-temp") {
      // A session that wrote anything since the review is left out; the others still go.
      const now = await Promise.all(current.paths.map(treeIdentity));
      current.paths = current.paths.filter((path, index) => now[index] !== null && now[index] === approved.get(path));
    }
    if (!current.paths.length) return "Nothing that was reviewed is still eligible.";
    current.identities = current.paths.map(path => approved.get(path) ?? null);
    if (fresh.source === "agent-temp") fresh.measurePaths = [...current.paths];
    return fresh;
  }

  async runSteps(input: { machine: ResolvedMachine; operation: Operation }, signal: AbortSignal): Promise<Outcome> {
    const operation = input.operation;
    const fail = (reason: string): Outcome => ({ operationId: operation.id, status: "failed", reason, beforeBytes: null, afterBytes: null, output: "" });
    if (digestOperation(operation) !== operation.digest) return fail("The operation does not match its digest");
    if (operation.steps.some(step => step.type === "command")) return fail("Command steps run only for host sources");
    // The server measured and rechecked just before this call; run at once.
    return this.execute(await this.session(input.machine, signal), operation, false, null);
  }

  private async execute(session: Session, operation: Operation, commands: boolean, beforeBytes: number | null): Promise<Outcome> {
    const output: string[] = [];
    let failure: string | null = null;
    for (const step of operation.steps) {
      if (step.type === "server") continue;
      if (step.type === "command") {
        if (!commands) { failure = "Command steps are not allowed here"; break; }
        const result = await session.tools.runSpec(step.command, 1 << 20);
        output.push(`$ ${step.command.argv.join(" ")}`, result.stdout, result.stderr);
        if (result.timedOut || result.exitCode !== 0) { failure = result.timedOut ? "Timed out" : `Exited with ${result.exitCode ?? result.signal}`; break; }
      } else {
        const results = await removeInside(step.root, step.paths, step.identities, step.unlock);
        output.push(...results.map(entry => `${entry.status}: ${entry.path}${entry.reason ? ` (${entry.reason})` : ""}`));
        const bad = results.filter(entry => entry.status === "refused" || entry.status === "failed");
        if (bad.length > 0) { failure = `${bad.length} of ${results.length} paths were not removed`; break; }
      }
    }
    const afterBytes = await session.measure(operation.measurePaths);
    return {
      operationId: operation.id, status: failure ? "failed" : "done", reason: failure, beforeBytes, afterBytes,
      output: tail(output.filter(Boolean).join("\n"), limits.outputTailBytes),
    };
  }

  async volume(machine: ResolvedMachine, signal: AbortSignal) {
    const { tools } = await this.session(machine, signal);
    return dyskVolume(tools, this.deps.home);
  }

  async sizePaths(input: { machine: ResolvedMachine; paths: { id: string; path: string }[] }, signal: AbortSignal) {
    const { tools } = await this.session(input.machine, signal);
    return { sizes: await Promise.all(input.paths.map(async entry => ({ ...await dustSize(tools, entry.path, dustTimeoutMs), id: entry.id }))) };
  }

  /** Whether leftover folders may be removed: identity, owner, links and what still uses them. Read-only. */
  async inspectFolders(input: { machine: ResolvedMachine; paths: string[] }, signal: AbortSignal) {
    const { ctx } = await this.session(input.machine, signal);
    const [open, processes] = await Promise.all([ctx.openPaths(input.paths), ctx.processes().catch(() => null)]);
    return { folders: await Promise.all(input.paths.map(path => inspectFolder(path, open, processes))) };
  }

  async sizeChildren(input: { machine: ResolvedMachine; root: string }, signal: AbortSignal) {
    const { tools } = await this.session(input.machine, signal);
    return dustChildren(tools, input.root, dustTimeoutMs);
  }
}

// The launcher alone does not identify the installation, cache or store.
// Keep these adapter fingerprint fields bound independently of candidate lists.
function cacheTarget(operation: Operation) {
  return operation.fingerprint.split("\n").filter(line => /^(prefix|cache|store|miseRoots|identity)=/.test(line)).join("\n");
}

/** Removals whose list may shrink after the review: Go's old entries, and one project's ended agent sessions. */
function trimRemoval(operation: Omit<Operation, "digest">) {
  const [step] = operation.steps;
  const shrinks = operation.itemId === "caches:go" && operation.actionId === "trim-2d"
    || operation.source === "agent-temp" && operation.actionId === removeEndedActionId;
  return shrinks && operation.steps.length === 1 && step?.type === "remove" ? step : null;
}

export function describeSteps(steps: readonly Step[]): string {
  return steps.map(step => step.type === "command" ? `Runs: ${step.command.argv.join(" ")}`
    : step.type === "remove" ? `Removes ${step.paths.length} path${step.paths.length === 1 ? "" : "s"} in ${step.root}` : step.description).join(". ");
}

/**
 * The branch checked out in a git worktree folder, read from files only: `<path>/.git` is a file
 * pointing at the repository's worktree folder, whose HEAD names the branch. A main checkout
 * (`.git` folder) reads its own HEAD. No git process runs.
 */
export async function readWorktreeBranch(path: string): Promise<{ branch: string | null; error: string | null }> {
  if (!isAbsolute(path) || resolve(path) !== path) return { branch: null, error: "Not a normalized absolute path" };
  try {
    const folder = await lstat(path);
    if (!folder.isDirectory()) return { branch: null, error: folder.isSymbolicLink() ? "The path is a symbolic link" : "Not a folder" };
    const dotGit = join(path, ".git");
    const marker = await lstat(dotGit).catch(() => null);
    if (!marker) return { branch: null, error: "Not a git checkout" };
    let gitDir: string;
    if (marker.isDirectory()) gitDir = dotGit;
    else if (marker.isFile() && marker.size < 4096) {
      const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"))?.[1];
      if (!pointer) return { branch: null, error: "The .git file names no repository" };
      gitDir = isAbsolute(pointer) ? pointer : resolve(path, pointer);
    } else return { branch: null, error: "Unexpected .git entry" };
    const head = await lstat(join(gitDir, "HEAD")).catch(() => null);
    if (!head?.isFile() || head.size > 4096) return { branch: null, error: "No readable HEAD" };
    const ref = /^ref:\s*refs\/heads\/(.+?)\s*$/.exec(await readFile(join(gitDir, "HEAD"), "utf8"))?.[1];
    return { branch: ref ?? null, error: null };
  } catch (error) {
    return { branch: null, error: errorText(error) };
  }
}
