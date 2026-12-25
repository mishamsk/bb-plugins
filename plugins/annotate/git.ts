import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// The subset of bb--git's public RPC contract used by the review.
const target = z.discriminatedUnion("type", [
  z.object({ type: z.literal("all"), mergeBaseBranch: z.string() }),
  z.object({ type: z.literal("branch_committed"), mergeBaseBranch: z.string() }),
  z.object({ type: z.literal("uncommitted") }),
  z.object({ type: z.literal("commit"), sha: z.string().regex(/^[0-9a-f]{4,40}$/i) }),
]);
export type Target = z.infer<typeof target>;

const base = z.object({
  mergeBaseBranch: z.string(),
  baseRef: z.string().nullable(),
  commits: z.array(z.object({ sha: z.string(), shortSha: z.string(), subject: z.string() })),
});
export type MergeBase = z.infer<typeof base>;

const keys = z.object({ keys: z.array(z.string()) });
const scope = z.object({ environmentId: z.string(), target });
const path = z.string().min(1);
const revision = z.string().min(1);
const file = z.object({
  path, revision,
  previousPath: z.string().nullable(),
  additions: z.number(), deletions: z.number(),
  binary: z.boolean(),
  origin: z.enum(["tracked", "untracked"]),
  loadMode: z.enum(["auto", "on_demand", "too_large"]),
  changeKind: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]),
});
export type ChangedFile = z.infer<typeof file>;
const patch = z.object({ path, patch: z.string(), truncated: z.boolean() });
const available = z.object({ outcome: z.literal("available") });
const unavailable = z.object({ outcome: z.literal("unavailable"), failure: z.object({ code: z.string(), message: z.string() }) });
const notApplicable = z.object({ outcome: z.literal("not_applicable"), reason: z.literal("non_git_environment"), message: z.string() });
const ok = z.object({ ok: z.literal(true) });

export const git = {
  pluginId: "bb--git",
  contract: defineRpcContract({
    status: {
      input: keys,
      keyTags: id => [`status:${id}`],
      output: z.record(z.string(), z.discriminatedUnion("outcome", [
        available.extend({ workspace: z.object({
          mergeBase: base.nullable(),
          // Branch and detached checkouts carry headSha. Unborn and unknown do not.
          checkout: z.object({ headSha: z.string().nullish() }).optional(),
        }) }),
        unavailable, notApplicable, z.object({ outcome: z.literal("failed"), message: z.string() }),
      ])),
    },
    files: {
      input: scope.extend({ ignoreWhitespace: z.boolean() }),
      tags: ({ environmentId }) => [`files:${environmentId}`],
      output: z.discriminatedUnion("outcome", [
        available.extend({
          files: z.array(file), initialPatches: z.array(patch), truncated: z.boolean(),
          mergeBaseRef: z.string().nullable(),
          repos: z.array(z.object({
            label: z.string(), source: z.enum(["main", "folder", "discovered"]), error: z.string().nullable(),
          })),
        }),
        unavailable, notApplicable,
      ]),
    },
    patches: {
      input: keys,
      output: z.record(z.string(), z.discriminatedUnion("outcome", [
        available.extend({ patch }), unavailable, notApplicable,
      ])),
    },
    viewed: {
      input: scope,
      tags: ({ environmentId }) => [`viewed:${environmentId}`],
      output: z.object({ files: z.array(z.object({ path, revision })) }),
    },
    markViewed: { input: scope.extend({ path, revision }), output: ok },
    // Always require a path here. Omitting it would clear every Viewed mark.
    clearViewed: { input: scope.extend({ path }), output: ok },
  }),
};

export type ChangeSet = Extract<z.infer<typeof git.contract.files.output>, { outcome: "available" }>;

export function changesContext(target: Target, data: Pick<ChangeSet, "mergeBaseRef" | "repos"> | null,
  headSha?: string | null) {
  // bb runs git show, including its special handling of roots and merges.
  if (target.type === "commit") {
    return `Changes · Commit · git show ${target.sha} (if single-parent: ${target.sha}^ → ${target.sha})`;
  }
  const name = target.type === "uncommitted" ? "Uncommitted changes"
    : target.type === "all" ? "All changes" : "Branch committed";
  const head = `HEAD ${headSha || "unavailable"}`;
  const base = target.type === "uncommitted" ? head
    : `merge base with ${target.mergeBaseBranch} ${data?.mergeBaseRef || "unavailable"}`;
  const end = target.type === "branch_committed" ? head
    : target.type === "all" ? `working tree (includes uncommitted changes, ${head})` : "working tree";
  // bb--git only returns endpoints for the main repo. Extras can even
  // fall back to an uncommitted comparison when their status fails.
  const parts = [`Changes · ${name}`];
  if (data?.repos.some(repo => repo.source === "main" && !repo.error)) parts.push(`Main repo: ${base} → ${end}`);
  if (data?.repos.some(repo => repo.source !== "main")) {
    parts.push(target.type === "branch_committed" ? "Extra repos: comparison and revisions unavailable"
      : "Extra repos: working tree, base revisions unavailable");
  }
  return parts.join(" · ");
}

// Git paths are opaque IDs. Give Pierre safe, stable segments even for a
// sibling repository (../other). Escape the escape character and literal ↑
// so a real directory with the same display name can coexist with it.
export function treePath(path: string) {
  return path.split("/").map(part => {
    if (part === "..") return "↑";
    if (part === ".") return "%002e";
    if (!part) return "%";
    return part.replace(/[%↑:\\\0\p{Surrogate}]/gu, c => "%" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  }).join("/");
}

export function comparison(base: MergeBase | null, choice: string): Target {
  if (choice === "all" || choice === "branch_committed") {
    if (base?.baseRef) return { type: choice, mergeBaseBranch: base.mergeBaseBranch };
    return { type: "uncommitted" };
  }
  return choice === "uncommitted" ? { type: choice } : { type: "commit", sha: choice };
}

// gitPatchKey includes ignoreWhitespace, which must match the files read.
export function patchKey(environmentId: string, target: Target, file: ChangedFile) {
  return JSON.stringify([environmentId, target, false, file.path, file.revision]);
}

export function matchingPaths(files: Pick<ChangedFile, "path" | "revision">[], viewed: { path: string; revision: string }[]) {
  const revisions = new Map(viewed.map(entry => [entry.path, entry.revision]));
  return new Set(files.filter(file => revisions.get(file.path) === file.revision).map(file => file.path));
}
