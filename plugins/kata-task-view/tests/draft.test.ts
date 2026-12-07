import { test } from "node:test";
import assert from "node:assert/strict";
import type { Decision, Item, Writer, WriteResult } from "../contract.ts";
import { composeReply, draftText, editDraft, linesOf, newDraft, pickOption, placeAnnotation, readWriteEntry, REPLY_MAX, replyMode, sendBlock, settleDraft, targetChange, targetOf, writes, type Draft } from "../ui/draft.ts";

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
  // A message of only spaces reads as no question, but its key is still there to clear: Finish stays.
  assert.equal(replyMode({ ...card, attention: null, attentionMessage: null }, { ...decision, state: "answered", question: null, answered: true }, writer), "finish");
  assert.equal(replyMode(card, { ...decision, unreadable: ["decision.round"] }, writer), "round");
});

test("a reply with notes on the description sends each note after the lines it quotes, then the reply", async () => {
  const description = "## Decisions\n\n1. Ship on Friday\n2. Keep the old API\n   for one more release\n3. Drop the beta flag";
  const note = (id: string, start: number, end: number, text: string) => ({ id, start, end, quote: linesOf(description, start, end), note: text });
  // Notes compose in the description's order, whatever order they were written in; a multi-line
  // region quotes every line, and an empty line inside one keeps the quote going.
  const notes = [note("n2", 4, 5, "Agree.\nBut set a date."), note("n1", 3, 3, "Make it Monday."), note("n3", 1, 2, "  ")];
  assert.equal(composeReply("B, and see my notes.", notes), [
    "> 1. Ship on Friday", "", "Make it Monday.", "",
    "> 2. Keep the old API", ">    for one more release", "", "Agree.\nBut set a date.", "",
    "B, and see my notes.",
  ].join("\n"));
  assert.equal(composeReply("", [note("n4", 1, 2, "Fine.")]), "> ## Decisions\n>\n\nFine.");
  // No notes (or only empty ones): the reply box's text exactly, as before annotations.
  assert.equal(composeReply("  B \n", []), "  B \n");
  assert.equal(composeReply("B", [note("n3", 1, 2, "")]), "B");

  // Notes live on the draft: they bind it like text does, a send that certainly posted nothing
  // gives changed notes a new request id, and the reply RPC gets the composed text.
  const target = { round: 1, question: "Ship it?" };
  writes.annotate("plans#n1", list => [...list, note("n1", 3, 3, "Make it Monday.")], "scope-a", target);
  assert.deepEqual([readWriteEntry("plans#n1").draft.scope, draftText(readWriteEntry("plans#n1").draft)], ["scope-a", "> 1. Ship on Friday\n\nMake it Monday."]);
  const sent: Draft[] = [];
  await writes.send("plans#n1", "reply", "scope-a", async request => { sent.push(request); return nothing; }, { target });
  writes.annotate("plans#n1", list => list.map(each => ({ ...each, note: "Make it Tuesday." })), "scope-a", target);
  assert.notEqual(readWriteEntry("plans#n1").draft.requestId, sent[0]!.requestId);
  assert.deepEqual(readWriteEntry("plans#n1").draft.priorRequestIds, [sent[0]!.requestId]);
  // A posted reply consumes its notes with its text.
  await writes.send("plans#n1", "reply", "scope-a", async request => { sent.push(request); return ok; }, { target });
  assert.deepEqual([draftText(sent[1]!), readWriteEntry("plans#n1").draft.annotations], ["> 1. Ship on Friday\n\nMake it Tuesday.", []]);
  // Only notes left empty: nothing to send, and the draft is bound to nothing.
  writes.annotate("plans#n2", list => [...list, note("n5", 1, 1, "")], "scope-a", target);
  await writes.send("plans#n2", "reply", "scope-a", async request => { sent.push(request); return ok; }, { target });
  assert.deepEqual([sent.length, readWriteEntry("plans#n2").draft.scope], [2, null]);
  // A reply too long for the reply RPC never goes out.
  writes.annotate("plans#n2", list => [...list, { ...note("n6", 1, 1, "x".repeat(REPLY_MAX)) }], "scope-a", target);
  await writes.send("plans#n2", "reply", "scope-a", async request => { sent.push(request); return ok; }, { target });
  assert.equal(sent.length, 2);

  // A note keeps its place when the description moves its lines, and is detached when they go.
  assert.deepEqual(placeAnnotation(`Intro\n${description}`, note("n2", 4, 5, "")), { start: 5, end: 6 });
  assert.equal(placeAnnotation("Something else", note("n2", 4, 5, "")), null);
});
