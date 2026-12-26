import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readProviderLimit } from "bb-provider-usage/index.ts";
import { z } from "zod";
import type { DecisionDelivery, WriteResult } from "./contract.ts";
import type { KataClient, KataIssue } from "./kata.ts";
import { answerIdOf, isDecision, THREAD_ID } from "./model.ts";
import type { Config } from "./settings.ts";

type Sdk = BbPluginApi["sdk"];
type Kv = BbPluginApi["storage"]["kv"];

export const timing = { notifyTimeoutMs: 10_000, usageTimeoutMs: 2_000 };
const LIMIT_MARGIN_MS = 2 * 60_000;

/**
 * Plugin-local state, keyed by issue UID (and answer id), never by comment text. Kata's
 * `decision.answer_id` and the ticket's status stay the truth; these records only stop a second
 * answer or a second send.
 *
 * An answer being saved: the request it came from, the Kata idempotency key and the exact body
 * posted under it, so a retry or a Finish from any page posts the same comment at most once. It
 * goes once `decision.answer_id` records the comment.
 */
export type PendingAnswer = { requestId: string; key: string; body: string; actor: string; at: number; commentId?: string };
/** Delivery of one recorded answer to the card's creator. `sending` is written before the send starts. */
export type DeliveryRecord = { state: DecisionDelivery["state"]; requestId: string | null; to: string | null; at: number | null; reason: string | null };

export const pendingKey = (uid: string) => `answer:${uid}`;
const deliveryKey = (uid: string, answerId: string) => `delivery:${uid}:${answerId}`;

/** Kata keeps an idempotency key for seven days; a saved answer older than this is not replayed. */
export const PENDING_MAX_AGE_MS = 6 * 86_400_000;

// In particular, threads.send has no cancellation or idempotency key. Never retry on timeout.
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(reject, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export const readPending = async (kv: Kv, uid: string) => await within(kv.get<PendingAnswer>(pendingKey(uid)), timing.notifyTimeoutMs) ?? null;
export const savePending = async (kv: Kv, uid: string, pending: PendingAnswer) => await within(kv.set(pendingKey(uid), pending), timing.notifyTimeoutMs);
export const dropPending = async (kv: Kv, uid: string) => { await within(kv.delete(pendingKey(uid)), timing.notifyTimeoutMs).catch(() => {}); };
export const readDelivery = async (kv: Kv, uid: string, answerId: string) => await within(kv.get<DeliveryRecord>(deliveryKey(uid, answerId)), timing.notifyTimeoutMs) ?? null;
export const saveDelivery = async (kv: Kv, uid: string, answerId: string, record: DeliveryRecord) => await within(kv.set(deliveryKey(uid, answerId), record), timing.notifyTimeoutMs);

/** Sends running in this process, so a `sending` record read meanwhile is not taken for a lost one. */
const inFlight = new Set<string>();

/** The delivery as the card shows it: a `sending` record with no send running here was cut off, so its outcome is unknown. */
export function deliveryView(uid: string, answerId: string, record: DeliveryRecord | null): DecisionDelivery | null {
  if (!record) return null;
  const state = record.state === "sending" && !inFlight.has(deliveryKey(uid, answerId)) ? "unconfirmed" : record.state;
  return { state, to: record.to, at: record.at, reason: record.reason };
}

async function liveThread(sdk: Sdk, id: string) {
  if (!THREAD_ID.test(id)) return null;
  const rows = await within(sdk.threads.list({
    threadIds: [id], includeHidden: true, archived: false, limit: 2, signal: AbortSignal.timeout(timing.notifyTimeoutMs),
  }), timing.notifyTimeoutMs);
  const row = rows[0];
  return rows.length === 1 && row?.id === id && row.archivedAt === null && row.deletedAt === null ? row : null;
}

type Thread = NonNullable<Awaited<ReturnType<typeof liveThread>>>;

async function creatorTarget(sdk: Sdk, thread: Thread) {
  const { providerId: provider, environmentHostId: machine } = thread;
  // Codex subscription windows say nothing about available credits.
  if (!machine || !provider || provider.toLowerCase() === "codex") return null;
  let model: string | null = null;
  try {
    const options = await within(sdk.threads.defaultExecutionOptions({
      threadId: thread.id, signal: AbortSignal.timeout(timing.usageTimeoutMs),
    }), timing.usageTimeoutMs);
    const name = options?.model.toLowerCase();
    model = name?.match(/\b(opus|sonnet|haiku)\b/)?.[1] ?? name ?? null;
  } catch { /* General windows still apply. */ }
  return { provider, machine, model, exactHost: true };
}

/** When the creator's own provider is at its usage limit: two minutes after it resets. Unknown usage never holds a message. */
async function schedule(sdk: Sdk, target: Awaited<ReturnType<typeof creatorTarget>>): Promise<number | undefined> {
  if (!target) return;
  try {
    const limit = await within(readProviderLimit(sdk, z, {
      ...target, signal: AbortSignal.timeout(timing.usageTimeoutMs),
    }), timing.usageTimeoutMs);
    if (limit.state === "limited") return limit.resetsAt + LIMIT_MARGIN_MS;
  } catch { /* Unknown usage never holds a message. */ }
}

async function send(sdk: Sdk, threadId: string, text: string, sendAt?: number) {
  const result = await within(sdk.threads.send({
    threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }],
    ...(sendAt === undefined ? {} : { sendAt }),
  }), timing.notifyTimeoutMs);
  if (result.ok === true && result.delivery === "sent") return { delivery: result.delivery };
  if (result.ok === true && result.delivery === "queued") {
    const queued = result.queuedMessage;
    if (queued?.threadId && queued.threadId !== threadId) throw new Error("Unexpected queue");
    return { delivery: result.delivery, at: queued ? queued.sendAt ?? undefined : sendAt };
  }
  throw new Error("Unconfirmed delivery");
}

