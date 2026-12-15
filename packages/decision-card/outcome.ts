import type { WriteResult } from "./types.ts";

/** Older task view servers use this phrase in a scheduled notice. */
export const queuedPhrase = (provider: string) => `when the ${provider} limit resets`;

/** A send time as the page's clock shows it: HH:MM today, with the date when it is another day. */
export function localClock(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

/** Display both schedules in the reader's time zone, including legacy single notices. */
export function outcomeMessage(result: Pick<WriteResult, "message" | "notified" | "queuedUntil" | "queuedFor" | "receiptQueuedUntil">, clock: (at: number) => string = localClock): string {
  let message = result.message;
  if (result.notified === "queued" && result.queuedUntil) {
    const at = clock(result.queuedUntil);
    const phrase = result.queuedFor && queuedPhrase(result.queuedFor);
    if (phrase && message.includes(phrase)) return message.replace(phrase, `at ${at} (queued until ${result.queuedFor} limit resets)`);
    message += ` Requester scheduled for ${at}.`;
  }
  if (result.receiptQueuedUntil) message += ` Receipt scheduled for ${clock(result.receiptQueuedUntil)}.`;
  return message;
}
