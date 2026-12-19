/**
 * Owner: B. Worktrees on the chosen machine, server side.
 *
 * - `worktree` rows (`worktree-held` for ones you created to keep, never bulk-selected): every
 *   non-destroyed worktree environment bb lists for the machine, with every thread that runs in it
 *   (`primary`) or links it (`attached`), archived and hidden included. `remove` asks bb to delete
 *   the environment (`environments.delete`), which runs bb's teardown and the provider's removal;
 *   `recover` retries a failed teardown (`environments.experimental_cleanup` with `recover`) under
 *   the same safeguards. Only the built-in Worktree and gt Worktree providers are offered.
 * - `gt-pending` rows: gt Worktrees' manual decisions for this machine (`pendingItems`), with the
 *   exact actions gt offers, applied through `resolvePendingItem`. Deleting a kept worktree needs
 *   its path unused by any environment, its thread not live and its checkout still on its branch.
 *
 * No step deletes files directly. `execute` reads bb again, re-derives the operation, compares it
 * and checks the machine right before each call.
 */
import { canonicalJson } from "../../shared/digest.ts";
import { itemId, operationId, type ActionOffer, type DraftOperation, type Estimate, type Item, type Operation, type Refusal } from "../../shared/model.ts";
import type { PlanResult, PlanTarget, Scope, ServerContext, ServerSource, SourceInventory } from "../../shared/source.ts";
import {
  busyStatus, checkoutBranch, occupantOf, forgetState, gtPluginId, gtResolveSchema, message, outputText, providerKind, readGit, readState, threadLink, threadNotes, threadTitle,
  type BbEnvironment, type BbState, type BbThread, type EnvironmentLink, type GitState, type GtAction, type GtPending, type ProviderKind,
} from "./read.ts";

const source = "worktrees" as const;
export const worktreeGroup = "worktree";
/** Worktrees you created to keep (`heldBy: "user"`): listed and removable one by one, never in bulk. */
export const heldWorktreeGroup = "worktree-held";
export const gtPendingGroup = "gt-pending";
const gtKeyPrefix = "gt:";

type Block = { status: Refusal["status"]; reason: string };
type Draft = Omit<DraftOperation, "id" | "itemId" | "source" | "actionId" | "gain"> & { gain: (item: Item) => Estimate };
type Offer = { offer: ActionOffer; block: Block | null; draft: () => Draft };
type Row = { item: Item; offers: Map<string, Offer> };
type CheckoutState = { branch: string | null } | { error: string };

const isWorktree = (environment: BbEnvironment) => environment.path !== null
  && (environment.isWorktree || environment.workspaceProvisionType === "managed-worktree");
const trim = (path: string) => path.length > 1 ? path.replace(/\/+$/, "") : path;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const when = (at: number) => new Date(at).toISOString();
const offer = (id: string, label: string, block: Block | null, extraConfirm: string | null): ActionOffer => ({ id, label, mode: "apply", extraConfirm, disabledReason: block?.reason ?? null });
const measured = (kind: Estimate["kind"]) => (item: Item): Estimate => item.allocatedBytes === null ? { kind: "unknown", bytes: null } : { kind, bytes: item.allocatedBytes };
const truncatedBlock: Block = { status: "unavailable", reason: "bb has more threads than Disk Sweep reads, so some links may be missing." };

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

function environmentBlock(environment: BbEnvironment, provider: ProviderKind | null, links: readonly EnvironmentLink[], state: BbState): Block | null {
  if (!environment.managed) return { status: "unsupported", reason: "bb does not manage this worktree, so it cannot remove it." };
  if (!provider) return { status: "unsupported", reason: `Disk Sweep does not know how provider ${environment.environmentProviderId ?? "(none)"} removes worktrees.` };
  const holder = environment.heldBy;
  if (holder?.startsWith("plugin:")) return { status: "unavailable", reason: `Held by plugin ${holder.slice("plugin:".length)}, for example as a warm worktree.` };
  if (holder?.startsWith("thread:")) return { status: "unavailable", reason: `Held by thread ${holder.slice("thread:".length)}.` };
  if (environment.lifecycle.teardown?.status === "running" || environment.hostLifecycle === "removing") {
    return { status: "busy", reason: "bb is already removing this worktree." };
  }
  if (environment.status === "creating" || environment.status === "provisioning") return { status: "busy", reason: `The worktree is still ${environment.status}.` };
  if (!state.threadsComplete) return truncatedBlock;
  return linkBlock(links);
}

