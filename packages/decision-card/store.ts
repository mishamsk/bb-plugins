import { docKey, isDocNote, linkIndexOf } from "./linked.ts";
import type { CardItem, Decision, DecisionLink, ReplyInput, Writer, WriteResult } from "./types.ts";

/**
 * A note on lines `start` to `end` (1-based, inclusive) of the card's description. It keeps the
 * text of those lines as they were when you picked them (`quote`), which is what the reply
 * quotes, even if the description changes later.
 */
export type Annotation = {
  id: string; start: number; end: number; quote: string; note: string;
  /** Set on a note about a document the card links (see `NoteSource`), unset on one about the description. */
  source?: NoteSource | undefined;
};

/** A linked document: a thread's stored file (path relative to its storage) or an absolute path on a host. */
export type NoteDoc = { kind: "thread-storage"; threadId: string; path: string } | { kind: "host"; hostId: string | null; path: string };

/**
 * Where a note on a linked document points, kept compact: the file, and a place in it (Markdown
 * lines, `start`–`end` of the note, or an HTML element's CSS selector), with a short excerpt of
 * the selected text, never the document.
 */
export type NoteSource = {
  /** The link's label on the card. */
  label: string;
  /** The file. Notes go out grouped by it, in the order of the card's links. */
  doc: NoteDoc;
  /** The link's position when the note was made: the order when the card's links are not at hand. */
  link: number;
  /** The selected text, on one line and cut short (`excerptOf`). */
  excerpt: string;
  /**
   * `lines`: the excerpt is lines `start`–`end` of the Markdown source. `selector`: it is in the
   * element `selector` names. `excerpt`: no place was found (`why` says why), only the excerpt.
   */
  at: { kind: "lines" } | { kind: "selector"; selector: string } | { kind: "excerpt"; why: string };
};

/** A note on the card's description: one without a well-formed source. */
export const onDescription = (annotation: Pick<Annotation, "source">) => !isDocNote(annotation);

/**
 * A reply or comment being written. Its request id names every send of the draft: a comment's
 * Kata idempotency key comes from it, and a reply's answer is saved under it, so a retry after an
 * unknown outcome posts at most once.
 */
export type Draft = {
  /** The overall text: the reply box's. With annotations it follows their quotes and notes. */
  body: string;
  /** Notes on the card's description and its linked documents (a reply only). */
  annotations?: Annotation[] | undefined;
  /**
   * What a reply sent under its request id while that send's outcome is not settled: the exact
   * text (`text`) and the draft it came from. A retry sends `text` again, never later edits; those
   * stay on the draft until it settles.
   */
  submitted?: Submitted | undefined;
  /** Edits made after the answer that is now on the card was sent: they went out with no reply. */
  unsent?: "own" | undefined;
  requestId: string;
  /**
   * What the sends under this request id did so far: none yet, certainly nothing, maybe posted,
   * or (a reply) posted with something left to finish.
   */
  sent: "never" | "no" | "unknown" | "posted";
  /** The write scope the draft was started under (bound at the first edit). Sends go out under it only. */
  scope: string | null;
  /**
   * Why sending again needs you to check first: Kata holds an earlier version of the comment
   * under this request, or it may have been posted under a write scope that is no longer live.
   */
  reconcile: NonNullable<WriteResult["reconcile"]> | null;
  /** The card and question a reply was written for, bound at the first edit; null for other drafts. */
  target: DraftTarget | null;
};

/** A reply's held text. */
export type Submitted = { text: string; body: string; annotations: Annotation[] };

/**
 * What a reply was written for: the card (its UID) and its question. `round` and `binding` are
 * ignored: Mission control's card modal, which retires in agentic-infra#zvft, still passes them.
 */
export type DraftTarget = { uid?: string | null | undefined; question: string | null; round?: number | undefined; binding?: string | undefined };
export const targetFor = (item: Pick<CardItem, "uid">, decision: Pick<Decision, "question">): DraftTarget => ({ uid: item.uid ?? null, question: decision.question });
const sameTarget = (a: DraftTarget, b: DraftTarget) => (a.uid ?? null) === (b.uid ?? null) && a.question === b.question;

