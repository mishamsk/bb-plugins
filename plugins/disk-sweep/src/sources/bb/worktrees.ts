/**
 * Owner: B. Worktrees on the chosen machine, server side.
 *
 * - `worktree` rows: every non-destroyed worktree environment bb lists for the machine, with every
 *   thread that runs in it (`primary`) or links it (`attached`), archived and hidden included.
 *   `remove` asks bb to delete the environment (`environments.delete`), which runs the provider's
 *   normal teardown; `recover` acknowledges a failed teardown (`environments.experimental_cleanup`
 *   with `recover`). Live or busy threads, holds, unmanaged worktrees and, outside gt Worktrees,
 *   uncommitted or untracked files block removal. gt Worktrees keeps such worktrees itself.
 * - `gt-pending` rows: gt Worktrees' manual decisions for this machine (`pendingItems`), with the
 *   exact actions gt offers for each, applied through `resolvePendingItem`.
 *
 * No step deletes files directly; every change goes through bb or gt Worktrees.
 */
import { itemId, operationId, type ActionOffer, type DraftOperation, type Estimate, type Item, type Operation, type Refusal } from "../../shared/model.ts";
import type { PlanResult, PlanTarget, Scope, ServerContext, ServerSource, SourceInventory } from "../../shared/source.ts";
import {
  busyStatus, forgetState, gtPluginId, gtResolveSchema, isGtProvider, message, outputText, readGit, readState, threadLink, threadNotes, threadTitle,
  type BbEnvironment, type BbState, type BbThread, type EnvironmentLink, type GitState, type GtAction, type GtPending,
} from "./read.ts";

const source = "worktrees" as const;
export const worktreeGroup = "worktree";
export const gtPendingGroup = "gt-pending";
const gtKeyPrefix = "gt:";

type Block = { status: Refusal["status"]; reason: string };
type Offer = { offer: ActionOffer; block: Block | null; draft: () => Omit<DraftOperation, "id" | "itemId" | "source" | "actionId" | "gain"> & { gain: (item: Item) => Estimate } };
type Row = { item: Item; offers: Map<string, Offer> };

const isWorktree = (environment: BbEnvironment) => environment.path !== null
  && (environment.isWorktree || environment.workspaceProvisionType === "managed-worktree");

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const when = (at: number) => new Date(at).toISOString();
const offer = (id: string, label: string, block: Block | null, extraConfirm: string | null): ActionOffer => ({ id, label, mode: "apply", extraConfirm, disabledReason: block?.reason ?? null });
const measured = (kind: Estimate["kind"]) => (item: Item): Estimate => item.allocatedBytes === null ? { kind: "unknown", bytes: null } : { kind, bytes: item.allocatedBytes };

// ── bb environments ───────────────────────────────────────────────────────────────────────────

function linkBlock(links: readonly EnvironmentLink[]): Block | null {
  const live = links.filter(link => link.thread.archivedAt === null);
  if (live.length) return { status: "unavailable", reason: `Used by ${plural(live.length, "live thread")}: ${live.map(link => threadTitle(link.thread)).join(", ")}. Archive them first.` };
  for (const link of links) {
    const busy = busyStatus(link.thread);
    if (busy) return { status: "busy", reason: `Archived thread ${threadTitle(link.thread)} is still ${busy}.` };
  }
  return null;
}

function environmentBlock(environment: BbEnvironment, links: readonly EnvironmentLink[]): Block | null {
  if (!environment.managed) return { status: "unsupported", reason: "bb does not manage this worktree, so it cannot remove it." };
  const holder = environment.heldBy;
  if (holder?.startsWith("plugin:")) return { status: "unavailable", reason: `Held by plugin ${holder.slice("plugin:".length)}, for example as a warm worktree.` };
  if (holder?.startsWith("thread:")) return { status: "unavailable", reason: `Held by thread ${holder.slice("thread:".length)}.` };
  if (environment.lifecycle.teardown?.status === "running" || environment.hostLifecycle === "removing") {
    return { status: "busy", reason: "bb is already removing this worktree." };
  }
  if (environment.status === "creating" || environment.status === "provisioning") return { status: "busy", reason: `The worktree is still ${environment.status}.` };
  return linkBlock(links);
}

