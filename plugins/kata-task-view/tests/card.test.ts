import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { detailSchema, writeResultSchema, type WriteResult } from "../contract.ts";
import { currentWriteResult } from "../ui/current.ts";
import { localClock, outcomeMessage } from "bb-kata-decision-card/outcome.ts";
import { copyRef } from "../ui/format.ts";
import { SPLIT } from "../ui/layout.ts";

test("the card fixture is exactly a detail this server sends", () => {
  const fixture = new URL("../node_modules/bb-kata-decision-card/fixtures/card.json", import.meta.url);
  assert.equal(detailSchema.safeParse(JSON.parse(readFileSync(fixture, "utf8"))).success, true);
});

test("an open item takes the wide side: the list is a fixed column beside it from 900px, the detail the rest", () => {
  const list = SPLIT.list.split(" ");
  // Narrow: the detail replaces the list. Wide: the list is 22rem (24rem from 1200px) and does not grow.
  for (const cls of ["hidden", "@min-[900px]/page:flex", "@min-[900px]/page:w-[22rem]", "@min-[1200px]/page:w-[24rem]", "@min-[900px]/page:shrink-0"]) assert.ok(list.includes(cls), cls);
  assert.ok(!list.includes("flex-1"));
  assert.deepEqual(SPLIT.detail.split(" ").filter(cls => cls === "flex-1" || cls === "min-w-0"), ["min-w-0", "flex-1"]);
});

test("a queued Reply notice reads as done here, and as its message to check on a page from before `queued`", () => {
  const queuedUntil = new Date(2026, 0, 9, 14, 32).getTime();
  const queued: WriteResult = { status: "ok", step: null, posted: "yes", notified: "queued", queuedUntil, queuedFor: "claude-code",
    message: "Answer posted, recorded, and the flag cleared. Answer queued to thr_example1.", fresh: null };
  assert.equal(writeResultSchema.safeParse(queued).success, true);
  assert.deepEqual(currentWriteResult(queued), queued);
  // The card puts the send time in, in the page's own clock (the date too when it is another day).
  assert.equal(outcomeMessage(queued, at => localClock(at, new Date(2026, 0, 9, 9, 0).getTime())), `${queued.message} Creator scheduled for 14:32.`);
  assert.equal(localClock(queuedUntil, new Date(2026, 0, 8, 9, 0).getTime()), "Jan 9 14:32");
  // A page still running 0.5.0 has no `queued` (and its schema is strict, so no `queuedUntil`): it
  // takes the answer as one in a shape it does not know, which keeps the message and asks for a reload.
  const older = writeResultSchema.omit({ queuedUntil: true, queuedFor: true }).extend({ notified: z.enum(["yes", "failed", "off"]).optional() }).strict();
  assert.equal(older.safeParse(queued).success, false);
  const unknownShape = currentWriteResult({ ...queued, notified: "later" });
  assert.deepEqual([unknownShape.status, unknownShape.posted, unknownShape.message], ["unknown", "unknown", `${queued.message} Reload to check what was written.`]);
});

test("the copy button copies the qualified ref without setting off the link or row around it", async () => {
  const calls: string[] = [];
  const event = { preventDefault: () => { calls.push("prevent"); }, stopPropagation: () => { calls.push("stop"); } };
  const write = (ok: boolean) => async ({ text }: { text: string }) => { calls.push(text); return ok; };
  assert.equal(await copyRef(event, "acme#ab12", write(true)), "copied");
  assert.deepEqual(calls, ["prevent", "stop", "acme#ab12"]);
  assert.equal(await copyRef(event, "acme#ab12", write(false)), "failed");
});
