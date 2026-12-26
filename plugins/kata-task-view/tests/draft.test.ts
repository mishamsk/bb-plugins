import { test } from "node:test";
import assert from "node:assert/strict";
import type { Decision, Item, Writer, WriteResult } from "../contract.ts";
import { answerInputOf, composeReply, editDraft, editedSinceSent, headingAbove, linesOf, matchesOf, newDraft, notedAnnotations, notesOf, outgoingText, pickOption, placeAnnotation, readWriteEntry, REPLY_LIMIT, replyMode, replyTooLong, sendBlock, settleDraft, targetChange, targetFor, targetOf, writes, type Annotation, type Draft } from "../ui/draft.ts";
import { MAX_BODY } from "../kata.ts";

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

test("a reply is bound to its card and question, and a partial one is finished, never posted twice", async () => {
  const sent: Draft[] = [];
  const partial: WriteResult = { status: "partial", step: "attention", posted: "yes", message: "Comment posted; answer recorded; attention not cleared.", fresh: null };
  const card = { uid: "uid-d1", question: "Lean plan?" };
  const send = (result: WriteResult, target = card, finish = false) =>
    writes.send("plans#d1", "reply", "scope-a", async request => { sent.push(request); return result; }, { target, finish });

  // The answer posts but the flag stays: the draft and its request id stay, so Finish completes it.
  writes.edit("plans#d1", "B", "scope-a", card);
  await send(partial);
  const kept = readWriteEntry("plans#d1").draft;
  assert.deepEqual([kept.body, kept.sent, kept.requestId], ["B", "posted", sent[0]!.requestId]);
  // A clear that fails again never makes it forget the answer is on the card.
  assert.equal(settleDraft(kept, { status: "conflict", posted: "no" }, undefined, "reply").sent, "posted");
  // Finish sends no text and consumes the posted draft once it is done.
  await send(ok, card, true);
  assert.deepEqual([sent.length, sent[1]!.requestId, readWriteEntry("plans#d1").draft.body], [2, sent[0]!.requestId, ""]);

  // A reply written for another question, or for another card at this ref, waits for review.
  writes.edit("plans#d1", "C", "scope-a", card);
  assert.equal(sendBlock(readWriteEntry("plans#d1").draft, "scope-a", { ...card, question: "Lean plan, then?" }), "retarget");
  assert.equal(sendBlock(readWriteEntry("plans#d1").draft, "scope-a", { ...card, uid: "uid-other" }), "retarget");
  await send(ok, { ...card, question: "Lean plan, then?" });
  assert.equal(sent.length, 2);
  // You review it and use it for the question as it is now: the same text under a new request id.
  writes.retarget("plans#d1", "scope-a", { ...card, question: "Lean plan, then?" });
  await send(ok, { ...card, question: "Lean plan, then?" });
  assert.deepEqual([sent.length, sent[2]!.body, sent[2]!.requestId === sent[1]!.requestId], [3, "C", false]);
  // A reply already sent, with its outcome open, is never moved to another question.
  writes.edit("plans#d1", "A", "scope-a", card);
  await send({ status: "unknown", step: "comment", posted: "unknown", message: "Not known.", fresh: null });
  writes.retarget("plans#d1", "scope-a", { ...card, question: "Something else?" });
  assert.equal(readWriteEntry("plans#d1").draft.target?.question, "Lean plan?");

  // Finishing an answer already on the card goes out even with an empty draft, and keeps a draft that sent nothing.
  writes.discard("plans#d1");
  writes.edit("plans#d1", "Unrelated note", "scope-a", card);
  writes.discard("plans#d1");
  await send(ok, card, true);
  assert.deepEqual([sent.length, sent.at(-1)!.body], [5, ""]);

  // What Reply sends: the card's UID, the revision, flag and message shown, and the text.
  const writer: Writer = { scope: "scope-a", actor: "tester", actorFrom: "setting", attentionKey: "attention", attentionMessageKey: "attention_msg", issue: "start" };
  const item = { ref: "plans#d1", uid: "uid-d1", title: "Decide", status: "open", attention: "needs-human", attentionMessage: "Lean plan?", revision: 4 };
  assert.deepEqual(answerInputOf(item, writer, { requestId: "req-1" }, "B"), {
    ref: "plans#d1", uid: "uid-d1", body: "B", requestId: "req-1", scope: "scope-a", actor: "tester", attentionKey: "attention", revision: 4, attention: "needs-human", message: "Lean plan?",
  });
  assert.deepEqual(targetFor(item, { question: "Lean plan?" }), card);
});

