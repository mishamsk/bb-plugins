import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Coordinator } from "./contract.ts";
import { mapLimit } from "./exec.ts";
import { classifyThread, isUnread, type ThreadRow } from "./model.ts";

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

/**
 * Read the bb-side state of each coordinator thread: one list call for all of them (plus one for
 * archived threads the first call left out), the pending question of threads waiting for input,
 * and the last output of idle threads with unread activity.
 */
export type CoordinatorReads = {
  coordinators: Map<string, Coordinator>;
  /** Threads whose state could not be read completely; their classification may be wrong. */
  partial: Set<string>;
};

export async function readCoordinators(sdk: Sdk, threadIds: readonly string[], signal: AbortSignal): Promise<CoordinatorReads> {
  const ids = [...new Set(threadIds)];
  const rows = new Map<string, ThreadRow>();
  const partial = new Set<string>();
  if (ids.length === 0) return { coordinators: new Map(), partial };
  for (const row of await listRows(sdk, ids, undefined, signal)) rows.set(row.id, row);
  const missing = ids.filter(id => !rows.has(id));
  // When the archived lookup fails, a thread that is still missing is unknown, not a broken link.
  let archivedRead = true;
  if (missing.length > 0) {
    const archived = await listRows(sdk, missing, true, signal).catch(() => { archivedRead = false; return []; });
    for (const row of archived) rows.set(row.id, row);
  }
  const entries = await mapLimit(ids, 4, async (id): Promise<readonly [string, Coordinator]> => {
    const row = rows.get(id);
    if (!row && !archivedRead) {
      partial.add(id);
      return [id, { threadId: id, title: null, status: "unknown", detail: null }];
    }
    const failed = () => { partial.add(id); return null; };
    const extra: { pending?: string | null; output?: string | null } = {};
    if (row && row.archivedAt === null && row.hasPendingInteraction) {
      extra.pending = await sdk.threads.interactions.list({ threadId: id, signal }).then(summarizeInteraction, failed);
    } else if (row && row.archivedAt === null && row.status === "idle" && isUnread(row)) {
      extra.output = await sdk.threads.output({ threadId: id, signal })
        .then(result => (result as { output?: string | null }).output ?? null, failed);
    }
    return [id, classifyThread(id, row, extra)] as const;
  });
  return { coordinators: new Map(entries), partial };
}