export const upgradeMessage = "Direct replies require updated versions of Tasks and Mission control. Update both plugins and reload bb.";
export const unavailableReply = (): WriteResult => ({ status: "error", posted: "no", step: "preflight", fresh: null, message: upgradeMessage + " Nothing was sent." });

export const newRequestId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);

export const newDraft = (requestId = newRequestId(), body = "", annotations: Annotation[] = []): Draft => ({ body, annotations, requestId, sent: "never", scope: null, reconcile: null, target: null });

/** A draft's notes. */
export const notesOf = (draft: { annotations?: readonly Annotation[] | undefined }): Annotation[] => [...draft.annotations ?? []];

/** The lines of a text as a Markdown quote: `> ` before each, a bare `>` for an empty one. */
export const quoteLines = (text: string) => text.split(/\r?\n/).map(line => line.trimEnd() ? `> ${line.trimEnd()}` : ">").join("\n");

/**
 * The notes on the description a reply carries (those with a note), in the one order used everywhere, the order
 * they show: each sits under the last line it quotes, so by that line, then by the first; by where
 * each sits in `description` now, then the ones no longer in it, by the lines they were picked
 * from. Without a description, by the lines they were picked from.
 */
export const byPlace = (a: { start: number; end: number }, b: { start: number; end: number }) => a.end - b.end || a.start - b.start;

export function notedAnnotations(annotations: readonly Annotation[], description: string | null = null): Annotation[] {
  return annotations.filter(each => each.note.trim() !== "" && onDescription(each))
    .map((annotation, index) => ({ annotation, index, at: description === null ? annotation : placeAnnotation(description, annotation) }))
    .sort((a, b) => Number(a.at === null) - Number(b.at === null)
      || (a.at && b.at ? byPlace(a.at, b.at) : byPlace(a.annotation, b.annotation))
      || a.index - b.index)
    .map(each => each.annotation);
}

/**
 * The text a reply sends, which is the answer comment as it lands on the card. Each noted region
 * of the description, in the order the notes show (see `notedAnnotations`): its lines as a quote,
 * a blank line, the note. Then each note on a linked document (see `linkedNotes`): its reference
 * and excerpt as a quote, a blank line, the note. Then the overall text, if any. Blocks are
 * separated by blank lines. Without notes it is the overall text exactly as written.
 */
export function composeReply(body: string, annotations: readonly Annotation[], description: string | null = null, links: readonly DecisionLink[] | null = null): string {
  const noted = notedAnnotations(annotations, description);
  const linked = linkedNotes(annotations, links);
  if (noted.length === 0 && linked.length === 0) return body;
  const blocks = noted.map(each => `${quoteLines(each.quote)}\n\n${each.note.trim()}`);
  // Then the notes on linked documents: a compact reference and the excerpt, never the document.
  for (const each of linked) blocks.push(`${quoteLines(linkedQuote(each.source!, each))}\n\n${each.note.trim()}`);
  if (body.trim()) blocks.push(body.trim());
  return blocks.join("\n\n");
}

/**
 * The notes on linked documents a reply carries (those with a note), grouped by file: files in the
 * order of the card's `links` (when given; a file no longer linked, or no links, by where its link
 * was when noted), and each file's notes in the order they were added.
 */
