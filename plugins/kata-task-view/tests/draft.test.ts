import { test } from "node:test";
import assert from "node:assert/strict";
import type { Decision, Item, Writer, WriteResult } from "../contract.ts";
import { answerLength, composeReply, editDraft, editedSinceSent, editsLeftOnCard, headingAbove, linesOf, matchesOf, newDraft, notedAnnotations, notesOf, outgoingText, pickOption, placeAnnotation, readWriteEntry, REPLY_LIMIT, replyMode, replyTooLong, sendBlock, settleDraft, targetChange, targetOf, writes, type Annotation, type Draft } from "../ui/draft.ts";
import { MAX_BODY } from "../kata.ts";
import { answerComment } from "../model.ts";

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

test("a reply is bound to its round and question, and a partial one is finished, never posted twice", async () => {
  const sent: Draft[] = [];
  const partial: WriteResult = { status: "partial", step: "attention", posted: "yes", message: "Comment posted; attention not cleared.", fresh: null };
  const send = (result: WriteResult, target = { round: 1, question: "Lean plan?" }, finish = false) =>
    writes.send("plans#d1", "reply", "scope-a", async request => { sent.push(request); return result; }, { target, finish });

  // The answer posts but the flag stays: the draft and its request id stay, so Reply finishes it.
  writes.edit("plans#d1", "B", "scope-a", { round: 1, question: "Lean plan?" });
  await send(partial);
  const kept = readWriteEntry("plans#d1").draft;
  assert.deepEqual([kept.body, kept.sent, kept.requestId], ["B", "posted", sent[0]!.requestId]);
  // Another answer was on the card (chat, or a Reply from another page), so this text was not posted: the page keeps it.
  const unposted = settleDraft({ ...newDraft("id-x", "B"), sent: "never" }, { status: "ok", posted: "no" }, undefined, "reply");
  assert.deepEqual([unposted.body, unposted.sent, unposted.requestId], ["B", "no", "id-x"]);
  // A clear that fails again never makes it forget the answer is on the card.
  assert.equal(settleDraft(kept, { status: "conflict", posted: "no" }, undefined, "reply").sent, "posted");
  // Under new write settings it goes through "start a new reply", never "keep" (which would post nothing new).
  assert.equal(sendBlock(kept, "scope-b"), "scope");
  // Starting a new reply after a lost receipt carries the earlier request id, so Reply still knows
  // the answer it posted (on another card here, to leave this one's sequence as it is).
  const target9 = { round: 1, question: "Lean plan?" };
  const sent9: Draft[] = [];
  writes.edit("plans#d9", "B", "scope-a", target9);
  await writes.send("plans#d9", "reply", "scope-a", async request => { sent9.push(request); throw new Error("timed out"); }, { target: target9 });
  writes.startNew("plans#d9", "scope-b");
  const restarted = readWriteEntry("plans#d9").draft;
  assert.deepEqual([restarted.body, restarted.priorRequestIds, restarted.requestId === sent9[0]!.requestId], ["B", [sent9[0]!.requestId], false]);
  await writes.send("plans#d9", "reply", "scope-b", async request => { sent9.push(request); return ok; }, { target: target9 });
  assert.deepEqual([sent9[1]!.priorRequestIds, readWriteEntry("plans#d9").draft.body], [[sent9[0]!.requestId], ""]);

  // Two scope changes in a row: lost receipt, start new under scope-b, then keep for scope-c. The
  // first request id is still carried, with the one each change replaced, at most 3, newest last.
  const sent8: Draft[] = [];
  writes.edit("plans#d8", "B", "scope-a", target9);
  await writes.send("plans#d8", "reply", "scope-a", async request => { sent8.push(request); throw new Error("timed out"); }, { target: target9 });
  writes.startNew("plans#d8", "scope-b");
  const second = readWriteEntry("plans#d8").draft;
  assert.equal(sendBlock(second, "scope-c"), "moved");
  writes.keep("plans#d8", "scope-c");
  await writes.send("plans#d8", "reply", "scope-c", async request => { sent8.push(request); return ok; }, { target: target9 });
  assert.deepEqual(sent8[1]!.priorRequestIds, [sent8[0]!.requestId, second.requestId]);
  // Retargeting keeps them too, and the list stays bounded.
  const long = { ...newDraft("id-4"), priorRequestIds: ["id-1", "id-2", "id-3"] };
  assert.deepEqual(editDraft({ ...long, sent: "no", body: "x" }, "y", () => "id-5").priorRequestIds, ["id-2", "id-3", "id-4"]);
  await send(ok);
  assert.deepEqual([sent.length, sent[1]!.requestId, readWriteEntry("plans#d1").draft.body], [2, sent[0]!.requestId, ""]);

  // An earlier send that may have posted, and then a new round: never sent as the new round's answer.
  writes.edit("plans#d1", "C", "scope-a", { round: 1, question: "Lean plan?" });
  await send({ status: "unknown", step: "comment", posted: "unknown", message: "Not known.", fresh: null });
  const round2 = { round: 2, question: "Lean plan, then?" };
  assert.equal(sendBlock(readWriteEntry("plans#d1").draft, "scope-a", round2), "retarget");
  await send(ok, round2);
  assert.equal(sent.length, 3);
  // You review it and use it for round 2: the same text under a new request id, bound to round 2.
  writes.retarget("plans#d1", "scope-a", round2);
  await send(ok, round2);
  assert.deepEqual([sent.length, sent[3]!.body, sent[3]!.requestId === sent[2]!.requestId, sent[3]!.target], [4, "C", false, round2]);
  // A changed question in the same round needs the same review.
  writes.edit("plans#d1", "A", "scope-a", round2);
  assert.equal(sendBlock(readWriteEntry("plans#d1").draft, "scope-a", { round: 2, question: "Something else?" }), "retarget");

  // Finishing an answer already on the card goes out even with an empty draft.
  writes.discard("plans#d1");
  await send(ok, round2, true);
  assert.deepEqual([sent.length, sent[4]!.body], [5, ""]);
});

