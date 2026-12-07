import type { DraftTarget, NoteSource } from "./store.ts";
import type { DecisionLink } from "./types.ts";

/**
 * Notes on the documents a decision card links (Markdown and HTML files), made in the "Annotate
 * for card" viewer: what a note points at, kept compact (lines or a CSS selector, and an excerpt),
 * and which card's reply it joins.
 */

/** The id both plugins register the "Annotate for card" viewer under; the card's Annotate opens it by that id. */
export const DOC_VIEWER_ID = "annotate-for-card";
export const DOC_VIEWER_TITLE = "Annotate for card";

/** The longest excerpt a note quotes from a linked document. */
export const EXCERPT_LIMIT = 200;

/** The selected text on one line, cut to `limit` characters with an ellipsis. */
export function excerptOf(text: string, limit = EXCERPT_LIMIT): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`;
}

export type DocKind = "markdown" | "html";
/** Whether the viewer annotates a file, by its extension. */
export function docKind(path: string): DocKind | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  return ext === "md" || ext === "markdown" ? "markdown" : ext === "html" || ext === "htm" ? "html" : null;
}

/** A linked document as bb opens it: a thread's stored file, or an absolute path on a host. */
export type DocTarget = { kind: "thread-storage"; threadId: string; path: string } | { kind: "host"; hostId: string; path: string };

/** The document a card link opens, when the viewer can annotate it. */
export function docTargetOf(link: DecisionLink): DocTarget | null {
  if (link.kind === "thread-storage") return docKind(link.path) ? { kind: "thread-storage", threadId: link.threadId, path: link.path } : null;
  if (link.kind === "file" && link.hostId) return docKind(link.path) ? { kind: "host", hostId: link.hostId, path: link.path } : null;
  return null;
}

/**
 * One key per document, from a card link or from what the viewer is opened with. A host file is
 * keyed by its path alone: bb may not tell the viewer which host it came from.
 */
export function docKey(doc: { kind: "thread-storage" | "host" | "workspace"; threadId?: string | null; path: string }): string | null {
  if (doc.kind === "thread-storage") return doc.threadId ? `thread-storage:${doc.threadId}:${doc.path}` : null;
  return doc.kind === "host" ? `host:${doc.path}` : null;
}

// --- Markdown: the lines a selection came from -------------------------------------------------

/**
 * The words of a Markdown line as it reads rendered: without link targets, tags, list and quote
 * markers and emphasis characters. Fences and rules read as nothing.
 */
function wordsOf(line: string): string[] {
  if (/^\s*(```|~~~)/.test(line) || /^\s*([-*_=])(\s*\1){2,}\s*$/.test(line)) return [];
  const text = line
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s*(?:>\s*)*(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, " ")
    .toLowerCase()
    // Words only: emphasis, brackets and punctuation read the same rendered or not.
    .replace(/[^\p{L}\p{N}]+/gu, " ");
  return text.split(/\s+/).filter(Boolean);
}

export type Place = { kind: "lines"; start: number; end: number } | { kind: "excerpt"; why: string };

/**
 * Where selected (rendered) text sits in a Markdown source: the lines it spans, matched word by
 * word so the source's Markdown syntax does not get in the way. When it appears more than once,
 * or nowhere, there is no place: the note gives the excerpt alone and says why.
 */
export function markdownPlace(source: string, selected: string): Place {
  const words: { word: string; line: number }[] = [];
  source.split(/\r?\n/).forEach((line, index) => { for (const word of wordsOf(line)) words.push({ word, line: index + 1 }); });
  const want = selected.split(/\r?\n/).flatMap(wordsOf);
  if (want.length === 0) return { kind: "excerpt", why: "no words to find in the file" };
  const found: { start: number; end: number }[] = [];
  for (let at = 0; at + want.length <= words.length; at++) {
    if (want.every((word, offset) => words[at + offset]!.word === word)) found.push({ start: words[at]!.line, end: words[at + want.length - 1]!.line });
  }
  if (found.length === 1) return { kind: "lines", ...found[0]! };
  return { kind: "excerpt", why: found.length === 0 ? "not found in the file" : `appears ${found.length} times in the file` };
}

// --- HTML: a short selector for the selected element -------------------------------------------

/** The parts of a DOM element the selector reads; a real `Element` has them. */
export type SelectorNode = { tagName: string; id: string; parentElement: SelectorNode | null; children: ArrayLike<SelectorNode> };

