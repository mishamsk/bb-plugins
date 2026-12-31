/**
 * Owner: B. Read-only bb state shared by the worktrees and thread storage sources: every thread
 * (archived and hidden included), the chosen machine's environments, their git status from bb's
 * Git plugin, and gt Worktrees' pending decisions. Nothing here changes state.
 */
import { z } from "zod";
import type { ThreadLink } from "../../shared/model.ts";
import type { ServerContext } from "../../shared/source.ts";

type Sdk = ServerContext["sdk"];
export type BbThread = Awaited<ReturnType<Sdk["threads"]["list"]>>[number];
export type BbEnvironment = Awaited<ReturnType<Sdk["environments"]["list"]>>[number];

export const gtPluginId = "gt-worktrees";
export const gitPluginId = "bb--git";
export const storagePluginId = "bb--storage-retention";

const pageSize = 200;
const maxPages = 250;

/** A thread that is starting, working, stopping or has a queued turn waiting. */
export function busyStatus(thread: Pick<BbThread, "status" | "queuedWork">): string | null {
  if (thread.status === "pending" || thread.status === "starting" || thread.status === "active" || thread.status === "stopping") return thread.status;
  return thread.queuedWork === "waiting" ? "waiting to run a queued message" : null;
}

export const threadTitle = (thread: BbThread) => thread.title ?? thread.titleFallback ?? thread.id;

export function threadLink(thread: BbThread, relation: ThreadLink["relation"]): ThreadLink {
  return { threadId: thread.id, title: thread.title ?? thread.titleFallback, relation, archived: thread.archivedAt !== null, archivedAt: thread.archivedAt, status: thread.status };
}

/** Notes for thread facts the link row has no field for. */
export function threadNotes(thread: BbThread): string[] {
  const notes: string[] = [];
  if (thread.visibility === "hidden") notes.push(`Thread ${thread.id} is hidden.`);
  if (thread.pinnedAt !== null) notes.push(`Thread ${thread.id} is pinned.`);
  return notes;
}

export type EnvironmentLink = { thread: BbThread; relation: "primary" | "attached" };

/** `unmerged`: commits not in the base branch. `detached`: HEAD is on no branch. */
export type GitState =
  | { state: "clean"; unmerged: boolean; detached: boolean; branch: string | null }
  | { state: "dirty"; files: number; unmerged: boolean; detached: boolean; branch: string | null }
  | { state: "unknown"; message: string };

const gtActionSchema = z.enum(["keep", "delete", "force-delete", "dismiss"]);
export type GtAction = z.infer<typeof gtActionSchema>;
const gtPendingSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["uncommitted-worktree", "unpublished-branch", "branch-differs-from-remote", "branch-differs-from-pull-request"]),
  threadId: z.string(), threadTitle: z.string().nullable(), environmentId: z.string(), hostId: z.string(),
  repoPath: z.string(), branch: z.string(), worktreePath: z.string(), branchOid: z.string().nullable(),
  pullRequest: z.object({ number: z.number().nullable(), url: z.string().nullable() }).passthrough().nullable(),
  reason: z.string(), createdAt: z.number(), expiresAt: z.number(),
  actions: z.array(gtActionSchema),
}).passthrough();
export type GtPending = z.infer<typeof gtPendingSchema>;
const gtPendingListSchema = z.object({ items: z.array(z.unknown()) }).passthrough();
export const gtResolveSchema = z.object({
  outcome: z.enum(["done", "refused"]), message: z.string(), itemRemains: z.boolean(),
  followUp: z.object({ reason: z.string(), branch: z.string() }).passthrough().nullable(),
}).passthrough();

const gitStatusSchema = z.record(z.string(), z.unknown());
const gitAvailableSchema = z.object({
  outcome: z.literal("available"),
  workspace: z.object({
    workingTree: z.object({ fileCount: z.number(), hasUncommittedChanges: z.boolean(), state: z.string() }).passthrough(),
    checkout: z.object({ kind: z.string() }).passthrough().optional(),
  }).passthrough(),
}).passthrough();

