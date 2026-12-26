import { test } from "node:test";
import assert from "node:assert/strict";
import { cardFor, choicesFor, docKey, docTargetOf, excerptOf, markdownPlace, meaningfulElement, offerCard, openedFrom, selectorFor, sourceFor, tabKey, withdrawCard, type CardForNotes, type SelectorNode } from "bb-kata-decision-card/linked.ts";
import { composeReply, editedSinceSent, linkedNotes, linkedQuote, newDraft, notedAnnotations, onDescription, quoteLines, readNoteCount, writes, type Annotation, type NoteDoc, type NoteSource } from "../ui/draft.ts";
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
  // A drag that clips the first and last words.
  assert.deepEqual(markdownPlace(report, "hip to everyone at onc"), { kind: "lines", start: 10, end: 11 });
  // Entities read as their characters.
  assert.deepEqual(markdownPlace("Ship &amp; learn.\n\nThen review.\n", "Ship & learn."), { kind: "lines", start: 1, end: 1 });
  // Words that also appear in hidden text (a link definition) give no place: the shown match may not be the one selected.
  assert.deepEqual(markdownPlace("Ship &amp; learn.\n\n[ship]: https://example.test/ship-learn\n", "Ship & learn."), { kind: "excerpt", why: "appears 2 times in the file" });
  // A second match anywhere, hidden or formatted text included, means no place.
  assert.deepEqual(markdownPlace("See <https://example.test/x>.\n\nRun `https://example.test/x` now.\n", "https://example.test/x"), { kind: "excerpt", why: "appears 2 times in the file" });
  assert.deepEqual(markdownPlace("Use the [guide](https://example.test/rollout-plan).\n\nRollout plan below.\n", "Rollout plan"), { kind: "excerpt", why: "appears 2 times in the file" });
  // The same words twice, or not at all: only the excerpt, saying why.
  assert.deepEqual(markdownPlace(report, "Recommended: yes."), { kind: "excerpt", why: "appears 2 times in the file" });
  assert.deepEqual(markdownPlace(report, "Ship it tomorrow"), { kind: "excerpt", why: "not found in the file" });
});

test("an excerpt is one line of at most 200 characters, cut with an ellipsis and never inside a character", () => {
  assert.equal(excerptOf("  Ship it\n\n behind a flag. "), "Ship it behind a flag.");
  const long = excerptOf("word ".repeat(100));
  assert.equal(long.length <= 200 && long.endsWith("…"), true);
  const emoji = excerptOf(`${"a".repeat(198)}😀 and more`);
  assert.equal(emoji.length <= 200 && !/[\ud800-\udbff](?![\udc00-\udfff])/.test(emoji), true);
});

/** A small DOM and a matcher for the selectors `selectorFor` writes (`#id`, `tag`, `tag:nth-of-type(n)`, `>` and descendant). */
function el(tagName: string, id = "", children: SelectorNode[] = []): SelectorNode {
  const node: SelectorNode = { tagName: tagName.toUpperCase(), id, parentElement: null, children };
  for (const child of children) child.parentElement = node;
  return node;
}
const all = (node: SelectorNode): SelectorNode[] => [node, ...Array.from(node.children).flatMap(all)];
function simple(node: SelectorNode, selector: string): boolean {
  if (selector.startsWith("#")) return node.id === selector.slice(1);
  const [, tag, nth] = /^([a-z0-9]+)(?::nth-of-type\((\d+)\))?$/.exec(selector)!;
  if (node.tagName.toLowerCase() !== tag) return false;
  return !nth || Array.from(node.parentElement?.children ?? []).filter(each => each.tagName === node.tagName).indexOf(node) + 1 === Number(nth);
}
function matches(node: SelectorNode, parts: string[], at: number): boolean {
  if (!simple(node, parts[at]!)) return false;
  if (at === 0) return true;
  if (parts[at - 1] === ">") return node.parentElement !== null && matches(node.parentElement, parts, at - 2);
  for (let up = node.parentElement; up; up = up.parentElement) if (matches(up, parts, at - 2)) return true;
  return false;
}
/** Whether a selector selects exactly `element` under `root`, as the page checks with querySelectorAll. */
const resolvesIn = (root: SelectorNode, element: SelectorNode) => (selector: string) => {
  const parts = selector.split(" ").flatMap((token, index, tokens) => index > 0 && token !== ">" && tokens[index - 1] !== ">" ? [" ", token] : [token]);
  const found = all(root).filter(node => matches(node, parts, parts.length - 1));
  return found.length === 1 && found[0] === element;
};

