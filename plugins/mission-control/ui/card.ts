import type { BlockedEntry, DecisionEntry } from "../contract.ts";
import type { TaskActions } from "bb-kata-decision-card/composer.tsx";
import type { ReplyCall, Writer, WriteResult } from "bb-kata-decision-card/types.ts";
import { unavailableReply, upgradeMessage } from "bb-kata-decision-card/store.ts";
import { z } from "zod";

/**
 * A decision card read and answered across plugins: Mission control asks the Kata task view's
 * own RPCs (`detail` to read the card, `reply` to answer it) and writes nothing to Kata itself.
 * Everything here is free of React, so the modal's states and its reply flow are tested with
 * fake RPCs.
 */
export const TASK_VIEW = "kata-task-view";

/** Calls one of the task view's RPC methods and answers with its raw output. */
export type CallTaskView = (method: "detail" | "reply" | "replyStatus" | "guardedComment" | "resolve", input: Record<string, unknown>) => Promise<unknown>;
export const replyStatusSchema = z.object({ reply: z.boolean(), taskWrites: z.boolean().optional(), directReply: z.literal(true) }).loose();

// Loose mirrors of the task view's shapes: the fields the card reads are checked, and fields
// either plugin adds later pass, so one plugin updated before the other keeps working.
const linkSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread"), label: z.string(), threadId: z.string() }).loose(),
  z.object({ kind: z.literal("thread-storage"), label: z.string(), threadId: z.string(), path: z.string() }).loose(),
  z.object({ kind: z.literal("file"), label: z.string(), path: z.string(), hostId: z.string().nullable() }).loose(),
  z.object({ kind: z.literal("url"), label: z.string(), href: z.string() }).loose(),
  z.object({ kind: z.literal("text"), label: z.string() }).loose(),
]);

const decisionSchema = z.object({
  binding: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  recovery: z.string().optional(),
  state: z.enum(["needs-you", "answered", "closed"]),
  question: z.string().nullable(),
  options: z.array(z.object({ key: z.string(), label: z.string() }).loose()),
  recommendedKey: z.string().nullable(),
  recommendation: z.string().nullable(),
  links: z.array(linkSchema),
  round: z.number().int().positive(),
  answered: z.boolean(),
  messageSet: z.boolean(),
  unreadable: z.array(z.string()),
}).loose();

const writerSchema = z.object({
  scope: z.string(),
  actor: z.string(),
  actorFrom: z.enum(["token", "setting"]),
  attentionKey: z.string(),
  attentionMessageKey: z.string().nullable(),
  issue: z.enum(["start", "settings", "expired"]),
}).loose();

const itemSchema = z.object({
  ref: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  status: z.string(),
  attention: z.string().nullable(),
  attentionMessage: z.string().nullable(),
  revision: z.number().nullable(),
  project: z.string(),
  parent: z.object({ ref: z.string(), title: z.string().nullable() }).loose().nullable(),
}).loose();

export const cardDetailSchema = z.object({
  state: z.enum(["ok", "setup", "stale", "error"]),
  error: z.object({ kind: z.string(), message: z.string() }).loose().nullable(),
  fetchedAt: z.number().nullable(),
  item: itemSchema.nullable(),
  body: z.string().nullable(),
  comments: z.array(z.object({ author: z.string(), body: z.string(), at: z.string().nullable() }).loose()),
  commentsTruncated: z.boolean(),
  links: z.array(z.object({ type: z.string(), direction: z.enum(["in", "out"]), ref: z.string(), title: z.string().nullable() }).loose()).optional(),
  writer: writerSchema.nullable(),
  writesOff: z.string().nullable(),
  decision: decisionSchema.nullable(),
}).loose();
export type CardDetail = z.infer<typeof cardDetailSchema>;