export type BbState = {
  threads: Map<string, BbThread>;
  /** False when a page limit was reached: some links may be missing. */
  threadsComplete: boolean;
  environments: BbEnvironment[];
  environmentsComplete: boolean;
  links: Map<string, EnvironmentLink[]>;
  gt: { items: GtPending[]; error: string | null };
};

/**
 * One read per request context and machine: a scan or a dry run reuses it across its items.
 * `fresh` always reads again; execute uses it right before every change.
 */
const cache = new WeakMap<ServerContext, { hostId: string; state: Promise<BbState> }>();

export function readState(ctx: ServerContext, fresh = false): Promise<BbState> {
  const hit = cache.get(ctx);
  if (!fresh && hit && hit.hostId === ctx.hostId) return hit.state;
  const state = loadState(ctx);
  cache.set(ctx, { hostId: ctx.hostId, state });
  state.catch(() => { if (cache.get(ctx)?.state === state) cache.delete(ctx); });
  return state;
}

/** Drop the request's read after something changed. */
export function forgetState(ctx: ServerContext) { cache.delete(ctx); }

async function pageAll<T>(read: (offset: number) => Promise<T[]>): Promise<{ rows: T[]; complete: boolean }> {
  const rows: T[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const batch = await read(page * pageSize);
    rows.push(...batch);
    if (batch.length < pageSize) return { rows, complete: true };
  }
  return { rows, complete: false };
}

async function loadState(ctx: ServerContext): Promise<BbState> {
  const { signal } = ctx;
  // Every thread on the server, both archive states and hidden ones: secondary links can point
  // at this machine's environments from threads that run elsewhere or in none.
  const [live, archived, environments, gt] = await Promise.all([
    pageAll(offset => ctx.sdk.threads.list({ archived: false, includeHidden: true, limit: pageSize, offset, signal })),
    pageAll(offset => ctx.sdk.threads.list({ archived: true, includeHidden: true, limit: pageSize, offset, signal })),
    pageAll(offset => ctx.sdk.environments.list({ hostId: ctx.hostId, limit: pageSize, offset, signal })),
    readGtPending(ctx),
  ]);
  const threads = new Map<string, BbThread>();
  for (const thread of [...live.rows, ...archived.rows]) if (thread.deletedAt === null) threads.set(thread.id, thread);
  const links = new Map<string, EnvironmentLink[]>();
  const add = (environmentId: string, link: EnvironmentLink) => {
    const list = links.get(environmentId) ?? [];
    if (!list.some(existing => existing.thread.id === link.thread.id)) list.push(link);
    links.set(environmentId, list);
  };
  for (const thread of threads.values()) {
    if (thread.environmentId) add(thread.environmentId, { thread, relation: "primary" });
  }
  for (const thread of threads.values()) {
    for (const environmentId of thread.workEnvironmentIds) add(environmentId, { thread, relation: "attached" });
  }
  const unique = new Map(environments.rows.map(environment => [environment.id, environment]));
  return {
    threads, threadsComplete: live.complete && archived.complete,
    environments: [...unique.values()].filter(environment => environment.status !== "destroyed" && environment.hostId === ctx.hostId),
    environmentsComplete: environments.complete,
    links, gt,
  };
}

