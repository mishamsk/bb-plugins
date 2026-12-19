/**
 * Owner: B. Thread storage on the chosen machine, server side.
 *
 * Rows are the direct child folders of the machine's thread storage root, matched to threads by
 * id (archived and hidden included). `clear` removes one archived thread's storage through
 * Storage & retention's `clearThread` (the same as `bb storage clear-thread`), never by deleting
 * files here and never with a Storage rescan. Live or busy threads, threads without an environment,
 * storage bb places in another folder or on another machine, and worktrees inside the folder that
 * live threads use or that hold uncommitted files block it.
 */
import { itemId, operationId, type ActionOffer, type Item, type Operation, type Refusal } from "../../shared/model.ts";
import type { PlanResult, PlanTarget, Scope, ServerContext, ServerSource, SourceInventory } from "../../shared/source.ts";
import {
  busyStatus, forgetState, message, outputText, readGit, readState, storagePluginId, threadLink, threadNotes, threadTitle,
  type BbEnvironment, type BbState, type BbThread, type GitState,
} from "./read.ts";

const source = "thread-storage" as const;
export const storageGroup = "thread-storage";
const clearConfirm = "Saved files in this thread's storage may be the only copy and cannot be restored. The conversation and uploaded attachments stay.";

type Block = { status: Refusal["status"]; reason: string };
type Folder = { name: string; path: string; bytes: number | null };
type Row = { item: Item; thread: BbThread | null; contained: BbEnvironment[]; block: Block | null };

const trim = (path: string) => path.length > 1 ? path.replace(/\/+$/, "") : path;
const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
/** A folder name usable as one path segment. */
const segment = (name: string) => name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0");

async function storageRoot(ctx: ServerContext): Promise<string | null> {
  const host = await ctx.sdk.hosts.get({ hostId: ctx.hostId, signal: ctx.signal });
  return host.threadStorageRootPath ? trim(host.threadStorageRootPath) : null;
}

async function folders(ctx: ServerContext, root: string, scope?: Scope): Promise<{ folders: Folder[]; error: string | null }> {
  if (scope) {
    // Apply re-reads only the selected folders; a folder that cannot be measured counts as gone.
    const names = scope.keys.filter(segment);
    const sizes = await ctx.host.sizePaths(names.map(name => ({ id: name, path: `${root}/${name}` })));
    return { folders: sizes.filter(size => size.bytes !== null).map(size => ({ name: size.id, path: `${root}/${size.id}`, bytes: size.bytes })), error: null };
  }
  const listing = await ctx.host.sizeChildren(root);
  if (!listing.exists) return { folders: [], error: listing.error };
  return { folders: listing.children.filter(child => child.directory && segment(child.name)).map(child => ({ name: child.name, path: child.path, bytes: child.bytes })), error: listing.error };
}

function block(thread: BbThread, contained: readonly BbEnvironment[], state: BbState, git: ReadonlyMap<string, GitState>): Block | null {
  if (thread.archivedAt === null) return { status: "unavailable", reason: "The thread is not archived. Archive it first." };
  const busy = busyStatus(thread);
  if (busy) return { status: "busy", reason: `The thread is still ${busy}.` };
  // Without an environment bb cannot say which machine holds the storage, and Storage & retention
  // would pick one from its own last scan; that cannot be bound to this folder.
  if (thread.environmentId === null) return { status: "unsupported", reason: "The thread has no environment, so bb cannot confirm this machine holds its storage. Clear it from Storage & retention." };
  for (const environment of contained) {
    const live = (state.links.get(environment.id) ?? []).filter(link => link.thread.archivedAt === null);
    if (live.length) return { status: "unavailable", reason: `Contains worktree ${environment.path} that live thread ${live.map(link => threadTitle(link.thread)).join(", ")} uses.` };
    const status = git.get(environment.id);
    if (!status || status.state === "unknown") return { status: "unavailable", reason: `Could not read git status of worktree ${environment.path} inside it${status ? `: ${status.message}` : ""}.` };
    if (status.state === "dirty") return { status: "unavailable", reason: `Worktree ${environment.path} inside it has ${status.files} uncommitted or untracked file(s). Commit or discard them first.` };
  }
  return null;
}

async function rows(ctx: ServerContext, state: BbState, root: string, list: readonly Folder[]): Promise<Row[]> {
  const containedBy = new Map(list.map(folder => [folder.name, state.environments.filter(environment => environment.path !== null && inside(trim(environment.path), folder.path))]));
  const git = await readGit(ctx, [...containedBy.values()].flat().map(environment => environment.id));
  return list.map(folder => {
    const thread = state.threads.get(folder.name) ?? null;
    const contained = containedBy.get(folder.name) ?? [];
    const notes: string[] = [];
    const threads = thread ? [threadLink(thread, "storage")] : [];
    if (thread) {
      notes.push(...threadNotes(thread));
      if (thread.archivedAt !== null) notes.push(`Archived ${new Date(thread.archivedAt).toISOString()}.`);
    }
    for (const environment of contained) {
      notes.push(`Contains bb worktree ${environment.path} (environment ${environment.id}); clearing deletes that environment first and keeps its branch.`);
      for (const link of state.links.get(environment.id) ?? []) {
        if (!threads.some(existing => existing.threadId === link.thread.id && existing.relation === link.relation)) threads.push(threadLink(link.thread, link.relation));
      }
    }
    const rowBlock: Block | null = thread ? block(thread, contained, state, git) : { status: "unsupported", reason: "No bb thread has this id. Storage & retention's Remove orphans handles orphaned folders." };
    const actions: ActionOffer[] = thread ? [{ id: "clear", label: "Clear thread storage", mode: "apply", extraConfirm: clearConfirm, disabledReason: rowBlock?.reason ?? null }] : [];
    return {
      thread, contained, block: rowBlock,
      item: {
        id: itemId(source, folder.name), source, key: folder.name, group: storageGroup,
        label: thread ? threadTitle(thread) : folder.name,
        detail: folder.path,
        paths: [folder.path], allocatedBytes: folder.bytes,
        gain: folder.bytes === null ? { kind: "unknown", bytes: null } : { kind: "exact", bytes: folder.bytes },
        provenance: [`bb thread storage root ${root}`],
        actions,
        disabledReason: rowBlock?.reason ?? null,
        threads, notes,
      },
    };
  });
}

