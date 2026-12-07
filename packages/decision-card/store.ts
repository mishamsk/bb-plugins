import type { CardItem, Decision, ReplyInput, Writer, WriteResult } from "./types.ts";

/**
 * A note on lines `start` to `end` (1-based, inclusive) of the card's description. It keeps the
 * text of those lines as they were when you picked them (`quote`), which is what the reply
 * quotes, even if the description changes later.
 */
export type Annotation = { id: string; start: number; end: number; quote: string; note: string };

/**
 * A reply being written. Its request id is Kata's idempotency key: every send of the draft uses
 * it, so a retry after an unknown outcome posts the comment at most once.
 */
export type Draft = {
  /** The overall text: the reply box's. With annotations it follows their quotes and notes. */
  body: string;
  /** Notes on lines of the card's description (a reply only; empty for other drafts). */
  annotations: Annotation[];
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

/** What a reply was written for: the decision's round and its question (the attention message). */
export type DraftTarget = { round: number; question: string | null };
const sameTarget = (a: DraftTarget, b: DraftTarget) => a.round === b.round && a.question === b.question;

export const newRequestId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);

export const newDraft = (requestId = newRequestId(), body = "", annotations: Annotation[] = []): Draft => ({ body, annotations, requestId, sent: "never", scope: null, reconcile: null, target: null, priorRequestIds: [] });

/** The lines of a text as a Markdown quote: `> ` before each, a bare `>` for an empty one. */
export const quoteLines = (text: string) => text.split(/\r?\n/).map(line => line.trimEnd() ? `> ${line.trimEnd()}` : ">").join("\n");

/** The annotations a reply carries, in the description's order: those with a note. */
export const notedAnnotations = (annotations: readonly Annotation[]) =>
  annotations.filter(each => each.note.trim() !== "").sort((a, b) => a.start - b.start || a.end - b.end);

/**
 * The text a reply sends. Each noted region, in the description's order: its lines as a quote, a
 * blank line, the note. Then the overall text, if any. Blocks are separated by blank lines.
 * Without notes it is the overall text exactly as written, as before annotations existed.
 */
export function composeReply(body: string, annotations: readonly Annotation[]): string {
  const noted = notedAnnotations(annotations);
  if (noted.length === 0) return body;
  const blocks = noted.map(each => `${quoteLines(each.quote)}\n\n${each.note.trim()}`);
  if (body.trim()) blocks.push(body.trim());
  return blocks.join("\n\n");
}

/** The text a draft sends: its notes' quotes and notes, then its overall text. */
export const draftText = (draft: Pick<Draft, "body"> & { annotations?: readonly Annotation[] | undefined }) => composeReply(draft.body, draft.annotations ?? []);

/** The longest reply text the card sends: below the reply RPC's 20,000, leaving room for the answer line and quoting. */
export const REPLY_MAX = 18_000;

/**
 * The lines `start` to `end` of a text, joined. The description shown and the lines picked are
 * both 1-based; a range outside the text gives what it covers.
 */
export const linesOf = (text: string, start: number, end: number) => text.split(/\r?\n/).slice(Math.max(0, start - 1), Math.max(start, end)).join("\n");

/**
 * Where an annotation sits in the description as it is now: its own lines when they still read as
 * its quote, else the first place the quote's lines appear, else nowhere (the description changed
 * under it). The reply still quotes what you picked either way.
 */
