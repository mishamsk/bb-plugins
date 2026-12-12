import type { WriteResult } from "./types.ts";

/**
 * How the task view's server says when a queued Reply notice goes out, in the result's message. It
 * has no clock time in it: the page puts the send time in, in its own time zone (`outcomeMessage`).
 */
export const queuedPhrase = (provider: string) => `when the ${provider} limit resets`;

/** A send time as the page's clock shows it: HH:MM today, with the date when it is another day. */
export function localClock(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

/**
 * A write result's message as the card shows it. A queued Reply notice names its send time in this
 * page's clock: "… will be told at 14:32 (queued until claude-code limit resets)."
 */
export function outcomeMessage(result: Pick<WriteResult, "message" | "notified" | "queuedUntil" | "queuedFor">, clock: (at: number) => string = localClock): string {
  if (result.notified !== "queued" || typeof result.queuedUntil !== "number" || !result.queuedFor) return result.message;
  return result.message.replace(queuedPhrase(result.queuedFor), `at ${clock(result.queuedUntil)} (queued until ${result.queuedFor} limit resets)`);
}