export function linkedNotes(annotations: readonly Annotation[], links: readonly DecisionLink[] | null = null): Annotation[] {
  const groups = new Map<string, { order: number[]; notes: Annotation[] }>();
  for (const annotation of annotations) {
    if (!isDocNote(annotation) || annotation.note.trim() === "") continue;
    const key = docKey(annotation.source.doc) ?? annotation.source.doc.path;
    let group = groups.get(key);
    if (!group) {
      const now = links ? linkIndexOf(links, key) : -1;
      group = { order: [now >= 0 ? 0 : 1, now >= 0 ? now : annotation.source.link, groups.size], notes: [] };
      groups.set(key, group);
    }
    group.notes.push(annotation);
  }
  const before = (a: number[], b: number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
  return [...groups.values()].sort((a, b) => before(a.order, b.order)).flatMap(group => group.notes);
}

/** A linked-document note's quoted lines: its reference, then its excerpt in quotes. */
export const linkedQuote = (source: NoteSource, lines: Pick<Annotation, "start" | "end">) => `${referenceOf(source, lines)}\n"${source.excerpt}"`;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * A linked-document note's reference line: `<label> · <path>:L12–L15` (Markdown lines),
 * `<label> · <path> @ <selector>` (an HTML element), or the file and why only the excerpt is
 * given. A label that is the path itself is left out.
 */
export function referenceOf(source: NoteSource, lines: Pick<Annotation, "start" | "end">): string {
  const label = oneLine(source.label);
  const path = source.doc.path;
  const file = label && label !== path ? `${label} · ${path}` : path;
  const { at } = source;
  if (at.kind === "lines") return `${file}:${lines.start === lines.end ? `L${lines.start}` : `L${lines.start}–L${lines.end}`}`;
  if (at.kind === "selector") return `${file} @ ${at.selector}`;
  return `${file} (excerpt only: ${at.why})`;
}

/** The text a draft holds now: its notes' quotes and notes, then its overall text. */
export const draftText = (draft: Pick<Draft, "body" | "annotations">, description: string | null = null, links: readonly DecisionLink[] | null = null) => composeReply(draft.body, notesOf(draft), description, links);

/**
 * The text Reply sends for a draft: what it already sent, when that may be on the card (a retry
 * sends exactly that, under the same request), else the text it holds now.
 */
export const outgoingText = (draft: Pick<Draft, "body" | "annotations" | "submitted">, description: string | null = null, links: readonly DecisionLink[] | null = null) => draft.submitted?.text ?? draftText(draft, description, links);

/** Whether the draft holds edits made after the text it sent, which a retry does not send. */
export function editedSinceSent(draft: Pick<Draft, "body" | "annotations" | "submitted">): boolean {
  const sent = draft.submitted;
  if (!sent) return false;
  const key = (notes: readonly Annotation[]) => JSON.stringify(notes.filter(each => each.note.trim() !== "").map(each => each.source ? [each.start, each.end, each.quote, each.note.trim(), each.source] : [each.start, each.end, each.quote, each.note.trim()]));
  return draft.body.trim() !== sent.body.trim() || key(notesOf(draft)) !== key(sent.annotations);
}

/** The Kata task view's limit on a reply, which it posts as the answer comment exactly as written. Its tests check it matches `MAX_BODY`. */
export const REPLY_LIMIT = 20_000;

/** Whether the reply RPC would refuse `text`. */
export const replyTooLong = (text: string) => text.length > REPLY_LIMIT;

/**
 * The lines `start` to `end` of a text, joined. The description shown and the lines picked are
 * both 1-based; a range outside the text gives what it covers.
 */
export const linesOf = (text: string, start: number, end: number) => text.split(/\r?\n/).slice(Math.max(0, start - 1), Math.max(start, end)).join("\n");

/** Every line where `quote`'s lines start in `text`, in order. */
export function matchesOf(text: string, quote: string): number[] {
  const lines = text.split(/\r?\n/);
  const want = quote.split(/\r?\n/);
  const found: number[] = [];
  for (let start = 1; start + want.length - 1 <= lines.length; start++) if (want.every((line, offset) => lines[start - 1 + offset] === line)) found.push(start);
  return found;
}

/**
 * Where an annotation sits in the description as it is now: the place its quote's lines appear
 * nearest the lines it was picked from (its own lines, when they still read the same). Nowhere
 * when they no longer appear, or when two places are equally near, so a note never lands on
 * another item's matching line. The reply still quotes what you picked either way.
 */
export function placeAnnotation(text: string, annotation: Pick<Annotation, "start" | "end" | "quote">): { start: number; end: number } | null {
  const found = matchesOf(text, annotation.quote);
  if (found.length === 0) return null;
  const distance = (start: number) => Math.abs(start - annotation.start);
  const nearest = Math.min(...found.map(distance));
  const at = found.filter(start => distance(start) === nearest);
  if (at.length !== 1) return null;
  return { start: at[0]!, end: at[0]! + annotation.quote.split(/\r?\n/).length - 1 };
}

/**
 * The nearest line above `start` that opens an item: a Markdown heading or a numbered item.
 * Picking from there makes a line that repeats under every item (`Recommended: yes.`) say which
 * item it is.
 */
export function headingAbove(text: string, start: number): number | null {
  const lines = text.split(/\r?\n/);
  for (let line = Math.min(start, lines.length + 1) - 1; line >= 1; line--) {
    if (/^\s{0,3}#{1,6}\s/.test(lines[line - 1]!) || /^\s*\d+[.)]\s/.test(lines[line - 1]!)) return line;
  }
  return null;
}

/**
 * The text or the annotations changed. The request id stays, unless a send under it certainly
 * posted nothing and the text it sends is now different: only then is it a new request. After an
 * unknown outcome it stays even for new text, so one draft never posts twice; a reply's retry
 * then sends what it sent before (`submitted`), and the edits wait.
 */
export function editDraft(draft: Draft, body: string, nextId = newRequestId, annotations: Annotation[] = notesOf(draft)): Draft {
  const next = { ...draft, body, annotations };
  if (draft.sent === "no" && !draft.submitted && draftText(next) !== draftText(draft)) return { ...newDraft(nextId(), body, annotations), scope: draft.scope, target: draft.target, unsent: draft.unsent };
  return next;
}

/**
 * Why the draft cannot be sent as it is under `scope`, or null: one of the reconcile reasons,
 * `moved` when the draft was started under another scope and certainly posted nothing there (you
 * confirm it for the new settings first), or `retarget` when a reply was written for another card
 * or question at this ref (you review it first).
 */
export type SendBlock = NonNullable<Draft["reconcile"]> | "moved" | "retarget";
export function sendBlock(draft: Draft, scope: string, target: DraftTarget | null = null): SendBlock | null {
  if (target && draft.target && !sameTarget(draft.target, target)) return "retarget";
  if (draft.reconcile) return draft.reconcile;
  if (draft.scope !== null && draft.scope !== scope) return draft.sent === "unknown" || draft.sent === "posted" ? "scope" : "moved";
  return null;
}

/** Why a scope is no longer the live one, as the live writer tells it. */
export const scopeMoved = (issue: Writer["issue"] | null) => issue === "expired"
  ? "the write scope it was opened under expired (they last three days)"
  : issue === "start" ? "the plugin restarted" : "the Kata write settings changed";

/**
 * A send finished. A posted comment consumes the draft: the next one is a new, empty draft. A
 * reply whose answer is posted with something left to finish keeps its draft and request id.
 */
export function settleDraft(draft: Draft, result: Pick<WriteResult, "posted" | "reconcile"> & Partial<Pick<WriteResult, "status">>, nextId = newRequestId, kind: WriteKind = "comment"): Draft {
  if (result.reconcile) return { ...draft, sent: "unknown", reconcile: result.reconcile };
  const { posted } = result;
  if (kind === "reply" && posted === "yes" && (result.status === "partial" || result.status === "unknown")) return { ...draft, sent: "posted" };
  // A reply known to be on the card stays so: a retry that fails again never forgets it.
  if (draft.sent === "posted" && posted !== "yes") return draft;
  if (posted === "yes") {
    // The answer on the card is what was sent. Edits made since stay as a new draft, said to be unsent.
    if (kind === "reply" && editedSinceSent(draft)) return { ...newDraft(nextId(), draft.body, notesOf(draft)), scope: draft.scope, target: draft.target, unsent: "own" };
    return newDraft(nextId());
  }
  if (posted === "unknown" || draft.sent === "unknown") return { ...draft, sent: "unknown" };
  return { ...draft, sent: "no", submitted: undefined };
}

/**
 * Drafts, sends in flight and their results, per item. They live outside the components, so a
 * result stays visible when the composer unmounts and a send that finishes meanwhile still lands
 * here. Drafts are also kept in the browser's local storage, so a reload keeps unsent text and the
 * request id of a send whose outcome is not known.
 */
export type WriteKind = "comment" | "resolve" | "reply";
export type WriteEntry = { draft: Draft; busy: WriteKind | null; result: WriteResult | null };
type Store = { entries: Map<string, WriteEntry>; listeners: Set<() => void> };

/** Each draft under its own key, so two bb windows editing different items never overwrite each other. */
const SAVED_PREFIX = "bb-kata-decision-card/draft@2:";
/** Local storage in a page; none in tests and other runtimes (Node warns on touching its experimental one). */
const saved = (): Storage | null => {
  try { return typeof window !== "undefined" && typeof window.localStorage?.getItem === "function" ? window.localStorage : null; } catch { return null; }
};
const isDraft = (value: unknown): value is Draft => {
  const draft = value as Partial<Draft> | null;
  return !!draft && typeof draft.body === "string" && typeof draft.requestId === "string" && ["never", "no", "unknown", "posted"].includes(draft.sent as string)
    && (draft.annotations === undefined || Array.isArray(draft.annotations)) && (draft.scope === null || typeof draft.scope === "string");
};
function loadSaved(): Map<string, WriteEntry> {
  const entries = new Map<string, WriteEntry>();
  const storage = saved();
  if (!storage) return entries;
  try {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(SAVED_PREFIX)) continue;
      const draft = JSON.parse(storage.getItem(key) ?? "null") as unknown;
      if (isDraft(draft)) entries.set(key.slice(SAVED_PREFIX.length), { draft: { ...draft, reconcile: draft.reconcile ?? null, target: draft.target ?? null }, busy: null, result: null });
    }
  } catch { /* unreadable storage: start empty */ }
  return entries;
}
/** Keep a draft worth keeping (text, notes, or a send to settle); forget an empty one. */
function save(ref: string, draft: Draft) {
  const storage = saved();
  if (!storage) return;
  try {
    const empty = draft.sent === "never" && !draft.unsent && outgoingText(draft).trim() === "";
    if (empty) storage.removeItem(SAVED_PREFIX + ref);
    else storage.setItem(SAVED_PREFIX + ref, JSON.stringify(draft));
  } catch { /* full or blocked storage: the draft stays in memory */ }
}

