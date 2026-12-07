import { test } from "node:test";
import assert from "node:assert/strict";

test("bundles of different versions in one page share one draft store: the same drafts, listeners and send lock", async () => {
  // A page where a bundle built before notes made the store, and has a reply in flight.
  const draft = { body: "A", requestId: "id-1", sent: "never", scope: "scope-a", reconcile: null, target: { round: 2, question: "Ship it?" }, priorRequestIds: [] };
  const older = { listeners: new Set<() => void>(), entries: new Map<string, any>([["plans#u1", { draft, busy: "reply", result: null }]]) };
  (globalThis as Record<symbol, unknown>)[Symbol.for("bb-kata-decision-card/writes@1")] = older;
  const { readWriteEntry, subscribe, writes, notesOf } = await import("../ui/draft.ts");

  // This bundle reads the same entry, and holds off while the other bundle's send is in flight.
  assert.equal(readWriteEntry("plans#u1").draft, draft);
  let calls = 0;
  await writes.send("plans#u1", "reply", "scope-a", async () => { calls++; throw new Error("unreachable"); }, { target: { round: 2, question: "Ship it?" } });
  assert.equal(calls, 0);
  // The other bundle settles its send; this one hears it and sees the result.
  let heard = 0;
  subscribe(() => { heard++; });
  older.entries.set("plans#u1", { draft: { ...draft, body: "", requestId: "id-2" }, busy: null, result: { status: "ok" } });
  for (const listener of older.listeners) listener();
  assert.deepEqual([heard, readWriteEntry("plans#u1").draft.requestId], [1, "id-2"]);
  // Notes go onto a draft written by the older bundle, and its drafts see this bundle's new ones.
  writes.annotate("plans#u1", list => [...list, { id: "n1", start: 1, end: 1, quote: "x", note: "y" }], "scope-a");
  assert.equal(notesOf(older.entries.get("plans#u1").draft).length, 1);
  writes.edit("plans#u2", "B", "scope-a");
  assert.equal(older.entries.get("plans#u2").draft.body, "B");
});
