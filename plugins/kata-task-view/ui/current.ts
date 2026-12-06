import type { z } from "zod";
import type * as Card from "bb-kata-decision-card/types.ts";
import { detailSchema, viewSchema, writeResultSchema, type Decision, type DecisionLink, type Item, type TaskDetail, type TaskView, type Writer, type WriteResult } from "../contract.ts";

/**
 * bb caches a read by plugin, method and input, not by plugin build. After an update, a page that
 * stayed open (an installed iPhone web app has no reload) hands this build a copy an older build
 * read, which can miss fields this build uses. A read counts only when it has the shape this build
 * expects; otherwise the page treats it as not loaded and reads it again.
 */
const current = <T>(schema: z.ZodType<T>) => (data: T | undefined): T | undefined =>
  data !== undefined && schema.safeParse(data).success ? data : undefined;

export const currentView = current<TaskView>(viewSchema);
export const currentDetail = current<TaskDetail>(detailSchema);

/**
 * A write's answer, checked like the reads: one an older server build sent (a page that stayed
 * open across an update) is shown by its message alone rather than read for fields it may miss.
 */
export const currentWriteResult = (result: unknown): WriteResult => {
  const parsed = writeResultSchema.safeParse(result);
  if (parsed.success) return parsed.data;
  const message = typeof (result as { message?: unknown } | null)?.message === "string" ? (result as { message: string }).message : "The plugin answered in a shape this page does not know.";
  return { status: "unknown", step: null, posted: "unknown", message: `${message} Reload to check what was written.`, fresh: null };
};

/**
 * The shared card (bb-kata-decision-card) declares these shapes as plain types, for Mission
 * control too; this fails to compile when the contract and the card drift apart.
 */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type CardShapesMatch = [
  Same<Decision, Card.Decision>, Same<DecisionLink, Card.DecisionLink>, Same<Writer, Card.Writer>, Same<WriteResult, Card.WriteResult>,
  Item extends Card.CardItem ? true : false,
];
export const cardShapesMatch: CardShapesMatch = [true, true, true, true, true];