/**
 * One store per page, shared by every plugin bundle that carries this module (the Kata task view
 * and Mission control). The key names the draft shape: a bundle built for another shape keeps its
 * own store, so it never reads drafts it does not understand.
 */
const STORE_KEY = Symbol.for("bb-kata-decision-card/writes@2");
const store: Store = (() => {
  const holder = globalThis as typeof globalThis & { [STORE_KEY]?: Store };
  const found = holder[STORE_KEY];
  if (found && found.entries instanceof Map && found.listeners instanceof Set) return found;
  return holder[STORE_KEY] = { entries: loadSaved(), listeners: new Set() };
})();
const { entries, listeners } = store;
/** Subscribe to every change in the store, for React's useSyncExternalStore. */
export const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const entryOf = (ref: string): WriteEntry => {
  let entry = entries.get(ref);
  if (!entry) { entry = { draft: newDraft(), busy: null, result: null }; entries.set(ref, entry); }
  return entry;
};
const update = (ref: string, change: (entry: WriteEntry) => WriteEntry) => {
  const before = entryOf(ref);
  const after = change(before);
  entries.set(ref, after);
  if (after.draft !== before.draft) save(ref, after.draft);
  for (const listener of listeners) listener();
};

/** The entry outside React, for tests. */
export const readWriteEntry = (ref: string): WriteEntry => entryOf(ref);