const INLINE = new Set(["a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "dfn", "em", "i", "kbd", "mark", "q", "s", "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var"]);
/** The nearest element that reads as a block (a paragraph, a list item, a cell, a heading), not a run of inline text. */
export function meaningfulElement<T extends SelectorNode>(element: T): T {
  let node: SelectorNode = element;
  while (INLINE.has(node.tagName.toLowerCase()) && node.parentElement && !node.id) node = node.parentElement;
  return node as T;
}

/**
 * A short CSS selector for an element: an id when it or an ancestor has one, then the shortest
 * tail of `tag:nth-of-type(n)` steps that still names only this element (`unique`, checked in the
 * page). Without a check, the whole path from the id or the body.
 */
export function selectorFor(element: SelectorNode, unique?: (selector: string) => boolean): string {
  const steps: string[] = [];
  let anchor: string | null = null;
  for (let node: SelectorNode | null = element; node; node = node.parentElement) {
    const tag = node.tagName.toLowerCase();
    if (tag === "html" || tag === "body") break;
    if (node.id && /^[A-Za-z][\w-]*$/.test(node.id)) { anchor = `#${node.id}`; break; }
    const same = node.parentElement ? Array.from(node.parentElement.children).filter(each => each.tagName === node!.tagName) : [];
    steps.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
  }
  const join = (tail: string[]) => anchor ? `${anchor} ${tail.join(" > ")}` : tail.join(" > ");
  if (steps.length === 0) return anchor ?? element.tagName.toLowerCase();
  if (unique) for (let size = 1; size < steps.length; size++) { const candidate = join(steps.slice(-size)); if (unique(candidate)) return candidate; }
  return anchor ? `${anchor} > ${steps.join(" > ")}` : steps.join(" > ");
}

// --- Which card a note joins -------------------------------------------------------------------

/** A card you can reply to now, as a card shown in this page offers it to the viewer. */
export type CardForNotes = { ref: string; title: string; scope: string; target: DraftTarget; links: DecisionLink[] };
type Registry = { cards: Map<string, CardForNotes>; opened: Map<string, { ref: string; target: DocTarget }>; listeners: Set<() => void>; version: number };

/**
 * One registry per page, shared by both plugins' bundles like the draft store (same rule: one
 * key, one shape, optional fields only). A card shown with Reply offers itself here; Annotate on
 * one of its links records which card opened the document.
 */
const REGISTRY_KEY = Symbol.for("bb-kata-decision-card/doc-notes@1");
const registry: Registry = (() => {
  const holder = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Registry };
  const found = holder[REGISTRY_KEY];
  if (found && found.cards instanceof Map && found.opened instanceof Map && found.listeners instanceof Set) return found;
  return holder[REGISTRY_KEY] = { cards: new Map(), opened: new Map(), listeners: new Set(), version: 0 };
})();
const changed = () => { registry.version++; for (const listener of registry.listeners) listener(); };

export const subscribeCards = (listener: () => void) => { registry.listeners.add(listener); return () => { registry.listeners.delete(listener); }; };
export const cardsVersion = () => registry.version;

/** A card shown with Reply: the viewer may add notes to its draft, for this scope and round. */
export function offerCard(card: CardForNotes) {
  const before = registry.cards.get(card.ref);
  if (before && JSON.stringify(before) === JSON.stringify(card)) return;
  registry.cards.set(card.ref, card);
  changed();
}
/** A card no longer takes a reply (answered, closed, writes off). */
export function withdrawCard(ref: string) { if (registry.cards.delete(ref)) changed(); }

/** Annotate on a card's link: that card's reply takes the notes made on this document. */
export function openedFrom(ref: string, target: DocTarget) {
  const key = docKey(target);
  if (key) { registry.opened.set(key, { ref, target }); changed(); }
}
export const openedRecord = (key: string) => registry.opened.get(key) ?? null;

/** The index of the card link that opens the document, or -1. */
export const linkIndexOf = (card: Pick<CardForNotes, "links">, key: string) => card.links.findIndex(link => { const target = docTargetOf(link); return target !== null && docKey(target) === key; });

/**
 * The cards a note on a document can join: the card that opened it (when it still takes a reply),
 * else the only card linking it; `choices` lists the cards linking it first, then the rest.
 */
export function cardsForDoc(key: string): { card: CardForNotes | null; choices: CardForNotes[] } {
  const all = [...registry.cards.values()];
  const linking = all.filter(card => linkIndexOf(card, key) >= 0);
  const choices = [...linking, ...all.filter(card => !linking.includes(card))];
  const opened = registry.opened.get(key);
  const card = (opened && registry.cards.get(opened.ref)) ?? (linking.length === 1 ? linking[0]! : null);
  return { card, choices };
}

/** A note's source for a document on `card`: its link's label and order, or after its links. */
export function sourceFor(card: Pick<CardForNotes, "links">, key: string, path: string, at: NoteSource["at"]): NoteSource {
  const index = linkIndexOf(card, key);
  return { label: index >= 0 ? card.links[index]!.label : path.split("/").at(-1) ?? path, path, link: index >= 0 ? index : card.links.length, at };
}
