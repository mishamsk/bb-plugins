/**
 * Owner: A. Old Codex, VS Code server and Zed server releases: inventory and removal of releases
 * that are not current, not newest and not used by a running process. Removal is a `remove` step
 * (lead executes it on the host). Host side; see src/shared/source.ts.
 */
import type { HostSource } from "../../shared/source.ts";

export const versionsSource: HostSource = {
  id: "versions",
  async inventory() {
    return { items: [], tools: [], status: { source: "versions", state: "unavailable", message: "Not implemented yet", durationMs: 0 } };
  },
  async plan(_ctx, { item, actionId }) {
    return { ok: false, refusal: { itemId: item.id, actionId, status: "unsupported", reason: "Not implemented yet" } };
  },
};
