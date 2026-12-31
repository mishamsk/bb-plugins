/**
 * Owner: B. Thread storage on the chosen machine, server side.
 *
 * Rows are the direct child folders of the machine's thread storage root, matched to threads by
 * id (archived and hidden included). `clear` removes one archived thread's storage through
 * Storage & retention's `clearThread` (the same as `bb storage clear-thread`), never by deleting
 * files here and never with a Storage rescan. `clear-idle` does the same for an open thread that is
 * stopped, as its own action so bulk selection never picks it. Working or queued threads, threads without an environment,
 * storage bb places in another folder or on another machine, and any bb worktree inside the folder
 * block it: remove such a worktree from the worktree list first, so a clear never widens to it.
 *
 * Leftovers are the exception: a `thr_` folder without a thread, and a `.bb-trash-thr_` folder of a
 * delete that bb did not finish. bb no longer tracks them, so `remove-orphan` and `remove-trash`
 * remove that one folder on the machine, each only by its own row. bb's lists must be complete, bb
 * must answer that the thread does not exist, no bb worktree may be inside, and the machine must
 * find the same unused folder of this user as in the dry run.
 *
 * `execute` reads bb again, re-derives the operation and checks the machine and folder right before
 * the call.
 */
import { z } from "zod";
import type { FolderCheck } from "../../shared/contract.ts";
import { canonicalJson } from "../../shared/digest.ts";
import { itemId, operationId, type ActionOffer, type DraftOperation, type Item, type Operation, type Refusal } from "../../shared/model.ts";
import type { PlanResult, PlanTarget, Scope, ServerContext, ServerSource, SourceInventory } from "../../shared/source.ts";
import {
  busyStatus, environmentPaths, forgetState, message, outputText, readState, storagePluginId, threadLink, threadNotes, threadTitle,
  type BbEnvironment, type BbState, type BbThread,
} from "./read.ts";

const source = "thread-storage" as const;
export const storageGroup = "thread-storage";
const actionIds = { archived: "clear", idle: "clear-idle" } as const;
const leftoverIds = { orphan: "remove-orphan", trash: "remove-trash" } as const;
const trashRestMs = 60 * 60_000;
const idleConfirm = "This thread is still open. If it continues, or other threads read its files, it will not find them. ";
const clearConfirm = "Saved files in this thread's storage may be the only copy and cannot be restored. The conversation and uploaded attachments stay.";

type Block = { status: Refusal["status"]; reason: string };
type Folder = { name: string; path: string; bytes: number | null };
type Leftover = { kind: keyof typeof leftoverIds; threadId: string };
type Row = { item: Item; thread: BbThread | null; leftover: Leftover | null; contained: BbEnvironment[]; block: Block | null };
const clearResultSchema = z.object({ ok: z.literal(true) }).passthrough();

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
    return { folders: sizes.filter(size => size.bytes !== null && !size.missing).map(size => ({ name: size.id, path: `${root}/${size.id}`, bytes: size.bytes })), error: null };
  }
  const listing = await ctx.host.sizeChildren(root);
  if (!listing.exists) return { folders: [], error: listing.error };
  return { folders: listing.children.filter(child => child.directory && segment(child.name)).map(child => ({ name: child.name, path: child.path, bytes: child.bytes })), error: listing.error };
}

type StopState = { archivedAt: number | null; status: BbThread["status"]; queuedWork: BbThread["queuedWork"]; background: number };
const stopState = (thread: BbThread): StopState => ({
  archivedAt: thread.archivedAt, status: thread.status, queuedWork: thread.queuedWork,
  background: (thread.activity?.activeBackgroundAgentCount ?? 0) + (thread.activity?.activeBackgroundCommandCount ?? 0) + (thread.activity?.activeWorkflowCount ?? 0),
});

