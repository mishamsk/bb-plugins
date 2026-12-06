import { test } from "node:test";
import assert from "node:assert/strict";
import type { WriteResult } from "../contract.ts";
import { editDraft, newDraft, RETRY_WINDOW_MS, readWriteEntry, settleDraft, writes, type Draft } from "../ui/draft.ts";

const ok: WriteResult = { status: "ok", step: null, posted: "yes", message: "Comment posted.", fresh: null };

test("a draft keeps one request id across retries, until it is posted or must be checked", async () => {
  let ids = 0;
  const nextId = () => `id-${++ids}`;
  const fresh = (draft: Draft) => ({ body: draft.body, requestId: draft.requestId, sent: draft.sent });
  let draft = editDraft(newDraft("id-0"), "Friday", nextId);

  // Unknown outcomes keep the id, even when the text changes: Kata posts the draft at most once.
  draft = settleDraft(draft, { posted: "unknown" }, nextId);
  draft = settleDraft(editDraft(draft, "Friday!", nextId), { posted: "no" }, nextId);
  assert.deepEqual(fresh(draft), { body: "Friday!", requestId: "id-0", sent: "unknown" });

  // Regression: Kata holding an earlier version under the id blocks sending until you start a new reply.
  draft = settleDraft(draft, { posted: "no", mismatch: true }, nextId);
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
  const day = 86_400_000;
  writes.edit("acme#a1", "Done.");
  await writes.send("acme#a1", "comment", async request => { sent.push(request); throw new Error("connection lost"); }, 0);
  await writes.send("acme#a1", "comment", async request => { sent.push(request); throw new Error("connection lost"); }, day);
  assert.deepEqual(sent.map(request => [request.requestId, request.firstSentAt]), [[sent[0]!.requestId, 0], [sent[0]!.requestId, 0]]);

  // Regression: once Kata may have forgotten the request, a retry waits for you to check.
  await writes.send("acme#a1", "comment", async request => { sent.push(request); return ok; }, RETRY_WINDOW_MS);
  assert.equal(sent.length, 2);
  assert.equal(readWriteEntry("acme#a1").draft.reconcile, "expired");
  writes.startNew("acme#a1");
  await writes.send("acme#a1", "comment", async request => { sent.push(request); return ok; }, RETRY_WINDOW_MS);
  assert.deepEqual([sent.length, sent[2]!.body, sent[2]!.requestId === sent[0]!.requestId], [3, "Done.", false]);
});
