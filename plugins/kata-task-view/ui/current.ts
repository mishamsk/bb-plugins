import type { z } from "zod";
import { detailSchema, viewSchema, type TaskDetail, type TaskView } from "../contract.ts";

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