const writeResultSchema = z.object({
  status: z.enum(["ok", "conflict", "partial", "unknown", "error"]),
  step: z.enum(["preflight", "comment", "attention", "message"]).nullable(),
  posted: z.enum(["yes", "no", "unknown"]),
  message: z.string(),
  reconcile: z.enum(["mismatch", "scope"]).optional(),
  wroteAs: z.string().optional(),
  notified: z.enum(["yes", "failed", "off", "queued"]).optional(),
  queuedUntil: z.number().optional(),
  queuedFor: z.string().optional(),
  routeRecorded: z.boolean().optional(),
  receipt: z.enum(["sent", "queued", "failed"]).optional(),
  receiptQueuedUntil: z.number().optional(),
  fresh: z.object({ revision: z.number(), attention: z.string().nullable(), attentionMessage: z.string().nullable() }).loose().nullable(),
}).loose();

/**
 * A reply's answer as the card reads it. One in a shape this page does not know (a task view much
 * older or newer) is shown by its message alone, as an unknown outcome to check, never as done.
 */
export function asWriteResult(raw: unknown): WriteResult {
  const parsed = writeResultSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const message = typeof (raw as { message?: unknown } | null)?.message === "string" ? (raw as { message: string }).message : "The Kata task view answered in a shape this page does not know.";
  return { status: "unknown", step: null, posted: "unknown", message: `${message} Reload to check what was written.`, fresh: null };
}

/** What the modal shows: the card from the task view, or why it cannot. */
export type CardView =
  | { kind: "loading" }
  /** `failure`: the last read again failed; the copy shown is older, and Reply is off until a read succeeds. */
  | { kind: "card"; detail: CardDetail & { item: NonNullable<CardDetail["item"]> }; failure: string | null }
  | { kind: "unavailable"; reason: "no-task-view" | "setup" | "kata" | "shape" | "failed"; message: string };

const errorCode = (error: unknown) => typeof (error as { code?: unknown } | null)?.code === "string" ? (error as { code: string }).code : null;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Read the card through the task view's `detail`. A copy in a shape this build does not know (a
 * cached read from another build) is read again from Kata once before the modal says so.
 */
export async function loadCard(call: CallTaskView, ref: string, refresh: boolean): Promise<CardView> {
  let raw: unknown;
  try {
    raw = await call("detail", { ref, refresh });
  } catch (error) {
    const code = errorCode(error);
    if (code === "plugin_not_found" || code === "plugin_not_running") return { kind: "unavailable", reason: "no-task-view", message: "The Kata task view is not running, so the full card cannot be read here." };
    return { kind: "unavailable", reason: "failed", message: `The Kata task view could not read the card: ${errorMessage(error)}` };
  }
  const parsed = cardDetailSchema.safeParse(raw);
  if (!parsed.success) {
    if (!refresh) return loadCard(call, ref, true);
    return { kind: "unavailable", reason: "shape", message: "The Kata task view answered in a shape this version of Mission control does not know. Update both plugins, or retry." };
  }
  const detail = parsed.data;
  if (detail.state === "setup") return { kind: "unavailable", reason: "setup", message: "The Kata task view is not connected to Kata yet; set it up to read cards here." };
  if (!detail.item) return { kind: "unavailable", reason: "kata", message: detail.error?.message ?? "Kata could not be read." };
  return { kind: "card", detail: { ...detail, item: detail.item }, failure: null };
}

/**
 * What the modal shows after a read: a failed read again keeps the card it already shows, marked
 * with the failure (Retry, and no Reply until a read succeeds). A task view that went away shows
 * the board's copy instead.
 */
export function nextView(current: CardView, next: CardView): CardView {
  if (current.kind === "card" && next.kind === "unavailable" && next.reason !== "no-task-view") return { ...current, failure: next.message };
  return next;
}

/**
 * Whether the modal may reply, and why not. Both must hold: the task view says replies can go out
 * now (`replyStatus`, so the button read Review & reply), and the card's own read has a writer.
 * A card shown from a read that has since failed is read-only until a read succeeds.
 */
