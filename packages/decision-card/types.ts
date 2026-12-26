/**
 * The shapes the card works with, as the Kata task view's server sends them (its `detail` and
 * `reply` RPCs). The task view's zod contract is the source of truth and checks at compile time
 * that these match it.
 */

/** A link a decision card carries in `decision.links`; a kind the page does not know is `text`. */
export type DecisionLink =
  | { kind: "thread"; label: string; threadId: string }
  | { kind: "thread-storage"; label: string; threadId: string; path: string }
  | { kind: "file"; label: string; path: string; hostId: string | null }
  | { kind: "url"; label: string; href: string }
  | { kind: "text"; label: string };

/**
 * A decision ticket's state, from its fields and status only. `needs-you`: open, flagged
 * needs-human, no `decision.answer_id`. `answered`: open with `decision.answer_id`, awaiting its
 * creator. `open`: open with neither. `closed`: handled.
 */
export type DecisionState = "needs-you" | "answered" | "open" | "closed";

/** The recorded answer: the comment whose UID `decision.answer_id` holds, as the card's comments show it. */
export type DecisionAnswer = { id: string; author: string | null; body: string | null; at: string | null };

/**
 * Delivery of a recorded answer to the card's creator, kept by the task view per issue UID and
 * answer id. `pending`: not sent yet. `failed`: certainly not sent (the reason says why). `sending`:
 * a send is running now. `unconfirmed`: a send started and its outcome is not known, so it is never
 * sent again. `sent`, `queued`: bb took it (`at` is when it goes out, for a queued one).
 */
export type DecisionDelivery = {
  state: "pending" | "sending" | "sent" | "queued" | "failed" | "unconfirmed";
  to: string | null;
  at: number | null;
  reason: string | null;
};

/**
 * What a decision card says. The four optional fields are always set by the task view; they are
 * optional only so Mission control's card modal, which retires in agentic-infra#zvft, compiles.
 */
export type Decision = {
  state: DecisionState;
  question: string | null;
  options: { key: string; label: string }[];
  recommendedKey: string | null;
  recommendation: string | null;
  links: DecisionLink[];
  unreadable: string[];
  answer?: DecisionAnswer | null | undefined;
  delivery?: DecisionDelivery | null | undefined;
  /** This task view started saving an answer and has not recorded it yet: Finish records it, posting it at most once. */
  saving?: boolean | undefined;
  /** The answer is recorded, but the needs-human flag or the message is still set: Finish clears them. */
  leftover?: boolean | undefined;
};

export type Writer = {
  scope: string;
  actor: string;
  actorFrom: "token" | "setting";
  attentionKey: string;
  attentionMessageKey: string | null;
  issue: "start" | "settings" | "expired";
};

export type WriteResult = {
  status: "ok" | "conflict" | "partial" | "unknown" | "error";
  step: "preflight" | "comment" | "answer" | "attention" | "message" | null;
  posted: "yes" | "no" | "unknown";
  message: string;
  reconcile?: "mismatch" | "scope" | undefined;
  wroteAs?: string | undefined;
  notified?: "yes" | "failed" | "off" | "queued" | undefined;
  queuedUntil?: number | undefined;
  queuedFor?: string | undefined;
  /** Legacy fields the task view no longer sends; Mission control's retiring modal still names them. */
  routeRecorded?: boolean | undefined;
  receipt?: "sent" | "queued" | "failed" | undefined;
  receiptQueuedUntil?: number | undefined;
  fresh: { revision: number; attention: string | null; attentionMessage: string | null } | null;
};

/** The parts of a Kata item the card reads. */
export type CardItem = {
  ref: string;
  /** The issue's immutable UID; a reply names it, so it lands only on this card. */
  uid?: string | null | undefined;
  title: string;
  status: string;
  attention: string | null;
  attentionMessage: string | null;
  revision: number | null;
};

/**
 * What the reply RPC takes: the draft, and the writer and card as the page showed them. An empty
 * body is Finish: it records an answer already being saved, clears a flag left behind and
 * delivers a pending answer, and posts nothing new. `uid` is required by the task view; it is
 * optional here only so Mission control's retiring modal compiles.
 */
export type ReplyInput = {
  ref: string;
  uid?: string | undefined;
  body: string;
  requestId: string;
  scope: string;
  actor: string;
  attentionKey: string;
  revision: number;
  attention: string | null;
  message: string | null;
  /** Legacy: Mission control's retiring modal still reads it. The task view refuses an input that carries it. */
  binding?: string | undefined;
};

/** Sends one reply and answers with its result, already checked for shape by the caller. */
export type ReplyCall = (input: ReplyInput) => Promise<WriteResult>;
