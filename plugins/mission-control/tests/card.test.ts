import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { entryOf, linesOf, readWriteEntry, replyInputOf, writes, type DraftTarget } from "bb-kata-decision-card/store.ts";
import type { ReplyInput, WriteResult } from "bb-kata-decision-card/types.ts";
import { webLinks } from "bb-kata-decision-card/web.ts";
import { isTask, taskReadOnly, taskActions, type TaskEntry, asWriteResult, cardDetailSchema, loadCard, nextView, replyGate, replyVia, type CallTaskView, type CardDetail, type CardView } from "../ui/card.ts";

const fixtureUrl = new URL("../node_modules/bb-kata-decision-card/fixtures/detail.json", import.meta.url);
/** A card exactly as the Kata task view's `detail` sends it (its own tests parse this file with its strict contract). */
const fixture = () => JSON.parse(readFileSync(fixtureUrl, "utf8")) as CardDetail;

/** A fake task view: answers each RPC from a queue and records what it was asked. */
function fakeTaskView(answers: Partial<Record<Parameters<CallTaskView>[0], (input: Record<string, unknown>) => unknown>>) {
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const call: CallTaskView = async (method, input) => {
    if (method === "replyStatus") return { reply: true, directReply: true };
    calls.push({ method, input });
    const answer = answers[method];
    if (!answer) throw Object.assign(new Error("no such method"), { code: "rpc_method_not_found" });
    return answer(input);
  };
  return { call, calls };
}

test("the modal reads the whole card from the task view, and says why when it cannot", async () => {
  // The task view's detail as it is today (0.2.0 included) and with fields it may add later.
  const { call, calls } = fakeTaskView({ detail: () => ({ ...fixture(), addedLater: true }) });
  const view = await loadCard(call, "acme#d1x2", false);
  assert.equal(view.kind, "card");
  if (view.kind === "card") {
    assert.equal(view.detail.decision?.question, "Ship the rollout in two stages?");
    assert.deepEqual(view.detail.decision?.links.map(link => link.kind), ["thread", "file", "url", "text"]);
    assert.equal(view.detail.writer?.scope, "scope-1");
  }
  assert.deepEqual(calls, [{ method: "detail", input: { ref: "acme#d1x2", refresh: false } }]);

  // A cached copy in another build's shape is read again from Kata once, then shown.
  const stale = fakeTaskView({ detail: input => input.refresh ? fixture() : { state: "ok", item: { ref: "acme#d1x2" } } });
  assert.equal((await loadCard(stale.call, "acme#d1x2", false)).kind, "card");
  assert.deepEqual(stale.calls.map(each => each.input.refresh), [false, true]);
  // Still unknown after that: the modal says so (with Retry) rather than render it.
  const odd = await loadCard(fakeTaskView({ detail: () => ({ state: "ok" }) }).call, "acme#d1x2", false);
  assert.deepEqual([odd.kind, odd.kind === "unavailable" && odd.reason], ["unavailable", "shape"]);

  // No task view, one not set up, Kata unreadable: the board's copy shows with the reason.
  const missing = await loadCard(async () => { throw Object.assign(new Error("not installed"), { code: "plugin_not_found" }); }, "acme#d1x2", false);
  assert.equal(missing.kind === "unavailable" && missing.reason, "no-task-view");
  const setup = await loadCard(fakeTaskView({ detail: () => ({ ...fixture(), state: "setup", item: null, decision: null }) }).call, "acme#d1x2", false);
  assert.equal(setup.kind === "unavailable" && setup.reason, "setup");
  const kata = await loadCard(fakeTaskView({ detail: () => ({ ...fixture(), state: "error", error: { kind: "daemon_unavailable", message: "Kata is down" }, item: null, decision: null }) }).call, "acme#d1x2", false);
  assert.deepEqual(kata.kind === "unavailable" && [kata.reason, kata.message], ["kata", "Kata is down"]);
  // Writes off there: the card still shows, read-only (no writer), with the task view's reason.
  const readOnly = await loadCard(fakeTaskView({ detail: () => ({ ...fixture(), writer: null, writesOff: "Writes are off." }) }).call, "acme#d1x2", false);
  assert.deepEqual(readOnly.kind === "card" && [readOnly.detail.writer, readOnly.detail.writesOff], [null, "Writes are off."]);
  assert.equal(cardDetailSchema.safeParse(fixture()).success, true);
});