/**
 * bb's built-in teardown runs `git worktree remove --force` on every folder of the environment.
 * It keeps a branch with unpushed commits, but loses uncommitted, untracked and ignored files and
 * commits made on a detached HEAD. Block what Disk Sweep can see; confirm ignored files.
 */
function builtInBlock(environment: BbEnvironment, git: GitState | undefined): Block | null {
  if (environment.additionalPaths.length) return { status: "unavailable", reason: `It also has worktrees of ${plural(environment.additionalPaths.length, "other repository")} whose changes Disk Sweep cannot check; bb would force-remove them.` };
  if (!git || git.state === "unknown") return { status: "unavailable", reason: `Could not read its git status${git ? `: ${git.message}` : ""}. bb force-removes the checkout, so uncommitted files would be lost.` };
  if (git.state === "dirty") return { status: "unavailable", reason: `${plural(git.files, "uncommitted or untracked file")}. Commit or discard them first; bb force-removes the checkout.` };
  if (git.detached && git.unmerged) return { status: "unavailable", reason: "HEAD is detached with commits on no branch; removal would leave them unreachable. Put them on a branch first." };
  return null;
}
const ignoredConfirm = "Ignored files in the checkout, such as dependencies, build output and local env files, are deleted with it.";

function environmentRow(environment: BbEnvironment, links: readonly EnvironmentLink[], git: GitState | undefined): Row {
  const path = environment.path!;
  const gt = isGtProvider(environment.environmentProviderId);
  const teardown = environment.lifecycle.teardown;
  const needsRecovery = teardown?.needsRecovery === true;
  const base = environmentBlock(environment, links);
  const branch = environment.branchName ?? "no branch";
  const notes: string[] = [];
  if (!links.length) notes.push("No thread runs in or links this worktree.");
  for (const link of links) notes.push(...threadNotes(link.thread));
  if (environment.heldBy === "user") notes.push("You created this environment to keep it; removing it ends that hold.");
  if (environment.lifecycle.retireAt !== null) notes.push(`bb retires it at ${when(environment.lifecycle.retireAt)}.`);
  if (teardown?.message) notes.push(`Last removal attempt ${teardown.attempt}: ${teardown.message}`);
  if (git?.state === "dirty") notes.push(`${plural(git.files, "uncommitted or untracked file")}.`);
  if (git && git.state !== "unknown" && git.unmerged) notes.push("Has commits not merged into its base branch; the branch is kept unless every commit is on a remote, a tag or its base.");
  if (gt) notes.push("gt Worktrees keeps it if it has modified or untracked files and lists it under gt pending decisions.");

  const fingerprint = JSON.stringify({
    environmentId: environment.id, path, provider: environment.environmentProviderId, managed: environment.managed, heldBy: environment.heldBy,
    phase: environment.lifecycle.phase, needsRecovery, git: gt ? null : git?.state ?? null,
    links: links.map(link => [link.thread.id, link.relation, link.thread.archivedAt]).sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
  });
  const removeBlock = base ?? (needsRecovery ? { status: "unavailable" as const, reason: "Its last removal failed and needs recovery; use Recover." } : null) ?? (gt ? null : builtInBlock(environment, git));
  const teardownText = gt
    ? "gt Worktrees removes the checkout and settles its branch: it keeps a worktree with modified or untracked files and any branch it created that is unpublished or differs from its remote, and lists each under gt pending decisions."
    : "bb runs the repository's .bb-env-teardown.sh, stops processes whose working directory is inside the worktree, removes the checkout with git worktree remove --force, and deletes the branch bb created only when every commit is on a remote, a tag or its base; otherwise the branch stays.";
  const offers = new Map<string, Offer>();
  offers.set("remove", {
    offer: offer("remove", "Remove worktree", removeBlock, ignoredConfirm),
    block: removeBlock,
    draft: () => ({
      title: `Remove worktree ${environment.name ?? branch}`,
      effects: [
        `Asks bb to remove worktree ${path} (branch ${branch}, environment ${environment.id}) now, as bb environment delete does.`,
        teardownText,
        ignoredConfirm,
        links.length ? `Linked threads keep their conversations: ${links.map(link => `${threadTitle(link.thread)} (${link.relation})`).join(", ")}.` : "No thread uses it.",
        "Removal finishes in the background, so the measured change can lag.",
      ].join(" "),
      steps: [{ type: "server", action: "environment-delete", target: { environmentId: environment.id, hostId: environment.hostId }, description: `bb SDK environments.delete({"environmentId":"${environment.id}"}), the call behind bb environment delete ${environment.id}` }],
      gain: measured(gt ? "upTo" : "about"),
      measurePaths: [path],
      extraConfirm: ignoredConfirm,
      fingerprint,
    }),
  });
  if (needsRecovery) {
    const recoverBlock = base;
    offers.set("recover", {
      offer: offer("recover", "Recover failed removal", recoverBlock, "I inspected the failed removal and no setup or teardown hook is still running."),
      block: recoverBlock,
      draft: () => ({
        title: `Recover removal of worktree ${environment.name ?? branch}`,
        effects: `Acknowledges the failed removal of ${path} (environment ${environment.id}), as bb environment cleanup --recover does: marks interrupted hooks finished, resets the retry budget and retries removal. bb refuses while any of your processes uses the folder and never stops them.${teardown?.message ? ` Last failure: ${teardown.message}` : ""}`,
        steps: [{ type: "server", action: "environment-recover", target: { environmentId: environment.id, hostId: environment.hostId }, description: `bb SDK environments.experimental_cleanup({"environmentId":"${environment.id}","recover":true}), the call behind bb environment cleanup ${environment.id} --recover` }],
        gain: measured("upTo"),
        measurePaths: [path],
        extraConfirm: "I inspected the failed removal and no setup or teardown hook is still running.",
        fingerprint,
      }),
    });
  }
  const actions = [...offers.values()].map(entry => entry.offer);
  return {
    item: {
      id: itemId(source, environment.id), source, key: environment.id, group: worktreeGroup,
      label: environment.name ?? environment.branchName ?? path,
      detail: `${branch} · ${path}`,
      // Lead fills the bytes from the measured size; removal frees about that much (up to, under gt Worktrees).
      paths: [path], allocatedBytes: null, gain: { kind: gt ? "upTo" : "about", bytes: null },
      provenance: [`bb environments on this machine (provider ${environment.environmentProviderId ?? "built-in"})`],
      actions,
      disabledReason: actions.every(action => action.disabledReason) ? actions[0]!.disabledReason : null,
      threads: links.map(link => threadLink(link.thread, link.relation)),
      notes,
    },
    offers,
  };
}

