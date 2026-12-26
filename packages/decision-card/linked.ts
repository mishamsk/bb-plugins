import type { DraftTarget, NoteDoc, NoteSource } from "./store.ts";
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

/** The selected text on one line, cut to `limit` characters with an ellipsis, never inside a character. */
export function excerptOf(text: string, limit = EXCERPT_LIMIT): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= limit) return flat;
  let cut = limit - 1;
  // A high surrogate at the cut would leave half a character (an emoji, say).
  const last = flat.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut--;
  return `${flat.slice(0, cut).trimEnd()}…`;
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

/** One key per document, from a card link or a note: the thread and path, or the host and path. */
export function docKey(doc: { kind: string; threadId?: string | null; hostId?: string | null; path: string }): string | null {
  if (doc.kind === "thread-storage") return doc.threadId ? `thread-storage:${doc.threadId}:${doc.path}` : null;
  return doc.kind === "host" ? `host:${doc.hostId ?? ""}:${doc.path}` : null;
}

/**
 * Whether a note carries a well-formed linked-document source. A note whose `source` is absent or
 * malformed (an unknown shape from another bundle) is a plain note on the description.
 */
export function isDocNote<T extends { source?: unknown }>(annotation: T): annotation is T & { source: NoteSource } {
  const source = annotation.source as Partial<NoteSource> | null | undefined;
  if (!source || typeof source !== "object") return false;
  const doc = source.doc as { kind?: unknown; threadId?: unknown; path?: unknown } | null | undefined;
  const at = source.at as { kind?: unknown; selector?: unknown; why?: unknown } | null | undefined;
  return typeof source.label === "string" && typeof source.excerpt === "string" && typeof source.link === "number"
    && !!doc && typeof doc.path === "string" && (doc.kind === "thread-storage" ? typeof doc.threadId === "string" : doc.kind === "host")
    && !!at && (at.kind === "lines" || (at.kind === "selector" && typeof at.selector === "string") || (at.kind === "excerpt" && typeof at.why === "string"));
}

/** The index of the card link that opens a document, or -1. */
export const linkIndexOf = (links: readonly DecisionLink[], key: string) => links.findIndex(link => { const target = docTargetOf(link); return target !== null && docKey(target) === key; });

// --- Markdown: the lines a selection came from -------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
const decode = (text: string) => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
  if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
  const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});
/** Lowercase words of text, punctuation dropped: emphasis, brackets and quotes read the same rendered or not. */
const plainWords = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(" ").filter(Boolean);

/**
 * The words of a Markdown line as it reads rendered. What never shows is left out, so a selection
 * cannot match it: fences, rules, link definitions, comments, link targets, images and tags;
 * entities read as their characters.
 */
