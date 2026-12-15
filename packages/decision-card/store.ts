import { docKey, isDocNote, linkIndexOf } from "./linked.ts";
import type { CardItem, Decision, DecisionLink, ReplyInput, Writer, WriteResult } from "./types.ts";

/**
 * A note on lines `start` to `end` (1-based, inclusive) of the card's description. It keeps the
 * text of those lines as they were when you picked them (`quote`), which is what the reply
 * quotes, even if the description changes later.
 */
export type Annotation = {
  id: string; start: number; end: number; quote: string; note: string;
  /**
   * Set on a note about a document the card links (see `NoteSource`), unset on one about the
   * description. Optional, under the store's rule. Such a note's `quote` holds its reference line
   * and quoted excerpt, so a bundle built before sources (which reads it as a description note
   * whose lines are gone) still sends the reference.
   */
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

/** A note on the card's description: one without a well-formed source (absent, or a shape this bundle does not know). */
export const onDescription = (annotation: Pick<Annotation, "source">) => !isDocNote(annotation);

/**
 * A reply being written. Its request id is Kata's idempotency key: every send of the draft uses
 * it, so a retry after an unknown outcome posts the comment at most once.
 */
export type Draft = {
  /** The overall text: the reply box's. With annotations it follows their quotes and notes. */
  body: string;
  /**
   * Notes on lines of the card's description (a reply only). Optional, like every field added
   * after the store's first shape: a bundle built before it shares the store and leaves it out.
   */
  annotations?: Annotation[] | undefined;
  /**
   * What a reply sent under its request id while that send's outcome is not settled: the exact
   * text (`text`) and the draft it came from. A retry, or a new request that carries this id as an
   * earlier one, sends `text` again, never later edits; those stay on the draft until it settles.
   */
  submitted?: Submitted | undefined;
  /**
   * Edits that were not sent because the round already has an answer: this reply's own earlier
   * one (`own`, as the reply RPC confirmed), or one from elsewhere (`other`: a Finish cleared under
   * it). They go out only as a new reply, and only while the card's round still takes one.
   */
  unsent?: "own" | "other" | undefined;
  requestId: string;
  /**
   * What the sends under this request id did so far: none yet, certainly nothing, maybe posted,
   * or (a reply) posted with the flag not yet cleared, which a send under the same id finishes.
   */
  sent: "never" | "no" | "unknown" | "posted";
  /**
   * The write scope the draft was started under (bound at the first edit), and so the actor and
   * attention key it was written for. Sends go out under this scope only.
   */
  scope: string | null;
  /**
   * Why sending again needs you to check first: Kata holds an earlier version of the reply under
   * this request, or the reply may have been posted under a write scope that is no longer live,
   * so a send now would use a new Kata key and could post it twice.
   */
  reconcile: NonNullable<WriteResult["reconcile"]> | null;
  /** A reply's round and question, bound at the first edit; null for other drafts. */
  target: DraftTarget | null;
  /**
   * Earlier request ids of this reply that may have posted, newest last (at most 3): a restart
   * under new settings carries them, so Reply still knows an answer they posted as its own.
   */
  priorRequestIds: string[];
};

/**
 * A reply's held text. `earlier`: it was sent under an earlier request id (one in
 * `priorRequestIds`) whose outcome is not settled, so it stays held until the task view has
 * checked the card for those ids' answer and found none (a send that ends `ok`).
 */
export type Submitted = { text: string; body: string; annotations: Annotation[]; earlier?: boolean | undefined };

/** What a reply was written for: the decision's round and its question (the attention message). */
export type DraftTarget = { round: number; question: string | null; binding?: string };
export const targetFor = ({ round, question, binding }: Decision): DraftTarget => ({ round, question, binding });
const sameTarget = (a: DraftTarget, b: DraftTarget) => a.round === b.round && a.question === b.question && a.binding === b.binding;

export const upgradeMessage = "Direct replies require updated versions of Tasks and Mission control. Update both plugins and reload bb.";
export const unavailableReply = (): WriteResult => ({ status: "error", posted: "no", step: "preflight", fresh: null, message: upgradeMessage + " Nothing was sent." });

export const newRequestId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);

