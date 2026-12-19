/**
 * Owner: B. bb worktrees and thread storage on the chosen machine, server side.
 * - Worktrees: every environment on the host with all linked threads (primary and secondary links)
 *   and archive state, plus gt Worktrees' pending items (`pendingItems` / `resolvePendingItem`
 *   in plugins/gt-worktrees/contract.ts, via `ctx.callPluginRpc`).
 * - Thread storage: direct children of the host's thread storage root matched to threads by id.
 *   Removing a folder is a `remove` step that lead runs on the host after B's `execute`.
 * See src/shared/source.ts.
 */
import type { ServerSource } from "../../shared/source.ts";

function stub(id: "worktrees" | "thread-storage"): ServerSource {
  return {
    id,
    async inventory() {
      return { items: [], tools: [], status: { source: id, state: "unavailable", message: "Not implemented yet", durationMs: 0 } };
    },
    async plan(_ctx, { item, actionId }) {
      return { ok: false, refusal: { itemId: item.id, actionId, status: "unsupported", reason: "Not implemented yet" } };
    },
    async execute() {
      return { status: "skipped", reason: "Not implemented yet", output: "" };
    },
  };
}

export const worktreesSource = stub("worktrees");
export const threadStorageSource = stub("thread-storage");
