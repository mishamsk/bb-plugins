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

// Git writes a type change (file to symlink) as a deletion and an addition. The
// viewer takes one diff per file, so join their hunks. A side without text, such
// as a binary or empty file, has no hunk to show.
function joinTypeChange(deletion: string, addition: string) {
  const [before, after] = [deletion, addition].map(patch => {
    const at = patch.indexOf("\n@@ ");
    const [, removed, added, lines] = /^\n@@ -(\S+) \+(\S+) @@.*\n([^]*)$/.exec(at < 0 ? "" : patch.slice(at)) ?? [];
    return { header: patch.slice(0, at).split("\n"), removed, added, lines };
  });
  if (before.lines === undefined) return addition;
  if (after.lines === undefined) return deletion;
  return [before.header[0], before.header.at(-2), after.header.at(-1),
    `@@ -${before.removed} +${after.added} @@`, before.lines, after.lines].join("\n");
}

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
    const [first, second] = patches.slice(next, next += status === "T" ? 2 : 1);
    if (!path || !changeKind || !first) throw new Error("Could not read the git diff output.");
    const patch = second ? joinTypeChange(first, second) : first;
    files.push({ path, changeKind, patch: patch.replace(/\n?$/, "\n") });
  }
  if (next !== patches.length) throw new Error("Could not read the git diff output.");
  return files;
}
