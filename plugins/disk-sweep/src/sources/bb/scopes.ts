/**
 * Owner: B. The three archived shortcuts for the page: archived worktrees only, archived thread
 * storage only, or both. Each returns selections for the eligible rows of a report and counts the
 * archived rows it leaves out, with their reasons. Both is the union of the two; neither scope
 * adds anything the other blocks. gt Worktrees decisions are never bulk-selected.
 */
import type { Item, Selection } from "../../shared/model.ts";
import { worktreeGroup } from "./worktrees.ts";
import { storageGroup } from "./storage.ts";

export type ArchivedScope = "worktrees" | "storage" | "both";
export type ScopeSelection = {
  selections: Selection[];
  /** Archived rows in scope that cannot be selected, with the reason shown on the row. */
  blocked: { itemId: string; reason: string }[];
};

const allArchived = (item: Item) => item.threads.length > 0 && item.threads.every(thread => thread.archived);

function pick(items: readonly Item[], group: string, actionId: string, archived: (item: Item) => boolean): ScopeSelection {
  const result: ScopeSelection = { selections: [], blocked: [] };
  for (const item of items) {
    if (item.group !== group || !archived(item)) continue;
    const action = item.actions.find(candidate => candidate.id === actionId);
    const reason = item.disabledReason ?? action?.disabledReason ?? (action ? null : "No action available.");
    if (reason) result.blocked.push({ itemId: item.id, reason });
    else result.selections.push({ itemId: item.id, actionId });
  }
  return result;
}

/** Archived worktrees: every linked thread archived. Archived storage: the owning thread archived. */
export function archivedSelection(items: readonly Item[], scope: ArchivedScope): ScopeSelection {
  const worktrees = scope === "storage" ? null : pick(items.filter(item => item.source === "worktrees"), worktreeGroup, "remove", allArchived);
  const storage = scope === "worktrees" ? null : pick(items.filter(item => item.source === "thread-storage"), storageGroup, "clear",
    item => item.threads.some(thread => thread.relation === "storage" && thread.archived));
  return {
    selections: [...worktrees?.selections ?? [], ...storage?.selections ?? []],
    blocked: [...worktrees?.blocked ?? [], ...storage?.blocked ?? []],
  };
}