/** An archived thread must not be busy. An open one must be plainly idle: no error state, nothing queued and nothing in the background. */
function stoppedBlock(thread: StopState): Block | null {
  const busy = busyStatus(thread);
  if (busy) return { status: "busy", reason: `The thread is still ${busy}.` };
  if (thread.archivedAt !== null) return null;
  if (thread.status !== "idle") return { status: "unavailable", reason: `The thread is not archived and its state is ${thread.status}. Only idle or archived threads can be cleared.` };
  if (thread.queuedWork !== "none") return { status: "unavailable", reason: `The thread is not archived and has a queued message (${thread.queuedWork}).` };
  if (thread.background > 0) return { status: "busy", reason: "The thread is not archived and still runs background work." };
  return null;
}

const offerOf = (thread: BbThread) => thread.archivedAt === null
  ? { id: actionIds.idle, label: "Clear idle thread's storage", confirm: idleConfirm + clearConfirm }
  : { id: actionIds.archived, label: "Clear thread storage", confirm: clearConfirm };

function block(thread: BbThread, folder: string, contained: readonly BbEnvironment[], state: BbState): Block | null {
  const stopped = stoppedBlock(stopState(thread));
  if (stopped) return stopped;
  // Without an environment bb cannot say which machine holds the storage, and Storage & retention
  // would pick one from its own last scan; that cannot be bound to this folder.
  if (thread.environmentId === null) return { status: "unsupported", reason: "The thread has no environment, so bb cannot confirm this machine holds its storage. Clear it from Storage & retention." };
  // Storage & retention would delete such an environment first, with the provider's own branch and
  // checkout effects; review and remove it on its own row instead.
  if (contained.length) return { status: "unavailable", reason: `Contains bb worktree ${contained.map(environment => environmentPaths(environment).find(path => inside(path, folder)) ?? environment.id).join(", ")}. Remove it from the worktree list first.` };
  if (!state.threadsComplete) return { status: "unavailable", reason: "bb has more threads than Disk Sweep reads, so this folder's links may be incomplete." };
  return null;
}

