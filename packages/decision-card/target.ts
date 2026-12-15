import { scopeMoved } from "./store.ts";
import type { CardItem, Writer } from "./types.ts";

/**
 * What a Resolve confirmation shows and acts on, all from one detail read: the writer (scope,
 * actor, attention keys) and the item's revision, attention value and message.
 */
export type Target = Pick<Writer, "scope" | "actor" | "attentionKey" | "attentionMessageKey"> & { revision: number | null; attention: string | null; message: string | null };
export const targetOf = (writer: Writer, item: CardItem): Target => ({
  scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey, attentionMessageKey: writer.attentionMessageKey,
  revision: item.revision, attention: item.attention, message: item.attentionMessage,
});

/**
 * Why an open confirmation no longer matches the detail read now shown, or null: it closes rather
 * than act on anything other than what it showed.
 */
export function targetChange(opened: Target, now: Target | null, issue: Writer["issue"] | null): string | null {
  if (!now) return "Writes are off now.";
  if (opened.scope !== now.scope) return `Closed because ${scopeMoved(issue)}. Check what Resolve would write now.`;
  if (opened.actor !== now.actor) return `Closed because the write actor changed from ${opened.actor} to ${now.actor}.`;
  if (opened.attentionKey !== now.attentionKey || opened.attentionMessageKey !== now.attentionMessageKey) return "Closed because the attention keys Resolve clears changed.";
  if (opened.revision !== now.revision || opened.attention !== now.attention || opened.message !== now.message) return "Closed because the item changed since you opened it.";
  return null;
}
