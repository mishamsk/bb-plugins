import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** bb truncates a plugin's contributed instructions at this length, so a longer value is refused instead. */
export const maxLength = 32768;

export const instructionsSchema = z.string().max(maxLength, `Instructions must be at most ${maxLength} characters`);

export const rpcContract = defineRpcContract({
  /** Every project with its saved instructions; an empty string means none. */
  list: {
    input: z.null(),
    output: z.array(z.object({ id: z.string(), name: z.string(), instructions: z.string() })),
    tags: () => ["instructions"],
  },
  /** Saves a project's instructions. Blank text clears them. */
  save: {
    input: z.object({ projectId: z.string().min(1), instructions: instructionsSchema }).strict(),
    output: z.null(),
  },
});