test("a decision card offers Reply while it needs you, Finish for what an answer left, and nothing otherwise", () => {
  const writer: Writer = { scope: "scope-a", actor: "tester", actorFrom: "setting", attentionKey: "attention", attentionMessageKey: "attention_msg", issue: "start" };
  const card = { status: "open", attention: "needs-human", attentionMessage: "Lean plan?" } as Item;
  const decision: Decision = { state: "needs-you", question: "Lean plan?", options: [], recommendedKey: null, recommendation: null, links: [], unreadable: [], answer: null, delivery: null, saving: false, leftover: false };
  assert.equal(replyMode(card, decision, writer), "reply");
  assert.equal(replyMode(card, decision, null), "none");
  // An open card neither flagged nor answered offers nothing: it is not asking you, and it is not answered.
  assert.equal(replyMode({ ...card, attention: "stuck" }, { ...decision, state: "open" }, writer), "none");
  // An answer being saved, a flag left behind, or a send not done yet: Finish.
  assert.equal(replyMode(card, { ...decision, saving: true }, writer), "finish");
  const answered: Decision = { ...decision, state: "answered", answer: { id: "cmt001", author: "tester", body: "B", at: null } };
  assert.equal(replyMode(card, { ...answered, leftover: true }, writer), "finish");
  for (const state of ["pending", "failed"] as const) assert.equal(replyMode(card, { ...answered, delivery: { state, to: "thr_request1", at: null, reason: null } }, writer), "finish");
  // Sent, queued, or a send whose outcome is unknown: nothing more, so an answer goes at most once.
  for (const state of ["sending", "sent", "queued", "unconfirmed"] as const) assert.equal(replyMode(card, { ...answered, delivery: { state, to: "thr_request1", at: null, reason: null } }, writer), "none");
  assert.equal(replyMode({ ...card, status: "closed" }, { ...answered, state: "closed", leftover: true }, writer), "none");
});

const description = "## Decisions\n\n1. Ship on Friday\n   Recommended: yes.\n2. Keep the old API\n   for one more release\n   Recommended: yes.\n3. Drop the beta flag";
const note = (id: string, start: number, end: number, text: string): Annotation => ({ id, start, end, quote: linesOf(description, start, end), note: text });

test("a reply with notes sends each note after the lines it quotes, in the order they show, then the reply", () => {
  // Written out of order; a multi-line region quotes every line, an empty line keeps the quote going.
  const notes = [note("n2", 5, 6, "Agree.\nBut set a date."), note("n1", 3, 3, "Make it Monday."), note("n3", 1, 2, "  ")];
  assert.equal(composeReply("B, and see my notes.", notes, description), [
    "> 1. Ship on Friday", "", "Make it Monday.", "",
    "> 2. Keep the old API", ">    for one more release", "", "Agree.\nBut set a date.", "",
    "B, and see my notes.",
  ].join("\n"));
  assert.equal(composeReply("", [note("n4", 1, 2, "Fine.")]), "> ## Decisions\n>\n\nFine.");
  // No notes (or only empty ones): the reply box's text exactly, as before annotations.
  assert.equal(composeReply("  B \n", []), "  B \n");
  assert.equal(composeReply("B", [note("n3", 1, 2, "")]), "B");

  // After the description moves lines, notes go out in the order they now show; a note whose
  // lines are gone goes last, as it is listed under the description.
  const moved = "## Decisions\n\n2. Keep the old API\n   for one more release\n   Recommended: yes.\n1. Ship on Friday\n   Recommended: yes.";
  const gone = { ...note("n5", 8, 8, "Fine."), quote: "3. Drop the beta flag" };
  assert.deepEqual(notedAnnotations([note("n1", 3, 3, "a"), gone, note("n2", 5, 6, "b")], moved).map(each => each.id), ["n2", "n1", "n5"]);
});