/** What the card's Reply sends for the fixture's card, as the shared reply box builds it. */
function send(ref: string, reply: (input: ReplyInput) => Promise<WriteResult>, finish = false, description: string | null = null) {
  const card = fixture();
  const target: DraftTarget = { round: card.decision!.round, question: card.decision!.question, binding: card.decision!.binding };
  return writes.send(ref, "reply", card.writer!.scope, (draft, text) => reply(replyInputOf({ ...card.item!, ref }, card.decision!, card.writer!, draft, text)), { target, finish, description });
}
const typed = (ref: string, body: string) => writes.edit(ref, body, fixture().writer!.scope, { round: 1, question: fixture().decision!.question, binding: fixture().decision!.binding });

test("Reply goes through the task view's reply RPC, then refreshes the board and the card", async () => {
  const ok: WriteResult = { status: "ok", step: null, posted: "yes", notified: "yes", message: "Answer posted and flag cleared. Reply sent to thr_coord1. Receipt sent.", fresh: null };
  const { call, calls } = fakeTaskView({ reply: () => ok });
  const after: (WriteResult | null)[] = [];
  const reply = replyVia(call, result => after.push(result));

  // A draft typed in the modal outlives closing it: the store is not the component's.
  typed("acme#r1", "A: but keep it behind a flag");
  const requestId = readWriteEntry("acme#r1").draft.requestId;
  assert.equal(entryOf("acme#r1").draft.body, "A: but keep it behind a flag");

  await send("acme#r1", reply);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { method: "reply", input: {
    binding: fixture().decision!.binding, ref: "acme#r1", body: "A: but keep it behind a flag", requestId, priorRequestIds: [], scope: "scope-1", actor: "someone", attentionKey: "work.attention",
    revision: 7, attention: "needs-human", message: "Ship the rollout in two stages?", round: 1,
  } });
  // The answer is posted: the draft is consumed, the result stays for the modal, the board and card are read again.
  const entry = readWriteEntry("acme#r1");
  assert.deepEqual([entry.draft.body, entry.draft.sent, entry.result?.status, entry.busy], ["", "never", "ok", null]);
  assert.deepEqual(after, [ok]);
});

test("a legacy card or a downgrade while the modal is open never gets the answer", async () => {
  const old = fixture();
  delete old.decision!.binding;
  const shown = await loadCard(fakeTaskView({ detail: () => old }).call, "acme#d1x2", false);
  assert.ok(shown.kind === "card");
  const gate = replyGate(shown, true);
  assert.equal(gate.writer, null);
  assert.match(gate.why!, /reload bb/);
  for (const status of [{ reply: true }, { reply: true, directReply: false }, null]) {
    const calls: string[] = [];
    const ref = "acme#legacy";
    typed(ref, "private note");
    await send(ref, replyVia(async method => { calls.push(method); return status; }, () => {}));
    assert.deepEqual(calls, ["replyStatus"]);
    assert.match(entryOf(ref).result!.message, /reload bb/);
    assert.equal(entryOf(ref).draft.body, "private note");
  }
});

test("a partial reply keeps its draft for Reply: finish, and a lost notice is only a soft note", async () => {
  const partial: WriteResult = { status: "partial", step: "attention", posted: "yes", message: "The answer is posted; press Reply again to finish the remaining step.", fresh: null };
  const softNotify: WriteResult = { status: "ok", step: null, posted: "yes", notified: "yes", routeRecorded: true, receipt: "failed", message: "Reply sent to thr_coord1. Receipt unconfirmed.", fresh: null };
  const answers = [partial, softNotify];
  const { call, calls } = fakeTaskView({ reply: () => answers.shift() });
  let refreshes = 0;
  const reply = replyVia(call, () => { refreshes++; });

  typed("acme#r2", "B");
  await send("acme#r2", reply);
  const kept = readWriteEntry("acme#r2");
  assert.deepEqual([kept.draft.body, kept.draft.sent, kept.result?.status], ["B", "posted", "partial"]);

  // Finish reuses the same request, so the task view finds its own answer and posts nothing again.
  await send("acme#r2", reply, true);
  assert.equal(calls[1]!.input.requestId, calls[0]!.input.requestId);
  const done = readWriteEntry("acme#r2");
  assert.deepEqual([done.draft.sent, done.result?.status, done.result?.notified, done.result?.receipt], ["never", "ok", "yes", "failed"]);
  assert.equal(refreshes, 2);
});