export const threadStorageSource: ServerSource = {
  id: source,
  async inventory(ctx, scope): Promise<SourceInventory> {
    const started = ctx.now();
    const status = (state: SourceInventory["status"]["state"], text: string | null) => ({ source, state, message: text, durationMs: Math.max(0, ctx.now() - started) });
    const root = await storageRoot(ctx);
    if (!root) return { items: [], tools: [], status: status("unavailable", "bb reports no thread storage folder for this machine.") };
    const [state, listing] = await Promise.all([readState(ctx), folders(ctx, root, scope)]);
    const items = (await rows(ctx, state, root, listing.folders)).map(row => row.item);
    const problems = [listing.error, state.threadsComplete ? null : "Too many threads to read them all; some folders may show as unmatched."]
      .filter((problem): problem is string => problem !== null);
    return { items, tools: [], status: status(problems.length ? "partial" : "ok", problems.join(" ") || null) };
  },
  async plan(ctx, target: PlanTarget): Promise<PlanResult> {
    const refuse = (status: Refusal["status"], reason: string): PlanResult => ({ ok: false, refusal: { itemId: target.item.id, actionId: target.actionId, status, reason } });
    if (target.actionId !== "clear") return refuse("unsupported", `${target.actionId} is not available for thread storage.`);
    const root = await storageRoot(ctx);
    if (!root) return refuse("unavailable", "bb reports no thread storage folder for this machine.");
    const state = await readState(ctx);
    const listing = await folders(ctx, root, { keys: [target.item.key] });
    const [row] = await rows(ctx, state, root, listing.folders);
    if (!row?.thread) return refuse("changed", "The folder or its thread is gone.");
    if (row.block) return refuse(row.block.status, row.block.reason);
    // Storage & retention clears the folder bb assigns to the thread: `storageRootPath` is that
    // thread's own folder on the machine of its environment. It must be exactly this row's folder.
    const folder = row.item.paths[0]!;
    let location: { hostId: string; storageRootPath: string };
    try { location = await ctx.sdk.threads.storageLocation({ threadId: row.thread.id, signal: ctx.signal }); } catch (error) { return refuse("unavailable", `Could not read where bb keeps this thread's storage: ${message(error)}`); }
    if (location.hostId !== ctx.hostId) return refuse("unsupported", `bb keeps this thread's storage on machine ${location.hostId}, so Clear would not remove this folder.`);
    if (trim(location.storageRootPath) !== folder) return refuse("unsupported", `bb keeps this thread's storage at ${location.storageRootPath}, not ${folder}, so Clear would not remove this folder.`);
    const bytes = target.item.allocatedBytes ?? row.item.allocatedBytes;
    const contained = row.contained.map(environment => `${environment.path} (environment ${environment.id})`);
    return {
      ok: true,
      operation: {
        id: operationId(row.item.id, "clear"), itemId: row.item.id, source, actionId: "clear",
        title: `Clear storage of ${threadTitle(row.thread)}`,
        effects: [
          `Storage & retention clears archived thread ${row.thread.id}'s storage folder ${folder}, as bb storage clear-thread does: every saved file in it is deleted, small files included.`,
          "The conversation and uploaded attachments stay.",
          "It first stops processes whose working directory is inside the folder.",
          contained.length ? `It deletes the bb worktrees inside it first, as bb environment delete does, keeping their branches: ${contained.join(", ")}.` : "",
          "It refuses unless the thread is stopped and the machine is online. Disk Sweep never starts a Storage scan.",
        ].filter(Boolean).join(" "),
        steps: [{ type: "server", action: "clear-thread", target: { threadId: row.thread.id, hostId: ctx.hostId }, description: `bb--storage-retention RPC clearThread({"threadId":"${row.thread.id}"}), the call behind bb storage clear-thread --thread ${row.thread.id} --yes` }],
        gain: bytes === null ? { kind: "unknown", bytes: null } : { kind: "exact", bytes },
        measurePaths: [folder],
        extraConfirm: clearConfirm,
        fingerprint: JSON.stringify({
          threadId: row.thread.id, folder, archivedAt: row.thread.archivedAt, environmentId: row.thread.environmentId, storageHost: location.hostId,
          contained: row.contained.map(environment => environment.id).sort(),
        }),
      },
    };
  },
  async execute(ctx, operation: Operation) {
    const output: string[] = [];
    try {
      for (const step of operation.steps) {
        if (step.type !== "server") continue;
        if (step.action !== "clear-thread") return { status: "failed" as const, reason: `Unknown step ${step.action}`, output: "" };
        const result = await ctx.callPluginRpc(storagePluginId, "clearThread", { threadId: step.target.threadId });
        output.push(outputText(result));
      }
      return { status: "done" as const, reason: null, output: outputText(output.join("\n")) };
    } catch (error) {
      return { status: "failed" as const, reason: `Storage & retention could not clear it: ${message(error)}`, output: outputText(output.join("\n")) };
    } finally {
      forgetState(ctx);
    }
  },
};
