import { test } from "node:test";
import assert from "node:assert/strict";
import { cardsForDoc, docKey, docTargetOf, excerptOf, markdownPlace, meaningfulElement, offerCard, openedFrom, selectorFor, sourceFor, withdrawCard, type CardForNotes, type SelectorNode } from "bb-kata-decision-card/linked.ts";
import { composeReply, editedSinceSent, newDraft, notedAnnotations, readNoteCount, writes, type Annotation } from "../ui/draft.ts";
import type { DecisionLink } from "../contract.ts";

const report = `# Rollout plan

## Option A

Ship it **behind a flag** to [beta users](https://example.test/beta).
Recommended: yes.

## Option B

- Ship to everyone
  at once.
Recommended: yes.
`;

test("a selection in a Markdown document is placed on its source lines, or given as an excerpt when that cannot be told", () => {
  // Rendered text, without the Markdown: matched word by word, over line breaks too.
  assert.deepEqual(markdownPlace(report, "Ship it behind a flag to beta users."), { kind: "lines", start: 5, end: 5 });
  assert.deepEqual(markdownPlace(report, "Ship to everyone\nat once."), { kind: "lines", start: 10, end: 11 });
  assert.deepEqual(markdownPlace(report, "Option B Ship to everyone"), { kind: "lines", start: 8, end: 10 });
  // The same words twice, or not at all: only the excerpt, saying why.
  assert.deepEqual(markdownPlace(report, "Recommended: yes."), { kind: "excerpt", why: "appears 2 times in the file" });
  assert.deepEqual(markdownPlace(report, "Ship it tomorrow"), { kind: "excerpt", why: "not found in the file" });
});

test("an excerpt is one line of at most 200 characters, cut with an ellipsis", () => {
  assert.equal(excerptOf("  Ship it\n\n behind a flag. "), "Ship it behind a flag.");
  const long = excerptOf("word ".repeat(100));
  assert.equal(long.length <= 200, true);
  assert.equal(long.endsWith("…"), true);
});

/** A small DOM: body > main > section#risks (p, p > em), section (p, p). */
function el(tagName: string, id = "", children: SelectorNode[] = []): SelectorNode {
  const node: SelectorNode = { tagName: tagName.toUpperCase(), id, parentElement: null, children };
  for (const child of children) child.parentElement = node;
  return node;
}
const em = el("em");
const target = el("p", "", [em]);
const risks = el("section", "risks", [el("p"), target]);
const plain = el("p");
el("body", "", [el("main", "", [risks, el("section", "", [el("p"), plain])])]);

test("an HTML selection is named by a short selector: an id, then the shortest unique nth-of-type tail", () => {
  // Inline text climbs to its block; under an id it is short.
  assert.equal(selectorFor(meaningfulElement(em)), "#risks > p:nth-of-type(2)");
  // Without an id: the shortest tail of steps that the page says names only this element.
  const tried: string[] = [];
  assert.equal(selectorFor(plain, selector => { tried.push(selector); return selector.includes(" > "); }), "section:nth-of-type(2) > p:nth-of-type(2)");
  assert.deepEqual(tried, ["p:nth-of-type(2)", "section:nth-of-type(2) > p:nth-of-type(2)"]);
  // Without a check, the whole path from the body.
  assert.equal(selectorFor(plain), "main > section:nth-of-type(2) > p:nth-of-type(2)");
});

const note = (id: string, text: string, extra: Partial<Annotation> = {}): Annotation => ({ id, start: 1, end: 1, quote: "Rollout plan", note: text, ...extra });
const doc = (link: number, path: string, at: NonNullable<Annotation["source"]>["at"]) => ({ label: link === 0 ? "Rollout report" : "Plan", path, link, at });

