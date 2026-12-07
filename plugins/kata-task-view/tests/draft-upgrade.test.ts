import { test } from "node:test";
import assert from "node:assert/strict";

test("drafts written before annotations (store @1) carry over to the @2 store when it loads", async () => {
  // A page where an older bundle holds the drafts: one being written, one whose send was in flight.
  const draft = (body: string, requestId: string, sent: string) => ({ body, requestId, sent, scope: "scope-a", reconcile: null, target: { round: 2, question: "Ship it?" }, priorRequestIds: ["id-0"] });
  const older = { listeners: new Set(), entries: new Map<string, unknown>([
    ["plans#u1", { draft: draft("B, but later", "id-1", "never"), busy: null, result: null }],
    ["plans#u2", { draft: draft("A", "id-2", "never"), busy: "reply", result: null }],
  ]) };
  (globalThis as Record<symbol, unknown>)[Symbol.for("bb-kata-decision-card/writes@1")] = older;
  const { readWriteEntry, sendBlock, draftText } = await import("../ui/draft.ts");

  // The draft loads as it was, with no notes, under the same request ids and binding.
  const kept = readWriteEntry("plans#u1");
  assert.deepEqual(kept.draft, { ...draft("B, but later", "id-1", "never"), annotations: [] });
  assert.deepEqual([draftText(kept.draft), sendBlock(kept.draft, "scope-a", { round: 2, question: "Ship it?" })], ["B, but later", null]);
  // Its send settles in the old store, so here it may be posted: same request id, nothing busy.
  const inFlight = readWriteEntry("plans#u2");
  assert.deepEqual([inFlight.busy, inFlight.draft.sent, inFlight.draft.requestId, inFlight.draft.annotations], [null, "unknown", "id-2", []]);
});