/** A new request for the draft's text and notes, bound to `scope` (nothing, when blank). */
const restart = (draft: Draft, scope: string, target: DraftTarget | null): Draft => {
  const blank = draftText(draft).trim() === "";
  return { ...newDraft(newRequestId(), draft.body, notesOf(draft)), unsent: draft.unsent, scope: blank ? null : scope, target: blank ? null : target };
};

/**
 * The draft's text or annotations changed; a draft started now is bound to `scope` and `target`.
 * A blank draft that never went out is bound to nothing, so an empty box never asks to be kept.
 */
const change = (ref: string, next: (draft: Draft) => Pick<Draft, "body" | "annotations">, scope: string, target: DraftTarget | null) => update(ref, entry => {
  const { body, annotations } = next(entry.draft);
  const draft = editDraft(entry.draft, body, newRequestId, annotations);
  if (draft.sent === "never" && outgoingText(draft).trim() === "") return { ...entry, draft: { ...draft, scope: null, target: null } };
  return { ...entry, draft: { ...draft, scope: draft.scope ?? scope, target: draft.target ?? target } };
});

export const writes = {
  /** The reply box's text changed. */
  edit: (ref: string, body: string, scope: string, target: DraftTarget | null = null) => change(ref, draft => ({ body, annotations: notesOf(draft) }), scope, target),
  /** The annotations changed. Ignored while a send is in flight: the box is locked then too. */
  annotate: (ref: string, edit: (annotations: Annotation[]) => Annotation[], scope: string, target: DraftTarget | null = null) => {
    if (entryOf(ref).busy) return;
    change(ref, draft => ({ body: draft.body, annotations: edit(notesOf(draft)) }), scope, target);
  },
  /**
   * A reply reviewed for the card's question as it is now: a new request id, bound there. Not for
   * a reply already sent whose outcome is open: Finish completes that one, or you discard it.
   */
  retarget: (ref: string, scope: string, target: DraftTarget) => update(ref, entry => entry.busy || entry.draft.submitted ? entry : { ...entry, draft: restart(entry.draft, scope, target) }),
  dismiss: (ref: string) => update(ref, entry => ({ ...entry, result: null })),
  /** After you checked the card: the same text as a new request under `scope`. */
  startNew: (ref: string, scope: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: restart(entry.draft, scope, entry.draft.target) }),
  /** A draft that posted nothing under its old scope, confirmed for `scope`: a new request there. */
  keep: (ref: string, scope: string) => update(ref, entry => entry.busy || entry.draft.sent === "unknown" || entry.draft.sent === "posted" ? entry : { ...entry, draft: restart(entry.draft, scope, entry.draft.target) }),
  discard: (ref: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: newDraft() }),
  /**
   * Send the draft once; a second send while one is in flight is ignored, and so is a blocked
   * draft. `call` gets the draft and the exact text to send: a comment's text; a reply's
   * `outgoingText` (what it sent before, while that may be on the card), composed in the order of
   * `description`; and for `finish`, which only completes what is on the card already, no text.
   */
  async send(ref: string, kind: WriteKind, scope: string, call: (draft: Draft, text: string) => Promise<WriteResult>, options: { target?: DraftTarget; finish?: boolean; description?: string | null; links?: readonly DecisionLink[] | null } = {}) {
    const { draft: current, busy } = entryOf(ref);
    if (busy) return;
    const finish = kind === "reply" && options.finish === true;
    const text = kind !== "reply" ? current.body : finish ? "" : outgoingText(current, options.description ?? null, options.links ?? null);
    if (!text.trim() && !finish) return;
    if (kind === "reply" && replyTooLong(text)) return;
    // Finish posts no text of the draft's, so nothing about the draft can stop it.
    const block = finish ? null : sendBlock(current, scope, options.target ?? null);
    if (block === "moved" || block === "retarget") return;
    if (block) { update(ref, entry => ({ ...entry, draft: { ...entry.draft, reconcile: block } })); return; }
    const blank = outgoingText(current).trim() === "";
    const sending: Draft = {
      ...current, scope: current.scope ?? scope, target: current.target ?? (blank ? null : options.target ?? null),
      // The first send of a reply's text holds it: every later send under this request sends it again.
      ...kind === "reply" && !finish && !current.submitted ? { submitted: { text, body: current.body, annotations: notesOf(current) } } : {},
    };
    update(ref, entry => ({ ...entry, busy: kind, draft: sending }));
    let result: WriteResult;
    try {
      result = await call(sending, text);
    } catch (error) {
      // The request may have reached the plugin and Kata before the answer was lost.
      const reason = kind === "reply" ? "" : ` (${error instanceof Error ? error.message : String(error)})`;
      result = { status: "unknown", step: null, posted: "unknown", message: `The page got no answer${reason}, so whether anything was written is not known. Reload to check.`, fresh: null };
    }
    // A Finish completes what is on the card: it never consumes a draft that has sent nothing.
    update(ref, entry => ({ busy: null, result, draft: finish && !current.submitted && current.sent !== "posted" ? entry.draft : settleDraft(entry.draft, result, newRequestId, kind) }));
  },
};