test("an HTML selection is named by a short selector that selects exactly its block, or not at all", () => {
  // Inline text climbs to its block; under an id it is short.
  const em = el("em");
  const second = el("p", "", [em]);
  const page = el("body", "", [el("main", "", [el("section", "risks", [el("p"), second])])]);
  assert.equal(selectorFor(meaningfulElement(em), resolvesIn(page, second)), "#risks p:nth-of-type(2)");
  // A paragraph whose shorter paths also name a nested section's paragraph: anchored at the body.
  const outer = el("p");
  const nested = el("body", "", [el("section", "", [outer, el("section", "", [el("p")])])]);
  assert.equal(selectorFor(outer, resolvesIn(nested, outer)), "body > section > p");
  // Nothing names it alone: no selector, so the note gives its excerpt.
  assert.equal(selectorFor(outer, () => false), null);
});

const rollout: NoteDoc = { kind: "thread-storage", threadId: "thr_one", path: "reports/report.md" };
const other: NoteDoc = { kind: "thread-storage", threadId: "thr_two", path: "reports/report.md" };
const plan: NoteDoc = { kind: "host", hostId: "host_a", path: "/srv/plan.html" };
const links: DecisionLink[] = [
  { kind: "thread-storage", label: "Rollout", threadId: "thr_one", path: "reports/report.md" },
  { kind: "file", label: "Plan", path: "/srv/plan.html", hostId: "host_a" },
  { kind: "thread-storage", label: "Second report", threadId: "thr_two", path: "reports/report.md" },
];
const card = (ref: string, cardLinks: DecisionLink[] = links): CardForNotes => ({ ref, title: ref, scope: "scope-a", target: { uid: null, question: "Ship?" }, links: cardLinks });
/** A note on a document, made as the viewer makes it. */
function docNote(id: string, doc: NoteDoc, excerpt: string, at: NoteSource["at"], note: string, lines = { start: 0, end: 0 }, on: DecisionLink[] = links): Annotation {
  const source = sourceFor(card("plans#x", on), doc, excerpt, at);
  return { id, ...lines, quote: linkedQuote(source, lines), note, source };
}
const descriptionNote = (id: string, text: string): Annotation => ({ id, start: 1, end: 1, quote: "Rollout plan", note: text });

test("the reply sends description notes first, then document notes grouped by file in the card's link order, then the reply", () => {
  // Added while the plan was the first link; the links are now as above.
  const before = [links[1]!, links[0]!, links[2]!];
  const notes = [
    docNote("r2", other, "Same name, other thread", { kind: "lines" }, "Other report.", { start: 2, end: 2 }),
    docNote("p1", plan, "A table", { kind: "selector", selector: "#risks p" }, "Plan, first.", undefined, before),
    docNote("a1", rollout, "Ship to everyone at once.", { kind: "lines" }, "Later lines.", { start: 10, end: 11 }),
    descriptionNote("n1", "On the title."),
    docNote("a2", rollout, "Recommended: yes.", { kind: "excerpt", why: "appears 2 times in the file" }, "Twice?"),
    docNote("p2", plan, "Risks", { kind: "selector", selector: "#risks" }, "Plan, second."),
  ];
  assert.equal(composeReply("B.", notes, report, links), [
    "> Rollout plan", "", "On the title.", "",
    "> Rollout · reports/report.md:L10–L11", "> \"Ship to everyone at once.\"", "", "Later lines.", "",
    "> Rollout · reports/report.md (excerpt only: appears 2 times in the file)", "> \"Recommended: yes.\"", "", "Twice?", "",
    "> Plan · /srv/plan.html @ #risks p", "> \"A table\"", "", "Plan, first.", "",
    "> Plan · /srv/plan.html @ #risks", "> \"Risks\"", "", "Plan, second.", "",
    "> Second report · reports/report.md:L2", "> \"Same name, other thread\"", "", "Other report.", "",
    "B.",
  ].join("\n"));
  // Description notes alone compose exactly as before.
  assert.equal(composeReply("B.", [descriptionNote("n1", "On the title.")], report), "> Rollout plan\n\nOn the title.\n\nB.");
});

test("document notes share the draft store unchanged: an older bundle still sends their reference, and description notes keep their meaning", () => {
  const note = docNote("d1", rollout, "Ship it", { kind: "lines" }, "Yes.", { start: 5, end: 5 });
  // An older bundle quotes `quote` as a description note: the same lines the reply sends now.
  assert.equal(`${quoteLines(note.quote)}\n\nYes.`, composeReply("", [note], null, links));
  assert.deepEqual(notedAnnotations([descriptionNote("n1", "x"), note]).map(each => each.id), ["n1"]);
  writes.annotate("plans#l1", list => [...list, descriptionNote("n1", "x"), note], "scope-a");
  assert.equal(readNoteCount("plans#l1"), 1);
  // The same note on another document is an edit since a send.
  const sent = { text: "t", body: "", annotations: [note] };
  assert.equal(editedSinceSent({ ...newDraft("id-1", "", [{ ...note, source: { ...note.source!, doc: other } }]), submitted: sent }), true);
  assert.equal(editedSinceSent({ ...newDraft("id-1", "", [note]), submitted: sent }), false);
});

