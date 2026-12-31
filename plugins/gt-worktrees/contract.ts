import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const providerId = "gt-worktree";
export const inputsSchema = z.object({
  branch: z.string().trim().default(""),
  baseBranch: z.string().trim().default(""),
  /** Refuse to create a branch: the branch must already exist locally or on a remote. */
  requireExisting: z.boolean().default(false),
  /**
   * Exact ID of one of the project's extra folders on the selected machine (`bb project folder list --json`): create
   * the worktree in that Git repository instead. Omitted means the project's main checkout; blank or unknown fails.
   */
  repo: z.string().optional(),
}).strict().default({ branch: "", baseBranch: "", requireExisting: false });

/**
 * Where an environment's local branch came from: made new by its create, created by gt from a
 * same-named remote branch, or present before (or not provably new); `existing` is never touched.
 */
export const branchOriginSchema = z.enum(["created", "fetched", "existing"]);
export type BranchOrigin = z.infer<typeof branchOriginSchema>;

/** Whether a branch exists on a remote: `unknown` when a remote could not be asked. */
export const remoteStateSchema = z.enum(["present", "absent", "unknown"]);
export type RemoteState = z.infer<typeof remoteStateSchema>;
export const pullRequestStateSchema = z.enum(["none", "open", "merged", "closed", "unknown"]);
export type PullRequestState = z.infer<typeof pullRequestStateSchema>;

const locationInput = z.object({
  sourcePath: z.string().min(1), branch: z.string().min(1),
  /** A selected extra repository's verified root: refuse unless `sourcePath`'s main checkout is still exactly it. */
  repoRoot: z.string().min(1).optional(),
  /** The project's shared folders: refuse an existing worktree that is one of them, by on-disk identity. */
  sharedPaths: z.array(z.string().min(1)).optional(),
}).strict();
export const planInput = locationInput.extend({
  baseBranch: z.string(), executable: z.string().min(1),
  requireExisting: z.boolean().default(false),
}).strict();
export const planSchema = planInput.extend({
  cwd: z.string().min(1),
  /** The branch's existing worktree; null when gt will create one and choose its path. */
  path: z.string().min(1).nullable(),
  existing: z.boolean(), reuseBranch: z.boolean(),
  /** Remote existence of a branch with no local ref; null when a local branch exists. */
  remoteBranch: remoteStateSchema.nullable(),
}).strict();
export type Plan = z.infer<typeof planSchema>;

const repoBranch = z.object({ repoPath: z.string().min(1), branch: z.string().min(1) }).strict();
export const worktreeStateSchema = z.object({
  registered: z.boolean(), exists: z.boolean(), isMain: z.boolean(),
  dirtyCount: z.number().int().min(0), dirty: z.array(z.string()),
}).strict();
export type WorktreeState = z.infer<typeof worktreeStateSchema>;
export const branchStateSchema = z.object({
  local: z.boolean(), oid: z.string().nullable(), checkedOut: z.boolean(), remote: remoteStateSchema,
  /** The branch's tip on each remote that has it, from `git ls-remote`. */
  remoteOids: z.array(z.string()),
  /** Whether the default branch, locally or on origin, contains the local tip; null when not asked or not determinable. */
  merged: z.boolean().nullable(),
}).strict();
export const pullRequestSchema = z.object({
  state: pullRequestStateSchema, headOid: z.string().nullable(), number: z.number().int().nullable(), url: z.string().nullable(),
  /** GitHub login of the PR's author, from gh. */
  author: z.string().nullable(),
}).strict();
export type PullRequest = z.infer<typeof pullRequestSchema>;
export type BranchState = z.infer<typeof branchStateSchema>;