/**
 * A decision option picked as a quick reply: the box gets the option's key. Text you wrote stays
 * after it (`B: but keep auto-merge off`), and a key picked earlier is replaced.
 */
export function pickOption(body: string, key: string, keys: readonly string[]): string {
  const text = body.trim();
  if (text === "" || keys.includes(text)) return key;
  const earlier = keys.filter(each => text.startsWith(`${each}:`)).sort((a, b) => b.length - a.length)[0];
  const rest = earlier ? text.slice(earlier.length + 1).trim() : text;
  return rest ? `${key}: ${rest}` : key;
}

/** Whether the task view may still send this answer to its creator: never sent, or certainly not sent. */
export const resendable = (decision: Pick<Decision, "delivery">) => decision.delivery?.state === "pending" || decision.delivery?.state === "failed";

/**
 * What the card lets you do from here. `reply`: it needs you, so answer it. `finish`: complete
 * what is left of an answer (record one being saved, clear the flag and message, send it to the
 * creator once). `none`: nothing to do here (open, answered and done, handled, or read-only).
 */
export type ReplyMode = "reply" | "finish" | "none";
export function replyMode(item: CardItem, decision: Decision, writer: Writer | null): ReplyMode {
  if (item.status === "closed" || writer === null) return "none";
  if (decision.saving) return "finish";
  if (decision.state === "answered") return decision.leftover || resendable(decision) ? "finish" : "none";
  return decision.state === "needs-you" ? "reply" : "none";
}