test("a document's notes go only to the card an Annotate opened its tab from, or to the card picked for that open", () => {
  const target = docTargetOf(links[0]!)!;
  // How the viewer is opened: bb hands it the thread and storage path, or the host path.
  const tasks = tabKey("kata-task-view", { kind: "thread-storage", threadId: "thr_one", path: "reports/report.md" })!;
  const board = tabKey("mission-control", { kind: "thread-storage", threadId: "thr_one", path: "reports/report.md" })!;
  assert.equal(tabKey("kata-task-view", target), tasks);
  assert.equal(tabKey("kata-task-view", { kind: "host", threadId: "thr_x", path: "/srv/plan.html" }), tabKey("kata-task-view", docTargetOf(links[1]!)!));
  assert.equal(docTargetOf({ kind: "thread-storage", label: "Data", threadId: "thr_one", path: "data.csv" }), null);

  offerCard(card("plans#c1"));
  offerCard(card("plans#c2", []));
  // Shown cards are only offered: none is chosen until an Annotate open or a pick.
  assert.equal(cardFor(tasks, null), null);
  assert.deepEqual(choicesFor(target).map(each => each.ref), ["plans#c1", "plans#c2"]);
  openedFrom("kata-task-view", card("plans#c1"), target);
  assert.equal(cardFor(tasks, null)?.ref, "plans#c1");
  // The same file opened from another card in Mission control: its own tab, its own card.
  openedFrom("mission-control", card("plans#c4"), target);
  assert.deepEqual([cardFor(tasks, null)?.ref, cardFor(board, null)?.ref], ["plans#c1", "plans#c4"]);
  // A pick for the tab's open counts; a later Annotate into that tab wins over it.
  const open = (globalThis as Record<symbol, { opened: Map<string, { open: number }> }>)[Symbol.for("bb-kata-decision-card/doc-notes@2")]!.opened.get(tasks)!.open;
  assert.equal(cardFor(tasks, { ref: "plans#c2", open })?.ref, "plans#c2");
  openedFrom("kata-task-view", card("plans#c3"), target);
  assert.equal(cardFor(tasks, { ref: "plans#c2", open })?.ref, "plans#c3");
  // Its panel closes (Mission control closes its modal on Annotate): the open still names the card.
  offerCard(card("plans#c3"));
  withdrawCard("plans#c3", "gone");
  assert.equal(cardFor(tasks, null)?.ref, "plans#c3");
  assert.deepEqual(choicesFor(target).map(each => each.ref), ["plans#c1", "plans#c2"]);
  // It is shown no longer taking a reply: its opens end, and nothing is chosen for you.
  withdrawCard("plans#c3", "done");
  assert.equal(cardFor(tasks, null), null);
});

test("a host file's identity includes its host, and a malformed source is a plain description note", () => {
  const hostA: NoteDoc = { kind: "host", hostId: "host_a", path: "/srv/report.md" };
  const hostB: NoteDoc = { kind: "host", hostId: "host_b", path: "/srv/report.md" };
  assert.notEqual(docKey(hostA), docKey(hostB));
  const notes = [docNote("a1", hostA, "One", { kind: "excerpt", why: "x" }, "A first."), docNote("b1", hostB, "Two", { kind: "excerpt", why: "x" }, "B."), docNote("a2", hostA, "Three", { kind: "excerpt", why: "x" }, "A second.")];
  assert.deepEqual(linkedNotes(notes).map(each => each.id), ["a1", "a2", "b1"]);
  // A source this bundle does not know (another shape, or garbage): quoted as a description note, never thrown on.
  const odd = [{ id: "o1", start: 0, end: 0, quote: "Old quote", note: "Odd.", source: { label: "R", path: "r.md", link: 0, at: { kind: "lines" } } }, { id: "o2", start: 0, end: 0, quote: "Q", note: "Null.", source: null }] as unknown as Annotation[];
  assert.equal(odd.every(onDescription), true);
  assert.equal(composeReply("", odd, null, links), "> Old quote\n\nOdd.\n\n> Q\n\nNull.");
  // A binding of another shape in the registry is skipped, not thrown on.
  (globalThis as Record<symbol, { opened: Map<string, unknown> }>)[Symbol.for("bb-kata-decision-card/doc-notes@2")]!.opened.set("odd", { ref: "plans#c9" });
  withdrawCard("plans#c9", "done");
  assert.equal(cardFor("odd", null), null);
});
