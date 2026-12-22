import { z } from "zod";
import { branchOriginSchema, type BranchOrigin, type BranchState, type PendingAction, type PendingKind, type PullRequest, type PullRequestState, type WorktreeState } from "./contract.ts";

/** Private environment resource: what this environment's create actually made. */
export const resourceSchema = z.object({
  version: z.literal(1),
  createdWorktree: z.boolean(),
  createdBranch: z.boolean(),
  /** Absent on environments created before fetched branches were tracked: they follow `createdBranch`. */
  branchOrigin: branchOriginSchema.optional(),
  branch: z.string().min(1),
  path: z.string().min(1),
  repoPath: z.string().min(1),
  /** Set for a selected extra repository: cleanup leaves `repoPath` alone once it holds another repository. */
  repoIdentity: z.string().optional(),
  hostId: z.string().min(1),
  threadId: z.string(),
}).strict();
export type Resource = z.infer<typeof resourceSchema>;

/** Environments created before provenance was recorded have no resource and are always kept. */
export function parseResource(value: unknown): Resource | null {
  const parsed = resourceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function branchOrigin(resource: Pick<Resource, "createdBranch" | "branchOrigin">): BranchOrigin {
  return resource.branchOrigin ?? (resource.createdBranch ? "created" : "existing");
}

/** What a create with this plan makes of the branch. */
export function branchOriginOf(plan: { existing: boolean; reuseBranch: boolean; remoteBranch: "present" | "absent" | "unknown" | null }): BranchOrigin {
  if (plan.existing || plan.reuseBranch) return "existing";
  // gt creates the local branch from the remote one; an unreachable remote leaves the origin unproven.
  return plan.remoteBranch === "absent" ? "created" : plan.remoteBranch === "present" ? "fetched" : "existing";
}

export type WorktreeDecision =
  | { action: "keep"; reason: string }
  | { action: "remove" }
  | { action: "gone" }
  | { action: "pending"; reason: string };

export function decideWorktree(resource: Resource | null, state: WorktreeState | null): WorktreeDecision {
  if (!resource) return { action: "keep", reason: "it predates provenance tracking" };
  if (!resource.createdWorktree) return { action: "keep", reason: "bb attached an existing worktree" };
  if (!state) return { action: "keep", reason: "its state is unknown" };
  if (state.isMain) return { action: "keep", reason: "it is the repository's main checkout" };
  if (!state.registered) return state.exists ? { action: "keep", reason: "the path is no longer a Git worktree" } : { action: "gone" };
  if (state.exists && state.dirtyCount > 0) {
    const listed = state.dirty.join(", ") + (state.dirtyCount > state.dirty.length ? `, and ${state.dirtyCount - state.dirty.length} more` : "");
    return { action: "pending", reason: `Kept the worktree and its branch: it has uncommitted changes (${listed}).` };
  }
  return { action: "remove" };
}

export type BranchDecision =
  | { action: "keep"; reason: string }
  | { action: "delete"; remote: "absent" | "matches" | "merged"; reason: string }
  | { action: "pending"; kind: Exclude<PendingKind, "uncommitted-worktree">; reason: string };

/**
 * Runs after the worktree is gone. Only branches this environment created, or gt created from a remote branch,
 * are ever deleted, and only in ways that lose nothing; remotes are never changed.
 */
export function decideBranch(origin: BranchOrigin, pullRequest: PullRequest, state: BranchState, githubLogin: string): BranchDecision {
  if (origin === "existing") return { action: "keep", reason: "it existed locally before bb created the worktree" };
  if (!state.local || !state.oid) return { action: "keep", reason: "it no longer exists locally" };
  if (state.checkedOut) return { action: "keep", reason: "it is checked out in another worktree" };
  if (pullRequest.state === "unknown") return { action: "keep", reason: "its pull request state could not be determined" };
  // Merged into the default branch by a fast-forward, merge or rebase push, or only locally: deleting loses nothing.
  if (state.merged && pullRequest.state !== "open") return { action: "delete", remote: "merged", reason: "the default branch, locally or on origin, contains its tip" };
  if (pullRequest.state === "open") {
    if (!pullRequest.author) return { action: "keep", reason: "its pull request is open and its author is unknown" };
    const login = githubLogin.trim().toLowerCase();
    if (!login) return { action: "keep", reason: "its pull request is open and no GitHub login is configured" };
    if (pullRequest.author.toLowerCase() === login) return { action: "keep", reason: "your pull request is open" };
    // Someone else's open PR: only a local copy identical to the remote goes.
    if (state.remote !== "present") return { action: "keep", reason: `its pull request by ${pullRequest.author} is open and the remote branch was not found` };
  }
  if (state.remote === "present") {
    return state.remoteOids.includes(state.oid)
      ? { action: "delete", remote: "matches", reason: "the remote has the same tip" }
      : { action: "pending", kind: "branch-differs-from-remote", reason: "The local branch has a different tip than the remote branch." };
  }
  if (state.remote === "unknown") return { action: "keep", reason: "the remote could not be checked" };
  if (pullRequest.state === "none") {
    return { action: "pending", kind: "unpublished-branch", reason: origin === "created"
      ? "The branch has no pull request and is on no remote."
      : "The branch's remote copy is gone and it has no pull request." };
  }
  if (pullRequest.headOid === state.oid) return { action: "delete", remote: "absent", reason: `its pull request is ${pullRequest.state} at this tip and the remote branch is gone` };
  return {
    action: "pending", kind: "branch-differs-from-pull-request",
    reason: pullRequest.headOid
      ? `The pull request is ${pullRequest.state}, but the local branch has commits that are not its head.`
      : `The pull request is ${pullRequest.state}, but its head commit could not be read.`,
  };
}

/** Actions each pending item offers. `keep` and `dismiss` both leave everything and drop the item. */
export const pendingActions: Record<PendingKind, PendingAction[]> = {
  "uncommitted-worktree": ["keep", "delete", "force-delete", "dismiss"],
  "unpublished-branch": ["keep", "delete", "dismiss"],
  "branch-differs-from-remote": ["keep", "force-delete", "dismiss"],
  "branch-differs-from-pull-request": ["keep", "force-delete", "dismiss"],
};
export const pendingLifetimeMs = 7 * 24 * 60 * 60 * 1000;

/** Maps a `bb--github-pr-status` row; null means that plugin cannot answer for this branch. */
export function pullRequestStateFromStatus(row: unknown, branch: string): PullRequestState | null {
  if (!row || typeof row !== "object" || !("outcome" in row)) return null;
  if (row.outcome === "absent") return "none";
  if (row.outcome !== "available" || !("pullRequest" in row)) return null;
  const pullRequest = row.pullRequest;
  if (!pullRequest || typeof pullRequest !== "object" || !("state" in pullRequest) || !("headRefName" in pullRequest)) return null;
  if (pullRequest.headRefName !== branch) return null;
  if (pullRequest.state === "open" || pullRequest.state === "draft") return "open";
  if (pullRequest.state === "merged" || pullRequest.state === "closed") return pullRequest.state;
  return null;
}
