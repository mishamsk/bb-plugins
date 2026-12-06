import { test } from "node:test";
import assert from "node:assert/strict";
import { RECEIPT_RETRY_MS, type WriteResult } from "../contract.ts";
import { editDraft, newDraft, readWriteEntry, settleDraft, writes, type Draft } from "../ui/draft.ts";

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

  // A send whose answer never reaches the page is unknown, and the retry reuses its id.
  const sent: Draft[] = [];
  const record = (result: () => Promise<WriteResult>) => async (request: Draft) => { sent.push(request); return await result(); };
  writes.edit("acme#a1", "Done.");
  await writes.send("acme#a1", "comment", "scope-a", record(lost), 0);
  await writes.send("acme#a1", "comment", "scope-a", record(lost), 86_400_000);
  assert.deepEqual(sent.map(request => [request.requestId, request.firstSentAt, request.scope]), [[sent[0]!.requestId, 0, "scope-a"], [sent[0]!.requestId, 0, "scope-a"]]);

  // Regression: once Kata may have forgotten the request, a retry waits for you to check.
  await writes.send("acme#a1", "comment", "scope-a", record(async () => ok), RECEIPT_RETRY_MS);
  assert.deepEqual([sent.length, readWriteEntry("acme#a1").draft.reconcile], [2, "expired"]);
  writes.startNew("acme#a1");
  await writes.send("acme#a1", "comment", "scope-a", record(async () => ok), RECEIPT_RETRY_MS);
  assert.deepEqual([sent.length, sent[2]!.body, sent[2]!.requestId === sent[0]!.requestId], [3, "Done.", false]);

  // Regression: a reply that may have posted under other Kata settings never reuses its id here.
  writes.edit("acme#a2", "Later.");
  await writes.send("acme#a2", "comment", "scope-a", record(lost), 0);
  await writes.send("acme#a2", "comment", "scope-b", record(async () => ok), 0);
  assert.deepEqual([sent.length, readWriteEntry("acme#a2").draft.reconcile], [4, "scope"]);
  writes.startNew("acme#a2");
  await writes.send("acme#a2", "comment", "scope-b", record(async () => ok), 0);
  assert.deepEqual([sent.length, sent[4]!.scope, sent[4]!.requestId === sent[3]!.requestId], [5, "scope-b", false]);

  // A reply that certainly posted nothing goes out under the new settings as a new request.
  writes.edit("acme#a3", "Soon.");
  await writes.send("acme#a3", "comment", "scope-a", record(async () => nothing), 0);
  await writes.send("acme#a3", "comment", "scope-b", record(async () => ok), 0);
  assert.deepEqual([sent.length, sent[6]!.scope, sent[6]!.requestId === sent[5]!.requestId], [7, "scope-b", false]);
});