async function readGtPending(ctx: ServerContext): Promise<BbState["gt"]> {
  try {
    const list = gtPendingListSchema.parse(await ctx.callPluginRpc(gtPluginId, "pendingItems", null));
    const items = list.items.flatMap(raw => {
      const parsed = gtPendingSchema.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
    return { items: items.filter(item => item.hostId === ctx.hostId), error: null };
  } catch (error) {
    return { items: [], error: `gt Worktrees pending decisions are unavailable: ${message(error)}` };
  }
}

function gitState(row: unknown, failure: string | null): GitState {
  const parsed = gitAvailableSchema.safeParse(row);
  if (!parsed.success) {
    const outcome = row as { outcome?: unknown; message?: unknown } | undefined;
    return { state: "unknown", message: failure ?? (typeof outcome?.message === "string" ? outcome.message : `git status is ${typeof outcome?.outcome === "string" ? outcome.outcome : "unavailable"}`) };
  }
  const tree = parsed.data.workspace.workingTree;
  const checkout = parsed.data.workspace.checkout as { kind?: string; branchName?: unknown } | undefined;
  const detached = checkout?.kind !== "branch";
  const branch = !detached && typeof checkout?.branchName === "string" ? checkout.branchName : null;
  const unmerged = tree.state === "committed_unmerged" || tree.state === "dirty_and_committed_unmerged";
  const dirty = tree.hasUncommittedChanges || tree.fileCount > 0 || tree.state === "untracked" || tree.state.startsWith("dirty");
  return dirty ? { state: "dirty", files: tree.fileCount, unmerged, detached, branch } : { state: "clean", unmerged, detached, branch };
}

/**
 * Git status of environments through bb's Git plugin. `list` uses the keyed `status` read, which
 * bb may answer from a few seconds' cache; `fresh` asks `workspaceStatus` per environment and is
 * what dry runs and changes rely on.
 */
export async function readGit(ctx: ServerContext, environmentIds: readonly string[], mode: "list" | "fresh"): Promise<Map<string, GitState>> {
  const result = new Map<string, GitState>();
  if (mode === "fresh") {
    for (const environmentId of environmentIds) {
      try { result.set(environmentId, gitState(await ctx.callPluginRpc(gitPluginId, "workspaceStatus", { environmentId }), null)); } catch (error) { result.set(environmentId, gitState(undefined, message(error))); }
    }
    return result;
  }
  for (let start = 0; start < environmentIds.length; start += 200) {
    const keys = environmentIds.slice(start, start + 200);
    let rows: Record<string, unknown> = {};
    let failure: string | null = null;
    try { rows = gitStatusSchema.parse(await ctx.callPluginRpc(gitPluginId, "status", { keys })); } catch (error) { failure = message(error); }
    for (const key of keys) result.set(key, gitState(rows[key], failure));
  }
  return result;
}

/**
 * The branch checked out at a path on the chosen machine, read by the host worker from the
 * checkout's files. Without that read Disk Sweep cannot confirm a checkout and refuses to delete it.
 */
export async function checkoutBranch(ctx: ServerContext, path: string): Promise<{ branch: string | null } | { error: string }> {
  if (!ctx.host.worktreeBranch) return { error: "this Disk Sweep host cannot read a checkout's branch" };
  try { return { branch: await ctx.host.worktreeBranch(path) }; } catch (error) { return { error: message(error) }; }
}

const trimPath = (path: string) => path.length > 1 ? path.replace(/\/+$/, "") : path;

/** Every folder an environment works in: its main path and the extra repository folders it adds. */
export function environmentPaths(environment: BbEnvironment): string[] {
  const extra = (environment.additionalPaths ?? []).map(entry => entry.path);
  return [environment.path, ...extra].filter((path): path is string => typeof path === "string" && path.length > 0).map(trimPath);
}

/**
 * The first environment, other than `except`, with any of its folders at or inside `folder`: a
 * live checkout there would be lost with it.
 */
export function occupantOf(environments: readonly BbEnvironment[], folder: string, except?: string): { environment: BbEnvironment; path: string } | null {
  const root = trimPath(folder);
  for (const environment of environments) {
    if (environment.id === except) continue;
    const path = environmentPaths(environment).find(candidate => candidate === root || candidate.startsWith(`${root}/`));
    if (path) return { environment, path };
  }
  return null;
}

export function message(error: unknown) { return error instanceof Error ? error.message : String(error); }

/** Bounded text of an RPC result for the run output. */
export function outputText(value: unknown, limit = 2000) {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** Worktree providers whose removal Disk Sweep knows and describes; others are not offered. */
export type ProviderKind = "built-in" | "gt";
export function providerKind(providerId: string | null): ProviderKind | null {
  const id = providerId?.slice(providerId.lastIndexOf(":") + 1) ?? null;
  return id === "git-worktree" ? "built-in" : id === "gt-worktree" ? "gt" : null;
}