function wordsOf(line: string): string[] {
  if (/^\s*(```|~~~)/.test(line) || /^\s*([-*_=])(\s*\1){2,}\s*$/.test(line) || /^\s{0,3}\[[^\]]+\]:\s*\S/.test(line)) return [];
  return plainWords(decode(line
    .replace(/<!--.*?-->/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/\]\[[^\]]*\]/g, "]")
    .replace(/<((?:https?|mailto):[^>\s]+)>/gi, " $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s*(?:>\s*)*(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, " ")));
}

export type Place = { kind: "lines"; start: number; end: number } | { kind: "excerpt"; why: string };

/**
 * Where selected (rendered) text sits in a Markdown source: the lines it spans, matched word by
 * word so the source's syntax does not get in the way. The first and last selected words may be
 * cut (a drag rarely starts on a word's edge). There is no place, and the note gives the excerpt
 * alone and says why, when the words are not in the text that shows, or appear more than once
 * anywhere in the file, hidden text included (a link target, a definition, code).
 */
export function markdownPlace(source: string, selected: string): Place {
  const want = plainWords(selected);
  if (want.length === 0) return { kind: "excerpt", why: "no words to find in the file" };
  const lines = source.split(/\r?\n/);
  const shown = matchesIn(lines.map(wordsOf), want);
  const anywhere = matchesIn(lines.map(line => plainWords(decode(line))), want);
  const times = Math.max(shown.length, anywhere.length);
  if (shown.length === 1 && times === 1) return { kind: "lines", ...shown[0]! };
  return { kind: "excerpt", why: shown.length === 0 ? "not found in the file" : `appears ${times} times in the file` };
}

/** Where a run of words appears in a file's words (per line), the first and last allowed to be cut. */
function matchesIn(byLine: string[][], want: string[]): { start: number; end: number }[] {
  const words = byLine.flatMap((line, index) => line.map(word => ({ word, line: index + 1 })));
  const last = want.length - 1;
  const fits = (word: string, got: string, index: number) => want.length === 1 ? got.includes(word)
    : index === 0 ? got.endsWith(word) : index === last ? got.startsWith(word) : got === word;
  const found: { start: number; end: number }[] = [];
  for (let at = 0; at + want.length <= words.length; at++) {
    if (want.every((word, offset) => fits(word, words[at + offset]!.word, offset))) found.push({ start: words[at]!.line, end: words[at + last]!.line });
  }
  return found;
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
 * A short CSS selector for an element, or null: an id when it or an ancestor has one, then the
 * shortest tail of `tag:nth-of-type(n)` steps; failing those, steps from the body. Each candidate
 * counts only when `resolves` (checked in the page) says it selects exactly this element.
 */
export function selectorFor(element: SelectorNode, resolves: (selector: string) => boolean): string | null {
  const fromBody: string[] = [];
  const fromAnchor: string[] = [];
  let anchor: string | null = null;
  for (let node: SelectorNode | null = element; node; node = node.parentElement) {
    const tag = node.tagName.toLowerCase();
    if (tag === "html" || tag === "body") break;
    const same: SelectorNode[] = node.parentElement ? Array.from(node.parentElement.children).filter(each => each.tagName === node!.tagName) : [];
    const step = same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag;
    fromBody.unshift(step);
    if (anchor === null) {
      if (node.id && /^[A-Za-z][\w-]*$/.test(node.id)) anchor = `#${node.id}`;
      else fromAnchor.unshift(step);
    }
  }
  const candidates: string[] = [];
  if (anchor !== null) {
    if (fromAnchor.length === 0) candidates.push(anchor);
    for (let size = 1; size <= fromAnchor.length; size++) candidates.push(`${anchor} ${fromAnchor.slice(-size).join(" > ")}`);
  }
  for (let size = 1; size <= fromBody.length; size++) candidates.push(fromBody.slice(-size).join(" > "));
  if (fromBody.length > 0) candidates.push(`body > ${fromBody.join(" > ")}`);
  return candidates.find(candidate => resolves(candidate)) ?? null;
}

// --- Which card a note joins -------------------------------------------------------------------

/** A card you can reply to now, as a card shown in this page offers it to the viewer. */
export type CardForNotes = { ref: string; title: string; scope: string; target: DraftTarget; links: DecisionLink[] };
/** An Annotate open: the card it came from, as it was then, the file, and a fresh `open` number. */
export type Opened = { card: CardForNotes; target: DocTarget; open: number };

/**
 * The preview tab an open lands in: bb gives each plugin's viewer its own tab per file, so a
 * binding is per plugin and file. A host file's tab is by path: bb may not tell the viewer its host.
 */
export function tabKey(pluginId: string, file: { kind: string; threadId?: string | null; path: string }): string | null {
  if (file.kind === "thread-storage") return file.threadId ? `${pluginId}|thread-storage:${file.threadId}:${file.path}` : null;
  return file.kind === "host" ? `${pluginId}|host:${file.path}` : null;
}
type Registry = { cards: Map<string, CardForNotes>; opened: Map<string, Opened>; listeners: Set<() => void>; version: number };

/**
 * One registry per page, shared by both plugins' bundles like the draft store (same rule: one
 * key, one shape, optional fields only). A card shown with Reply offers itself to the viewer's
 * picker while it is shown; Annotate on one of its links records the card for that document.
 */
