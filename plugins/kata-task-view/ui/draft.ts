import { useSyncExternalStore } from "react";
import type { Decision, Item, Writer, WriteResult } from "../contract.ts";

/**
 * A reply being written. Its request id is Kata's idempotency key: every send of the draft uses
 * it, so a retry after an unknown outcome posts the comment at most once.
 */
export type Draft = {
  body: string;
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

export const newDraft = (requestId = newRequestId(), body = ""): Draft => ({ body, requestId, sent: "never", scope: null, reconcile: null, target: null, priorRequestIds: [] });

/**
 * The request ids a draft carries when its id changes (keep, start new, retarget, new text): the
 * earlier ones and the id it replaces, newest last, at most 3. Every change of id keeps them, so
 * however many restarts follow a send that may have posted, Reply still knows its answer.
 */
const carried = (draft: Draft) => [...draft.priorRequestIds, draft.requestId].slice(-3);

/**
 * The text changed. The request id stays, unless a send under it certainly posted nothing: only
 * then is new text a new comment. After an unknown outcome it stays even for new text, so Kata
 * can never post two comments from one draft.
 */
export function editDraft(draft: Draft, body: string, nextId = newRequestId): Draft {
  if (draft.sent === "no" && body !== draft.body) return { ...newDraft(nextId(), body), scope: draft.scope, target: draft.target, priorRequestIds: carried(draft) };
  return { ...draft, body };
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

/**
 * What a Resolve confirmation shows and acts on, all from one detail read: the writer (scope,
 * actor, attention keys) and the item's revision, attention value and message.
 */
export type Target = Pick<Writer, "scope" | "actor" | "attentionKey" | "attentionMessageKey"> & { revision: number | null; attention: string | null; message: string | null };
export const targetOf = (writer: Writer, item: Item): Target => ({
  scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey, attentionMessageKey: writer.attentionMessageKey,
  revision: item.revision, attention: item.attention, message: item.attentionMessage,
});

/** Why a scope is no longer the live one, as the live writer tells it. */
export const scopeMoved = (issue: Writer["issue"] | null) => issue === "expired"
  ? "the write scope it was opened under expired (they last three days)"
  : issue === "start" ? "the plugin restarted" : "the Kata write settings changed";

/**
 * Why an open confirmation no longer matches the detail read now shown, or null: it closes rather
 * than act on anything other than what it showed.
 */
export function targetChange(opened: Target, now: Target | null, issue: Writer["issue"] | null): string | null {
  if (!now) return "Writes are off now.";
  if (opened.scope !== now.scope) return `Closed because ${scopeMoved(issue)}. Check what Resolve would write now.`;
  if (opened.actor !== now.actor) return `Closed because the write actor changed from ${opened.actor} to ${now.actor}.`;
  if (opened.attentionKey !== now.attentionKey || opened.attentionMessageKey !== now.attentionMessageKey) return "Closed because the attention keys Resolve clears changed.";
  if (opened.revision !== now.revision || opened.attention !== now.attention || opened.message !== now.message) return "Closed because the item changed since you opened it.";
  return null;
}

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
const entries = new Map<string, WriteEntry>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const entryOf = (ref: string) => {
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

export function useWriteEntry(ref: string): WriteEntry {
  return useSyncExternalStore(subscribe, () => entryOf(ref));
}


/** A new draft with this text, bound to `scope` unless it is blank (a blank draft is bound to nothing). */
const restart = (body: string, scope: string, target: DraftTarget | null = null): Draft => ({ ...newDraft(newRequestId(), body), scope: body.trim() ? scope : null, target: body.trim() ? target : null });

export const writes = {
  /**
   * The text changed; a draft started now is bound to `scope`, the scope of the detail shown. A
   * blank draft that never went out is bound to nothing, so an empty box never asks to be kept.
   */
  edit: (ref: string, body: string, scope: string, target: DraftTarget | null = null) => update(ref, entry => {
    const draft = editDraft(entry.draft, body);
    if (draft.sent === "never" && draft.body.trim() === "") return { ...entry, draft: { ...draft, scope: null, target: null } };
    return { ...entry, draft: { ...draft, scope: draft.scope ?? scope, target: draft.target ?? target } };
  }),
  /** A reply reviewed for the card's new round or question: the same text, a new request id, bound there. */
  retarget: (ref: string, scope: string, target: DraftTarget) => update(ref, entry => entry.busy ? entry : { ...entry, draft: { ...restart(entry.draft.body, scope, target), priorRequestIds: carried(entry.draft) } }),
  dismiss: (ref: string) => update(ref, entry => ({ ...entry, result: null })),
  /** After you checked the comments: the same text as a new reply under `scope`, with a new request id. */
  startNew: (ref: string, scope: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: { ...restart(entry.draft.body, scope, entry.draft.target), priorRequestIds: carried(entry.draft) } }),
  /** A draft that posted nothing under its old scope, confirmed for `scope`: a new request there. */
  keep: (ref: string, scope: string) => update(ref, entry => entry.busy || entry.draft.sent === "unknown" || entry.draft.sent === "posted" ? entry : { ...entry, draft: { ...restart(entry.draft.body, scope, entry.draft.target), priorRequestIds: carried(entry.draft) } }),
  discard: (ref: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: newDraft() }),
  /**
   * Send the draft once; a second send while one is in flight is ignored, and so is a blocked
   * draft. A reply goes out only for `target`, the card as shown; `finish` lets an empty draft
   * finish an answer already on the card.
   */
  async send(ref: string, kind: WriteKind, scope: string, call: (draft: Draft) => Promise<WriteResult>, options: { target?: DraftTarget; finish?: boolean } = {}) {
    const { draft: current, busy } = entryOf(ref);
    if (busy || (current.body.trim() === "" && !options.finish)) return;
    const block = sendBlock(current, scope, options.target ?? null);
    if (block === "moved" || block === "retarget") return;
    if (block) { update(ref, entry => ({ ...entry, draft: { ...entry.draft, reconcile: block } })); return; }
    const sending = { ...current, scope: current.scope ?? scope, target: current.target ?? (current.body.trim() ? options.target ?? null : null) };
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
export function replyMode(item: Item, decision: Decision, writer: Writer | null): ReplyMode {
  if (item.status === "closed" || writer === null) return "none";
  if (decision.unreadable.includes("decision.round")) return decision.state === "needs-you" ? "round" : "none";
  // Whether the message key is left, blank included: an item shows its message only while flagged.
  if (decision.answered && (item.attention !== null || decision.messageSet)) return "finish";
  return decision.state === "needs-you" && item.attention !== null ? "reply" : "none";
}
