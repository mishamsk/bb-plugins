import { useSyncExternalStore } from "react";
import type { WriteResult } from "../contract.ts";

/**
 * A reply being written. Its request id is Kata's idempotency key: every send of the draft uses
 * it, so a retry after an unknown outcome posts the comment at most once.
 */
export type Draft = {
  body: string;
  requestId: string;
  /** What the sends under this request id did so far: none yet, certainly nothing, or maybe posted. */
  sent: "never" | "no" | "unknown";
};

export const newRequestId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);

export const newDraft = (requestId = newRequestId()): Draft => ({ body: "", requestId, sent: "never" });

/**
 * The text changed. The request id stays, unless a send under it certainly posted nothing: only
 * then is new text a new comment. After an unknown outcome it stays even for new text, so Kata
 * can never post two comments from one draft.
 */
export function editDraft(draft: Draft, body: string, nextId = newRequestId): Draft {
  if (draft.sent === "no" && body !== draft.body) return { body, requestId: nextId(), sent: "never" };
  return { ...draft, body };
}

/** A send finished. A posted comment consumes the draft: the next reply is a new, empty draft. */
export function settleDraft(draft: Draft, posted: WriteResult["posted"], nextId = newRequestId): Draft {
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

export function useWriteEntry(ref: string): WriteEntry {
  return useSyncExternalStore(subscribe, () => entryOf(ref));
}

export const writes = {
  edit: (ref: string, body: string) => update(ref, entry => ({ ...entry, draft: editDraft(entry.draft, body) })),
  dismiss: (ref: string) => update(ref, entry => ({ ...entry, result: null })),
  /** Send the draft once; a second send while one is in flight is ignored. */
  async send(ref: string, kind: "comment" | "resolve", call: (draft: Draft) => Promise<WriteResult>) {
    const { draft, busy } = entryOf(ref);
    if (busy || draft.body.trim() === "") return;
    update(ref, entry => ({ ...entry, busy: kind }));
    let result: WriteResult;
    try {
      result = await call(draft);
    } catch (error) {
      // The request may have reached the plugin and Kata before the answer was lost.
      const reason = error instanceof Error ? error.message : String(error);
      result = { status: "unknown", step: null, posted: "unknown", message: `The page got no answer (${reason}), so whether anything was written is not known. Reload to check.`, fresh: null };
    }
    update(ref, entry => ({ busy: null, result, draft: settleDraft(entry.draft, result.posted) }));
  },
};