export function replyGate(view: Extract<CardView, { kind: "card" }>, canReply: boolean): { writer: Writer | null; why: string | null } {
  const { detail, failure } = view;
  if (detail.item.status === "closed") return { writer: null, why: null };
  if (failure) return { writer: null, why: "The last read of this card failed, so Reply is off until a read succeeds. Retry above." };
  if (!detail.decision?.binding) return { writer: null, why: upgradeMessage };
  if (!canReply) return { writer: null, why: "The Kata task view says replies cannot go out now (its writes are off, or decision cards are not set up there), so this card is read-only here." };
  return { writer: detail.writer, why: detail.writer ? null : detail.writesOff };
}

/**
 * Reply through the task view's own `reply` RPC: the one write path, with its preflight, ledger
 * line, idempotency key and notice. `after` runs once the call settles either way (refresh the
 * board and the card), and never delays or changes the result.
 */
export function replyVia(call: CallTaskView, after: (result: WriteResult | null) => void): ReplyCall {
  return async input => {
    let result: WriteResult | null = null;
    try {
      // A plugin can be replaced while the modal is open. Never send a payload to a legacy writer.
      const status = replyStatusSchema.safeParse(await call("replyStatus", {}).catch(() => null));
      result = !input.binding || !status.success ? unavailableReply()
        : !status.data.reply ? { status: "error", posted: "no", step: "preflight", fresh: null, message: "Reply is disabled in Tasks. Nothing was sent." }
        : asWriteResult(await call("reply", { ...input }));
      return result;
    } finally {
      try { after(result); } catch { /* a refresh that fails shows on its own */ }
    }
  };
}

export type TaskEntry = BlockedEntry & { itemRef: string };
export type ReviewEntry = DecisionEntry | TaskEntry;

export function isTask(entry: BlockedEntry): entry is TaskEntry {
  return entry.source === "kata" && entry.signal === "needs-human" && !!entry.itemRef;
}

/** A flag must still be the request shown on the board, never a decision or a different flag. */
export function taskReadOnly(entry: TaskEntry, view: Extract<CardView, { kind: "card" }>, enabled: boolean): string | null {
  const { detail, failure } = view;
  const { item } = detail;
  if (failure || detail.state !== "ok") return "Read-only until a fresh copy is available.";
  if (item.status !== "open") return "This task is no longer open.";
  if (!item.attention) return "This task no longer needs attention.";
  if (detail.decision || item.ref !== entry.itemRef || item.attention !== entry.signal ||
      (item.attentionMessage ?? `Marked ${entry.signal}.`) !== entry.reason || item.revision === null) {
    return "This request has changed. Refresh the board to review it again.";
  }
  if (!enabled || !detail.writer) return detail.writesOff || "Comment and Resolve are unavailable. Check the Tasks plugin version and write settings.";
  return null;
}

/** Guard the item the user saw, never a newer revision from the refresh. A server downgrade
 * can remove guardedComment, but must never send this text to the ordinary comment RPC. */
export function taskActions(call: CallTaskView, entry: TaskEntry, reviewed: NonNullable<CardDetail["item"]>, after: () => void): TaskActions {
  const send = async (method: "guardedComment" | "resolve", input: Parameters<TaskActions["resolve"]>[0]): Promise<WriteResult> => {
    try {
      const view = await loadCard(call, entry.itemRef, true);
      if (view.kind !== "card" || taskReadOnly(entry, view, true) || view.detail.writer?.scope !== input.scope ||
          view.detail.writer.actor !== input.actor || view.detail.writer.attentionKey !== input.attentionKey) {
        return { status: "conflict", posted: "no", step: "preflight", fresh: null, message: "Could not verify the current request and writer. Nothing was written. Review the refreshed task." };
      }
      return asWriteResult(await call(method, { ...input }));
    } finally {
      try { after(); } catch { /* a refresh failure cannot change the write outcome */ }
    }
  };
  return {
    comment: async input => {
      if (reviewed.revision === null || !reviewed.attention) {
        return { status: "conflict", posted: "no", step: "preflight", fresh: null, message: "The reviewed request is incomplete. Nothing was written." };
      }
      return send("guardedComment", { ...input, revision: reviewed.revision, attention: reviewed.attention, message: reviewed.attentionMessage });
    },
    resolve: input => send("resolve", input),
  };
}
