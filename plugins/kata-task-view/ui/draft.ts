import { useSyncExternalStore } from "react";
import { RECEIPT_RETRY_MS, type WriteResult } from "../contract.ts";

/**
 * A reply being written. Its request id is Kata's idempotency key: every send of the draft uses
 * it, so a retry after an unknown outcome posts the comment at most once.
 */
export type Draft = {
  body: string;
  requestId: string;
  /** What the sends under this request id did so far: none yet, certainly nothing, or maybe posted. */
  sent: "never" | "no" | "unknown";
  /** When the first send under this request id started (ms since epoch). */
  firstSentAt: number | null;
  /** The write scope (Kata server, token and actor) the first send went to. */
  scope: string | null;
  /**
   * Why sending again needs you to check first: Kata no longer remembers the request (so a retry
   * could post twice), it holds an earlier version of the reply under this request, or the reply
   * may have been posted under other Kata settings, whose receipts do not protect a retry here.
   */
  reconcile: NonNullable<WriteResult["reconcile"]> | null;
};

export const newRequestId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);

export const newDraft = (requestId = newRequestId(), body = ""): Draft => ({ body, requestId, sent: "never", firstSentAt: null, scope: null, reconcile: null });

/**
 * The text changed. The request id stays, unless a send under it certainly posted nothing: only
 * then is new text a new comment. After an unknown outcome it stays even for new text, so Kata
 * can never post two comments from one draft.
 */
export function editDraft(draft: Draft, body: string, nextId = newRequestId): Draft {
  if (draft.sent === "no" && body !== draft.body) return newDraft(nextId(), body);
  return { ...draft, body };
}

/** Why the draft cannot be sent as it is under `scope`, or null. */
export function sendBlock(draft: Draft, now: number, scope: string): Draft["reconcile"] {
  if (draft.reconcile) return draft.reconcile;
  if (draft.sent !== "unknown") return null;
  if (draft.scope !== null && draft.scope !== scope) return "scope";
  if (draft.firstSentAt !== null && now - draft.firstSentAt >= RECEIPT_RETRY_MS) return "expired";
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
export type WriteEntry = { draft: Draft; busy: "comment" | "resolve" | null; result: WriteResult | null };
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

export const writes = {
  edit: (ref: string, body: string) => update(ref, entry => ({ ...entry, draft: editDraft(entry.draft, body) })),
  dismiss: (ref: string) => update(ref, entry => ({ ...entry, result: null })),
  /** After you checked the comments: the same text as a new reply, under a new request id. */
  startNew: (ref: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: newDraft(newRequestId(), entry.draft.body) }),
  discard: (ref: string) => update(ref, entry => entry.busy ? entry : { ...entry, draft: newDraft() }),
  /** Send the draft once; a second send while one is in flight is ignored, and so is a blocked draft. */
  async send(ref: string, kind: "comment" | "resolve", scope: string, call: (draft: Draft) => Promise<WriteResult>, now = Date.now()) {
    const { draft: current, busy } = entryOf(ref);
    if (busy || current.body.trim() === "") return;
    const block = sendBlock(current, now, scope);
    if (block) { update(ref, entry => ({ ...entry, draft: { ...entry.draft, reconcile: block } })); return; }
    // Nothing was posted under the old settings, so the text goes out as a new request here.
    const draft = current.scope !== null && current.scope !== scope ? newDraft(newRequestId(), current.body) : current;
    const sending = { ...draft, firstSentAt: draft.firstSentAt ?? now, scope: draft.scope ?? scope };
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