export const hostContract = defineRpcContract({
  probe: {
    input: z.object({ executable: z.string().min(1) }).strict(),
    output: z.object({ available: z.boolean(), message: z.string() }).strict(),
  },
  /**
   * Verifies a selected extra folder is the main checkout of a Git repository other than the project's; returns its
   * real path and the on-disk identity of its Git directory.
   */
  inspectRepository: {
    input: z.object({ path: z.string().min(1), defaultPath: z.string().min(1) }).strict(),
    output: z.object({ repoPath: z.string(), identity: z.string() }).strict(),
  },
  /** The on-disk identity of the repository's Git directory now; null when it is gone. */
  repositoryIdentity: {
    input: z.object({ path: z.string().min(1) }).strict(),
    output: z.object({ identity: z.string().nullable() }).strict(),
  },
  locate: {
    input: locationInput,
    /** The branch's existing worktree, or null when it has none. */
    output: z.object({ cwd: z.string(), path: z.string().nullable() }).strict(),
  },
  plan: { input: planInput, output: planSchema },
  create: {
    input: z.object({ plan: planSchema, operationId: z.string() }).strict(),
    output: z.object({
      path: z.string(), branch: z.string(), output: z.string(), repoPath: z.string(),
      createdWorktree: z.boolean(), branchOrigin: branchOriginSchema,
    }).strict(),
  },
  /** Copies `sourcePath`'s untracked files matching its `.worktreeinclude` into the worktree at `path`; transcript lines, never fails on content. */
  copyIncluded: {
    input: z.object({ sourcePath: z.string().min(1), path: z.string().min(1) }).strict(),
    output: z.object({ messages: z.array(z.string()) }).strict(),
  },
  inspectWorktree: {
    input: z.object({ repoPath: z.string().min(1), path: z.string().min(1) }).strict(),
    output: worktreeStateSchema,
  },
  removeWorktree: {
    input: z.object({ repoPath: z.string().min(1), path: z.string().min(1), force: z.boolean() }).strict(),
    output: z.object({ removed: z.boolean(), message: z.string() }).strict(),
  },
  branchState: { input: repoBranch.extend({ checkMerged: z.boolean().optional() }).strict(), output: branchStateSchema },
  deleteBranch: {
    input: repoBranch.extend({ oid: z.string().min(1), remote: z.enum(["absent", "matches", "merged", "any"]) }).strict(),
    output: z.object({ deleted: z.boolean(), message: z.string() }).strict(),
  },
  /** Branches still at their `oid`, checked out nowhere, whose tip the default branch contains locally or on origin; and branches gone locally. */
  mergedBranches: {
    input: z.object({ repoPath: z.string().min(1), branches: z.array(z.object({ branch: z.string().min(1), oid: z.string().min(1) }).strict()) }).strict(),
    output: z.object({ merged: z.array(z.string()), gone: z.array(z.string()) }).strict(),
  },
  githubPullRequest: {
    input: repoBranch,
    output: pullRequestSchema.extend({ message: z.string() }).strict(),
  },
});

/** Cleanup that waits for the user: read and resolved by other plugins through `bb.sdk.plugins.callRpc`. */
export const pendingKindSchema = z.enum([
  "uncommitted-worktree", // worktree bb created was kept because it has modified or untracked files
  "unpublished-branch", // branch bb created or fetched has no pull request and is on no remote
  "branch-differs-from-remote", // branch bb created or fetched is on a remote, but the local tip differs
  "branch-differs-from-pull-request", // PR merged or closed, remote branch gone, local tip is not the PR head
]);
export const pendingActionSchema = z.enum(["keep", "delete", "force-delete", "dismiss"]);
export const pendingItemSchema = z.object({
  id: z.string(), kind: pendingKindSchema,
  // An environment created or deleted without a thread can have an empty thread ID.
  threadId: z.string(), threadTitle: z.string().nullable(), projectId: z.string().nullable(), environmentId: z.string(),
  hostId: z.string(), repoPath: z.string(), branch: z.string(), worktreePath: z.string(),
  /** Set for a selected extra repository: actions refuse once the repository at `repoPath` is another one. */
  repoIdentity: z.string().optional(),
  /** Local branch tip when the item was recorded; delete actions require it unchanged. */
  branchOid: z.string().nullable(),
  /** True only for a branch this environment created; `branchOrigin` also covers branches gt fetched from a remote. */
  createdBranch: z.boolean(),
  branchOrigin: branchOriginSchema,
  pullRequest: z.object({
    number: z.number().int().nullable(), url: z.string().nullable(), headOid: z.string().nullable(), author: z.string().nullable(),
  }).strict().nullable(),
  reason: z.string(),
  createdAt: z.number(), expiresAt: z.number(),
  actions: z.array(pendingActionSchema),
}).strict();
export type PendingItem = z.infer<typeof pendingItemSchema>;
export const pendingContract = defineRpcContract({
  pendingItems: {
    input: z.null(),
    output: z.object({ items: z.array(pendingItemSchema) }).strict(),
  },
  resolvePendingItem: {
    input: z.object({ id: z.string().min(1), action: pendingActionSchema }).strict(),
    output: z.object({
      outcome: z.enum(["done", "refused"]), message: z.string(),
      /** False once the item is gone: resolved, expired, or no longer applicable. */
      itemRemains: z.boolean(),
      /** A new item the action led to, such as a branch decision after removing a kept worktree. */
      followUp: pendingItemSchema.nullable(),
    }).strict(),
  },
});
export const pendingSignalChannel = "pending-items";
export const hostSignals = {
  progress: { payload: z.object({ operationId: z.string(), text: z.string() }).strict() },
};
export type PendingKind = z.infer<typeof pendingKindSchema>;
export type PendingAction = z.infer<typeof pendingActionSchema>;
