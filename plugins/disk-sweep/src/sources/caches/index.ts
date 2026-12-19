/**
 * Owner: A. Cache tools inventory and actions: npm (_cacache only), pnpm store prune, uv cache prune,
 * ccache age eviction, Go build cache age trim, local Docker build cache, brew cleanup, mise prune.
 * Host side. Tools come from `ctx.tools` (shell environment + per-machine overrides); a missing or
 * disabled tool yields no items. See src/shared/source.ts for the contract.
 */
import type { HostSource } from "../../shared/source.ts";

export const cachesSource: HostSource = {
  id: "caches",
  async inventory() {
    return { items: [], tools: [], status: { source: "caches", state: "unavailable", message: "Not implemented yet", durationMs: 0 } };
  },
  async plan(_ctx, { item, actionId }) {
    return { ok: false, refusal: { itemId: item.id, actionId, status: "unsupported", reason: "Not implemented yet" } };
  },
};