// ── gt Worktrees pending decisions ────────────────────────────────────────────────────────────

const kindLabel: Record<GtPending["kind"], string> = {
  "uncommitted-worktree": "Kept worktree with uncommitted changes",
  "unpublished-branch": "Unpublished branch",
  "branch-differs-from-remote": "Branch differs from its remote",
  "branch-differs-from-pull-request": "Branch differs from its merged or closed pull request",
};

function gtActionText(item: GtPending, action: GtAction): { label: string; effects: string; extraConfirm: string | null } {
  const worktree = item.kind === "uncommitted-worktree";
  const subject = worktree ? `worktree ${item.worktreePath} and branch ${item.branch}` : `branch ${item.branch}`;
  const tip = item.branchOid ? ` if its tip is still ${item.branchOid}` : "";
  switch (action) {
    case "keep":
      return { label: "Keep", effects: `Leaves ${subject} as they are and drops this decision from gt Worktrees' pending list.`, extraConfirm: null };
    case "dismiss":
      return { label: "Dismiss", effects: `Leaves ${subject} as they are and drops this decision from gt Worktrees' pending list.`, extraConfirm: null };
    case "delete":
      return worktree
        ? { label: "Remove worktree if clean", effects: `gt Worktrees runs git worktree remove without --force on ${item.worktreePath}; git refuses while modified or untracked files remain and the decision stays. After removal gt Worktrees settles branch ${item.branch}: it deletes it when safe or lists a new decision.`, extraConfirm: null }
        : { label: "Delete branch", effects: `gt Worktrees deletes local branch ${item.branch} in ${item.repoPath}${tip}, it is checked out nowhere and it is still on no remote.`, extraConfirm: `Commits on ${item.branch} exist only on this machine and become unreachable.` };
    case "force-delete":
      return worktree
        ? { label: "Remove worktree and discard changes", effects: `gt Worktrees runs git worktree remove --force on ${item.worktreePath}, discarding its modified and untracked files, then settles branch ${item.branch}: it deletes it when safe or lists a new decision.`, extraConfirm: `Modified and untracked files in ${item.worktreePath} are discarded permanently.` }
        : { label: "Delete branch anyway", effects: `gt Worktrees deletes local branch ${item.branch} in ${item.repoPath}${tip} and it is checked out nowhere, whatever its remote or pull request holds.`, extraConfirm: `Local commits on ${item.branch} that are not on its remote or pull request become unreachable.` };
  }
}

