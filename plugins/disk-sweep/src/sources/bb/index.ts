/**
 * Owner: B. bb worktrees and thread storage on the chosen machine, server side.
 * - Worktrees (`worktrees.ts`): every worktree environment on the host with all linked threads
 *   (primary and secondary links, archived and hidden included), plus gt Worktrees' pending
 *   decisions (`pendingItems` / `resolvePendingItem` via `ctx.callPluginRpc`).
 * - Thread storage (`storage.ts`): direct children of the host's thread storage root matched to
 *   threads by id, cleared through Storage & retention's `clearThread`.
 * The page's archived shortcuts live in ui/logic.ts.
 * See src/shared/source.ts.
 */
export { worktreesSource, worktreeGroup, heldWorktreeGroup, gtPendingGroup } from "./worktrees.ts";
export { threadStorageSource, storageGroup } from "./storage.ts";