/** What Reply (or, with no text, Finish) sends for the card as this read shows it. */
export function answerInputOf(item: CardItem, writer: Writer, draft: Pick<Draft, "requestId">, text: string): ReplyInput {
  return {
    ref: item.ref, uid: item.uid ?? undefined, body: text, requestId: draft.requestId, scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey,
    revision: item.revision ?? 0, attention: item.attention, message: item.attentionMessage,
  };
}

/**
 * Legacy: the round-based reply input of Mission control's card modal, which retires in
 * agentic-infra#zvft. The task view refuses it. Do not use it for anything new.
 */
export function replyInputOf(item: CardItem, decision: { round?: number | undefined; binding?: string | undefined; question: string | null }, writer: Writer, draft: Pick<Draft, "requestId" | "target">, text: string) {
  return {
    binding: draft.target || text ? draft.target?.binding ?? "" : decision.binding ?? "",
    ref: item.ref, body: text, requestId: draft.requestId, priorRequestIds: [] as string[], scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey,
    revision: item.revision ?? 0, attention: item.attention, message: item.attention !== null ? item.attentionMessage : decision.question, round: decision.round ?? 1,
  };
}

/** How many notes on the description an item's draft holds, without starting a draft for it. */
export const readNoteCount = (ref: string) => entries.get(ref)?.draft.annotations?.filter(onDescription).length ?? 0;
