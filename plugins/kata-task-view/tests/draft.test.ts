import { test } from "node:test";
import assert from "node:assert/strict";
import type { WriteResult } from "../contract.ts";
import { editDraft, newDraft, settleDraft, writes, type Draft } from "../ui/draft.ts";

test("a draft keeps one request id across retries and is consumed once its comment is posted", async () => {
  let ids = 0;
  const nextId = () => `id-${++ids}`;
  let draft = editDraft(newDraft("id-0"), "Friday", nextId);

  // Unknown outcomes keep the id, even when the text changes: Kata posts the draft at most once.
  draft = settleDraft(draft, "unknown", nextId);
  draft = settleDraft(editDraft(draft, "Friday!", nextId), "no", nextId);
  assert.deepEqual(draft, { body: "Friday!", requestId: "id-0", sent: "unknown" });

  // A posted comment consumes the draft; the next reply starts empty under a new id.
  draft = settleDraft(draft, "yes", nextId);
  assert.deepEqual(draft, { body: "", requestId: "id-1", sent: "never" });

  // Only new text after a send that certainly posted nothing gets a new id.
  draft = settleDraft(editDraft(draft, "Monday", nextId), "no", nextId);
  assert.equal(editDraft(draft, "Monday", nextId).requestId, "id-1");
  assert.deepEqual(editDraft(draft, "Tuesday", nextId), { body: "Tuesday", requestId: "id-2", sent: "never" });

  // A send whose answer never reaches the page is unknown, and the retry reuses its id.
  const sent: Draft[] = [];
  writes.edit("acme#a1", "Done.");
  await writes.send("acme#a1", "comment", async request => { sent.push(request); throw new Error("connection lost"); });
  await writes.send("acme#a1", "comment", async request => {
    sent.push(request);
    return { status: "ok", step: null, posted: "yes", message: "Comment posted.", fresh: null } satisfies WriteResult;
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.requestId, sent[0]!.requestId);
  assert.equal(sent[0]!.body, "Done.");
});
