/**
 * The shapes the card works with, as the Kata task view's server sends them (its `detail` and
 * `reply` RPCs). The task view's zod contract is the source of truth and checks at compile time
 * that these match it; Mission control reads the same shapes across plugins.
 */

/** A link a decision card carries in `decision.links`; a kind the page does not know is `text`. */
export type DecisionLink =
  | { kind: "thread"; label: string; threadId: string }
  | { kind: "thread-storage"; label: string; threadId: string; path: string }
  | { kind: "file"; label: string; path: string; hostId: string | null }
  | { kind: "url"; label: string; href: string }
  | { kind: "text"; label: string };

export type Decision = {
  binding?: string | undefined;
  recovery?: string | undefined;
  state: "needs-you" | "answered" | "closed";
  question: string | null;
  options: { key: string; label: string }[];
  recommendedKey: string | null;
  recommendation: string | null;
  links: DecisionLink[];
  round: number;
  answered: boolean;
  messageSet: boolean;
  unreadable: string[];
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
  step: "preflight" | "comment" | "attention" | "message" | null;
  posted: "yes" | "no" | "unknown";
  message: string;
  reconcile?: "mismatch" | "scope" | undefined;
  wroteAs?: string | undefined;
  notified?: "yes" | "failed" | "off" | "queued" | undefined;
  queuedUntil?: number | undefined;
  queuedFor?: string | undefined;
  routeRecorded?: boolean | undefined;
  receipt?: "sent" | "queued" | "failed" | undefined;
  receiptQueuedUntil?: number | undefined;
  fresh: { revision: number; attention: string | null; attentionMessage: string | null } | null;
};

/** The parts of a Kata item the card reads. */
export type CardItem = {
  ref: string;
  title: string;
  status: string;
  attention: string | null;
  attentionMessage: string | null;
  revision: number | null;
};

/** What the reply RPC takes: the draft, and the writer and card state the page showed. */
export type ReplyInput = {
  binding: string;
  recovery?: string | undefined;
  ref: string;
  body: string;
  requestId: string;
  priorRequestIds: string[];
  scope: string;
  actor: string;
  attentionKey: string;
  revision: number;
  attention: string | null;
  message: string | null;
  round: number;
};

/** Sends one reply and answers with its result, already checked for shape by the caller. */
export type ReplyCall = (input: ReplyInput) => Promise<WriteResult>;