test("a reply whose answer is lost, or in a shape this page does not know, is an unknown outcome to check", async () => {
  let refreshed = 0;
  const lost = replyVia(fakeTaskView({ reply: () => { throw new Error("connection lost"); } }).call, () => { refreshed++; });
  typed("acme#r3", "A");
  const requestId = readWriteEntry("acme#r3").draft.requestId;
  await send("acme#r3", lost);
  const entry = readWriteEntry("acme#r3");
  // The same request id stays, so a retry posts the answer at most once; the card is still read again.
  assert.deepEqual([entry.result?.status, entry.draft.sent, entry.draft.requestId, refreshed], ["unknown", "unknown", requestId, 1]);

  const odd = replyVia(fakeTaskView({ reply: () => ({ message: "Something new." }) }).call, () => {});
  typed("acme#r4", "A");
  await send("acme#r4", odd);
  assert.deepEqual([readWriteEntry("acme#r4").result?.status, readWriteEntry("acme#r4").result?.message], ["unknown", "Something new. Reload to check what was written."]);
});

test("the task view's page and the modal share one draft store per page", async () => {
  // Each plugin's bundle carries its own copy of the store module; both find the same store.
  const copy = await import(`${new URL("../node_modules/bb-kata-decision-card/store.ts", import.meta.url).href}?another-bundle`) as typeof import("bb-kata-decision-card/store.ts");
  typed("acme#r5", "Written in the modal");
  assert.equal(copy.entryOf("acme#r5").draft.body, "Written in the modal");
  assert.equal(copy.entryOf("acme#r5").draft.requestId, entryOf("acme#r5").draft.requestId);
});

test("Reply needs the task view's yes and a writer from a read that is still good; otherwise the modal says why", async () => {
  const shown = await loadCard(fakeTaskView({ detail: () => fixture() }).call, "acme#d1x2", false) as Extract<CardView, { kind: "card" }>;
  // Review & reply, and a writer: the card can be answered.
  assert.equal(replyGate(shown, true).writer?.scope, "scope-1");
  // Review card (replyStatus said no, or could not be asked): read-only, even with a writer in the read.
  const off = replyGate(shown, false);
  assert.deepEqual([off.writer, off.why?.startsWith("The Kata task view says replies cannot go out now")], [null, true]);
  // The task view's own reason, when its read has no writer.
  assert.deepEqual(replyGate({ ...shown, detail: { ...shown.detail, writer: null, writesOff: "Writes are off." } }, true), { writer: null, why: "Writes are off." });

  // A read again that fails keeps the copy shown, marked, and turns Reply off until a read succeeds.
  const failed = await loadCard(fakeTaskView({ detail: () => { throw new Error("Kata is down"); } }).call, "acme#d1x2", true);
  const kept = nextView(shown, failed);
  assert.equal(kept.kind, "card");
  if (kept.kind === "card") {
    assert.equal(kept.detail, shown.detail);
    assert.match(kept.failure ?? "", /Kata is down/);
    assert.deepEqual([replyGate(kept, true).writer, replyGate(kept, true).why?.startsWith("The last read of this card failed")], [null, true]);
  }
  // The next good read clears it.
  const good = nextView(kept, shown);
  assert.deepEqual([good.kind, good.kind === "card" && good.failure, good.kind === "card" && replyGate(good, true).writer !== null], ["card", null, true]);
  // A task view that went away shows the board's copy instead.
  assert.equal(nextView(shown, { kind: "unavailable", reason: "no-task-view", message: "gone" }).kind, "unavailable");
});

