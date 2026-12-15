import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ReplyInput } from "bb-kata-decision-card/types.ts";
import { readProviderLimit } from "bb-provider-usage/index.ts";
import { z } from "zod";
import type { WriteResult } from "./contract.ts";
import type { KataClient, KataShow } from "./kata.ts";
import { answerComment, answerOf, isDecision, requestTag, roundOf, THREAD_ID } from "./model.ts";
import type { Config, ProviderTarget } from "./settings.ts";

type Sdk = BbPluginApi["sdk"];
export type ReplyRoute = {
  config: Config;
  kata: KataClient;
  uid: string | null;
  requester: string | undefined;
  expected: string | null;
  current: () => Promise<boolean>;
  invalidate: () => void;
};

export const timing = { notifyTimeoutMs: 10_000, usageTimeoutMs: 2_000 };
const LIMIT_MARGIN_MS = 2 * 60_000;

// In particular, threads.send has no cancellation or idempotency key. Never retry on timeout.
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(reject, ms); })]);
  } finally {
    clearTimeout(timer);
  }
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

async function requesterTarget(sdk: Sdk, thread: Thread) {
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

async function schedule(sdk: Sdk, target: (ProviderTarget & { exactHost?: boolean }) | null): Promise<number | undefined> {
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

function marked(show: KataShow, id: string) {
  return show.comments.some(comment => {
    const [action, round] = comment.body.trimStart().split(/\s+/, 2);
    return (action === "routed" || action === "applied") && round === `r:${id}`;
  });
}

// Take the quote from Kata even on Finish, whose RPC body is empty. Reject competing answers,
// unexpected authors and any text outside the button's canonical quote.
function postedAnswer(show: KataShow, request: ReplyInput, route: ReplyRoute, short: string) {
  const answers = show.comments.filter(comment => answerOf([comment], short, request.round));
  const answer = answers[0];
  if (answers.length !== 1 || !answer || answer.author !== request.actor || answer.body !== route.expected) return null;
  const [line, ...lines] = answer.body.split("\n");
  const tag = [request.requestId, ...request.priorRequestIds].map(requestTag).find(tag => line.endsWith(` · req ${tag}`));
  const text = lines.map(line => line.slice(2)).join("\n");
  if (!tag || !text.trim() || answerComment(short, request.round, text, tag) !== answer.body) return null;
  return { quote: lines.join("\n"), tag };
}

export async function deliverReply(sdk: Sdk, request: ReplyInput, result: WriteResult, route: ReplyRoute, unconfirmed: Set<string>): Promise<WriteResult> {
  const { ref, round } = request;
  const { config, requester, kata, uid } = route;
  const chief = config.decisionNotifyThread;
  const short = ref.slice(ref.indexOf("#") + 1);
  const id = `${short}.r${round}`;
  const wake = requester === chief;
  const skipped = (reason: string): WriteResult => ({ ...result, notified: "failed", message: `${result.message} ${reason}` });
  if (!chief) return { ...result, notified: "off", message: `${result.message} Notifications are off.` };
  if (!requester || !THREAD_ID.test(requester)) return skipped("No valid requester on the card. The answer stays in Kata.");
  if (result.wroteAs || !route.expected) return skipped("Check the answer and its author in Kata. Nothing was sent.");
  const stale = "The card, requester or settings changed. Nothing was sent.";
  let key: string;
  let text: string;
  let sendAt: number | undefined;
  let provider: string;
  try {
    if (!await route.current()) return skipped(stale);
    const thread = await liveThread(sdk, requester);
    if (!thread) return skipped("The requester is missing or archived. The answer stays in Kata.");
    const target = await requesterTarget(sdk, thread);
    provider = thread.providerId;
    sendAt = await schedule(sdk, target);
    const live = await liveThread(sdk, requester);
    if (!live || live.providerId !== provider || live.environmentHostId !== thread.environmentHostId) return skipped(stale);
    const show = await kata.show(ref);
    const card = show.issue;
    if (!uid || card.uid !== uid || card.short_id !== short || card.status !== "open" || !isDecision(card, config)
      || card.revision !== result.fresh?.revision || roundOf(card.metadata) !== round
      || card.metadata[config.threadKey] !== requester) return skipped(stale);
    if (show.commentsTruncated) return skipped("Kata cut off the ledger. Nothing was sent.");
    if (marked(show, id)) return { ...result, message: `${result.message} Already routed or applied. Nothing resent.` };
    const answer = postedAnswer(show, request, route, short);
    if (!answer) return skipped("Check for competing or changed answers in Kata. Nothing was sent.");
    key = createHash("sha256").update(`routed:${uid}:${ref}:${id}:${answer.tag}`).digest("hex").slice(0, 40);
    if (unconfirmed.has(key)) return skipped("Check the previous delivery and routing marker. Nothing resent.");
    if (!await route.current()) return skipped(stale);
    const header = `[decision] r:${id} ${ref}`;
    text = wake ? `${header}\nRead the answer on the card.`
      : `${header}\nQuoted user answer\n${answer.quote}\n\nCheck that round ${round} is current and no "applied r:${id}" comment exists before acting. After applying, comment "applied r:${id}" on ${ref} with "--idempotency-key ap-${id}".`;
  } catch {
    return skipped("Could not verify the requester and card. Nothing was sent.");
  }

  let accepted: Awaited<ReturnType<typeof send>>;
  try {
    // Only unresolved attempts need an in-memory guard. Confirmed routes survive a restart in Kata.
    unconfirmed.add(key);
    accepted = await send(sdk, requester, text, sendAt);
  } catch {
    return skipped("Requester delivery unconfirmed. Check the thread and Kata before retrying.");
  }

  // An accepted send stays accepted even if either of these independent follow-ups fails.
  const queued = accepted.delivery === "queued";
  let message = `${result.message} ${wake ? "Card reference" : "Reply"} ${accepted.delivery} to ${requester}.`;
  let routeRecorded = false;
  try {
    const after = await kata.show(ref);
    // Record the accepted destination even if receipt settings changed during send.
    // This KataClient checks the original write scope and actor at each launch.
    if (after.issue.uid === uid) {
      const body = `routed r:${id} → ${requester}`;
      routeRecorded = after.comments.some(comment => comment.body === body)
        || (await kata.comment(ref, body, key)).actor === request.actor;
      route.invalidate();
    }
  } catch { /* Never expose diagnostics or downgrade the accepted delivery. */ }
  if (routeRecorded) unconfirmed.delete(key);
  else message += " Routing marker unconfirmed. Check Kata and the thread before retrying.";
  const primary: WriteResult = {
    ...result, message, routeRecorded, notified: queued ? "queued" : "yes",
    ...(accepted.at ? { queuedUntil: accepted.at, queuedFor: provider } : {}),
  };
  if (wake) return primary;
  try {
    const sendAt = await schedule(sdk, config.decisionNotifyProvider);
    if (await liveThread(sdk, chief) && await route.current()) {
      const receipt = await send(sdk, chief, `[decision receipt] ${ref} r:${id} → ${requester}`, sendAt);
      return { ...primary, receipt: receipt.delivery, ...(receipt.at ? { receiptQueuedUntil: receipt.at } : {}),
        message: `${message} Receipt ${receipt.delivery}.` };
    }
  } catch { /* Receipt errors may include the original SDK input. */ }
  return { ...primary, receipt: "failed", message: `${message} Receipt unconfirmed.` };
}
