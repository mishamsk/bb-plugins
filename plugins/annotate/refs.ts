import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const ref = z.string().trim().min(1).max(256);
/** One side of a comparison: a commit-ish, or the checkout's working tree including untracked files. */
const endpoint = z.union([z.object({ ref }).strict(), z.object({ worktree: z.literal(true) }).strict()]);
export type Endpoint = z.infer<typeof endpoint>;
const file = z.object({
  path: z.string(),
  changeKind: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]),
  patch: z.string(),
});
export type RefFile = z.infer<typeof file>;
/** Resolved commits, or `worktree` for the working tree side. */
const diff = z.object({ from: z.string(), to: z.string(), files: z.array(file) });
const suggestions = z.object({
  branches: z.array(z.string()),
  commits: z.array(z.object({ sha: z.string(), subject: z.string() })),
});
export type Suggestions = z.infer<typeof suggestions>;
// An environment, or the project's own checkout on a machine.
const checkout = z.union([
  z.object({ projectId: z.string(), environmentId: z.string() }).strict(),
  z.object({ projectId: z.string(), hostId: z.string() }).strict(),
]);

export const refsContract = defineRpcContract({
  diffRefs: {
    input: z.object({ checkout, from: endpoint, to: endpoint }),
    // The machine that ran the comparison.
    output: diff.extend({ hostId: z.string(), machine: z.string() }),
  },
  refSuggestions: { input: z.object({ checkout }), output: suggestions },
});

/** The plugin's `bb.host` entry, which runs git on the machine that has the checkout. */
export const hostContract = defineRpcContract({
  suggestions: {
    // Local branches and the latest commits, read only.
    experimental_retryable: true,
    input: z.object({ path: z.string().min(1) }).strict(),
    output: suggestions,
  },
  diff: {
    // Not retryable: a ref missing from the checkout is fetched from its remote.
    input: z.object({ path: z.string().min(1), from: endpoint, to: endpoint }).strict(),
    // Refusals are results, so their message reaches the user as written.
    output: z.discriminatedUnion("ok", [
      diff.extend({ ok: z.literal(true) }), z.object({ ok: z.literal(false), message: z.string() }),
    ]),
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

/** An unmerged path, during a merge or rebase with conflicts. */
export class Unmerged extends Error {}

// `names` is `git diff --raw -z` or `--name-status -z`, whose paths need no
// unquoting. `patch` is the same diff in the same order. Every line of file content has a prefix,
// so only a real header can follow a newline.
export function splitPatches(names: string, patch: string): RefFile[] {
  const patches = patch ? patch.split(/\n(?=diff --git )/) : [];
  const fields = names.split("\0");
  const files: RefFile[] = [];
  let next = 0;
  for (let i = 0; fields[i];) {
    // A raw entry ends with the status, as in ":100644 100644 abc def M".
    const status = fields[i++].split(" ").at(-1)![0];
    if (status === "U") throw new Unmerged("Unmerged path");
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