// The route is the thread the creator recorded on the card. When Kata's author is a bb thread,
// it is the verified creator and must be that route. Any other author (a legacy actor) keeps it.
function creatorDiffers(card: KataIssue, route: string) {
  const author = card.author?.trim();
  return Boolean(author && THREAD_ID.test(author) && author !== route);
}

const quote = (text: string) => text.trim().split(/\r?\n/).map(line => line.trimEnd() ? `> ${line.trimEnd()}` : ">").join("\n");

/** The message the creator gets: the card, the answer as recorded, and what to do with it. */
export const answerMessage = (ref: string, title: string, answerId: string, body: string) => [
  `[decision answered] ${ref} · ${title}`, "", quote(body), "",
  `This is the answer recorded on ${ref} (decision.answer_id ${answerId}). Handle it, record the outcome and close the decision. Keep the delivery open; ask a changed question as a new linked decision.`,
].join("\n");

export type DeliveryContext = {
  sdk: Sdk; kv: Kv; config: Config; kata: KataClient; ref: string; uid: string; answerId: string;
  /** Whether the write scope and the settings that pick the route are still the ones the write ran under. */
  current: () => Promise<boolean>;
};
export type Delivered = Pick<WriteResult, "notified" | "queuedUntil" | "queuedFor"> & { note: string };

/**
 * Send a recorded answer once to the card's creator, the thread in the card's `threadKey`, and
 * only there: no receipt, copy or fallback. It goes only while its record says it was never sent
 * or certainly not sent; `sending` is stored before bb is asked, so a send cut off by a restart
 * is never repeated. A card whose Kata author is a bb thread other than the route, a missing or
 * archived creator, or an unreadable answer sends nothing and leaves the answer on the card.
 * Null: nothing to send (the answer was recorded elsewhere, or is already on its way).
 */
export async function deliverAnswer(ctx: DeliveryContext): Promise<Delivered | null> {
  const { sdk, kv, config, kata, ref, uid, answerId } = ctx;
  const id = deliveryKey(uid, answerId);
  if (inFlight.has(id)) return null;
  inFlight.add(id);
  try {
    let record: DeliveryRecord | null;
    try { record = await readDelivery(kv, uid, answerId); } catch { return { notified: "failed", note: "The delivery record could not be read, so nothing was sent." }; }
    if (!record || (record.state !== "pending" && record.state !== "failed")) return null;
    const failed = async (reason: string): Promise<Delivered> => {
      await saveDelivery(kv, uid, answerId, { ...record, state: "failed", at: null, reason }).catch(() => {});
      return { notified: "failed", note: `Not sent to the creator: ${reason} The answer stays on the card.` };
    };
    const unchanged: Delivered = { notified: "failed", note: "The card or the settings changed, so nothing was sent. Finish sends it once the card is as you read it." };
    let route: string;
    let text: string;
    let sendAt: number | undefined;
    let provider: string;
    try {
      if (!await ctx.current()) return unchanged;
      const show = await kata.show(ref);
      const card = show.issue;
      if (card.uid !== uid || card.status !== "open" || !isDecision(card, config) || answerIdOf(card) !== answerId) return unchanged;
      const recorded = config.threadKey ? card.metadata[config.threadKey]?.trim() : undefined;
      if (!recorded || !THREAD_ID.test(recorded)) return await failed("the card names no valid creator thread.");
      route = recorded;
      if (creatorDiffers(card, route)) return await failed("the card's creator and its route differ.");
      const answer = show.comments.find(comment => comment.uid === answerId);
      if (!answer?.body.trim()) return await failed("the answer comment could not be read.");
      const thread = await liveThread(sdk, route);
      if (!thread) return await failed("the creator thread is missing or archived.");
      provider = thread.providerId;
      sendAt = await schedule(sdk, await creatorTarget(sdk, thread));
      text = answerMessage(ref, card.title, answerId, answer.body);
      if (!await ctx.current()) return unchanged;
      // The send is reserved before bb is asked: from here on it is never repeated.
      const latest = await readDelivery(kv, uid, answerId);
      if (!latest || (latest.state !== "pending" && latest.state !== "failed")) return null;
      await saveDelivery(kv, uid, answerId, { ...latest, state: "sending", to: route, at: null, reason: null });
    } catch {
      return { notified: "failed", note: "The creator and the card could not be checked, so nothing was sent." };
    }
    let accepted: Awaited<ReturnType<typeof send>>;
    try {
      accepted = await send(sdk, route, text, sendAt);
    } catch {
      await saveDelivery(kv, uid, answerId, { ...record, state: "unconfirmed", to: route, at: null, reason: null }).catch(() => {});
      return { notified: "failed", note: `Delivery to ${route} is unconfirmed: check that thread. It is never sent twice.` };
    }
    const queued = accepted.delivery === "queued";
    await saveDelivery(kv, uid, answerId, { ...record, state: queued ? "queued" : "sent", to: route, at: accepted.at ?? Date.now(), reason: null }).catch(() => {});
    return { notified: queued ? "queued" : "yes", note: `Answer ${accepted.delivery} to ${route}.`, ...(accepted.at ? { queuedUntil: accepted.at, queuedFor: provider } : {}) };
  } finally {
    inFlight.delete(id);
  }
}