test("the modal yields keys only to bb overlays that are open, and focus falls back to Needs you", async () => {
  const { overlayOpen, focusLost, focusBoard } = await import("../ui/focus.ts");
  type Fake = { name: string; attrs: string[]; ancestors: string[]; shown: boolean; focused?: boolean };
  /** A fake element: `attrs` are selectors it matches itself, `ancestors` ones an ancestor matches. */
  const el = (name: string, attrs: string[], ancestors: string[] = [], shown = true): Fake & { closest(s: string): unknown; matches(s: string): boolean; contains(o: unknown): boolean; getClientRects(): { length: number }; focus(): void } => ({
    name, attrs, ancestors, shown,
    matches(selector) { return selector.split(", ").some(each => attrs.includes(each)); },
    closest(selector) { return selector.split(", ").some(each => attrs.includes(each) || ancestors.includes(each)) ? this : null; },
    contains(other) { return other === this; },
    getClientRects() { return { length: shown ? 1 : 0 }; },
    focus() { this.focused = true; },
  });
  type El = ReturnType<typeof el>;
  const page = (elements: El[]) => ({ querySelectorAll: () => elements, querySelector: () => null, activeElement: null, body: null });
  const dialog = el("modal", ["[role='dialog']"]);

  // Always-present parts of bb that are not open overlays: the phone sidebar (a closed, inert sheet),
  // a hidden menu, the queued-messages list (a plain listbox).
  const sidebar = el("sidebar", ["[role='dialog']", "[data-state='closed']", "[inert]"]);
  const hiddenMenu = el("menu", ["[role='menu']"], ["[aria-hidden='true']"]);
  const queued = el("queued", ["[role='listbox']"]);
  const offscreen = el("popover", ["[data-radix-popper-content-wrapper]"], [], false);
  assert.equal(overlayOpen(page([dialog, sidebar, hiddenMenu, queued, offscreen]), dialog), false);
  // Open ones own Esc and focus: a menu, ⌘K's dialog, a listbox in a popover.
  assert.equal(overlayOpen(page([dialog, el("menu", ["[role='menu']"])]), dialog), true);
  assert.equal(overlayOpen(page([dialog, el("palette", ["[role='dialog']", "[data-state='open']"])]), dialog), true);
  assert.equal(overlayOpen(page([dialog, el("picker", ["[role='listbox']"], ["[data-radix-popper-content-wrapper]"])]), dialog), true);

  // Focus on the body (its button was disabled or removed) is lost; it goes to the card's button,
  // else the Needs you section, else the tile.
  const body = {};
  assert.equal(focusLost({ activeElement: body, body }), true);
  assert.equal(focusLost({ activeElement: dialog, body }), false);
  const list = el("list", []), tile = el("tile", []);
  const board = (found: Record<string, El>) => ({ querySelector: (selector: string) => found[selector] ?? null });
  assert.equal(focusBoard(board({ "[data-focus='needs-you-list']": list, "[data-focus='needs-you-tile']": tile }), "acme#gone"), true);
  assert.deepEqual([list.focused, tile.focused], [true, undefined]);
  focusBoard(board({ "[data-focus='needs-you-tile']": tile }), null);
  assert.equal(tile.focused, true);
});

test("Reply with notes on the description sends one reply: each note after the lines it quotes, then the reply", async () => {
  const ok: WriteResult = { status: "ok", step: null, posted: "yes", notified: "yes", message: "Answer posted and flag cleared. Reply sent to thr_coord1. Receipt sent.", fresh: null };
  const { call, calls } = fakeTaskView({ reply: () => ok });
  const reply = replyVia(call, () => {});
  const body = "## Rollout\n\n1. Stage one: internal\n2. Stage two: everyone\n   after a week";
  const target = { round: 1, question: fixture().decision!.question, binding: fixture().decision!.binding };
  const note = (start: number, end: number, text: string) => (list: Parameters<Parameters<typeof writes.annotate>[1]>[0]) =>
    [...list, { id: `n${start}`, start, end, quote: linesOf(body, start, end), note: text }];

  // Two notes, the later lines first, and an option picked in the reply box.
  writes.annotate("acme#r9", note(4, 5, "A week is too long; three days."), "scope-1", target);
  writes.annotate("acme#r9", note(3, 3, "Include support."), "scope-1", target);
  typed("acme#r9", "A");
  await send("acme#r9", reply, false, body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.input.body, [
    "> 1. Stage one: internal", "", "Include support.", "",
    "> 2. Stage two: everyone", ">    after a week", "", "A week is too long; three days.", "",
    "A",
  ].join("\n"));
  // The rest of the request is the reply as before; the posted answer consumes the notes too.
  assert.deepEqual([calls[0]!.input.round, calls[0]!.input.priorRequestIds, calls[0]!.input.message], [1, [], "Ship the rollout in two stages?"]);
  assert.deepEqual(readWriteEntry("acme#r9").draft.annotations, []);
});

test("a retry after a lost answer sends the same reply even after a note edit, and the edit stays as unsent", async () => {
  const ok: WriteResult = { status: "ok", step: null, posted: "yes", notified: "yes", message: "Answer posted and flag cleared. Reply sent to thr_coord1. Receipt sent.", fresh: null };
  const answers: (() => unknown)[] = [() => { throw new Error("timed out"); }, () => ok];
  const { call, calls } = fakeTaskView({ reply: () => answers.shift()!() });
  const reply = replyVia(call, () => {});
  const body = "## Rollout\n\n1. Stage one: internal";
  const target = { round: 1, question: fixture().decision!.question, binding: fixture().decision!.binding };
  writes.annotate("acme#r10", list => [...list, { id: "n1", start: 3, end: 3, quote: linesOf(body, 3, 3), note: "Yes." }], "scope-1", target);
  await send("acme#r10", reply, false, body);
  writes.annotate("acme#r10", list => list.map(each => ({ ...each, note: "Actually no." })), "scope-1", target);
  await send("acme#r10", reply, false, body);
  // Both sends carry the same body and request: Kata posts it at most once, and never the edit.
  assert.deepEqual(calls.map(each => each.input.body), ["> 1. Stage one: internal\n\nYes.", "> 1. Stage one: internal\n\nYes."]);
  assert.equal(calls[1]!.input.requestId, calls[0]!.input.requestId);
  const left = readWriteEntry("acme#r10").draft;
  assert.deepEqual([left.unsent, left.annotations?.[0]?.note], ["own", "Actually no."]);
});