test("the reply sends notes on the description first, then notes on linked documents by file in link order, then the reply", () => {
  const notes = [
    note("d2", "Second link.", { start: 0, end: 0, quote: "A table", source: doc(1, "/srv/plan.html", { kind: "selector", selector: "#risks > p:nth-of-type(2)" }) }),
    note("d1", "Later lines.", { start: 10, end: 11, quote: "Ship to everyone at once.", source: doc(0, "reports/rollout.md", { kind: "lines" }) }),
    note("n1", "On the title."),
    note("d0", "Earlier line.", { start: 5, end: 5, quote: "Ship it behind a flag", source: doc(0, "reports/rollout.md", { kind: "lines" }) }),
    note("d3", "Twice?", { start: 0, end: 0, quote: "Recommended: yes.", source: doc(0, "reports/rollout.md", { kind: "excerpt", why: "appears 2 times in the file" }) }),
  ];
  assert.equal(composeReply("B.", notes, report), [
    "> Rollout plan", "", "On the title.", "",
    "> Rollout report · reports/rollout.md:L5", "> \"Ship it behind a flag\"", "", "Earlier line.", "",
    "> Rollout report · reports/rollout.md:L10–L11", "> \"Ship to everyone at once.\"", "", "Later lines.", "",
    "> Rollout report · reports/rollout.md (excerpt only: appears 2 times in the file)", "> \"Recommended: yes.\"", "", "Twice?", "",
    "> Plan · /srv/plan.html @ #risks > p:nth-of-type(2)", "> \"A table\"", "", "Second link.", "",
    "B.",
  ].join("\n"));
  // Description notes alone compose exactly as before.
  assert.equal(composeReply("B.", [note("n1", "On the title.")], report), "> Rollout plan\n\nOn the title.\n\nB.");
});

test("notes on documents share the draft store unchanged: description notes, counts and edits keep their old meaning", () => {
  const sourced = note("d1", "Yes.", { quote: "Ship it", source: doc(0, "a.md", { kind: "lines" }) });
  // An older bundle's draft (no field for sources) composes as before, and its notes are on the description.
  assert.deepEqual(notedAnnotations([note("n1", "x"), sourced]).map(each => each.id), ["n1"]);
  writes.annotate("plans#l1", list => [...list, note("n1", "x"), sourced], "scope-a");
  assert.equal(readNoteCount("plans#l1"), 1);
  // A note moved to another document is an edit since a send.
  const sent = { text: "t", body: "", annotations: [sourced] };
  assert.equal(editedSinceSent({ ...newDraft("id-1", "", [{ ...sourced, source: doc(0, "b.md", { kind: "lines" }) }]), submitted: sent }), true);
  assert.equal(editedSinceSent({ ...newDraft("id-1", "", [sourced]), submitted: sent }), false);
});

test("a document's notes join the card whose Annotate opened it, else the one card linking it, else one you pick", () => {
  const link: DecisionLink = { kind: "thread-storage", label: "Rollout report", threadId: "thr_one", path: "reports/rollout.md" };
  const file: DecisionLink = { kind: "file", label: "Plan", path: "/srv/plan.html", hostId: "host_a" };
  const card = (ref: string, links: DecisionLink[]): CardForNotes => ({ ref, title: ref, scope: "scope-a", target: { round: 1, question: "Ship?" }, links });
  // How the viewer is opened for each: bb hands it the thread and storage path, or the host path.
  const key = docKey({ kind: "thread-storage", threadId: "thr_one", path: "reports/rollout.md" })!;
  assert.equal(docKey(docTargetOf(link)!), key);
  assert.equal(docKey({ kind: "host", threadId: "thr_x", path: "/srv/plan.html" }), docKey(docTargetOf(file)!));
  assert.equal(docTargetOf({ kind: "thread-storage", label: "Data", threadId: "thr_one", path: "data.csv" }), null);

  offerCard(card("plans#c1", [file, link]));
  offerCard(card("plans#c2", []));
  assert.equal(cardsForDoc(key).card?.ref, "plans#c1");
  assert.deepEqual(sourceFor(card("plans#c1", [file, link]), key, "reports/rollout.md", { kind: "lines" }), { label: "Rollout report", path: "reports/rollout.md", link: 1, at: { kind: "lines" } });
  // Two cards link it: the one whose Annotate opened it.
  offerCard(card("plans#c3", [link]));
  assert.equal(cardsForDoc(key).card, null);
  assert.deepEqual(cardsForDoc(key).choices.map(each => each.ref), ["plans#c1", "plans#c3", "plans#c2"]);
  openedFrom("plans#c3", docTargetOf(link)!);
  assert.equal(cardsForDoc(key).card?.ref, "plans#c3");
  // That card no longer takes a reply: back to the one card still linking it.
  withdrawCard("plans#c3");
  assert.equal(cardsForDoc(key).card?.ref, "plans#c1");
});