test("a changed route blocks the draft and cannot retarget a submitted request after a scope change", async () => {
  const ref = "plans#bound";
  const original = { round: 1, question: "Proceed?", binding: "a".repeat(64) };
  const moved = { ...original, binding: "b".repeat(64) };
  writes.edit(ref, "Proceed", "scope-a", original);
  const draft = () => readWriteEntry(ref).draft;
  assert.equal(sendBlock(draft(), "scope-a", moved), "retarget");
  await writes.send(ref, "reply", "scope-a", async () => {
    throw new Error("lost response");
  }, { target: original });
  writes.startNew(ref, "scope-b");
  writes.retarget(ref, "scope-b", moved);
  assert.deepEqual([draft().target, draft().submitted?.text, sendBlock(draft(), "scope-b", moved)], [original, "Proceed", "retarget"]);
});

test("a decision card offers Reply, Finish, or nothing, from what the read shows", () => {
  const writer: Writer = { scope: "scope-a", actor: "tester", actorFrom: "setting", attentionKey: "attention", attentionMessageKey: "attention_msg", issue: "start" };
  const card = { status: "open", attention: "needs-help", attentionMessage: "Lean plan?" } as Item;
  const decision: Decision = { state: "needs-you", question: "Lean plan?", options: [], recommendedKey: null, recommendation: null, links: [], round: 1, answered: false, messageSet: true, unreadable: [] };
  assert.equal(replyMode(card, decision, writer), "reply");
  assert.equal(replyMode(card, decision, null), "none");
  // An answer for the round is already on the card: Reply only finishes, with the flag set or only the question left.
  assert.equal(replyMode(card, { ...decision, answered: true }, writer), "finish");
  assert.equal(replyMode({ ...card, attention: null, attentionMessage: null }, { ...decision, state: "answered", answered: true }, writer), "finish");
  assert.equal(replyMode({ ...card, attention: null, attentionMessage: null }, { ...decision, state: "answered", question: null, answered: true, messageSet: false }, writer), "none");
  const cleared = { ...decision, answered: true, messageSet: false, question: null, recovery: "a".repeat(64) };
  assert.equal(replyMode({ ...card, attention: null }, cleared, writer), "recover");
  assert.equal(replyMode({ ...card, attention: null }, { ...cleared, recovery: "unconfirmed" }, writer), "none");
  // A message of only spaces reads as no question, but its key is still there to clear: Finish stays.
  assert.equal(replyMode({ ...card, attention: null, attentionMessage: null }, { ...decision, state: "answered", question: null, answered: true }, writer), "finish");
  assert.equal(replyMode(card, { ...decision, unreadable: ["decision.round"] }, writer), "round");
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
  const target = { round: 1, question: "Ship it?" };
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
  await send(lost);
  // Starting a new request (new write settings) still sends that text, now naming the first request as earlier.
  writes.startNew("plans#n1", "scope-a");
  await send(async () => ok);
  assert.deepEqual(texts, Array(3).fill("> 1. Ship on Friday\n\nYes.\n\nB"));
  assert.deepEqual([ids[1] === ids[0], ids[2] === ids[0]], [true, false]);
  // It was posted: the edit is kept as an unsent draft under a new request with no earlier ones,
  // so the answer on the card never counts as its own.
  const left = readWriteEntry("plans#n1").draft;
  assert.deepEqual([left.unsent, notesOf(left)[0]!.note, left.body, left.priorRequestIds, left.submitted, ids.includes(left.requestId)], ["own", "Actually no.", "B", [], undefined, false]);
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

test("the length check measures the answer comment the task view writes, and never stops a finish", async () => {
  // The same comment length as the server's own answer line and quoting.
  const text = "> 1. Ship on Friday\n\nNo.\n\n   indented  \n\nB";
  assert.equal(answerLength("plans#ab12", 3, text), answerComment("ab12", 3, text, "deadbeef").length);
  assert.equal(REPLY_LIMIT, MAX_BODY);
  // Regression: under 18,000 characters, but over the limit once every one of 1,000 lines is quoted.
  const long = Array.from({ length: 1000 }, () => "x".repeat(17)).join("\n");
  assert.deepEqual([long.length < 18_000, replyTooLong("plans#ab12", 1, long)], [true, true]);
  const target = { round: 1, question: "Ship it?" };
  const texts: string[] = [];
  writes.edit("plans#n2", long, "scope-a", target);
  await writes.send("plans#n2", "reply", "scope-a", async (_draft, sent) => { texts.push(sent); return ok; }, { target });
  assert.equal(texts.length, 0);
  // Reply: finish only clears what an answer already on the card left: it sends no text.
  await writes.send("plans#n2", "reply", "scope-a", async (_draft, sent) => { texts.push(sent); return ok; }, { target, finish: true });
  assert.deepEqual(texts, [""]);
  // Notes left empty send nothing, and bind nothing.
  writes.annotate("plans#n3", list => [...list, note("n5", 1, 1, "")], "scope-a", target);
  assert.equal(readWriteEntry("plans#n3").draft.scope, null);
});

test("held text stays held until every earlier request is settled, and through a changed question in the same round", async () => {
  const round1 = { round: 1, question: "Ship it?" };
  const texts: string[] = [];
  const ids: string[] = [];
  const send = (result: WriteResult | null, ref: string, target = round1) => writes.send(ref, "reply", readWriteEntry(ref).draft.scope ?? "scope-a", async (draft, text) => {
    texts.push(text); ids.push(draft.requestId);
    if (!result) throw new Error("timed out");
    return result;
  }, { target, description });
  const refused: WriteResult = { status: "conflict", step: "preflight", posted: "no", message: "The item changed since it was read. Nothing was written.", fresh: null };

  // Regression: "Yes" sent, outcome lost, edited to "No", restarted under new write settings. The
  // new request's preflight is refused before it could look for the first one's answer: "Yes"
  // stays held, so the next send still sends it, never "No".
  writes.edit("plans#h1", "Yes", "scope-a", round1);
  await send(null, "plans#h1");
  writes.edit("plans#h1", "No", "scope-a", round1);
  writes.startNew("plans#h1", "scope-b");
  await send(refused, "plans#h1");
  await send({ ...ok, status: "ok", posted: "yes" }, "plans#h1");
  assert.deepEqual(texts, ["Yes", "Yes", "Yes"]);
  // The task view found "Yes" by the earlier id: "No" is kept, said to be unsent.
  assert.deepEqual([readWriteEntry("plans#h1").draft.body, readWriteEntry("plans#h1").draft.unsent], ["No", "own"]);
  // A send that ends ok without posting (it cleared under another answer) says the earlier one is not there: released.
  writes.edit("plans#h2", "Yes", "scope-a", round1);
  await send(null, "plans#h2");
  writes.startNew("plans#h2", "scope-b");
  await send({ status: "ok", step: null, posted: "no", message: "Cleared under the chat's answer.", fresh: null }, "plans#h2");
  assert.equal(readWriteEntry("plans#h2").draft.submitted, undefined);

  // A changed question in the same round: the round takes one answer, so the review keeps the
  // held text and the earlier ids. A new round lets both the text and the unsent note go.
  writes.edit("plans#h3", "Yes", "scope-a", round1);
  await send(null, "plans#h3");
  const first = ids.at(-1)!;
  writes.edit("plans#h3", "No", "scope-a", round1);
  const reworded = { round: 1, question: "Ship it on Monday?" };
  writes.retarget("plans#h3", "scope-a", reworded);
  const same = readWriteEntry("plans#h3").draft;
  assert.deepEqual([outgoingText(same), same.priorRequestIds, same.target], ["Yes", [first], reworded]);
  writes.retarget("plans#h1", "scope-b", { round: 2, question: "Ship it now?" });
  const next = readWriteEntry("plans#h1").draft;
  assert.deepEqual([outgoingText(next), next.unsent], ["No", undefined]);
});

test("a fresh read that shows the earlier answer landed keeps later edits in view, and notes keep one order", async () => {
  const round1 = { round: 1, question: "Ship it?" };
  writes.edit("plans#h4", "Yes", "scope-a", round1);
  await writes.send("plans#h4", "reply", "scope-a", async () => { throw new Error("timed out"); }, { target: round1 });
  writes.edit("plans#h4", "No", "scope-a", round1);
  const draft = readWriteEntry("plans#h4").draft;
  const answered = { answered: true, round: 1 };
  // Answer on the card, flag and question cleared (no Reply or Finish): the edits show as unsent.
  assert.equal(editsLeftOnCard(draft, answered, "none"), true);
  assert.equal(editsLeftOnCard(draft, answered, "finish"), false);
  assert.equal(editsLeftOnCard(draft, { answered: false, round: 1 }, "none"), false);
  assert.equal(editsLeftOnCard(draft, { answered: true, round: 2 }, "none"), false);
  assert.equal(editsLeftOnCard({ ...draft, body: "Yes" }, answered, "none"), false);

  // Overlapping notes: each shows under its last line, and goes out in that same order.
  const wide = note("w", 3, 5, "About items 1 and 2."), narrow = note("n", 4, 4, "About item 1's line.");
  assert.deepEqual(notedAnnotations([wide, narrow], description).map(each => each.id), ["n", "w"]);
  assert.deepEqual(notedAnnotations([wide, narrow]).map(each => each.id), ["n", "w"]);
});

test("edits left by an answer from elsewhere are kept as unsent, and a card read never claims whose answer it is", async () => {
  const round1 = { round: 1, question: "Ship it?" };
  // "Yes" lost, edited to "No", restarted under new settings; the chat answered and left the flag set.
  writes.edit("plans#h5", "Yes", "scope-a", round1);
  await writes.send("plans#h5", "reply", "scope-a", async () => { throw new Error("timed out"); }, { target: round1 });
  writes.edit("plans#h5", "No", "scope-a", round1);
  writes.startNew("plans#h5", "scope-b");
  // Finish clears under the chat's answer: ok, posted nothing. "No" is kept as unsent, from elsewhere.
  const texts: string[] = [];
  await writes.send("plans#h5", "reply", "scope-b", async (_draft, text) => { texts.push(text); return { status: "ok", step: null, posted: "no", message: "Cleared under the decision thread's answer.", fresh: null }; }, { target: round1, finish: true });
  const left = readWriteEntry("plans#h5").draft;
  assert.deepEqual([texts, left.unsent, left.body, left.submitted, left.priorRequestIds], [[""], "other", "No", undefined, []]);
  // Without edits, it still only lets the held text go, keeping the reply's text as before.
  writes.edit("plans#h6", "Yes", "scope-a", round1);
  await writes.send("plans#h6", "reply", "scope-a", async () => { throw new Error("timed out"); }, { target: round1 });
  writes.startNew("plans#h6", "scope-b");
  await writes.send("plans#h6", "reply", "scope-b", async () => ({ status: "ok", step: null, posted: "no", message: "Cleared.", fresh: null }), { target: round1, finish: true });
  assert.deepEqual([readWriteEntry("plans#h6").draft.unsent, readWriteEntry("plans#h6").draft.submitted, readWriteEntry("plans#h6").draft.body], [undefined, undefined, "Yes"]);
  // A notice derived from a card read is never marked as this reply's own answer (the panel then says
  // "An answer for this round is already on the card"); only the RPC's confirmation is.
  writes.edit("plans#h7", "Yes", "scope-a", round1);
  await writes.send("plans#h7", "reply", "scope-a", async () => { throw new Error("timed out"); }, { target: round1 });
  writes.edit("plans#h7", "No", "scope-a", round1);
  const read = readWriteEntry("plans#h7").draft;
  assert.deepEqual([editsLeftOnCard(read, { answered: true, round: 1 }, "none"), read.unsent], [true, undefined]);
});
