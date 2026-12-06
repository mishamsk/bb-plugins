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

/** How far below a coordinator a worker may sit: children, grandchildren and their children. */
export const WORKER_DEPTH = 3;
/** Descendants read per coordinator, children first; more than this leaves an idle coordinator unknown. */
export const WORKER_LIMIT = 200;

/**
 * What the descendants of each coordinator are doing: one `listDescendants` call per 200
 * coordinators, then one list call per 200 descendants. Hidden workers count; archived ones and
 * those below an archived thread do not. bb returns each whole tree, so the depth and the limit
 * apply afterwards. A coordinator whose descendants could not be read is missing from the result;
 * one with more than WORKER_LIMIT of them is reported as cut off.
 */
async function readWorkers(sdk: Sdk, coordinatorIds: string[], signal: AbortSignal): Promise<{ workers: Map<string, Workers>; cutOff: Set<string> }> {
  const workers = new Map<string, Workers>();
  const cutOff = new Set<string>();
  if (coordinatorIds.length === 0) return { workers, cutOff };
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
  const rows = new Map<string, ThreadRow>();
  if (ids.length > 0) for (const row of await listRows(sdk, ids, false, signal)) rows.set(row.id, row);
  for (const id of coordinatorIds) {
    const below = descendants.get(id);
    // A coordinator listDescendants left out was deleted between the two reads.
    if (!below) continue;
    const state: Workers = { running: 0, waiting: [] };
    for (const childId of below) {
      const row = rows.get(childId);
      if (!row || row.archivedAt !== null || depthBelow(row, id, rows) === null) continue;
      if (row.hasPendingInteraction) state.waiting.push({ threadId: row.id, title: row.title || row.titleFallback || null });
      else if (isRunning(row)) state.running += 1;
    }
    workers.set(id, state);
  }
  return { workers, cutOff };
}

/** Levels from `ancestorId` down to `row`, or null past WORKER_DEPTH or through a thread that was not read. */
function depthBelow(row: ThreadRow, ancestorId: string, rows: Map<string, ThreadRow>): number | null {
  let current: ThreadRow | undefined = row;
  for (let depth = 1; depth <= WORKER_DEPTH; depth++) {
    const parent: string | null | undefined = current.parentThreadId;
    if (parent === ancestorId) return depth;
    current = parent ? rows.get(parent) : undefined;
    if (!current || current.archivedAt !== null) return null;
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
  /** Threads whose own state could not be read completely; their classification may be wrong. */
  partial: Set<string>;
  /** Threads whose workers could not all be read; they show only what their own row proves. */
  workersUnread: Set<string>;
};

export async function readCoordinators(sdk: Sdk, threadIds: readonly string[], signal: AbortSignal): Promise<CoordinatorReads> {
  const ids = [...new Set(threadIds)];
  const rows = new Map<string, ThreadRow>();
  const partial = new Set<string>();
  const workersUnread = new Set<string>();
  if (ids.length === 0) return { coordinators: new Map(), partial, workersUnread };
  for (const row of await listRows(sdk, ids, undefined, signal)) rows.set(row.id, row);
  const missing = ids.filter(id => !rows.has(id));
  // When the archived lookup fails, a thread that is still missing is unknown, not a broken link.
  let archivedRead = true;
  if (missing.length > 0) {
    const archived = await listRows(sdk, missing, true, signal).catch(() => { archivedRead = false; return []; });
    for (const row of archived) rows.set(row.id, row);
  }
  const live = ids.filter(id => rows.get(id)?.archivedAt === null);
  const { workers, cutOff } = await readWorkers(sdk, live, signal)
    .catch((): Awaited<ReturnType<typeof readWorkers>> => ({ workers: new Map(), cutOff: new Set() }));
  const entries = await mapLimit(ids, 4, async (id): Promise<readonly [string, Coordinator]> => {
    const row = rows.get(id);
    if (!row && !archivedRead) {
      partial.add(id);
      return [id, { threadId: id, title: null, status: "unknown", detail: null }];
    }
    const failed = () => { partial.add(id); return null; };
    const extra: ClassifyExtra = {};
    if (row && row.archivedAt === null) {
      // Unread or cut-off workers leave the coordinator uncertain unless its own pending question
      // or failure, which no worker outranks, decides it.
      extra.workers = workers.get(id) ?? null;
      const ownDecides = row.hasPendingInteraction || row.status === "error" || row.runtime.displayStatus === "error";
      if ((!extra.workers || cutOff.has(id)) && !ownDecides) workersUnread.add(id);
      if (cutOff.has(id) && extra.workers && extra.workers.running === 0 && extra.workers.waiting.length === 0) extra.workers = null;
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
  return { coordinators: new Map(entries), partial, workersUnread };
}
