import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const ref = z.string().trim().min(1).max(256);
/** One side of a comparison: a commit-ish, or the checkout's working tree including untracked files. */
const endpoint = z.union([z.object({ ref }).strict(), z.object({ worktree: z.literal(true) }).strict()]);
export type Endpoint = z.infer<typeof endpoint>;
/** The endpoint of a side that a comparison resolved. */
export const resolved = (side: string): Endpoint => side === "worktree" ? { worktree: true } : { ref: side };
const file = z.object({
  path: z.string(),
  /** The old path of a renamed file. */
  previousPath: z.string().nullable(),
  changeKind: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]),
});
export type RefFile = z.infer<typeof file>;
/** Resolved commits, or `worktree` for the working tree side. Patches load one file at a time. */
const diff = z.object({ from: z.string(), to: z.string(), files: z.array(file) });
const patchInput = z.object({
  from: endpoint, to: endpoint, path: z.string().min(1), previousPath: z.string().min(1).nullable(),
});
/** Null when the patch is larger than bb can send from a machine. */
const patch = z.string().nullable();
const suggestions = z.object({
  branches: z.array(z.string()),
  commits: z.array(z.object({ sha: z.string(), subject: z.string() })),
});
export type Suggestions = z.infer<typeof suggestions>;
const refused = z.object({ ok: z.literal(false), message: z.string() });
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
  // Resolved endpoints and the machine, as diffRefs returned them.
  refPatch: { input: patchInput.extend({ checkout, hostId: z.string() }), output: z.object({ patch }) },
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
    // One reply holds as many files as fit, in path order. Continue after the last path.
    input: z.object({ path: z.string().min(1), from: endpoint, to: endpoint, after: z.string().nullable() }).strict(),
    // Refusals are results, so their message reaches the user as written.
    output: z.discriminatedUnion("ok", [diff.extend({ ok: z.literal(true), more: z.boolean() }), refused]),
  },
  patch: {
    input: z.object({ checkout: z.string().min(1), file: patchInput }).strict(),
    output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), patch }), refused]),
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

// Reads `git diff --raw -z` or `--name-status -z`, whose paths need no unquoting.
export function parseFiles(names: string): RefFile[] {
  const fields = names.split("\0");
  const files: RefFile[] = [];
  for (let i = 0; fields[i];) {
    // A raw entry ends with the status, as in ":100644 100644 abc def M".
    const status = fields[i++].split(" ").at(-1)![0];
    if (status === "U") throw new Unmerged("Unmerged path");
    const previousPath = status === "R" || status === "C" ? fields[i++] : null;
    const path = fields[i++];
    const changeKind = kinds[status];
    if (!path || !changeKind) throw new Error("Could not read the git diff output.");
    files.push({ path, previousPath, changeKind });
  }
  return files;
}

// `patch` is the same diff as `names` in the same order. Every line of file
// content has a prefix, so only a real header can follow a newline.
export function splitPatches(names: string, patch: string): (RefFile & { patch: string })[] {
  const patches = patch ? patch.split(/\n(?=diff --git )/) : [];
  let next = 0;
  const files = parseFiles(names).map(file => {
    const [first, second] = patches.slice(next, next += file.changeKind === "type_changed" ? 2 : 1);
    if (!first) throw new Error("Could not read the git diff output.");
    return { ...file, patch: (second ? joinTypeChange(first, second) : first).replace(/\n?$/, "\n") };
  });
  if (next !== patches.length) throw new Error("Could not read the git diff output.");
  return files;
}
