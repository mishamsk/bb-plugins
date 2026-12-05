import { z } from "zod";

/** `conflict`: kata refused a write because the item changed (exit 5). `refused`: not an allowed kata command. */
export const kataErrorKindSchema = z.enum(["daemon_unavailable", "executable_missing", "failed", "conflict", "refused"]);
export type KataErrorKind = z.infer<typeof kataErrorKindSchema>;