export const newDraft = (requestId = newRequestId(), body = "", annotations: Annotation[] = []): Draft => ({ body, annotations, requestId, sent: "never", scope: null, reconcile: null, target: null, priorRequestIds: [] });

/** A draft's notes; none on a draft from a bundle built before them. */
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
 * The text a reply sends. Each noted region of the description, in the order the notes show (see
 * `notedAnnotations`): its lines as a quote, a blank line, the note. Then each note on a linked
 * document (see `linkedNotes`): its reference and excerpt as a quote, a blank line, the note. Then
 * the overall text, if any. Blocks are separated by blank lines. Without notes it is the overall text exactly as
 * written, as before annotations existed.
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
  // A note on a linked document also keys on its file and place (a note on the description as before).
  const key = (notes: readonly Annotation[]) => JSON.stringify(notes.filter(each => each.note.trim() !== "").map(each => each.source ? [each.start, each.end, each.quote, each.note.trim(), each.source] : [each.start, each.end, each.quote, each.note.trim()]));
  return draft.body.trim() !== sent.body.trim() || key(notesOf(draft)) !== key(sent.annotations);
}

/**
 * The Kata task view's limit on a reply: the `reply` RPC takes a body up to this long, and the
 * answer comment it writes (answer line, then every line quoted) must fit it too. Its tests check
 * this matches its `MAX_BODY` and its `answerComment`.
 */
export const REPLY_LIMIT = 20_000;

/** The length of the answer comment the task view writes for `text` on card `ref` at `round`. */
export function answerLength(ref: string, round: number, text: string): number {
  const short = ref.slice(ref.indexOf("#") + 1);
  const quoted = text.trim().split(/\r?\n/).map(line => line.trimEnd() ? `> ${line.trimEnd()}` : ">").join("\n");
  // `answer r:<short>.r<round> · src button · req <8 hex>`, a line break, the quoted text.
  return `answer r:${short}.r${round} · src button · req 00000000\n`.length + quoted.length;
}

/** Whether the reply RPC would refuse `text`, or the answer comment it makes would not fit. */
export const replyTooLong = (ref: string, round: number, text: string) => text.length > REPLY_LIMIT || answerLength(ref, round, text) > REPLY_LIMIT;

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
 * The request ids a draft carries when its id changes (keep, start new, retarget, new text): the
 * earlier ones and the id it replaces, newest last, at most 3. Every change of id keeps them, so
 * however many restarts follow a send that may have posted, Reply still knows its answer.
 */
const carried = (draft: Draft) => [...draft.priorRequestIds, draft.requestId].slice(-3);

/**
 * The text or the annotations changed. The request id stays, unless a send under it certainly
 * posted nothing and the text it sends is now different: only then is it a new comment. After an
 * unknown outcome it stays even for new text, so Kata can never post two comments from one draft;
 * a reply's retry then sends what it sent before (`submitted`), and the edits wait.
 */
export function editDraft(draft: Draft, body: string, nextId = newRequestId, annotations: Annotation[] = notesOf(draft)): Draft {
  const next = { ...draft, body, annotations };
  // A draft holding an earlier send's text keeps its id: edits do not change what it sends.
  if (draft.sent === "no" && !draft.submitted && draftText(next) !== draftText(draft)) return { ...newDraft(nextId(), body, annotations), scope: draft.scope, target: draft.target, priorRequestIds: carried(draft), unsent: draft.unsent };
  return next;
}

/**
 * Why the draft cannot be sent as it is under `scope`, or null: one of the reconcile reasons, or
 * `moved` when the draft was started under another scope and certainly posted nothing there, so
 * you confirm it for the new settings first. A scope lives at most three days, well inside Kata's
 * seven-day memory of a key, so a retry under the same scope is always safe.
 */
