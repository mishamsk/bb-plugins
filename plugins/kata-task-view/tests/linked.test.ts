import { test } from "node:test";
import assert from "node:assert/strict";
import { cardFor, choicesFor, docKey, docTargetOf, excerptOf, markdownPlace, meaningfulElement, offerCard, openedFrom, selectorFor, sourceFor, staticHtml, withdrawCard, type CardForNotes, type SelectorNode } from "bb-kata-decision-card/linked.ts";
import { composeReply, editedSinceSent, linkedQuote, newDraft, notedAnnotations, quoteLines, readNoteCount, writes, type Annotation, type NoteDoc, type NoteSource } from "../ui/draft.ts";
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
  // Entities read as their characters; what never shows (a link definition) is never matched.
  assert.deepEqual(markdownPlace("Ship &amp; learn.\n\n[ship]: https://example.test/ship-learn \"Ship learn\"\n", "Ship & learn."), { kind: "lines", start: 1, end: 1 });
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

test("an HTML report shows as static markup: the policy goes first in its head, or after the doctype", () => {
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">`;
  assert.equal(staticHtml(`<!doctype html><html><head lang="en"><title>R</title></head><body><header>x</header></body></html>`),
    `<!doctype html><html><head lang="en">${policy}<title>R</title></head><body><header>x</header></body></html>`);
  assert.equal(staticHtml(`<!DOCTYPE html>\n<p>Hi</p>`), `<!DOCTYPE html>${policy}\n<p>Hi</p>`);
  assert.equal(staticHtml(`<p>Hi</p>`), `${policy}<p>Hi</p>`);
});

const rollout: NoteDoc = { kind: "thread-storage", threadId: "thr_one", path: "reports/report.md" };
const other: NoteDoc = { kind: "thread-storage", threadId: "thr_two", path: "reports/report.md" };
const plan: NoteDoc = { kind: "host", hostId: "host_a", path: "/srv/plan.html" };
const links: DecisionLink[] = [
  { kind: "thread-storage", label: "Rollout", threadId: "thr_one", path: "reports/report.md" },
  { kind: "file", label: "Plan", path: "/srv/plan.html", hostId: "host_a" },
  { kind: "thread-storage", label: "Second report", threadId: "thr_two", path: "reports/report.md" },
];
const card = (ref: string, cardLinks: DecisionLink[] = links): CardForNotes => ({ ref, title: ref, scope: "scope-a", target: { round: 1, question: "Ship?" }, links: cardLinks });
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

test("a document's notes go only to the card an Annotate opened it from, or to the card picked for that open", () => {
  const key = docKey(rollout)!;
  // How the viewer is opened for each: bb hands it the thread and storage path, or the host path.
  assert.equal(docKey(docTargetOf(links[0]!)!), key);
  assert.equal(docKey({ kind: "host", threadId: "thr_x", path: "/srv/plan.html" }), docKey(docTargetOf(links[1]!)!));
  assert.equal(docTargetOf({ kind: "thread-storage", label: "Data", threadId: "thr_one", path: "data.csv" }), null);

  offerCard(card("plans#c1"));
  offerCard(card("plans#c2", []));
  // Shown cards are only offered: none is chosen until an Annotate open or a pick.
  assert.equal(cardFor(key, null), null);
  assert.deepEqual(choicesFor(key).map(each => each.ref), ["plans#c1", "plans#c2"]);
  openedFrom(card("plans#c1"), docTargetOf(links[0]!)!);
  const first = cardFor(key, null)!;
  assert.equal(first.ref, "plans#c1");
  // A pick for this open counts; a later Annotate wins over it.
  const open = (globalThis as Record<symbol, { opened: Map<string, { open: number }> }>)[Symbol.for("bb-kata-decision-card/doc-notes@1")]!.opened.get(key)!.open;
  assert.equal(cardFor(key, { ref: "plans#c2", open })?.ref, "plans#c2");
  openedFrom(card("plans#c3"), docTargetOf(links[0]!)!);
  assert.equal(cardFor(key, { ref: "plans#c2", open })?.ref, "plans#c3");
  // Its panel closes (Mission control closes its modal on Annotate): the open still names the card.
  offerCard(card("plans#c3"));
  withdrawCard("plans#c3", "gone");
  assert.equal(cardFor(key, null)?.ref, "plans#c3");
  assert.deepEqual(choicesFor(key).map(each => each.ref), ["plans#c1", "plans#c2"]);
  // It is shown no longer taking a reply: its opens end, and nothing is chosen for you.
  withdrawCard("plans#c3", "done");
  assert.equal(cardFor(key, null), null);
});
