import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const ref = z.string().trim().min(1).max(256);
const file = z.object({
  path: z.string(),
  changeKind: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]),
  patch: z.string(),
});
export type RefFile = z.infer<typeof file>;

export const refsContract = defineRpcContract({
  diffRefs: {
    input: z.object({
      // An environment, or the project's own checkout on a machine.
      checkout: z.union([
        z.object({ projectId: z.string(), environmentId: z.string() }).strict(),
        z.object({ projectId: z.string(), hostId: z.string() }).strict(),
      ]),
      from: ref, to: ref,
    }),
    output: z.object({ from: z.string(), to: z.string(), files: z.array(file) }),
  },
});

const kinds: Record<string, RefFile["changeKind"]> = {
  A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied", T: "type_changed",
};

// `names` is `git diff --name-status -z`, whose paths need no unquoting. `patch`
// is the same diff in the same order. Every line of file content has a prefix,
// so only a real header can follow a newline.
export function splitPatches(names: string, patch: string): RefFile[] {
  const patches = patch ? patch.split(/\n(?=diff --git )/) : [];
  const fields = names.split("\0");
  const files: RefFile[] = [];
  let next = 0;
  for (let i = 0; fields[i];) {
    const status = fields[i++][0];
    if (status === "R" || status === "C") i++; // Skip the old path.
    const path = fields[i++];
    const changeKind = kinds[status];
    // Git writes a type change (file to symlink) as a deletion and an addition.
    const parts = patches.slice(next, next += status === "T" ? 2 : 1);
    if (!path || !changeKind || !parts.length) throw new Error("Could not read the git diff output.");
    files.push({ path, changeKind, patch: parts.join("\n").replace(/\n?$/, "\n") });
  }
  if (next !== patches.length) throw new Error("Could not read the git diff output.");
  return files;
}