export type SendBlock = NonNullable<Draft["reconcile"]> | "moved" | "retarget";
export function sendBlock(draft: Draft, scope: string, target: DraftTarget | null = null): SendBlock | null {
  // A reply written for another round or question is never sent as it is: you review it first,
  // and it then goes out under a new request id for the card as it is now.
  if (target && draft.target && !sameTarget(draft.target, target)) return "retarget";
  if (draft.reconcile) return draft.reconcile;
  // A reply that may be, or is, on the card goes through "start a new reply": Finish then finds
  // its answer on the card and posts nothing again. Only a draft that certainly posted nothing moves.
  if (draft.scope !== null && draft.scope !== scope) return draft.sent === "unknown" || draft.sent === "posted" ? "scope" : "moved";
  return null;
}

/** Why a scope is no longer the live one, as the live writer tells it. */
export const scopeMoved = (issue: Writer["issue"] | null) => issue === "expired"
  ? "the write scope it was opened under expired (they last three days)"
  : issue === "start" ? "the plugin restarted" : "the Kata write settings changed";

/**
 * A send finished. A posted comment consumes the draft: the next reply is a new, empty draft. A
 * reply whose answer is posted but whose flag is not (known to be) cleared keeps its draft and
 * request id, so Reply finishes the rest without a second answer.
 */
export function settleDraft(draft: Draft, result: Pick<WriteResult, "posted" | "reconcile"> & Partial<Pick<WriteResult, "status">>, nextId = newRequestId, kind: WriteKind = "comment"): Draft {
  // The reply may have been posted under its request id already; you check before going on.
  if (result.reconcile) return { ...draft, sent: "unknown", reconcile: result.reconcile };
  const { posted } = result;
  if (kind === "reply" && posted === "yes" && (result.status === "partial" || result.status === "unknown")) return { ...draft, sent: "posted" };
  // A reply known to be on the card stays so: a retry that fails again never forgets it.
  if (draft.sent === "posted" && posted !== "yes") return draft;
  if (posted === "yes") {
    // The answer on the card is what was sent. Edits made since were not, and are never dropped
    // unseen: they stay as a new draft, said to be unsent. As a new reply they carry no earlier
    // request ids, so the answer already on the card never counts as theirs.
    if (kind === "reply" && editedSinceSent(draft)) return { ...newDraft(nextId(), draft.body, notesOf(draft)), scope: draft.scope, target: draft.target, unsent: "own" };
    return newDraft(nextId());
  }
  // The task view checked the card, found none of this reply's answers on it and cleared under
  // another (a Finish): the held text was never posted, and edits since were not sent either. They
  // are kept as unsent before the held text is let go.
  if (kind === "reply" && posted === "no" && result.status === "ok" && editedSinceSent(draft)) return { ...newDraft(nextId(), draft.body, notesOf(draft)), scope: draft.scope, target: draft.target, unsent: "other" };
  if (posted === "unknown" || draft.sent === "unknown") return { ...draft, sent: "unknown" };
  // Certainly nothing posted under this request. Text held from an earlier request stays held
  // until the task view has checked the card for that request's answer and found none: only a send
  // that ends `ok` (it cleared under another answer) says so; a refused preflight may not have looked.
  if (draft.submitted?.earlier && result.status !== "ok") return { ...draft, sent: "no" };
  return { ...draft, sent: "no", submitted: undefined };
}

/**
 * Drafts, sends in flight and their results, per item. They live outside the components, so a
 * result stays visible when the composer unmounts (after Resolve clears the flag, or while you
 * look at another item) and a send that finishes meanwhile still lands here.
 */
export type WriteKind = "comment" | "resolve" | "reply";
export type WriteEntry = { draft: Draft; busy: WriteKind | null; result: WriteResult | null };
type Store = { entries: Map<string, WriteEntry>; listeners: Set<() => void> };
/**
 * One store per page, shared by every plugin bundle that carries this module (the Kata task view
 * and Mission control): a reply started in one shows, with its request id and any send in
 * flight, in the other. Where a bundle runs in its own realm, each simply keeps its own store.
 *
 * Bundles of different versions share it too (one plugin updated before the other, or a page not
 * reloaded since an update), so the store keeps one key and one shape, and only ever gains
 * optional fields: every version then sees the same drafts, listeners and send lock (`busy`), and
 * no reply can go out twice from two copies. A bundle built before a field leaves it alone (an
 * older one sends a reply's text without its notes).
 */
