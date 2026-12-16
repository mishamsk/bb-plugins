import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Coordinator } from "./contract.ts";
import { mapLimit } from "./exec.ts";
import { classifyThread, isRunning, isUnread, type ClassifyExtra, type ThreadRow, type Workers } from "./model.ts";

type Sdk = BbPluginApi["sdk"];

const TEXT_KEYS = ["question", "title", "prompt", "message", "header", "reason", "description"];

/** Find the most human-readable text in a pending interaction's payload. */
export function summarizeInteraction(value: unknown, depth = 0): string | null {
  if (depth > 5 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = summarizeInteraction(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of TEXT_KEYS) {
    const text = record[key];
    if (typeof text === "string" && text.trim()) return text.trim().replace(/\s+/g, " ").slice(0, 240);
  }
  for (const key of ["payload", "questions", "subject", "request", "params"]) {
    const found = summarizeInteraction(record[key], depth + 1);
    if (found) return found;
  }
  return null;
}

async function listRows(sdk: Sdk, threadIds: string[], archived: boolean | undefined, signal: AbortSignal): Promise<ThreadRow[]> {
  const rows: ThreadRow[] = [];
  for (let start = 0; start < threadIds.length; start += 200) {
    const page = threadIds.slice(start, start + 200);
    const result = await sdk.threads.list({ threadIds: page, includeHidden: true, limit: page.length, ...(archived === undefined ? {} : { archived }), signal });
    rows.push(...(result as ThreadRow[]));
  }
  return rows;
}

/** bb omits archived parents from descendant listings but still returns their live
 * children. Only a confirmed archive lets us ignore a broken path. */
async function archivedParents(sdk: Sdk, roots: string[], rows: Map<string, ThreadRow>, signal: AbortSignal) {
  const known = new Set([...roots, ...rows.keys()]);
  const missing = new Set<string>();
  for (const { parentThreadId } of rows.values()) {
    if (parentThreadId && !known.has(parentThreadId)) missing.add(parentThreadId);
  }
  const archived = await listRows(sdk, [...missing], true, signal).catch(() => []);
  return new Set(archived.filter(row => Number.isFinite(row.archivedAt)).map(row => row.id));
}

/** Depth of the running count (pending input counts at every read depth): children, grandchildren and their children. */
export const WORKER_DEPTH = 3;
/** Descendants read per coordinator; with more, it shows only what its own row proves. */
export const WORKER_LIMIT = 200;

/**
 * What the descendants of each coordinator are doing: one `listDescendants` call per 200
 * coordinators, then one list call per 200 descendants. Hidden workers count; archived ones and
 * those below an archived thread do not. bb returns each whole tree, so the depth and the limit
 * apply afterwards. A coordinator whose descendants could not be read is missing from the result;
 * one with more than WORKER_LIMIT of them is reported as cut off.
 */
async function readWorkers(sdk: Sdk, coordinatorIds: string[], nowRows: Map<string, ThreadRow>, signal: AbortSignal): Promise<{ workers: Map<string, Workers>; cutOff: Set<string>; rows: Map<string, ThreadRow> }> {
  const workers = new Map<string, Workers>();
  const rows = new Map<string, ThreadRow>();
  const cutOff = new Set<string>();
  if (coordinatorIds.length === 0) return { workers, cutOff, rows };
  const descendants = new Map<string, string[]>();
  for (let start = 0; start < coordinatorIds.length; start += 200) {
    const page = coordinatorIds.slice(start, start + 200);
    const result = await sdk.threads.experimental_listDescendants({ threadIds: page, includeHidden: true, signal });
    for (const entry of result.threads) {
      if (entry.descendantIds.length > WORKER_LIMIT) cutOff.add(entry.threadId);
      descendants.set(entry.threadId, entry.descendantIds.slice(0, WORKER_LIMIT));
    }
  }
  const ids = [...new Set([...descendants.values()].flat())];
  if (ids.length > 0) for (const row of await listRows(sdk, ids, false, signal)) rows.set(row.id, row);
  const archived = await archivedParents(sdk, coordinatorIds, rows, signal);
  for (const id of coordinatorIds) {
    const below = descendants.get(id);
    // A coordinator listDescendants left out was deleted between the two reads.
    if (!below) continue;
    const state: Workers = { running: 0, waiting: [] };
    for (const childId of below) {
      const row = rows.get(childId);
      if (!row) { cutOff.add(id); continue; }
      const depth = depthBelow(row, id, rows, archived);
      if (depth === "archived") continue;
      if (depth === null) { cutOff.add(id); continue; }
      if (!nowRows.has(childId)) nowRows.set(childId, row);
      if (row.hasPendingInteraction) state.waiting.push({ threadId: row.id, title: row.title || row.titleFallback || null });
      else if (depth <= WORKER_DEPTH && isRunning(row)) state.running += 1;
    }
    workers.set(id, state);
  }
  return { workers, cutOff, rows };
}

/** Distance to the root, or a confirmed archive. A missing row or cycle is uncertain. */
function depthBelow(row: ThreadRow, root: string, rows: Map<string, ThreadRow>, archived: Set<string>): number | "archived" | null {
  let current: ThreadRow | undefined = row;
  for (let depth = 1; current && depth <= rows.size; depth++) {
    if (current.archivedAt !== null) return "archived";
    const parent: string | null | undefined = current.parentThreadId;
    if (parent === root) return depth;
    if (!parent) return null;
    if (archived.has(parent)) return "archived";
    current = rows.get(parent);
  }
  return null;
}

/**
 * Read the bb-side state of each coordinator thread: one list call for all of them (plus one for
 * archived threads the first call left out), what their descendant threads are doing, the pending
 * question of threads waiting for input, and the last output of idle threads with unread activity.
 */
export type CoordinatorReads = {
  coordinators: Map<string, Coordinator>;
  /** Independent of the single status on the coordinator chip. */
  workerWaits: Map<string, Workers["waiting"]>;
  /** Live roots and descendants with confirmed paths, before the wider inactivity read. */
  nowRows: Map<string, ThreadRow>;
  /** Known rows for the separate inactivity check. */
  rows: Map<string, ThreadRow>;
  /** Threads whose own state could not be read completely; their classification may be wrong. */
  partial: Set<string>;
  /** Threads whose workers could not all be read; they show only what their own row proves. */
  workersUnread: Set<string>;
};

export async function readCoordinators(sdk: Sdk, threadIds: readonly string[], signal: AbortSignal): Promise<CoordinatorReads> {
  const ids = [...new Set(threadIds)];
  const rows = new Map<string, ThreadRow>();
  const nowRows = new Map<string, ThreadRow>();
  const partial = new Set<string>();
  const workersUnread = new Set<string>();
  if (ids.length === 0) return { coordinators: new Map(), partial, workersUnread, workerWaits: new Map(), nowRows, rows };
  for (const row of await listRows(sdk, ids, undefined, signal)) rows.set(row.id, row);
  const missing = ids.filter(id => !rows.has(id));
  // When the archived lookup fails, a thread that is still missing is unknown, not a broken link.
  let archivedRead = true;
  if (missing.length > 0) {
    const archived = await listRows(sdk, missing, true, signal).catch(() => { archivedRead = false; return []; });
    for (const row of archived) rows.set(row.id, row);
  }
  const live = ids.filter(id => rows.get(id)?.archivedAt === null);
  for (const id of live) nowRows.set(id, rows.get(id)!);
  const { workers, cutOff, rows: workerRows } = await readWorkers(sdk, live, nowRows, signal)
    .catch((): Awaited<ReturnType<typeof readWorkers>> => ({ workers: new Map(), cutOff: new Set(), rows: new Map() }));
  const workerWaits = new Map<string, Workers["waiting"]>();
  for (const [id, state] of workers) if (state.waiting.length) workerWaits.set(id, state.waiting);
  const entries = await mapLimit(ids, 4, async (id): Promise<readonly [string, Coordinator]> => {
    const row = rows.get(id);
    if (!row && !archivedRead) {
      partial.add(id);
      return [id, { threadId: id, title: null, status: "unknown", detail: null }];
    }
    const failed = () => { partial.add(id); return null; };
    const extra: ClassifyExtra = {};
    if (row && row.archivedAt === null) {
      // Even when the chip is certain, other workers may also be waiting.
      extra.workers = cutOff.has(id) ? null : workers.get(id) ?? null;
      if (!extra.workers) workersUnread.add(id);
    }
    if (row && row.archivedAt === null && row.hasPendingInteraction) {
      extra.pending = await sdk.threads.interactions.list({ threadId: id, signal }).then(summarizeInteraction, failed);
    } else if (row && row.archivedAt === null && row.status === "idle" && isUnread(row)) {
      extra.output = await sdk.threads.output({ threadId: id, signal })
        .then(result => (result as { output?: string | null }).output ?? null, failed);
      extra.outputUnread = partial.has(id);
    }
    return [id, classifyThread(id, row, extra)] as const;
  });
  return { coordinators: new Map(entries), partial, workersUnread, workerWaits, nowRows, rows: new Map([...workerRows, ...rows]) };
}

/** Only expand a single, known parent of all linked Now coordinators. Reuse the
 * worker reads, fetching extra siblings and deeper descendants in batches. */
export async function readOwnerTree(sdk: Sdk, ids: string[], known: Map<string, ThreadRow>, signal: AbortSignal, refs: ReadonlySet<string> = new Set()) {
  if (!ids.length) return null;
  const root = known.get(ids[0]!)?.parentThreadId;
  if (!root || ids.some(id => known.get(id)?.parentThreadId !== root || known.get(id)?.archivedAt !== null)) return null;

  const result = await sdk.threads.experimental_listDescendants({ threadIds: [root], includeHidden: true, signal });
  const below = result.threads.find(entry => entry.threadId === root)?.descendantIds;
  if (!below) throw new Error("Missing thread tree");
  const members = new Set(below);
  if ([...known.keys()].some(id => !members.has(id))) throw new Error("Incomplete thread tree");
  const extra = await listRows(sdk, below.filter(id => !known.has(id)), false, signal);
  const rows = new Map(known);
  for (const row of extra) rows.set(row.id, row);
  const archived = await archivedParents(sdk, [root], rows, signal);
  const live = new Map<string, ThreadRow>();
  for (const id of members) {
    const row = rows.get(id);
    if (!row) throw new Error("Missing thread");
    const depth = depthBelow(row, root, rows, archived);
    if (depth === null) throw new Error("Incomplete thread ancestry");
    if (depth !== "archived") live.set(id, row);
  }

  // A visible item still covers its ancestors after its worker or an intermediate
  // thread is archived. Only look up refs absent from the live tree.
  const covered = new Set(refs);
  const missing = [...refs].filter(id => !live.has(id));
  for (let start = 0; start < missing.length; start += 200) {
    const threadIds = missing.slice(start, start + 200);
    const ancestors = await sdk.threads.experimental_listAncestors({ threadIds, signal });
    const found = new Set(ancestors.threads.map(entry => entry.threadId));
    if (threadIds.some(id => !found.has(id))) throw new Error("Incomplete coverage ancestry");
    for (const { ancestorIds } of ancestors.threads) {
      for (const id of ancestorIds) if (live.has(id)) covered.add(id);
    }
  }
  return { root, rows: live, covered };
}