/**
 * Built-in removal runs `git worktree remove --force` on every folder of the environment: it keeps
 * a branch with unpushed commits but loses uncommitted, untracked and ignored files and commits on a
 * detached HEAD. gt Worktrees removes without --force and keeps a worktree with changes.
 */
/**
 * The branch the environment was created for, when it was named explicitly: the provider's
 * `branch` input that bb keeps with the environment. bb's `branchName` follows the checkout, so it
 * cannot show that a worktree moved to another branch.
 */
export function recordedBranch(environment: BbEnvironment): string | null {
  const inputs = environment.environmentProviderSelection?.inputs;
  const branch = inputs && typeof inputs === "object" && !Array.isArray(inputs) ? (inputs as Record<string, unknown>).branch : undefined;
  return typeof branch === "string" && branch.trim() ? branch.trim() : null;
}

function checkoutBlock(environment: BbEnvironment, provider: ProviderKind, git: GitState | undefined): Block | null {
  const recorded = recordedBranch(environment);
  if (provider === "gt") {
    // gt Worktrees settles the branch it recorded at creation. Commits on a detached HEAD or on a
    // branch the checkout moved to would not be settled, so the checkout must still be on it.
    if (!recorded) return { status: "unavailable", reason: "gt Worktrees chose this worktree's branch and keeps it in its own records, which bb does not share, so Disk Sweep cannot confirm the checkout is still on it. Check the worktree in bb and remove it there." };
    if (!git || git.state === "unknown") return { status: "unavailable", reason: `Could not read its git status${git ? `: ${git.message}` : ""}, so Disk Sweep cannot confirm which commits it holds.` };
    if (git.detached) return { status: "unavailable", reason: "HEAD is detached, so its commits are on no branch and removal could leave them unreachable. Check out its branch first." };
    if (git.branch !== recorded) return { status: "changed", reason: `The checkout is on ${git.branch ?? "no branch"}, not ${recorded}, the branch gt Worktrees recorded.` };
    if (environment.branchName && environment.branchName !== recorded) return { status: "changed", reason: `bb lists branch ${environment.branchName}, but gt Worktrees recorded ${recorded}.` };
    return null;
  }
  if (environment.additionalPaths.length) return { status: "unavailable", reason: `It also has worktrees of ${plural(environment.additionalPaths.length, "other repository")} whose changes Disk Sweep cannot check; bb would force-remove them.` };
  if (!git || git.state === "unknown") return { status: "unavailable", reason: `Could not read its git status${git ? `: ${git.message}` : ""}. bb force-removes the checkout, so uncommitted files would be lost.` };
  if (git.state === "dirty") return { status: "unavailable", reason: `${plural(git.files, "uncommitted or untracked file")}. Commit or discard them first; bb force-removes the checkout.` };
  if (git.detached && git.unmerged) return { status: "unavailable", reason: "HEAD is detached with commits on no branch; removal would leave them unreachable. Put them on a branch first." };
  // bb settles the branch it created; a checkout moved to another branch is not that worktree any more.
  const expected = recorded ?? environment.branchName;
  if (!git.detached && expected && git.branch !== expected) return { status: "changed", reason: `The checkout is on ${git.branch ?? "no branch"}, not ${expected}.` };
  return null;
}

const ignoredConfirm = "Ignored files in the checkout, such as dependencies, build output and local env files, are deleted with it.";
const teardownText = "bb first runs the repository's .bb-env-teardown.sh and stops every process whose working directory is inside the worktree, including your own shells, editors and servers.";
const providerText: Record<ProviderKind, string> = {
  "built-in": "The built-in Worktree provider then removes the checkout with git worktree remove --force, and deletes the branch bb created only when every commit is on a remote, a tag or its base, or squash-merged into its base; otherwise the branch stays. Branches you created are never deleted.",
  gt: "gt Worktrees then removes the checkout with git worktree remove without --force: if it has modified or untracked files it keeps the worktree and its branch and lists a gt pending decision. A branch gt created or fetched is deleted when the default branch contains its tip, the remote has the same tip, or its merged or closed pull request has this tip and the remote branch is gone; otherwise it stays or becomes a pending decision. Branches that existed before are never deleted.",
};