export function placeAnnotation(text: string, annotation: Pick<Annotation, "start" | "end" | "quote">): { start: number; end: number } | null {
  const lines = text.split(/\r?\n/);
  const quote = annotation.quote.split(/\r?\n/);
  const at = (start: number) => quote.every((line, offset) => lines[start - 1 + offset] === line);
  if (annotation.end - annotation.start + 1 === quote.length && at(annotation.start)) return { start: annotation.start, end: annotation.end };
  for (let start = 1; start + quote.length - 1 <= lines.length; start++) if (at(start)) return { start, end: start + quote.length - 1 };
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
 * unknown outcome it stays even for new text, so Kata can never post two comments from one draft.
 */
export function editDraft(draft: Draft, body: string, nextId = newRequestId, annotations: Annotation[] = draft.annotations ?? []): Draft {
  const next = { ...draft, body, annotations };
  if (draft.sent === "no" && draftText(next) !== draftText(draft)) return { ...newDraft(nextId(), body, annotations), scope: draft.scope, target: draft.target, priorRequestIds: carried(draft) };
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
  if (posted === "yes") return newDraft(nextId());
  if (posted === "unknown" || draft.sent === "unknown") return { ...draft, sent: "unknown" };
  return { ...draft, sent: "no" };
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
 * flight, in the other. The key names the store's shape; a change to WriteEntry gets a new key.
 * Where a bundle runs in its own realm, each simply keeps its own store.
 *
 * @2 added `Draft.annotations`. A page that still holds an @1 store (a bundle built before them)
 * hands its drafts over once, when the first @2 bundle loads: see `carryOver`.
 */
const STORE_KEY = Symbol.for("bb-kata-decision-card/writes@2");
const OLDER_KEYS = [Symbol.for("bb-kata-decision-card/writes@1")];
const isStore = (found: unknown): found is Store => !!found && (found as Store).entries instanceof Map && (found as Store).listeners instanceof Set;

/** A draft from before annotations: the same draft, with none. */
export const upgradeDraft = (draft: Draft): Draft => Array.isArray(draft.annotations) ? draft : { ...draft, annotations: [] };

/**
 * An entry from an older store. A send it had in flight settles in that store, not this one, so
 * here its outcome is not known: the draft keeps its request id as a draft that may be posted,
 * and Reply then finds its own answer on the card rather than post it twice.
 */
export function carryOver(entry: WriteEntry): WriteEntry {
  const draft = upgradeDraft(entry.draft);
  return { draft: entry.busy && draft.sent !== "posted" ? { ...draft, sent: "unknown" } : draft, busy: null, result: entry.result ?? null };
}

const store: Store = (() => {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  const found = holder[STORE_KEY];
  if (isStore(found)) return found;
  const fresh: Store = { entries: new Map(), listeners: new Set() };
  const older = OLDER_KEYS.map(key => holder[key]).find(isStore);
  if (older) for (const [ref, entry] of older.entries) fresh.entries.set(ref, carryOver(entry));
  holder[STORE_KEY] = fresh;
  return fresh;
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

/** A new draft with this text and these annotations, bound to `scope` unless it is blank (a blank draft is bound to nothing). */
const restart = (draft: Draft, scope: string, target: DraftTarget | null = null): Draft => {
  const blank = draftText(draft).trim() === "";
  return { ...newDraft(newRequestId(), draft.body, draft.annotations), scope: blank ? null : scope, target: blank ? null : target };
};

/**
 * The draft's text or annotations changed; a draft started now is bound to `scope`, the scope of
 * the detail shown. A blank draft that never went out is bound to nothing, so an empty box never
 * asks to be kept.
 */
const change = (ref: string, next: (draft: Draft) => Pick<Draft, "body" | "annotations">, scope: string, target: DraftTarget | null) => update(ref, entry => {
  const { body, annotations } = next(entry.draft);
  const draft = editDraft(entry.draft, body, newRequestId, annotations);
  if (draft.sent === "never" && draftText(draft).trim() === "") return { ...entry, draft: { ...draft, scope: null, target: null } };
  return { ...entry, draft: { ...draft, scope: draft.scope ?? scope, target: draft.target ?? target } };
});

export const writes = {
  /** The reply box's text changed. */
  edit: (ref: string, body: string, scope: string, target: DraftTarget | null = null) => change(ref, draft => ({ body, annotations: draft.annotations }), scope, target),
  /**
   * The annotations changed (one added, its note edited, one removed). Ignored while a send is in
   * flight: the reply box is locked then too, and the send's outcome decides what the draft becomes.
   */
  annotate: (ref: string, edit: (annotations: Annotation[]) => Annotation[], scope: string, target: DraftTarget | null = null) => {
    if (entryOf(ref).busy) return;
    change(ref, draft => ({ body: draft.body, annotations: edit(draft.annotations) }), scope, target);
  },
  /** A reply reviewed for the card's new round or question: the same text, a new request id, bound there. */
  retarget: (ref: string, scope: string, target: DraftTarget) => update(ref, entry => entry.busy ? entry : { ...entry, draft: { ...restart(entry.draft, scope, target), priorRequestIds: carried(entry.draft) } }),
  dismiss: (ref: string) => update(ref, entry => ({ ...entry, result: null })),
  /** After you checked the comments: the same text as a new reply under `scope`, with a new request id. */
  startNew: (ref: string, scope: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: { ...restart(entry.draft, scope, entry.draft.target), priorRequestIds: carried(entry.draft) } }),
  /** A draft that posted nothing under its old scope, confirmed for `scope`: a new request there. */
  keep: (ref: string, scope: string) => update(ref, entry => entry.busy || entry.draft.sent === "unknown" || entry.draft.sent === "posted" ? entry : { ...entry, draft: { ...restart(entry.draft, scope, entry.draft.target), priorRequestIds: carried(entry.draft) } }),
  discard: (ref: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: newDraft() }),
  /**
   * Send the draft once; a second send while one is in flight is ignored, and so is a blocked
   * draft. A reply goes out only for `target`, the card as shown; `finish` lets an empty draft
   * finish an answer already on the card.
   */
  async send(ref: string, kind: WriteKind, scope: string, call: (draft: Draft) => Promise<WriteResult>, options: { target?: DraftTarget; finish?: boolean } = {}) {
    const { draft: current, busy } = entryOf(ref);
    const blank = draftText(current).trim() === "";
    // A reply longer than the reply RPC takes is never sent (the box says so): the RPC would
    // refuse it with no answer the page could tell from a lost one.
    if (busy || (blank && !options.finish) || (kind === "reply" && draftText(current).length > REPLY_MAX)) return;
    const block = sendBlock(current, scope, options.target ?? null);
    if (block === "moved" || block === "retarget") return;
    if (block) { update(ref, entry => ({ ...entry, draft: { ...entry.draft, reconcile: block } })); return; }
    const sending = { ...current, scope: current.scope ?? scope, target: current.target ?? (blank ? null : options.target ?? null) };
    update(ref, entry => ({ ...entry, busy: kind, draft: sending }));
    let result: WriteResult;
    try {
      result = await call(sending);
    } catch (error) {
      // The request may have reached the plugin and Kata before the answer was lost.
      const reason = error instanceof Error ? error.message : String(error);
      result = { status: "unknown", step: null, posted: "unknown", message: `The page got no answer (${reason}), so whether anything was written is not known. Reload to check.`, fresh: null };
    }
    update(ref, entry => ({ busy: null, result, draft: settleDraft(entry.draft, result, newRequestId, kind) }));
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
export type ReplyMode = "reply" | "finish" | "round" | "none";
export function replyMode(item: CardItem, decision: Decision, writer: Writer | null): ReplyMode {
  if (item.status === "closed" || writer === null) return "none";
  if (decision.unreadable.includes("decision.round")) return decision.state === "needs-you" ? "round" : "none";
  // Whether the message key is left, blank included: an item shows its message only while flagged.
  if (decision.answered && (item.attention !== null || decision.messageSet)) return "finish";
  return decision.state === "needs-you" && item.attention !== null ? "reply" : "none";
}

/**
 * What Reply sends for a draft: the card as this read shows it (revision, flag, message, round),
 * under the draft's request ids, with the draft's text, its notes' quotes and notes first.
 */
export function replyInputOf(item: CardItem, decision: Decision, writer: Writer, draft: Pick<Draft, "body" | "annotations" | "requestId" | "priorRequestIds">): ReplyInput {
  return {
    ref: item.ref, body: draftText(draft), requestId: draft.requestId, priorRequestIds: draft.priorRequestIds, scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey,
    revision: item.revision ?? 0, attention: item.attention, message: item.attention !== null ? item.attentionMessage : decision.question, round: decision.round,
  };
}