function gtRow(item: GtPending, threads: ReadonlyMap<string, BbThread>, now: number): Row {
  const worktree = item.kind === "uncommitted-worktree";
  const thread = item.threadId ? threads.get(item.threadId) : undefined;
  const expired = item.expiresAt <= now ? { status: "changed" as const, reason: "This decision expired; gt Worktrees drops it." } : null;
  const notes = [
    item.reason,
    worktree ? `Scope: worktree ${item.worktreePath} and its branch ${item.branch} in ${item.repoPath}.` : `Scope: local branch ${item.branch} in ${item.repoPath} only; nothing on disk besides the ref.`,
    `Recorded ${when(item.createdAt)}; expires ${when(item.expiresAt)}.`,
  ];
  if (item.pullRequest?.url) notes.push(`Pull request: ${item.pullRequest.url}`);
  if (item.threadId && !thread) notes.push(`Thread ${item.threadId} no longer exists.`);
  if (thread) notes.push(...threadNotes(thread));
  const fingerprint = JSON.stringify({ id: item.id, kind: item.kind, branch: item.branch, branchOid: item.branchOid, repoPath: item.repoPath, worktreePath: item.worktreePath, environmentId: item.environmentId });
  const offers = new Map<string, Offer>();
  for (const action of item.actions) {
    const text = gtActionText(item, action);
    const frees = worktree && (action === "delete" || action === "force-delete");
    offers.set(action, {
      offer: offer(action, text.label, expired, text.extraConfirm),
      block: expired,
      draft: () => ({
        title: `${text.label}: ${worktree ? item.worktreePath : item.branch}`,
        effects: text.effects,
        steps: [{ type: "server", action: "gt-resolve", target: { pendingId: item.id, action }, description: `gt-worktrees RPC resolvePendingItem(${JSON.stringify({ id: item.id, action })})` }],
        gain: frees ? measured(action === "delete" ? "upTo" : "about") : () => ({ kind: "exact", bytes: 0 }),
        measurePaths: worktree ? [item.worktreePath] : [],
        extraConfirm: text.extraConfirm,
        fingerprint,
      }),
    });
  }
  const actions = [...offers.values()].map(entry => entry.offer);
  return {
    item: {
      id: itemId(source, gtKeyPrefix + item.id), source, key: gtKeyPrefix + item.id, group: gtPendingGroup,
      label: `${kindLabel[item.kind]}: ${worktree ? item.worktreePath : item.branch}`,
      detail: `${item.branch} · ${item.repoPath}`,
      paths: worktree ? [item.worktreePath] : [], allocatedBytes: worktree ? null : 0,
      gain: worktree ? { kind: "unknown", bytes: null } : { kind: "exact", bytes: 0 },
      provenance: ["gt Worktrees pending decisions"],
      actions,
      disabledReason: expired?.reason ?? (actions.length ? null : "gt Worktrees offers no action for this decision."),
      threads: thread ? [threadLink(thread, "primary")] : [],
      notes,
    },
    offers,
  };
}

// ── Source ────────────────────────────────────────────────────────────────────────────────────

