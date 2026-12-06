import { test } from "node:test";
import assert from "node:assert/strict";
import type { Item, Writer, WriteResult } from "../contract.ts";
import { editDraft, newDraft, pickOption, readWriteEntry, sendBlock, settleDraft, targetChange, targetOf, writes, type Draft } from "../ui/draft.ts";

const ok: WriteResult = { status: "ok", step: null, posted: "yes", message: "Comment posted.", fresh: null };
const nothing: WriteResult = { status: "error", step: "comment", posted: "no", message: "Nothing was written.", fresh: null };
const lost = async (): Promise<WriteResult> => { throw new Error("connection lost"); };

test("a draft keeps one request id across retries, until it is posted or must be checked", async () => {
  let ids = 0;
  const nextId = () => `id-${++ids}`;
  const fresh = (draft: Draft) => ({ body: draft.body, requestId: draft.requestId, sent: draft.sent });
  let draft = editDraft(newDraft("id-0"), "Friday", nextId);

  // Unknown outcomes keep the id, even when the text changes: Kata posts the draft at most once.
  draft = settleDraft(draft, { posted: "unknown" }, nextId);
  draft = settleDraft(editDraft(draft, "Friday!", nextId), { posted: "no" }, nextId);
  assert.deepEqual(fresh(draft), { body: "Friday!", requestId: "id-0", sent: "unknown" });

  // Kata holding an earlier version under the id blocks sending until you start a new reply.
  draft = settleDraft(draft, { posted: "no", reconcile: "mismatch" }, nextId);
  assert.equal(draft.reconcile, "mismatch");

  // A posted comment consumes the draft; the next reply starts empty under a new id.
  draft = settleDraft(draft, { posted: "yes" }, nextId);
  assert.deepEqual(draft, newDraft("id-1"));

  // Only new text after a send that certainly posted nothing gets a new id.
  draft = settleDraft(editDraft(draft, "Monday", nextId), { posted: "no" }, nextId);
  assert.equal(editDraft(draft, "Monday", nextId).requestId, "id-1");
  assert.deepEqual(fresh(editDraft(draft, "Tuesday", nextId)), { body: "Tuesday", requestId: "id-2", sent: "never" });

  // A send whose answer never reaches the page is unknown, and the retry under the same scope reuses its id.
  const sent: Draft[] = [];
  const record = (result: () => Promise<WriteResult>) => async (request: Draft) => { sent.push(request); return await result(); };
  writes.edit("acme#a1", "Done.", "scope-a");
  await writes.send("acme#a1", "comment", "scope-a", record(lost));
  await writes.send("acme#a1", "comment", "scope-a", record(async () => ok));
  assert.deepEqual(sent.map(request => [request.requestId, request.scope]), [[sent[0]!.requestId, "scope-a"], [sent[0]!.requestId, "scope-a"]]);
  assert.equal(readWriteEntry("acme#a1").draft.body, "");

  // Regression: a reply that may have posted under other Kata settings never reuses its id here.
  writes.edit("acme#a2", "Later.", "scope-a");
  await writes.send("acme#a2", "comment", "scope-a", record(lost));
  await writes.send("acme#a2", "comment", "scope-b", record(async () => ok));
  assert.deepEqual([sent.length, readWriteEntry("acme#a2").draft.reconcile], [3, "scope"]);
  writes.startNew("acme#a2", "scope-b");
  await writes.send("acme#a2", "comment", "scope-b", record(async () => ok));
  assert.deepEqual([sent.length, sent[3]!.scope, sent[3]!.requestId === sent[2]!.requestId], [4, "scope-b", false]);

  // A draft is bound to the scope it was started under. Under a new scope it waits until you
  // keep it for the new settings; then it goes out there as a new request.
  writes.edit("acme#a3", "Soon.", "scope-a");
  await writes.send("acme#a3", "comment", "scope-a", record(async () => nothing));
  writes.edit("acme#a3", "Soon!", "scope-b");
  assert.equal(sendBlock(readWriteEntry("acme#a3").draft, "scope-b"), "moved");
  await writes.send("acme#a3", "comment", "scope-b", record(async () => ok));
  assert.equal(sent.length, 5);
  writes.keep("acme#a3", "scope-b");
  await writes.send("acme#a3", "comment", "scope-b", record(async () => ok));
  assert.deepEqual([sent.length, sent[5]!.body, sent[5]!.scope, sent[5]!.requestId === sent[4]!.requestId], [6, "Soon!", "scope-b", false]);

  // Regression: a box cleared before anything went out is bound to no scope, so it never asks to be kept.
  writes.edit("acme#a4", "Maybe.", "scope-a");
  writes.edit("acme#a4", "", "scope-a");
  assert.equal(sendBlock(readWriteEntry("acme#a4").draft, "scope-b"), null);
  writes.edit("acme#a4", "Later.", "scope-b");
  assert.equal(readWriteEntry("acme#a4").draft.scope, "scope-b");

  // Regression: a blank reply started after checking the comments is bound to no scope either.
  writes.edit("acme#a5", "Hm.", "scope-a");
  await writes.send("acme#a5", "comment", "scope-a", record(lost));
  writes.edit("acme#a5", "", "scope-a");
  writes.startNew("acme#a5", "scope-a");
  assert.equal(sendBlock(readWriteEntry("acme#a5").draft, "scope-b"), null);
});

test("an open Resolve confirmation closes, saying why, when a newer read differs from what it shows", () => {
  const item = { revision: 7, attention: "stuck", attentionMessage: "Waiting on access" } as Item;
  const staging: Writer = { scope: "scope-staging", actor: "tester", actorFrom: "setting", attentionKey: "attention", attentionMessageKey: "attention_msg", issue: "start" };
  const opened = targetOf(staging, item);
  assert.equal(targetChange(opened, targetOf(staging, item), "start"), null);

  // Regression: the Kata settings moved to production while the confirmation was open.
  const production: Writer = { ...staging, scope: "scope-production", issue: "settings" };
  assert.equal(targetChange(opened, targetOf(production, item), "settings"), "Closed because the Kata write settings changed. Check what Resolve would write now.");
  assert.match(targetChange(opened, targetOf({ ...production, issue: "expired" }, item), "expired")!, /expired/);
  assert.match(targetChange(opened, targetOf(staging, { ...item, revision: 8 }), "start")!, /item changed/);
  assert.equal(targetChange(opened, null, null), "Writes are off now.");
});

test("picking a decision option puts its key in the reply, keeping what you wrote", () => {
  const keys = ["A", "B", "C"];
  assert.equal(pickOption("", "B", keys), "B");
  assert.equal(pickOption("A", "B", keys), "B");
  assert.equal(pickOption("A: but keep auto-merge off", "B", keys), "B: but keep auto-merge off");
  assert.equal(pickOption("Only if it is cheap", "C", keys), "C: Only if it is cheap");
});
