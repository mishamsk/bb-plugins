import { useSyncExternalStore } from "react";
import type { Item, Writer, WriteResult } from "../contract.ts";

/**
 * A reply being written. Its request id is Kata's idempotency key: every send of the draft uses
 * it, so a retry after an unknown outcome posts the comment at most once.
 */
export type Draft = {
  body: string;
  requestId: string;
  /** What the sends under this request id did so far: none yet, certainly nothing, or maybe posted. */
  sent: "never" | "no" | "unknown";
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
};

export const newRequestId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);

export const newDraft = (requestId = newRequestId(), body = ""): Draft => ({ body, requestId, sent: "never", scope: null, reconcile: null });

/**
 * The text changed. The request id stays, unless a send under it certainly posted nothing: only
 * then is new text a new comment. After an unknown outcome it stays even for new text, so Kata
 * can never post two comments from one draft.
 */
export function editDraft(draft: Draft, body: string, nextId = newRequestId): Draft {
  if (draft.sent === "no" && body !== draft.body) return { ...newDraft(nextId(), body), scope: draft.scope };
  return { ...draft, body };
}

/**
 * Why the draft cannot be sent as it is under `scope`, or null: one of the reconcile reasons, or
 * `moved` when the draft was started under another scope and certainly posted nothing there, so
 * you confirm it for the new settings first. A scope lives at most three days, well inside Kata's
 * seven-day memory of a key, so a retry under the same scope is always safe.
 */
export type SendBlock = NonNullable<Draft["reconcile"]> | "moved";
export function sendBlock(draft: Draft, scope: string): SendBlock | null {
  if (draft.reconcile) return draft.reconcile;
  if (draft.scope !== null && draft.scope !== scope) return draft.sent === "unknown" ? "scope" : "moved";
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

/** A send finished. A posted comment consumes the draft: the next reply is a new, empty draft. */
export function settleDraft(draft: Draft, result: Pick<WriteResult, "posted" | "reconcile">, nextId = newRequestId): Draft {
  // The reply may have been posted under its request id already; you check before going on.
  if (result.reconcile) return { ...draft, sent: "unknown", reconcile: result.reconcile };
  const { posted } = result;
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
const restart = (body: string, scope: string): Draft => ({ ...newDraft(newRequestId(), body), scope: body.trim() ? scope : null });

export const writes = {
  /**
   * The text changed; a draft started now is bound to `scope`, the scope of the detail shown. A
   * blank draft that never went out is bound to nothing, so an empty box never asks to be kept.
   */
  edit: (ref: string, body: string, scope: string) => update(ref, entry => {
    const draft = editDraft(entry.draft, body);
    if (draft.sent === "never" && draft.body.trim() === "") return { ...entry, draft: { ...draft, scope: null } };
    return { ...entry, draft: draft.scope === null ? { ...draft, scope } : draft };
  }),
  dismiss: (ref: string) => update(ref, entry => ({ ...entry, result: null })),
  /** After you checked the comments: the same text as a new reply under `scope`, with a new request id. */
  startNew: (ref: string, scope: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: restart(entry.draft.body, scope) }),
  /** A draft that posted nothing under its old scope, confirmed for `scope`: a new request there. */
  keep: (ref: string, scope: string) => update(ref, entry => entry.busy || entry.draft.sent === "unknown" ? entry : { ...entry, draft: restart(entry.draft.body, scope) }),
  discard: (ref: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: newDraft() }),
  /** Send the draft once; a second send while one is in flight is ignored, and so is a blocked draft. */
  async send(ref: string, kind: WriteKind, scope: string, call: (draft: Draft) => Promise<WriteResult>) {
    const { draft: current, busy } = entryOf(ref);
    if (busy || current.body.trim() === "") return;
    const block = sendBlock(current, scope);
    if (block === "moved") return;
    if (block) { update(ref, entry => ({ ...entry, draft: { ...entry.draft, reconcile: block } })); return; }
    const sending = { ...current, scope: current.scope ?? scope };
    update(ref, entry => ({ ...entry, busy: kind, draft: sending }));
    let result: WriteResult;
    try {
      result = await call(sending);
    } catch (error) {
      // The request may have reached the plugin and Kata before the answer was lost.
      const reason = error instanceof Error ? error.message : String(error);
      result = { status: "unknown", step: null, posted: "unknown", message: `The page got no answer (${reason}), so whether anything was written is not known. Reload to check.`, fresh: null };
    }
    update(ref, entry => ({ busy: null, result, draft: settleDraft(entry.draft, result) }));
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
