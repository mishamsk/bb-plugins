import type { WriteResult } from "./types.ts";

/** A send time as the page's clock shows it: HH:MM today, with the date when it is another day. */
export function localClock(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

/** A write's message, with a queued delivery's send time in the reader's time zone. */
export function outcomeMessage(result: Pick<WriteResult, "message" | "notified" | "queuedUntil">, clock: (at: number) => string = localClock): string {
  return result.notified === "queued" && result.queuedUntil ? `${result.message} Creator scheduled for ${clock(result.queuedUntil)}.` : result.message;
}