const STORE_KEY = Symbol.for("bb-kata-decision-card/writes@1");
const store: Store = (() => {
  const holder = globalThis as typeof globalThis & { [STORE_KEY]?: Store };
  const found = holder[STORE_KEY];
  if (found && found.entries instanceof Map && found.listeners instanceof Set) return found;
  return holder[STORE_KEY] = { entries: new Map(), listeners: new Set() };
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
  entries.set(ref, change(entryOf(ref)));
  for (const listener of listeners) listener();
};

/** The entry outside React, for tests. */
export const readWriteEntry = (ref: string): WriteEntry => entryOf(ref);

/**
 * A new request for the draft, bound to `scope` unless it is blank (a blank draft is bound to
 * nothing). It keeps the text and notes, and what an earlier request sent that may be on the card
 * (`submitted`, now marked `earlier`): the new request sends that again, so Reply finds it as its
 * own and posts nothing twice. A round takes one answer, so only a reply reviewed for a new round
 * (`newRound`) lets go of it, and of the note that earlier edits went unsent: it sends what the
 * draft holds now.
 */
const restart = (draft: Draft, scope: string, target: DraftTarget | null = null, newRound = false): Draft => {
  const submitted = newRound || !draft.submitted ? undefined : { ...draft.submitted, earlier: true };
  const blank = outgoingText({ ...draft, submitted }).trim() === "";
  return { ...newDraft(newRequestId(), draft.body, notesOf(draft)), submitted, unsent: newRound ? undefined : draft.unsent, scope: blank ? null : scope, target: blank ? null : target };
};

/**
 * The draft's text or annotations changed; a draft started now is bound to `scope`, the scope of
 * the detail shown. A blank draft that never went out is bound to nothing, so an empty box never
 * asks to be kept.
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
  /**
   * The annotations changed (one added, its note edited, one removed). Ignored while a send is in
   * flight: the reply box is locked then too, and the send's outcome decides what the draft becomes.
   */
  annotate: (ref: string, edit: (annotations: Annotation[]) => Annotation[], scope: string, target: DraftTarget | null = null) => {
    if (entryOf(ref).busy) return;
    change(ref, draft => ({ body: draft.body, annotations: edit(notesOf(draft)) }), scope, target);
  },
  /**
   * A reply reviewed for the card's new round or question: a new request id, bound there. For a
   * changed question in the same round it still sends what it sent before, if that may be on the
   * card (the round takes one answer); for a new round, the text it holds now.
   */
  retarget: (ref: string, scope: string, target: DraftTarget) => update(ref, entry => {
    const { draft } = entry;
    const newRound = draft.target?.round !== target.round;
    if (entry.busy || (!newRound && draft.submitted && draft.target?.binding !== target.binding)) return entry;
    return { ...entry, draft: { ...restart(draft, scope, target, newRound), priorRequestIds: carried(draft) } };
  }),
  dismiss: (ref: string) => update(ref, entry => ({ ...entry, result: null })),
  /** After you checked the comments: the same text as a new reply under `scope`, with a new request id. */
  startNew: (ref: string, scope: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: { ...restart(entry.draft, scope, entry.draft.target), priorRequestIds: carried(entry.draft) } }),
  /** A draft that posted nothing under its old scope, confirmed for `scope`: a new request there. */
  keep: (ref: string, scope: string) => update(ref, entry => entry.busy || entry.draft.sent === "unknown" || entry.draft.sent === "posted" ? entry : { ...entry, draft: { ...restart(entry.draft, scope, entry.draft.target), priorRequestIds: carried(entry.draft) } }),
  discard: (ref: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: newDraft() }),
  /**
   * Send the draft once; a second send while one is in flight is ignored, and so is a blocked
   * draft. A reply goes out only for `target`, the card as shown. `call` gets the draft and the
   * exact text to send: a comment's text; a reply's `outgoingText` (what it sent before, while that
   * may be on the card), composed in the order of `description`; and for `finish`, which only
   * clears what an answer already on the card left, no text at all, so it is never refused for its
   * length.
   */
  async send(ref: string, kind: WriteKind, scope: string, call: (draft: Draft, text: string) => Promise<WriteResult>, options: { target?: DraftTarget; finish?: boolean; recovery?: boolean; description?: string | null; links?: readonly DecisionLink[] | null } = {}) {
    const { draft: current, busy } = entryOf(ref);
    if (busy) return;
    const finish = kind === "reply" && options.finish === true;
    const text = kind !== "reply" ? current.body : finish ? "" : outgoingText(current, options.description ?? null, options.links ?? null);
    if (!text.trim() && !finish) return;
    // A reply the task view would refuse for its length is never sent (the box says so): the RPC
    // would refuse it with no answer the page could tell from a lost one.
    if (kind === "reply" && !finish && replyTooLong(ref, current.target?.round ?? options.target?.round ?? 1, text)) return;
    const block = sendBlock(current, scope, options.target ?? null);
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
    // Delivering a verified answer from a different page must not consume an unsent draft.
    update(ref, entry => ({ busy: null, result, draft: options.recovery && !current.submitted ? current : settleDraft(entry.draft, result, newRequestId, kind) }));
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

/**
 * What the card lets you do from here. `reply`: answer it. `finish`: an answer for this round is
 * already on the card (an earlier Reply that stopped part way, or the decision thread's chat), so
 * Reply only clears what is left of the flag and message. `round`: the round cannot be read.
 */
export type ReplyMode = "reply" | "finish" | "recover" | "round" | "none";
export function replyMode(item: CardItem, decision: Decision, writer: Writer | null): ReplyMode {
  if (item.status === "closed" || writer === null) return "none";
  if (decision.unreadable.includes("decision.round")) return decision.state === "needs-you" ? "round" : "none";
  // Whether the message key is left, blank included: an item shows its message only while flagged.
  if (decision.answered && (item.attention !== null || decision.messageSet)) return "finish";
  if (decision.answered && decision.recovery && decision.recovery !== "unconfirmed") return "recover";
  return decision.state === "needs-you" && item.attention !== null ? "reply" : "none";
}

/**
 * What Reply sends: `text` (what `writes.send` hands its call) under the draft's request ids, for
 * the card as this read shows it (revision, flag, message, round).
 */
export function replyInputOf(item: CardItem, decision: Decision, writer: Writer, draft: Pick<Draft, "requestId" | "priorRequestIds" | "target">, text: string): ReplyInput {
  return {
    binding: draft.target || text ? draft.target?.binding ?? "" : decision.binding ?? "",
    ...(decision.recovery && decision.recovery !== "unconfirmed" ? { recovery: decision.recovery } : {}),
    ref: item.ref, body: text, requestId: draft.requestId, priorRequestIds: draft.priorRequestIds, scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey,
    revision: item.revision ?? 0, attention: item.attention, message: item.attention !== null ? item.attentionMessage : decision.question, round: decision.round,
  };
}

/** How many notes on the description an item's draft holds, without starting a draft for it. */
export const readNoteCount = (ref: string) => entries.get(ref)?.draft.annotations?.filter(onDescription).length ?? 0;

/**
 * Whether the card, as read now, shows that the draft's earlier send landed while later edits
 * never went out: the draft holds sent text with an open outcome and edits since, and the card has
 * an answer for that round and offers neither Reply nor Finish. The page says so and keeps the
 * edits, even when no send of this page settled it (a lost answer, then a fresh read).
 */
export function editsLeftOnCard(draft: Draft, decision: Pick<Decision, "answered" | "round">, mode: ReplyMode): boolean {
  return !draft.unsent && mode === "none" && decision.answered && draft.target?.round === decision.round && editedSinceSent(draft);
}