const REGISTRY_KEY = Symbol.for("bb-kata-decision-card/doc-notes@2");
const registry: Registry = (() => {
  const holder = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Registry };
  const found = holder[REGISTRY_KEY];
  if (found && found.cards instanceof Map && found.opened instanceof Map && found.listeners instanceof Set) return found;
  return holder[REGISTRY_KEY] = { cards: new Map(), opened: new Map(), listeners: new Set(), version: 0 };
})();
const changed = () => { registry.version++; for (const listener of registry.listeners) listener(); };

export const subscribeCards = (listener: () => void) => { registry.listeners.add(listener); return () => { registry.listeners.delete(listener); }; };
export const cardsVersion = () => registry.version;

/** A card shown with Reply: listed in the viewer's picker, for this scope and question. */
export function offerCard(card: CardForNotes) {
  const before = registry.cards.get(card.ref);
  if (before && JSON.stringify(before) === JSON.stringify(card)) return;
  registry.cards.set(card.ref, card);
  changed();
}
/**
 * A card leaves the picker: its panel closed (`gone`), or it is shown and no longer takes a reply
 * (`done`), which also ends its Annotate opens. A closed panel keeps them: Mission control closes
 * its modal when it opens a document, and the viewer still knows the card.
 */
export function withdrawCard(ref: string, why: "gone" | "done") {
  let touched = registry.cards.delete(ref);
  if (why === "done") for (const [key, opened] of registry.opened) if (opened?.card?.ref === ref) { registry.opened.delete(key); touched = true; }
  if (touched) changed();
}

/**
 * Annotate on a card's link, opened with plugin `pluginId`'s viewer: notes in that tab join the
 * card's reply, over any earlier pick there. Another plugin's tab for the same file keeps its own.
 */
export function openedFrom(pluginId: string, card: CardForNotes, target: DocTarget) {
  const key = tabKey(pluginId, target);
  if (!key) return;
  registry.opened.set(key, { card, target, open: registry.version + 1 });
  changed();
}
/** The open bound to a viewer tab, when well formed. */
export function openedRecord(tab: string): Opened | null {
  const opened = registry.opened.get(tab);
  return opened && opened.card && typeof opened.card.ref === "string" && opened.target ? opened : null;
}

/** The cards a picker offers for a document (path for a host file): those linking it first, then the rest. */
export function choicesFor(file: { kind: string; threadId?: string | null; path: string }): CardForNotes[] {
  const all = [...registry.cards.values()];
  const links = (card: CardForNotes) => card.links.some(link => { const target = docTargetOf(link); return target !== null && target.kind === file.kind && target.path === file.path && (target.kind !== "thread-storage" || target.threadId === file.threadId); });
  const linking = all.filter(links);
  return [...linking, ...all.filter(card => !linking.includes(card))];
}

/**
 * The card a note in a viewer tab joins: the one picked for the tab's current Annotate open (a pick
 * made before a later Annotate no longer counts), else the one that opened it. Never any other.
 */
export function cardFor(tab: string, picked: { ref: string; open: number | null } | null): CardForNotes | null {
  const opened = openedRecord(tab);
  if (picked && picked.open === (opened?.open ?? null)) {
    const card = registry.cards.get(picked.ref) ?? (opened?.card.ref === picked.ref ? opened.card : null);
    if (card) return card;
  }
  return opened?.card ?? null;
}

/** A note's source on `card`'s document: its link's label and position, or after its links. */
export function sourceFor(card: Pick<CardForNotes, "links">, doc: NoteDoc, excerpt: string, at: NoteSource["at"]): NoteSource {
  const index = linkIndexOf(card.links, docKey(doc) ?? "");
  return { label: index >= 0 ? card.links[index]!.label : doc.path.split("/").at(-1) ?? doc.path, doc, link: index >= 0 ? index : card.links.length, excerpt, at };
}