test("Mission control reads a queued Reply notice, and shows an answer it cannot read by its message", () => {
  const queuedUntil = new Date(2026, 0, 9, 14, 32).getTime();
  const queued: WriteResult = { status: "ok", step: null, posted: "yes", notified: "queued", queuedUntil, queuedFor: "claude-code",
    routeRecorded: true, receipt: "queued", receiptQueuedUntil: queuedUntil + 120_000, message: "Reply queued to thr_coord1. Receipt queued.", fresh: null };
  assert.deepEqual(asWriteResult(queued), queued);
  // What a Mission control page from before `queued` does with it: a notice value it does not know.
  const unknownShape = asWriteResult({ ...queued, notified: "later" });
  assert.deepEqual([unknownShape.status, unknownShape.posted, unknownShape.message], ["unknown", "unknown", `${queued.message} Reload to check what was written.`]);
});

test("plain questions and task titles link only web URLs, including fragments and balanced parentheses", () => {
  const text = "Check https://example.org/#answers → see (http://example.test/a(b)). <b>javascript:alert(1)</b> https://.";
  assert.deepEqual([...webLinks(text)].map(link => link.href), ["https://example.org/#answers", "http://example.test/a(b)"]);
});

test("only current human requests can comment or resolve through Tasks, refreshing after each action", async () => {
  const detail = fixture();
  detail.decision = null;
  const item = detail.item!;
  const entry: TaskEntry = {
    id: "task", source: "kata", signal: "needs-human", reason: item.attentionMessage!,
    itemRef: item.ref, itemTitle: item.title, itemUrl: item.url, threadId: null,
    initiativeTitle: null, initiativeRef: null, lane: null,
  };
  assert.ok(isTask(entry));
  assert.equal(isTask({ ...entry, source: "bb", threadId: "thr_example" }), false);
  assert.equal(isTask({ ...entry, signal: "stuck" }), false);
  const ok = () => ({ status: "ok", posted: "yes", message: "Posted", step: null, fresh: null });
  const { call, calls } = fakeTaskView({ detail: () => detail, guardedComment: ok, resolve: ok });
  const view = await loadCard(call, item.ref, true);
  assert.equal(view.kind, "card");
  assert.equal(taskReadOnly(entry, view, true), null);
  assert.ok(taskReadOnly(entry, view, false));
  assert.ok(taskReadOnly(entry, { ...view, failure: "offline" }, true));
  for (const changed of [{ state: "stale" as const }, { writer: null }, { decision: fixture().decision },
    { item: { ...item, status: "closed" } }, { item: { ...item, attention: null } },
    { item: { ...item, attentionMessage: "A new question" } }]) {
    assert.ok(taskReadOnly(entry, { ...view, detail: { ...view.detail, ...changed } }, true));
  }
  let refreshes = 0;
  const actions = taskActions(call, entry, view.detail.item, () => { refreshes++; });
  const { scope, actor, attentionKey } = detail.writer!;
  const input = { scope, actor, attentionKey, ref: item.ref, body: "Looks good.", requestId: "req-1234" };
  const guard = { revision: item.revision!, attention: entry.signal, message: entry.reason };
  item.revision = guard.revision + 1; // The refresh cannot rebind the comment to a later revision.
  assert.equal((await actions.comment(input)).status, "ok");
  item.revision = guard.revision;
  const resolve = { ...input, requestId: "req-1235", attention: entry.signal, message: entry.reason, revision: item.revision! };
  assert.equal((await actions.resolve(resolve)).status, "ok");
  detail.writer!.scope = "changed";
  assert.equal((await actions.comment(input)).posted, "no");
  detail.writer!.scope = scope;
  item.attention = "stuck";
  assert.equal((await actions.resolve(resolve)).posted, "no");
  assert.deepEqual(calls.filter(c => c.method !== "detail"), [{ method: "guardedComment", input: { ...input, ...guard } }, { method: "resolve", input: resolve }]);
  assert.equal(refreshes, 4);
  item.attention = entry.signal;
  const older = fakeTaskView({ detail: () => detail });
  await assert.rejects(taskActions(older.call, entry, view.detail.item, () => {}).comment(input), /no such method/);
  assert.deepEqual(older.calls.map(c => c.method), ["detail", "guardedComment"]);
});