test("a note follows its lines when the description changes: to the nearest match, or nowhere when that is unclear", () => {
  // Item 1's "Recommended" line: one line added above moves it down by one.
  const recommended = note("r1", 4, 4, "No.");
  assert.deepEqual(placeAnnotation(`Intro\n${description}`, recommended), { start: 5, end: 5 });
  // Item 1 deleted: item 2's matching line is nearest, so it is taken only when no other is as near.
  const withoutOne = description.replace("1. Ship on Friday\n   Recommended: yes.\n", "");
  assert.deepEqual(placeAnnotation(withoutOne, recommended), { start: 5, end: 5 });
  // Two matches equally near: detached rather than guessed.
  assert.equal(placeAnnotation("x\n   Recommended: yes.\nx\nx\nx\n   Recommended: yes.", { ...recommended, start: 4, end: 4 }), null);
  assert.equal(placeAnnotation("Something else", recommended), null);
  // The pick bar counts repeats and finds the item a repeated line belongs to.
  assert.equal(matchesOf(description, "   Recommended: yes.").length, 2);
  assert.equal(headingAbove(description, 7), 5);
  assert.equal(headingAbove(description, 3), 1);
  assert.equal(headingAbove("plain\ntext", 2), null);
});

test("a retry sends exactly what was sent; later edits are kept, and shown as unsent once the answer is on the card", async () => {
  const target = { uid: "uid-n1", question: "Ship it?" };
  const texts: string[] = [];
  const ids: string[] = [];
  const send = (result: () => Promise<WriteResult>, finish = false) => writes.send("plans#n1", "reply", "scope-a", async (draft, text) => { texts.push(text); ids.push(draft.requestId); return await result(); }, { target, finish, description });
  writes.annotate("plans#n1", list => [...list, note("n1", 3, 3, "Yes.")], "scope-a", target);
  writes.edit("plans#n1", "B", "scope-a", target);
  await send(lost);
  // Regression: a note edited after an uncertain send. The retry sends the first text again,
  // under the same request; the edit stays on the draft, not sent.
  writes.annotate("plans#n1", list => list.map(each => ({ ...each, note: "Actually no." })), "scope-a", target);
  const held = readWriteEntry("plans#n1").draft;
  assert.deepEqual([held.requestId, editedSinceSent(held), outgoingText(held, description)], [ids[0], true, "> 1. Ship on Friday\n\nYes.\n\nB"]);
  await send(async () => ok);
  assert.deepEqual([texts, ids[1] === ids[0]], [Array(2).fill("> 1. Ship on Friday\n\nYes.\n\nB"), true]);
  // It was posted: the edit is kept as an unsent draft under a new request id.
  const left = readWriteEntry("plans#n1").draft;
  assert.deepEqual([left.unsent, notesOf(left)[0]!.note, left.body, left.submitted, ids.includes(left.requestId)], ["own", "Actually no.", "B", undefined, false]);
  // With no edits since the send, a posted reply consumes the draft as before.
  writes.discard("plans#n1");
  writes.edit("plans#n1", "A", "scope-a", target);
  await send(async () => ok);
  assert.deepEqual([readWriteEntry("plans#n1").draft.body, readWriteEntry("plans#n1").draft.unsent], ["", undefined]);
  // A send that certainly posted nothing releases the text: the next send is the draft as it is now.
  writes.edit("plans#n1", "C", "scope-a", target);
  await send(async () => nothing);
  writes.edit("plans#n1", "C, but later", "scope-a", target);
  await send(async () => ok);
  assert.equal(texts.at(-1), "C, but later");
});

test("the length check is Kata's comment limit, as the reply posts the text exactly, and never stops a finish", async () => {
  assert.equal(REPLY_LIMIT, MAX_BODY);
  const long = "x".repeat(REPLY_LIMIT + 1);
  assert.deepEqual([replyTooLong("x".repeat(REPLY_LIMIT)), replyTooLong(long)], [false, true]);
  const target = { uid: "uid-n2", question: "Ship it?" };
  const texts: string[] = [];
  writes.edit("plans#n2", long, "scope-a", target);
  await writes.send("plans#n2", "reply", "scope-a", async (_draft, sent) => { texts.push(sent); return ok; }, { target });
  assert.equal(texts.length, 0);
  // Finish only completes what is on the card: it sends no text.
  await writes.send("plans#n2", "reply", "scope-a", async (_draft, sent) => { texts.push(sent); return ok; }, { target, finish: true });
  assert.deepEqual(texts, [""]);
  // Notes left empty send nothing, and bind nothing.
  writes.annotate("plans#n3", list => [...list, note("n5", 1, 1, "")], "scope-a", target);
  assert.equal(readWriteEntry("plans#n3").draft.scope, null);
});