/** Only bb's own names: a thread id, or the name bb gives a storage folder while it deletes it. */
function leftoverOf(name: string): Leftover | null {
  const match = /^(?:(thr_[a-z0-9]+)|\.bb-trash-(thr_[a-z0-9]+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(name);
  return match?.[1] ? { kind: "orphan", threadId: match[1] } : match?.[2] ? { kind: "trash", threadId: match[2] } : null;
}

const leftoverOffer = {
  orphan: { label: "Remove orphaned folder", confirm: "bb has no thread for this folder. Its files may be the only copy and cannot be restored." },
  trash: { label: "Remove trash folder", confirm: "bb started to delete this folder and did not finish. What is left cannot be restored." },
} as const;

/** `check` is what the machine just read about the folder. */
function leftoverBlock(leftover: Leftover, folder: string, contained: readonly BbEnvironment[], state: BbState, check: FolderCheck | undefined, now: number): Block | null {
  const stop = (reason: string): Block => ({ status: "unavailable", reason });
  if (!state.threadsComplete || !state.environmentsComplete) return stop("bb has more threads or environments than Disk Sweep reads, so it cannot tell that nothing needs this folder.");
  const [environment] = contained;
  if (environment) return stop(`Contains bb worktree ${environmentPaths(environment).find(path => inside(path, folder)) ?? environment.id}. Remove it from the worktree list first.`);
  if (!check) return stop("The machine could not check this folder.");
  if (check.problem) return stop(`${check.problem}.`);
  if (!check.identity || check.changedAt === null) return stop("The machine could not check this folder.");
  if (leftover.kind === "trash" && now - check.changedAt < trashRestMs) return stop("It changed in the last hour, so bb may still be deleting it.");
  return null;
}

/** Read-only checks on the machine for the folders bb no longer tracks. */
async function checkLeftovers(ctx: ServerContext, state: BbState, list: readonly Folder[]): Promise<Map<string, FolderCheck>> {
  const paths = list.filter(folder => !state.threads.has(folder.name) && leftoverOf(folder.name)).map(folder => folder.path);
  if (paths.length === 0 || !ctx.host.inspectFolders) return new Map();
  return new Map((await ctx.host.inspectFolders(paths).catch(() => [])).map(check => [check.path, check]));
}

function rows(state: BbState, root: string, list: readonly Folder[], checks: ReadonlyMap<string, FolderCheck>, now: number): Row[] {
  return list.map(folder => {
    const thread = state.threads.get(folder.name) ?? null;
    const leftover = thread ? null : leftoverOf(folder.name);
    // Main and extra folders of every environment, live ones included.
    const contained = state.environments.filter(environment => environmentPaths(environment).some(path => inside(path, folder.path)));
    const notes: string[] = [];
    const threads = thread ? [threadLink(thread, "storage")] : [];
    if (thread) {
      notes.push(...threadNotes(thread));
      if (thread.archivedAt !== null) notes.push(`Archived ${new Date(thread.archivedAt).toISOString()}.`);
    }
    for (const environment of contained) {
      notes.push(`Contains bb worktree ${environment.path} (environment ${environment.id}).`);
      for (const link of state.links.get(environment.id) ?? []) {
        if (!threads.some(existing => existing.threadId === link.thread.id && existing.relation === link.relation)) threads.push(threadLink(link.thread, link.relation));
      }
    }
    if (leftover) notes.push(leftover.kind === "orphan" ? "No bb thread has this id." : `bb was deleting the storage of ${leftover.threadId} and did not finish.`);
    const rowBlock: Block | null = thread ? block(thread, folder.path, contained, state)
      : leftover ? leftoverBlock(leftover, folder.path, contained, state, checks.get(folder.path), now)
      : { status: "unsupported", reason: "Not named like a bb thread folder, so Disk Sweep leaves it alone." };
    const offer = thread ? offerOf(thread) : leftover ? { id: leftoverIds[leftover.kind], ...leftoverOffer[leftover.kind] } : null;
    const actions: ActionOffer[] = offer ? [{ id: offer.id, label: offer.label, mode: "apply", extraConfirm: offer.confirm, disabledReason: rowBlock?.reason ?? null, ...leftover ? { individual: true } : {} }] : [];
    return {
      thread, leftover, contained, block: rowBlock,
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

type Derived = { ok: true; operation: DraftOperation } | { ok: false; status: Refusal["status"]; reason: string };

/** The exact clear for one folder from the given bb state, bound to this machine and folder. */
async function derive(ctx: ServerContext, state: BbState, key: string, actionId: string, allocatedBytes: number | null): Promise<Derived> {
  const refuse = (status: Refusal["status"], reason: string): Derived => ({ ok: false, status, reason });
  const root = await storageRoot(ctx);
  if (!root) return refuse("unavailable", "bb reports no thread storage folder for this machine.");
  const { folders: list } = await folders(ctx, root, { keys: [key] });
  const checks = await checkLeftovers(ctx, state, list);
  const [row] = rows(state, root, list, checks, ctx.now());
  if (row?.leftover) return deriveLeftover(ctx, root, row, row.leftover, checks.get(row.item.paths[0]!), actionId, allocatedBytes);
  if (!row?.thread) return refuse("changed", "The folder or its thread is gone.");
  if (row.block) return refuse(row.block.status, row.block.reason);
  const offer = offerOf(row.thread);
  if (offer.id !== actionId) return refuse("changed", `The thread was ${offer.id === actionIds.idle ? "unarchived" : "archived"} since. Scan and review again.`);
  // Storage & retention clears the folder bb assigns to the thread: `storageRootPath` is that
  // thread's own folder on the machine of its environment. It must be exactly this row's folder.
  const folder = row.item.paths[0]!;
  let location: { hostId: string; storageRootPath: string };
  try { location = await ctx.sdk.threads.storageLocation({ threadId: row.thread.id, signal: ctx.signal }); } catch (error) { return refuse("unavailable", `Could not read where bb keeps this thread's storage: ${message(error)}`); }
  if (location.hostId !== ctx.hostId) return refuse("unsupported", `bb keeps this thread's storage on machine ${location.hostId}, so Clear would not remove this folder.`);
  if (trim(location.storageRootPath) !== folder) return refuse("unsupported", `bb keeps this thread's storage at ${location.storageRootPath}, not ${folder}, so Clear would not remove this folder.`);
  const bytes = allocatedBytes ?? row.item.allocatedBytes;
  return {
    ok: true,
    operation: {
      id: operationId(row.item.id, actionId), itemId: row.item.id, source, actionId,
      title: `Clear storage of ${threadTitle(row.thread)}`,
      effects: [
        `Storage & retention clears ${row.thread.archivedAt === null ? "idle" : "archived"} thread ${row.thread.id}'s storage folder ${folder}, as bb storage clear-thread does: every saved file in it is deleted, small files included, and an empty folder is left.`,
        "The conversation and uploaded attachments stay.",
        "It first stops processes whose working directory is inside the folder.",
        "It refuses unless the thread is stopped and the machine is online. Disk Sweep never starts a Storage scan.",
      ].join(" "),
      steps: [{ type: "server", action: "clear-thread", target: { threadId: row.thread.id, hostId: ctx.hostId }, description: `bb--storage-retention RPC clearThread({"threadId":"${row.thread.id}"}), the call behind bb storage clear-thread --thread ${row.thread.id} --yes` }],
      gain: bytes === null ? { kind: "unknown", bytes: null } : { kind: "exact", bytes },
      measurePaths: [folder],
      extraConfirm: offer.confirm,
      fingerprint: canonicalJson({ threadId: row.thread.id, folder, archivedAt: row.thread.archivedAt, environmentId: row.thread.environmentId, storageHost: location.hostId }),
    },
  };
}

/** The removal of exactly one leftover folder, bound to the folder the machine just checked. */
async function deriveLeftover(ctx: ServerContext, root: string, row: Row, leftover: Leftover, check: FolderCheck | undefined, actionId: string, allocatedBytes: number | null): Promise<Derived> {
  const refuse = (status: Refusal["status"], reason: string): Derived => ({ ok: false, status, reason });
  if (leftoverIds[leftover.kind] !== actionId) return refuse("changed", "The thread of this folder is gone. Scan and review again.");
  if (row.block) return refuse(row.block.status, row.block.reason);
  const [folder] = row.item.paths;
  const identity = check?.identity;
  if (!folder || !identity) return refuse("unavailable", "The machine could not check this folder.");
  if (leftover.kind === "orphan") {
    // The list can miss a thread. Only bb's own "no such thread" answer counts, no other error.
    try {
      await ctx.sdk.threads.get({ threadId: leftover.threadId, signal: ctx.signal });
      return refuse("unavailable", "bb still knows this thread.");
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== "thread_not_found") return refuse("unavailable", `bb could not confirm that the thread is gone: ${message(error)}`);
    }
  }
  const { label, confirm } = leftoverOffer[leftover.kind];
  const bytes = allocatedBytes ?? row.item.allocatedBytes;
  return { ok: true, operation: {
    id: operationId(row.item.id, actionId), itemId: row.item.id, source, actionId,
    title: `${label} ${row.item.key}`,
    effects: `Removes only ${folder} and everything in it, any Git repository included. Threads, conversations and the other storage folders stay. No process is stopped.`,
    steps: [{ type: "remove", root, paths: [folder], identities: [identity], unlock: true }],
    gain: bytes === null ? { kind: "unknown", bytes: null } : { kind: "exact", bytes },
    measurePaths: [folder], extraConfirm: confirm,
    fingerprint: canonicalJson({ folder, identity, kind: leftover.kind }),
  } };
}

export const threadStorageSource: ServerSource = {
  id: source,
  async inventory(ctx, scope): Promise<SourceInventory> {
    const started = ctx.now();
    const status = (state: SourceInventory["status"]["state"], text: string | null) => ({ source, state, message: text, durationMs: Math.max(0, ctx.now() - started) });
    const root = await storageRoot(ctx);
    if (!root) return { items: [], tools: [], status: status("unavailable", "bb reports no thread storage folder for this machine.") };
    const [state, listing] = await Promise.all([readState(ctx), folders(ctx, root, scope)]);
    const items = rows(state, root, listing.folders, await checkLeftovers(ctx, state, listing.folders), ctx.now()).map(row => row.item);
    const problems = [listing.error, state.threadsComplete ? null : "bb has more threads than Disk Sweep reads; some folders may show as unmatched and clearing is blocked."]
      .filter((problem): problem is string => problem !== null);
    return { items, tools: [], status: status(problems.length ? "partial" : "ok", problems.join(" ") || null) };
  },
  async plan(ctx, target: PlanTarget): Promise<PlanResult> {
    if (![...Object.values(actionIds), ...Object.values(leftoverIds)].some(id => id === target.actionId)) return { ok: false, refusal: { itemId: target.item.id, actionId: target.actionId, status: "unsupported", reason: `${target.actionId} is not available for thread storage.` } };
    const derived = await derive(ctx, await readState(ctx), target.item.key, target.actionId, target.item.allocatedBytes);
    return derived.ok ? derived : { ok: false, refusal: { itemId: target.item.id, actionId: target.actionId, status: derived.status, reason: derived.reason } };
  },
  async execute(ctx, operation: Operation) {
    const output: string[] = [];
    try {
      // Read bb again right before the call: the reviewed clear must still be the exact one, here.
      const fresh = await derive(ctx, await readState(ctx, true), operation.itemId.slice(source.length + 1), operation.actionId, null);
      if (!fresh.ok) return { status: "skipped" as const, reason: fresh.reason, output: "" };
      if (fresh.operation.fingerprint !== operation.fingerprint || canonicalJson(fresh.operation.steps) !== canonicalJson(operation.steps)) {
        return { status: "skipped" as const, reason: "It changed since the dry run.", output: "" };
      }
      for (const step of operation.steps) {
        if (step.type !== "server") continue;
        if (step.action !== "clear-thread") return { status: "failed" as const, reason: `Unknown step ${step.action}`, output: "" };
        if (step.target.hostId !== ctx.hostId) return { status: "skipped" as const, reason: `It belongs to machine ${step.target.hostId}, not ${ctx.hostId}.`, output: "" };
        // Reading every thread takes a while: ask bb for this one again, right before the call.
        // This read reports its queue as a count. Archived threads keep the check above.
        const now = await ctx.sdk.threads.get({ threadId: step.target.threadId!, signal: ctx.signal });
        const stopped = stoppedBlock({ archivedAt: now.archivedAt, status: now.status, queuedWork: "none", background: now.activeBackgroundAgentCount ?? 0 });
        if (stopped) return { status: "skipped" as const, reason: stopped.reason, output: "" };
        if (now.archivedAt === null && now.queuedMessageCount > 0) return { status: "skipped" as const, reason: "The thread is not archived and has a queued message.", output: "" };
        if ((now.archivedAt === null) !== (operation.actionId === actionIds.idle)) return { status: "skipped" as const, reason: "The thread's archive state changed since the dry run.", output: "" };
        clearResultSchema.parse(await ctx.callPluginRpc(storagePluginId, "clearThread", { threadId: step.target.threadId }));
        output.push(`Storage & retention cleared the storage of thread ${step.target.threadId}.`);
      }
      return { status: "done" as const, reason: null, output: outputText(output.join("\n")) };
    } catch (error) {
      return { status: "failed" as const, reason: `Storage & retention could not clear it: ${message(error)}`, output: outputText(output.join("\n")) };
    } finally {
      forgetState(ctx);
    }
  },
};