async function rows(ctx: ServerContext, state: BbState, scope?: Scope): Promise<Row[]> {
  const wanted = scope ? new Set(scope.keys) : null;
  const environments = state.environments.filter(environment => isWorktree(environment) && (!wanted || wanted.has(environment.id)));
  // Only worktrees outside gt Worktrees need a git check; gt keeps dirty ones itself.
  const git = await readGit(ctx, environments.filter(environment => !isGtProvider(environment.environmentProviderId)).map(environment => environment.id));
  return [
    ...environments.map(environment => environmentRow(environment, state.links.get(environment.id) ?? [], git.get(environment.id))),
    ...state.gt.items.filter(item => !wanted || wanted.has(gtKeyPrefix + item.id)).map(item => gtRow(item, state.threads, ctx.now())),
  ];
}

function draftFor(row: Row, actionId: string): PlanResult {
  const entry = row.offers.get(actionId);
  if (!entry) return { ok: false, refusal: { itemId: row.item.id, actionId, status: "unsupported", reason: `${actionId} is not available for this item.` } };
  if (entry.block) return { ok: false, refusal: { itemId: row.item.id, actionId, ...entry.block } };
  const { gain, ...draft } = entry.draft();
  return { ok: true, operation: { ...draft, id: operationId(row.item.id, actionId), itemId: row.item.id, source, actionId, gain: gain(row.item) } };
}

export const worktreesSource: ServerSource = {
  id: source,
  async inventory(ctx, scope): Promise<SourceInventory> {
    const started = ctx.now();
    const state = await readState(ctx);
    const items = (await rows(ctx, state, scope)).map(row => row.item);
    const problems = [
      state.gt.error,
      state.threadsComplete ? null : "Too many threads to read them all; some links may be missing.",
      state.environmentsComplete ? null : "Too many environments to read them all.",
    ].filter((problem): problem is string => problem !== null);
    return {
      items, tools: [],
      status: { source, state: problems.length ? "partial" : "ok", message: problems.join(" ") || null, durationMs: Math.max(0, ctx.now() - started) },
    };
  },
  async plan(ctx, target: PlanTarget): Promise<PlanResult> {
    const state = await readState(ctx);
    const row = (await rows(ctx, state, { keys: [target.item.key] })).find(candidate => candidate.item.key === target.item.key);
    if (!row) return { ok: false, refusal: { itemId: target.item.id, actionId: target.actionId, status: "changed", reason: "It is no longer listed." } };
    // Sizes come from lead's measurement of the reviewed item.
    return draftFor({ ...row, item: { ...row.item, allocatedBytes: target.item.allocatedBytes ?? row.item.allocatedBytes } }, target.actionId);
  },
  async execute(ctx, operation: Operation) {
    const output: string[] = [];
    try {
      for (const step of operation.steps) {
        if (step.type !== "server") continue;
        if (step.action === "environment-delete") {
          const result = await ctx.sdk.environments.delete({ environmentId: step.target.environmentId! });
          output.push(`bb accepted removal of environment ${step.target.environmentId} (${result.progress}).`);
        } else if (step.action === "environment-recover") {
          const result = await ctx.sdk.environments.experimental_cleanup({ environmentId: step.target.environmentId!, recover: true });
          output.push(`bb retried removal of environment ${step.target.environmentId} (${result.progress}).`);
        } else if (step.action === "gt-resolve") {
          const result = gtResolveSchema.parse(await ctx.callPluginRpc(gtPluginId, "resolvePendingItem", { id: step.target.pendingId, action: step.target.action }));
          if (result.outcome === "refused") return { status: "skipped" as const, reason: result.message, output: outputText(output.join("\n")) };
          output.push(result.message);
          if (result.followUp) output.push(`gt Worktrees added a decision for branch ${result.followUp.branch}: ${result.followUp.reason}`);
        } else {
          return { status: "failed" as const, reason: `Unknown step ${step.action}`, output: outputText(output.join("\n")) };
        }
      }
      return { status: "done" as const, reason: null, output: outputText(output.join("\n")) };
    } catch (error) {
      return { status: "failed" as const, reason: message(error), output: outputText(output.join("\n")) };
    } finally {
      forgetState(ctx);
    }
  },
};