function environmentRow(environment: BbEnvironment, links: readonly EnvironmentLink[], git: GitState | undefined, state: BbState): Row {
  const path = environment.path!;
  const provider = providerKind(environment.environmentProviderId);
  const teardown = environment.lifecycle.teardown;
  const needsRecovery = teardown?.needsRecovery === true;
  const occupant = occupantOf(state.environments, path, environment.id);
  const base = environmentBlock(environment, provider, links, state)
    ?? (occupant ? { status: "unavailable" as const, reason: `bb environment ${occupant.environment.id} also uses ${occupant.path}, inside this worktree.` } : null);
  // Recover retries the same removal, so it gets the same safeguards.
  const safe = base ?? (provider ? checkoutBlock(environment, provider, git) : null);
  const branch = environment.branchName ?? "no branch";
  const held = environment.heldBy === "user";
  const notes: string[] = [];
  if (!links.length) notes.push("No thread runs in or links this worktree.");
  for (const link of links) notes.push(...threadNotes(link.thread));
  if (held) notes.push("You created this environment to keep it; removing it ends that hold. It is never selected in bulk.");
  if (environment.lifecycle.retireAt !== null) notes.push(`bb retires it at ${when(environment.lifecycle.retireAt)}.`);
  if (teardown?.message) notes.push(`Last removal attempt ${teardown.attempt}: ${teardown.message}`);
  if (git?.state === "dirty") notes.push(`${plural(git.files, "uncommitted or untracked file")}.`);
  if (git && git.state !== "unknown" && git.unmerged) notes.push("Has commits not merged into its base branch.");

  const fingerprint = canonicalJson({
    environmentId: environment.id, hostId: environment.hostId, path, managed: environment.managed,
    // Remove and Recover share this: the provider, the branch it recorded, bb's branch and the checkout's.
    provider: environment.environmentProviderId, providerInstance: environment.environmentProviderInstanceKey,
    recordedBranch: recordedBranch(environment), branchName: environment.branchName, checkoutBranch: git && git.state !== "unknown" ? git.branch : null,
    heldBy: environment.heldBy, phase: environment.lifecycle.phase, needsRecovery, additionalPaths: environment.additionalPaths.map(entry => entry.path).sort(),
    git: provider === "built-in" && git && git.state !== "unknown" ? { state: git.state, detached: git.detached, unmerged: git.unmerged } : null,
    links: links.map(link => [link.thread.id, link.relation, link.thread.archivedAt]).sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
  });
  const effects = (lead: string) => [
    lead, teardownText, provider ? providerText[provider] : "", ignoredConfirm,
    links.length ? `Linked threads keep their conversations: ${links.map(link => `${threadTitle(link.thread)} (${link.relation})`).join(", ")}.` : "No thread uses it.",
    "Removal finishes in the background, so the measured change can lag.",
  ].filter(Boolean).join(" ");
  const target = { environmentId: environment.id, hostId: environment.hostId };
  const offers = new Map<string, Offer>();
  const removeBlock = safe ?? (needsRecovery ? { status: "unavailable" as const, reason: "Its last removal failed and needs recovery; use Recover." } : null);
  offers.set("remove", {
    offer: offer("remove", "Remove worktree", removeBlock, ignoredConfirm),
    block: removeBlock,
    draft: () => ({
      title: `Remove worktree ${environment.name ?? branch}`,
      effects: effects(`Asks bb to remove worktree ${path} (branch ${branch}, environment ${environment.id}) now, as bb environment delete does.`),
      steps: [{ type: "server", action: "environment-delete", target, description: `bb SDK environments.delete({"environmentId":"${environment.id}"}), the call behind bb environment delete ${environment.id}` }],
      gain: measured(provider === "gt" ? "upTo" : "about"),
      measurePaths: [path], extraConfirm: ignoredConfirm, fingerprint,
    }),
  });
  if (needsRecovery) {
    const confirm = `I inspected the failed removal and no setup or teardown hook is still running. ${ignoredConfirm}`;
    offers.set("recover", {
      offer: offer("recover", "Recover failed removal", safe, confirm),
      block: safe,
      draft: () => ({
        title: `Recover removal of worktree ${environment.name ?? branch}`,
        effects: effects(`Acknowledges the failed removal of ${path} (environment ${environment.id}), as bb environment cleanup --recover does: marks interrupted hooks finished, resets the retry budget and retries the removal. bb refuses while any of your processes uses the folder.${teardown?.message ? ` Last failure: ${teardown.message}` : ""}`),
        steps: [{ type: "server", action: "environment-recover", target, description: `bb SDK environments.experimental_cleanup({"environmentId":"${environment.id}","recover":true}), the call behind bb environment cleanup ${environment.id} --recover` }],
        gain: measured("upTo"),
        measurePaths: [path], extraConfirm: confirm, fingerprint,
      }),
    });
  }
  const actions = [...offers.values()].map(entry => entry.offer);
  return {
    item: {
      id: itemId(source, environment.id), source, key: environment.id, group: held ? heldWorktreeGroup : worktreeGroup,
      label: environment.name ?? environment.branchName ?? path,
      detail: `${branch} · ${path}`,
      // Lead fills the bytes from the measured size; removal frees about that much (up to, under gt Worktrees).
      paths: [path], allocatedBytes: null, gain: { kind: provider === "gt" ? "upTo" : "about", bytes: null },
      provenance: [`bb environments on this machine (provider ${environment.environmentProviderId ?? "none"})`],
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

const branchFollowUp = (item: GtPending) => `Then gt Worktrees settles branch ${item.branch}: a branch it created or fetched is deleted when the default branch contains its tip, the remote has the same tip, or its merged or closed pull request has this tip and the remote branch is gone; otherwise it stays or becomes a new pending decision. No teardown hook runs and no process is stopped.`;

function gtActionText(item: GtPending, action: GtAction): { label: string; effects: string; extraConfirm: string | null } {
  const worktree = item.kind === "uncommitted-worktree";
  const subject = worktree ? `worktree ${item.worktreePath} and branch ${item.branch}` : `branch ${item.branch}`;
  const tip = item.branchOid ? ` if its tip is still ${item.branchOid}` : "";
  switch (action) {
    case "keep":
    case "dismiss":
      return { label: action === "keep" ? "Keep" : "Dismiss", effects: `Leaves ${subject} as they are and drops this decision from gt Worktrees' pending list.`, extraConfirm: null };
    case "delete":
      return worktree
        ? { label: "Remove worktree if clean", effects: `gt Worktrees runs git worktree remove without --force on ${item.worktreePath}; git refuses while modified or untracked files remain and the decision stays. Ignored files go with the checkout. ${branchFollowUp(item)}`, extraConfirm: ignoredConfirm }
        : { label: "Delete branch", effects: `gt Worktrees deletes local branch ${item.branch} in ${item.repoPath}${tip}, it is checked out nowhere and it is still on no remote.`, extraConfirm: `Commits on ${item.branch} exist only on this machine and become unreachable.` };
    case "force-delete":
      return worktree
        ? { label: "Remove worktree and discard changes", effects: `gt Worktrees runs git worktree remove --force on ${item.worktreePath}, discarding its modified, untracked and ignored files. ${branchFollowUp(item)}`, extraConfirm: `Modified, untracked and ignored files in ${item.worktreePath} are discarded permanently.` }
        : { label: "Delete branch anyway", effects: `gt Worktrees deletes local branch ${item.branch} in ${item.repoPath}${tip} and it is checked out nowhere, whatever its remote or pull request holds.`, extraConfirm: `Local commits on ${item.branch} that are not on its remote or pull request become unreachable.` };
  }
}

/** What blocks deleting a gt decision's worktree or branch now; Keep and Dismiss stay open. */
function gtDeleteBlock(item: GtPending, thread: BbThread | undefined, state: BbState, checkout: CheckoutState | undefined): Block | null {
  if (thread && thread.archivedAt === null) return { status: "unavailable", reason: `Thread ${threadTitle(thread)} is live again; decide after archiving it.` };
  if (thread && busyStatus(thread)) return { status: "busy", reason: `Thread ${threadTitle(thread)} is still ${busyStatus(thread)}.` };
  if (item.kind !== "uncommitted-worktree") return null;
  const occupant = occupantOf(state.environments, item.worktreePath);
  if (occupant) return { status: "changed", reason: `bb environment ${occupant.environment.id} now uses ${occupant.path}.` };
  if (!checkout || "error" in checkout) return { status: "unavailable", reason: `Could not confirm ${item.worktreePath} is still on branch ${item.branch}${checkout && "error" in checkout ? `: ${checkout.error}` : ""}.` };
  if (checkout.branch !== item.branch) return { status: "changed", reason: `${item.worktreePath} is now on ${checkout.branch ?? "no branch"}, not ${item.branch}.` };
  return null;
}

function gtRow(item: GtPending, state: BbState, checkout: CheckoutState | undefined, now: number): Row {
  const worktree = item.kind === "uncommitted-worktree";
  const thread = item.threadId ? state.threads.get(item.threadId) : undefined;
  const expired = item.expiresAt <= now ? { status: "changed" as const, reason: "This decision expired; gt Worktrees drops it." } : null;
  const deleteBlock = expired ?? gtDeleteBlock(item, thread, state, checkout);
  const notes = [
    item.reason,
    worktree ? `Scope: worktree ${item.worktreePath} and its branch ${item.branch} in ${item.repoPath}.` : `Scope: local branch ${item.branch} in ${item.repoPath} only; nothing on disk besides the ref.`,
    `Recorded ${when(item.createdAt)}; expires ${when(item.expiresAt)}.`,
  ];
  if (item.pullRequest?.url) notes.push(`Pull request: ${item.pullRequest.url}`);
  if (item.threadId && !thread) notes.push(`Thread ${item.threadId} no longer exists.`);
  if (thread) notes.push(...threadNotes(thread));
  const offers = new Map<string, Offer>();
  for (const action of item.actions) {
    const text = gtActionText(item, action);
    const deletes = action === "delete" || action === "force-delete";
    const block = deletes ? deleteBlock : expired;
    const fingerprint = canonicalJson({
      id: item.id, hostId: item.hostId, kind: item.kind, branch: item.branch, branchOid: item.branchOid, repoPath: item.repoPath,
      worktreePath: item.worktreePath, environmentId: item.environmentId, checkout: deletes && worktree && checkout && !("error" in checkout) ? checkout.branch : null,
    });
    offers.set(action, {
      offer: offer(action, text.label, block, text.extraConfirm),
      block,
      draft: () => ({
        title: `${text.label}: ${worktree ? item.worktreePath : item.branch}`,
        effects: text.effects,
        steps: [{ type: "server", action: "gt-resolve", target: { pendingId: item.id, action, hostId: item.hostId }, description: `gt-worktrees RPC resolvePendingItem(${JSON.stringify({ id: item.id, action })})` }],
        gain: worktree && deletes ? measured(action === "delete" ? "upTo" : "about") : () => ({ kind: "exact", bytes: 0 }),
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

/** A scope means a dry run or apply: git and checkouts are read fresh, not from bb's short cache. */
async function rows(ctx: ServerContext, state: BbState, scope?: Scope): Promise<Row[]> {
  const wanted = scope ? new Set(scope.keys) : null;
  const environments = state.environments.filter(environment => isWorktree(environment) && (!wanted || wanted.has(environment.id)));
  const pending = state.gt.items.filter(item => !wanted || wanted.has(gtKeyPrefix + item.id));
  const git = await readGit(ctx, environments.filter(environment => providerKind(environment.environmentProviderId) !== null).map(environment => environment.id), scope ? "fresh" : "list");
  const checkouts = new Map<string, CheckoutState>();
  for (const item of pending) if (item.kind === "uncommitted-worktree") checkouts.set(item.id, await checkoutBranch(ctx, item.worktreePath));
  return [
    ...environments.map(environment => environmentRow(environment, state.links.get(environment.id) ?? [], git.get(environment.id), state)),
    ...pending.map(item => gtRow(item, state, checkouts.get(item.id), ctx.now())),
  ];
}

function draftFor(row: Row, actionId: string): PlanResult {
  const entry = row.offers.get(actionId);
  if (!entry) return { ok: false, refusal: { itemId: row.item.id, actionId, status: "unsupported", reason: `${actionId} is not available for this item.` } };
  if (entry.block) return { ok: false, refusal: { itemId: row.item.id, actionId, ...entry.block } };
  const { gain, ...draft } = entry.draft();
  return { ok: true, operation: { ...draft, id: operationId(row.item.id, actionId), itemId: row.item.id, source, actionId, gain: gain(row.item) } };
}

/** Re-read bb now and re-derive the operation; it must match what was reviewed, on this machine. */
async function recheck(ctx: ServerContext, operation: Operation): Promise<string | null> {
  const state = await readState(ctx, true);
  const key = operation.itemId.slice(source.length + 1);
  const row = (await rows(ctx, state, { keys: [key] })).find(candidate => candidate.item.key === key);
  if (!row) return "It is no longer listed.";
  const fresh = draftFor(row, operation.actionId);
  if (!fresh.ok) return fresh.refusal.reason;
  if (fresh.operation.fingerprint !== operation.fingerprint || canonicalJson(fresh.operation.steps) !== canonicalJson(operation.steps)) return "It changed since the dry run.";
  for (const step of operation.steps) {
    if (step.type === "server" && step.target.hostId !== ctx.hostId) return `It belongs to machine ${step.target.hostId}, not ${ctx.hostId}.`;
  }
  return null;
}

export const worktreesSource: ServerSource = {
  id: source,
  async inventory(ctx, scope): Promise<SourceInventory> {
    const started = ctx.now();
    // One read per request: a scan's sources share it, a dry run's items share it.
    const state = await readState(ctx);
    const items = (await rows(ctx, state, scope)).map(row => row.item);
    const problems = [
      state.gt.error,
      state.threadsComplete ? null : "bb has more threads than Disk Sweep reads; removal is blocked because links may be missing.",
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
      const changed = await recheck(ctx, operation);
      if (changed) return { status: "skipped" as const, reason: changed, output: "" };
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
