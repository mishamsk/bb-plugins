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
type Kv = BbPluginApi["storage"]["kv"];
export type ReplyRoute = {
  config: Config;
  kata: KataClient;
  uid: string | null;
  requester: string | undefined;
  expected: string | null;
  submittedTag?: string;
  kv: Kv;
  show: KataShow;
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

export function marked(show: KataShow, id: string) {
  return show.comments.some(comment => {
    const [action, round] = comment.body.trimStart().split(/\s+/, 2);
    return (action === "routed" || action === "applied") && round === `r:${id}`;
  });
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Stable across a writer restart and the two attention clears. The mutable question is guarded
// independently by the RPC's message and by its original digest below.
export function replyBinding({ issue, comments }: KataShow, config: Config) {
  const id = `${issue.short_id}.r${roundOf(issue.metadata)}`;
  const questions = comments.filter(c => c.body.trimStart().split(/\s+/, 2).join(" ") === `question r:${id}`);
  return digest([issue.uid, issue.qualified_id, id, config.kata.server, config.writeActor,
    config.attentionKey, config.attentionMessageKey, config.initiativeProject, config.decisionLabel,
    config.threadKey, issue.metadata[config.threadKey], config.decisionNotifyThread, config.decisionNotifyProvider,
    issue.title, issue.body, issue.metadata["decision.question"], issue.metadata["decision.options"],
    issue.metadata["decision.recommendation"], issue.metadata["decision.links"], questions.map(c => [c.author, c.body])]);
}

// Keep the digest until both the guarded clears and the routed/applied marker are verified.
// The UID and round identify the single answer. Editable ledger text, including the
// source and request tag, belongs in the verified digest and cannot select the guard.
type Guard = {
  answer: string;
  question: string;
  pending: boolean;
  cleared?: string;
  // The two hashes used for the original attempt, independent of the live write scope.
  retry?: { tag: string; commentKey: string };
};
function guardKey(uid: string, round: number) {
  return "reply:" + digest([uid, round]);
}
function proof(show: KataShow, config: Config, body: string) {
  const { issue } = show;
  const round = roundOf(issue.metadata);
  const header = body.split("\n", 1)[0]!;
  const tag = / · req ([0-9a-f]{8})$/.exec(header)?.[1];
  if (!issue.uid || !round || !tag || header !== `answer r:${issue.short_id}.r${round} · src button · req ${tag}`) return null;
  const key = guardKey(issue.uid, round);
  const answer = digest([replyBinding(show, config), body]);
  const question = digest(issue.metadata[config.attentionMessageKey] ?? null);
  return { key, answer, question };
}

async function removeGuard(kv: Kv, key: string) {
  try { await within(kv.delete(key), timing.notifyTimeoutMs); } catch { /* The ledger still wins. */ }
}

export async function bindSubmission(route: ReplyRoute, request: ReplyInput, commentKey: string) {
  const { uid, config, kv } = route;
  if (!uid) return null;
  const key = guardKey(uid, request.round);
  const prior = await within(kv.get<Guard>(key), timing.notifyTimeoutMs);
  // A restart changes the scope and Start a new reply changes the draft ID. Only an
  // unanswered, undispatched attempt can reuse the original canonical comment and key.
  const retry = prior === undefined ? { tag: requestTag(request.requestId), commentKey } : prior.retry;
  if (!retry || !/^[0-9a-f]{8}$/.test(retry.tag) || !/^[0-9a-f]{40}$/.test(retry.commentKey)) return null;
  const show = prior === undefined ? route.show : await route.kata.show(request.ref);
  const { issue } = show;
  if (issue.uid !== uid || issue.status !== "open" || !isDecision(issue, config) || issue.revision !== request.revision
    || issue.metadata[config.attentionKey]?.trim() !== request.attention
    || replyBinding(show, config) !== request.binding || show.commentsTruncated
    || answerOf(show.comments, issue.short_id, request.round) || marked(show, `${issue.short_id}.r${request.round}`)) return null;
  const body = answerComment(issue.short_id, request.round, request.body, retry.tag);
  const record = proof(show, config, body);
  if (!record || record.key !== key || !await route.current()) return null;
  const { answer, question } = record;
  if (prior !== undefined) {
    if (prior.answer !== answer || prior.question !== question || prior.pending !== false || prior.cleared !== undefined) return null;
    return { ...retry, body, onRefusal: undefined };
  }
  await within(kv.set(key, { answer, question, pending: false, retry }), timing.notifyTimeoutMs);
  // Only this attempt may discard a newly created guard on a definite refusal.
  return { ...retry, body, onRefusal: () => removeGuard(kv, key) };
}

/** Undefined means no guard required (chat or disabled delivery). Null means the ledger or
 * guard cannot be verified. A stored submission always wins over the claimed source. */
export async function submission(kv: Kv, show: KataShow, config: Config) {
  const { issue } = show;
  const round = roundOf(issue.metadata);
  if (!round || show.commentsTruncated) return null;
  const answers = show.comments.filter(c => answerOf([c], issue.short_id, round));
  const answer = answers[0];
  if (!answer || answers.length !== 1) return null;
  if (!issue.uid) return config.decisionNotifyThread ? null : undefined;
  const saved = await within(kv.get<Guard>(guardKey(issue.uid, round)), timing.notifyTimeoutMs);
  if (saved === undefined) {
    const header = answer.body.trimStart().split("\n", 1)[0]!;
    return config.decisionNotifyThread && /\bsrc\s+button\b/.test(header) ? null : undefined;
  }
  const record = proof(show, config, answer.body);
  if (!record || answer.author !== config.writeActor || !saved || saved.answer !== record.answer
    || typeof saved.pending !== "boolean") return null;
  const cleared = !Object.hasOwn(issue.metadata, config.attentionMessageKey) && !issue.metadata[config.attentionKey];
  if (cleared) {
    if (saved.cleared !== digest([saved.question, issue.revision])) return null;
  } else {
    if (saved.question !== record.question) return null;
    // A failed final unset can retry at the same revision. A guard left behind by a
    // failed KV deletion cannot authorize a reopened round, even with identical text.
    if (saved.cleared && (issue.revision === null || saved.cleared !== digest([saved.question, issue.revision + 1]))) return null;
  }
  // Once Kata shows the verified post, subsequent guard writes retain its full proof
  // but no longer need the comment retry identity.
  const { retry: _retry, ...posted } = saved;
  return { ...record, saved: posted, body: answer.body, cleared };
}

/** Comments can change without a Kata revision bump. Re-read the ledger for each clear,
 * including Finish from a different page. Kata still checks the revision and raw value. */
export async function verifyClear(route: ReplyRoute, ref: string, body: string, revision: number, last: boolean) {
  const { kata, config, kv } = route;
  const read = async () => {
    const show = await kata.show(ref);
    if (show.issue.status !== "open" || !isDecision(show.issue, config) || show.issue.revision !== revision
      || replyBinding(show, config) !== replyBinding(route.show, config)) return null;
    const record = await submission(kv, show, config);
    return record?.body === body && await route.current() ? record : null;
  };
  const record = await read();
  if (!record || !last) return Boolean(record);
  // Authorize only the next revision so a lost final unset response is recoverable.
  // Check again after the KV write in case the ledger or settings changed during it.
  const cleared = digest([record.saved.question, revision + 1]);
  await within(kv.set(record.key, { ...record.saved, cleared }), timing.notifyTimeoutMs);
  return (await read())?.saved.cleared === cleared;
}

/** A marker settles delivery only. Retire the proof only when the same authoritative
 * read also verifies the final clear. Otherwise keep it for Finish or recovery. */
export async function reconcileDelivery(kv: Kv, show: KataShow, config: Config) {
  const { issue } = show;
  if (!config.decisionNotifyThread || !issue.uid || issue.status !== "open") return;
  const record = await submission(kv, show, config);
  if (!record) return;
  if (marked(show, `${issue.short_id}.r${roundOf(issue.metadata)}`)) {
    if (record.cleared) await removeGuard(kv, record.key);
    return;
  }
  if (record.saved.pending) return "unconfirmed";
  if (record.cleared) return record.answer;
}

// Take the quote from Kata even on Finish, whose RPC body is empty. Reject competing answers,
// unexpected authors and any text outside the button's canonical quote.
function postedAnswer(show: KataShow, request: ReplyInput, route: ReplyRoute, short: string) {
  const answers = show.comments.filter(comment => answerOf([comment], short, request.round));
  const answer = answers[0];
  if (answers.length !== 1 || !answer || answer.author !== request.actor || answer.body !== route.expected) return null;
  const [line, ...lines] = answer.body.split("\n");
  const tag = route.submittedTag ?? (request.recovery ? / · req ([0-9a-f]{8})$/.exec(line)?.[1]
    : [request.requestId, ...request.priorRequestIds].map(requestTag).find(tag => line.endsWith(` · req ${tag}`)));
  const text = lines.map(line => line.slice(2)).join("\n");
  if (!tag || !text.trim() || answerComment(short, request.round, text, tag) !== answer.body) return null;
  return { quote: lines.join("\n"), tag };
}

export async function deliverReply(sdk: Sdk, request: ReplyInput, result: WriteResult, route: ReplyRoute): Promise<WriteResult> {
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
  const already = (): WriteResult => ({ ...result, message: `${result.message} Already routed or applied. Nothing resent.` });
  if (marked(route.show, id)) return already();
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
    const show = await kata.show(ref);
    const card = show.issue;
    if (!uid || card.uid !== uid || card.short_id !== short || card.status !== "open" || !isDecision(card, config)
      || card.revision !== result.fresh?.revision || roundOf(card.metadata) !== round
      || card.metadata[config.threadKey] !== requester) return skipped(stale);
    if (show.commentsTruncated) return skipped("Kata cut off the ledger. Nothing was sent.");
    if (marked(show, id)) {
      await reconcileDelivery(route.kv, show, config);
      return already();
    }
    const answer = postedAnswer(show, request, route, short);
    const record = await submission(route.kv, show, config);
    if (!answer || !record || request.binding !== replyBinding(show, config)) return skipped("Check for competing or changed answers in Kata. Nothing was sent.");
    key = createHash("sha256").update(`routed:${uid}:${ref}:${id}:${answer.tag}`).digest("hex").slice(0, 40);
    if (record.saved.pending) return skipped("Previous delivery unconfirmed. Check the thread, queue and Kata. Nothing resent.");
    if (!await route.current()) return skipped(stale);
    const header = `[decision] r:${id} ${ref}`;
    text = wake ? `${header}\nRead the answer on the card.`
      : `${header}\nQuoted user answer\n${answer.quote}\n\nCheck the question and answer on ${ref}. Act only if round ${round} is current, the quote matches its sole answer and no "applied r:${id}" exists. After applying, comment "applied r:${id} → <what>" with --idempotency-key ap-${id} and describe what you did.`;
    await within(route.kv.set(record.key, { ...record.saved, pending: true }), timing.notifyTimeoutMs);
    let rollback = true;
    try {
      // The durable write may itself take time. Revalidate after it, and only release
      // the reservation if we know we never entered threads.send.
      const live = await liveThread(sdk, requester);
      if (!live || live.providerId !== provider || live.environmentHostId !== thread.environmentHostId) return skipped(stale);
      const final = await kata.show(ref);
      if (marked(final, id)) {
        rollback = false;
        await reconcileDelivery(route.kv, final, config);
        return already();
      }
      const confirmed = await submission(route.kv, final, config);
      if (final.issue.status !== "open" || !isDecision(final.issue, config) || final.issue.revision !== card.revision
        || !confirmed?.saved.pending || confirmed.answer !== record.answer || !await route.current()) return skipped(stale);
      rollback = false;
    } finally {
      if (rollback) await within(route.kv.set(record.key, record.saved), timing.notifyTimeoutMs);
      route.invalidate();
    }
  } catch {
    return skipped("Could not verify the requester and card. Nothing was sent.");
  }

  let accepted: Awaited<ReturnType<typeof send>>;
  try {
    accepted = await send(sdk, requester, text, sendAt);
  } catch {
    return skipped("Requester delivery unconfirmed. Check the thread, queue and Kata. Automatic delivery is blocked.");
  }

  // An accepted send stays accepted even if either of these independent follow-ups fails.
  const queued = accepted.delivery === "queued";
  let message = `${result.message} ${wake ? "Card reference" : "Reply"} ${accepted.delivery} to ${requester}.`;
  let routeRecorded = false;
  try {
    let ledger = await kata.show(ref);
    // Record the accepted destination even if receipt settings changed during send.
    // This KataClient checks the original write scope and actor at each launch.
    if (ledger.issue.uid === uid) {
      const body = `routed r:${id} → ${requester}`;
      routeRecorded = ledger.comments.some(comment => comment.body === body);
      if (!routeRecorded && (await kata.comment(ref, body, key)).actor === request.actor) {
        ledger = await kata.show(ref);
        routeRecorded = ledger.issue.uid === uid && ledger.comments.some(comment => comment.body === body);
      }
      route.invalidate();
      if (routeRecorded) await reconcileDelivery(route.kv, ledger, config);
    }
  } catch { /* Never expose diagnostics or downgrade the accepted delivery. */ }
  if (!routeRecorded) message += " Routing marker unconfirmed. Check Kata and the thread before retrying.";
  const primary: WriteResult = {
    ...result, message, routeRecorded, notified: queued ? "queued" : "yes",
    ...(accepted.at ? { queuedUntil: accepted.at, queuedFor: provider } : {}),
  };
  if (wake) return primary;
  try {
    const thread = await liveThread(sdk, chief);
    const watched = config.decisionNotifyProvider;
    const sendAt = watched && watched.provider !== "codex" && watched.provider === thread?.providerId.toLowerCase()
      ? await schedule(sdk, watched) : undefined;
    const live = thread && await liveThread(sdk, chief);
    if (thread && live && live.providerId === thread.providerId && live.environmentHostId === thread.environmentHostId && await route.current()) {
      const receipt = await send(sdk, chief, `[decision receipt] ${ref} r:${id} → ${requester}`, sendAt);
      return { ...primary, receipt: receipt.delivery, ...(receipt.at ? { receiptQueuedUntil: receipt.at } : {}),
        message: `${message} Receipt ${receipt.delivery}.` };
    }
  } catch { /* Receipt errors may include the original SDK input. */ }
  return { ...primary, receipt: "failed", message: `${message} Receipt unconfirmed.` };
}
