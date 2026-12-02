import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { PluginEnvironmentProviderCreateContext, PluginEnvironmentProviderRestoreContext, PluginEnvironmentProviderRemoveContext, PluginEnvironmentProviderProgress } from "@get-bb/plugin-sdk/environment-provider";
import { z } from "zod";
import { providerId, inputsSchema, hostContract, hostSignals, pendingContract, pendingItemSchema, pendingSignalChannel,
  branchOriginSchema, type BranchOrigin, type PendingAction, type PendingItem, type PullRequest, type PullRequestState } from "./contract.ts";
import { parseResource, decideWorktree, decideBranch, branchOrigin, branchOriginOf, pullRequestStateFromStatus, pendingActions, pendingLifetimeMs, type Resource } from "./cleanup.ts";

type CreateContext = PluginEnvironmentProviderCreateContext<{ gitCheckout: true }, typeof inputsSchema>;
type Context = CreateContext | PluginEnvironmentProviderRestoreContext<{ gitCheckout: true }, typeof inputsSchema>;

const titleInstructionPattern = /^(?:please\s+)?(?:create|write|generate|provide)\s+(?:a\s+)?(?:concise\s+|short\s+|brief\s+)?(?:title|summary)\s+for\s+(?:the\s+)?(?:requested|following|given)\b/i;
const branchStopWords = new Set("a an and are as at be by for from goal in into is it of on or the this to with your".split(" "));

function sanitizeBranchSlug(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/-{2,}/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48).replace(/-+$/u, "");
}

function fallbackPromptSlug(value: string) {
  const text = value.trim();
  const truncated = /(?:\.{3}|…)$/.test(text);
  const tokens = text.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/gu, "").match(/[a-z0-9]+/gu) ?? [];
  if (truncated) tokens.pop();
  const meaningful = tokens.filter(token => !branchStopWords.has(token));
  const words = meaningful.length > 0 ? meaningful : tokens;
  let slug = "";
  for (const word of words) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > 48) break;
    slug = next;
  }
  return slug || words[0]?.slice(0, 48) || "";
}

function suggestedBranchNameForContext(context: CreateContext) {
  const title = context.thread.title;
  const fallback = context.thread.titleFallback;
  if (!title || !fallback || !titleInstructionPattern.test(title)) return context.suggestedBranchName;

  const titleSlug = sanitizeBranchSlug(title);
  const threadSuffix = `-${context.thread.id}`;
  if (!titleSlug || !context.suggestedBranchName.endsWith(threadSuffix)) return context.suggestedBranchName;

  const stem = context.suggestedBranchName.slice(0, -threadSuffix.length);
  if (!stem.endsWith(titleSlug)) return context.suggestedBranchName;

  const fallbackSlug = fallbackPromptSlug(fallback);
  return fallbackSlug ? `${stem.slice(0, -titleSlug.length)}${fallbackSlug}${threadSuffix}` : context.suggestedBranchName;
}

const launchPrefix = "launch/";
const provenancePrefix = "provenance/";
const pendingPrefix = "pending/";
const launchSchema = z.object({ path: z.string(), createdWorktree: z.boolean(), branchOrigin: branchOriginSchema }).strict();
/** What a destroyed environment made, for its restore: a kept branch bb created, or a kept worktree bb created. */
const provenanceSchema = z.object({ branch: z.string(), createdBranch: z.boolean(), branchOrigin: branchOriginSchema.optional(), worktreePath: z.string().nullable() }).strict();
const unknownPullRequest: PullRequest = { state: "unknown", headOid: null, number: null, url: null, author: null };
/** Resource and pending-item fields for an origin; only `created` sets the older `createdBranch` flag. */
const originFields = (origin: BranchOrigin) => ({ createdBranch: origin === "created", branchOrigin: origin });
type HostOptions = { hostId: string; signal?: AbortSignal; timeoutMs: number };
type Log = (text: string) => void;
type Target = { resource: Resource; environmentId: string; projectId: string | null };

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    executable: { type: "string", label: "gt executable", default: "gt" },
    githubLogin: { type: "string", label: "GitHub login for branch cleanup", default: "" },
  });
  const kv = bb.storage.kv;
  const client = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });
  const progress = new Map<string, PluginEnvironmentProviderProgress>();
  client.experimental_onSignal("progress", event => progress.get(event.payload.operationId)?.log(event.payload.text));
  async function readRecord<T>(key: string, schema: z.ZodType<T>) {
    const parsed = schema.safeParse(await kv.get(key));
    return parsed.success ? parsed.data : null;
  }

  // Pending items: cleanup decisions that wait for the user, persisted until resolved or expired.
  function notifyPending() {
    try { bb.realtime.publish(pendingSignalChannel, null); } catch { /* no connected clients to tell */ }
  }
  async function listPending(): Promise<PendingItem[]> {
    const items: PendingItem[] = [];
    let changed = false;
    for (const key of await kv.list(pendingPrefix)) {
      const item = await readRecord(key, pendingItemSchema);
      // An unanswered item expires into its default: keep everything.
      if (!item || item.expiresAt <= Date.now()) { await kv.delete(key); changed = true; continue; }
      items.push(item);
    }
    if (changed) notifyPending();
    return items.sort((left, right) => left.createdAt - right.createdAt);
  }
  async function threadTitle(threadId: string) {
    try { return (await bb.sdk.threads.get({ threadId })).title ?? null; } catch { return null; }
  }
  async function addPending(fields: Omit<PendingItem, "id" | "threadTitle" | "createdAt" | "expiresAt" | "actions">) {
    const id = `${fields.environmentId}:${fields.kind}`;
    const existing = await readRecord(pendingPrefix + id, pendingItemSchema);
    const createdAt = existing?.createdAt ?? Date.now();
    const item: PendingItem = { ...fields, id, threadTitle: await threadTitle(fields.threadId), createdAt,
      expiresAt: createdAt + pendingLifetimeMs, actions: pendingActions[fields.kind] };
    await kv.set(pendingPrefix + id, item);
    notifyPending();
    return item;
  }
  async function dropPending(ids: string[]) {
    for (const id of ids) await kv.delete(pendingPrefix + id);
    if (ids.length > 0) notifyPending();
  }
  bb.background.schedule("expire-pending", "17 * * * *", async () => { await listPending(); });

  /** PR state from bb's pull request plugin while the workspace exists; head commit and fallback from gh. */
  async function pullRequestInfo(environment: PluginEnvironmentProviderRemoveContext["environment"], resource: Resource, options: HostOptions, log: Log): Promise<PullRequest> {
    let state: PullRequestState | null = null;
    // bb's pull request plugin looks up the workspace's current branch, so ask it only while that is this branch.
    if (environment && environment.branchName === resource.branch) {
      try {
        const rows = await bb.sdk.plugins.callRpc({ pluginId: "bb--github-pr-status", method: "pullRequests",
          input: { keys: [environment.id] }, outputSchema: z.record(z.string(), z.unknown()), ...(options.signal ? { signal: options.signal } : {}) });
        state = pullRequestStateFromStatus(rows[environment.id], resource.branch);
      } catch (error) {
        if (options.signal?.aborted) throw error;
        log(`bb pull request status unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (state === "none") return { state, headOid: null, number: null, url: null, author: null };
    // Only gh reports the head commit and the author.
    const gh = await client.call("githubPullRequest", { repoPath: resource.repoPath, branch: resource.branch }, options);
    if (gh.state === "unknown") log(`gh could not read the pull request: ${gh.message}`);
    const details = { headOid: gh.headOid, number: gh.number, url: gh.url, author: gh.author };
    if (!state) return { state: gh.state, ...details };
    return gh.state === state ? { state, ...details } : { state, headOid: null, number: null, url: null, author: null };
  }

  /** After the worktree is gone: delete, keep, or record a decision for a branch this environment created or fetched. */
  async function settleBranch(target: Target, pullRequest: PullRequest, options: HostOptions, log: Log): Promise<PendingItem | null> {
    const { resource } = target;
    const provenanceKey = provenancePrefix + target.environmentId;
    const state = await client.call("branchState", { repoPath: resource.repoPath, branch: resource.branch }, options);
    const origin = branchOrigin(resource);
    const decision = decideBranch(origin, pullRequest, state, (await settings.get()).githubLogin);
    if (decision.action === "delete" && state.oid) {
      const deleted = await client.call("deleteBranch", { repoPath: resource.repoPath, branch: resource.branch, oid: state.oid, remote: decision.remote }, options);
      log(`${deleted.message}${deleted.deleted ? ` Reason: ${decision.reason}.` : ""}`);
      if (deleted.deleted) { await kv.delete(provenanceKey); return null; }
    } else if (decision.action === "keep") log(`Keeping branch ${resource.branch}: ${decision.reason}.`);
    if (origin !== "existing" && state.local) await kv.set(provenanceKey, { branch: resource.branch, ...originFields(origin), worktreePath: null });
    else await kv.delete(provenanceKey);
    if (decision.action !== "pending") return null;
    log(`Keeping branch ${resource.branch} until you decide in gt Worktrees' pending list: ${decision.reason}`);
    return addPending({ kind: decision.kind, threadId: resource.threadId, projectId: target.projectId, environmentId: target.environmentId,
      hostId: resource.hostId, repoPath: resource.repoPath, branch: resource.branch, worktreePath: resource.path,
      branchOid: state.oid, ...originFields(origin), reason: decision.reason,
      pullRequest: pullRequest.state === "none" || pullRequest.state === "unknown" ? null
        : { number: pullRequest.number, url: pullRequest.url, headOid: pullRequest.headOid, author: pullRequest.author } });
  }
  async function keepDirtyWorktree(target: Target, reason: string, log: Log) {
    const { resource } = target;
    await kv.set(provenancePrefix + target.environmentId, { branch: resource.branch, ...originFields(branchOrigin(resource)), worktreePath: resource.path });
    log(`${reason} It is listed in gt Worktrees' pending items.`);
    return addPending({ kind: "uncommitted-worktree", threadId: resource.threadId, projectId: target.projectId, environmentId: target.environmentId,
      hostId: resource.hostId, repoPath: resource.repoPath, branch: resource.branch, worktreePath: resource.path,
      branchOid: null, ...originFields(branchOrigin(resource)), reason, pullRequest: null });
  }

  async function resolvePending(id: string, action: PendingAction) {
    const item = await readRecord(pendingPrefix + id, pendingItemSchema);
    if (!item || item.expiresAt <= Date.now()) {
      if (item) await dropPending([id]);
      return { outcome: "refused" as const, message: "This item was already resolved or has expired.", itemRemains: false, followUp: null };
    }
    if (!item.actions.includes(action)) return { outcome: "refused" as const, message: `${action} is not available for this item.`, itemRemains: true, followUp: null };
    if (action === "keep" || action === "dismiss") {
      await dropPending([id]);
      return { outcome: "done" as const, message: item.kind === "uncommitted-worktree" ? `Kept ${item.worktreePath} and branch ${item.branch}.` : `Kept branch ${item.branch}.`, itemRemains: false, followUp: null };
    }
    const options: HostOptions = { hostId: item.hostId, timeoutMs: 300000 };
    const messages: string[] = [];
    try {
      if (item.kind === "uncommitted-worktree") {
        const removed = await client.call("removeWorktree", { repoPath: item.repoPath, path: item.worktreePath, force: action === "force-delete" }, options);
        if (!removed.removed) {
          return { outcome: "refused" as const, message: `${removed.message}${action === "delete" ? " Choose force delete to discard the changes." : ""}`, itemRemains: true, followUp: null };
        }
        await dropPending([id]);
        messages.push(removed.message);
        const resource: Resource = { version: 1, createdWorktree: true, ...originFields(item.branchOrigin), branch: item.branch,
          path: item.worktreePath, repoPath: item.repoPath, hostId: item.hostId, threadId: item.threadId };
        const target = { resource, environmentId: item.environmentId, projectId: item.projectId };
        // The environment is gone, so the pull request comes from gh.
        const pullRequest = item.branchOrigin !== "existing" ? await pullRequestInfo(null, resource, options, text => messages.push(text)) : unknownPullRequest;
        const followUp = await settleBranch(target, pullRequest, options, text => messages.push(text));
        return { outcome: "done" as const, message: messages.join(" "), itemRemains: false, followUp };
      }
      if (!item.branchOid) {
        await dropPending([id]);
        return { outcome: "refused" as const, message: `Kept branch ${item.branch}: its tip was not recorded.`, itemRemains: false, followUp: null };
      }
      // Re-checked at resolve time: unchanged tip, checked out nowhere; an unpublished branch must still be on no remote.
      const deleted = await client.call("deleteBranch", { repoPath: item.repoPath, branch: item.branch, oid: item.branchOid,
        remote: item.kind === "unpublished-branch" ? "absent" : "any" }, options);
      await dropPending([id]);
      if (deleted.deleted) await kv.delete(provenancePrefix + item.environmentId);
      return { outcome: deleted.deleted ? "done" as const : "refused" as const, message: deleted.message, itemRemains: false, followUp: null };
    } catch (error) {
      return { outcome: "refused" as const, message: error instanceof Error ? error.message : String(error), itemRemains: true, followUp: null };
    }
  }
  bb.rpc.register(pendingContract, {
    pendingItems: async () => ({ items: await listPending() }),
    resolvePendingItem: ({ id, action }) => resolvePending(id, action),
  }, {
    experimental_discoverable: true,
    experimental_description: "Worktrees and branches gt Worktrees kept after archive and waiting for your keep or delete decision.",
  });

  async function create(context: Context) {
    const operationId = `${context.pathKey}:${context.attempt}`;
    const executable = (await settings.get()).executable;
    const previous = "previous" in context ? context.previous?.environment : undefined;
    const previousBranch = previous?.branchName ?? undefined;
    const generatedBranch = "suggestedBranchName" in context
      ? `${suggestedBranchNameForContext(context)}-${createHash("sha256").update(context.pathKey).digest("hex").slice(0, 10)}`
      : undefined;
    const branch = previousBranch || context.inputs.branch || generatedBranch;
    if (!branch) return { status: "failed" as const, message: "No branch recorded for this worktree." };
    progress.set(operationId, context.report);
    const launchKey = launchPrefix + context.pathKey;
    try {
      context.report.step("Resolving gt worktree");
      const options = { hostId: context.host.id, signal: context.signal, timeoutMs: 900000 };
      const plan = await client.call("plan", { sourcePath: context.projectCheckout.path, branch, baseBranch: context.inputs.baseBranch,
        requireExisting: context.inputs.requireExisting ?? false, executable }, options);
      if (previous && !plan.existing && !plan.reuseBranch && plan.remoteBranch !== "present") {
        return { status: "failed" as const, message: plan.remoteBranch === "unknown"
          ? `Branch ${branch} is not in this repository and a remote could not be checked; restore needs the branch to check it out again.`
          : `Branch ${branch} was deleted, locally and on the remote, so this thread's worktree cannot be restored.` };
      }
      if (!await context.experimental_claimPath(plan.path)) return { status: "failed" as const, message: `${plan.path} is already claimed by another BB environment.` };
      // Avoid attaching a path already recorded under a different provider.
      const attached = await bb.sdk.environments.list({ hostId: context.host.id, path: plan.path });
      if (attached.some(environment => environment.status !== "destroyed" && environment.id !== previous?.id)) return { status: "failed" as const, message: "This worktree already has a BB environment; reuse that environment." };
      // A create retried after a restart finds its own worktree; this record keeps what the first attempt made.
      if (!plan.existing) await kv.set(launchKey, { path: plan.path, createdWorktree: true, branchOrigin: branchOriginOf(plan) });
      const launch = await readRecord(launchKey, launchSchema);
      context.report.step(plan.existing && !launch ? "Attaching existing gt worktree" : "Creating worktree with gt");
      const result = await client.call("create", { plan, operationId }, options);
      const made = launch?.path === result.path ? launch : result;
      const carried = previous ? await readRecord(provenancePrefix + previous.id, provenanceSchema) : null;
      const resource: Resource = {
        version: 1,
        // A worktree bb kept for its uncommitted changes is still bb's when the restore attaches it.
        createdWorktree: made.createdWorktree || (carried?.worktreePath === result.path),
        // A restore re-checks out the branch; it keeps the origin the first create recorded.
        ...originFields(made.branchOrigin === "existing" && carried?.branch === branch && plan.reuseBranch ? branchOrigin(carried) : made.branchOrigin),
        branch: result.branch, path: result.path, repoPath: result.repoPath, hostId: context.host.id, threadId: context.thread.id,
      };
      if (previous) {
        await dropPending((await listPending()).filter(item => item.environmentId === previous.id).map(item => item.id));
        await kv.delete(provenancePrefix + previous.id);
      }
      context.report.log(`gt worktree: ${result.path}\nBranch: ${result.branch}\n` +
        `Created by bb: worktree ${resource.createdWorktree ? "yes" : "no"}; branch origin: ${resource.branchOrigin}`);
      return { status: "created" as const, path: result.path, ownsPath: false, resource,
        ...(plan.baseBranch ? { mergeBaseBranch: plan.baseBranch } : {}) };
    } catch (error) {
      if (context.signal.aborted) throw error;
      return { status: "failed" as const, message: error instanceof Error ? error.message : String(error) };
    } finally {
      progress.delete(operationId);
      await kv.delete(launchKey).catch(() => {});
    }
  }

  async function remove(context: PluginEnvironmentProviderRemoveContext) {
    const resource = parseResource(context.resource);
    const log: Log = text => context.report.log(text);
    if (!resource || !resource.createdWorktree) {
      const decision = decideWorktree(resource, null);
      log(`Keeping gt worktree and branch on disk: ${decision.action === "keep" ? decision.reason : "nothing recorded"}.`);
      return { status: "removed" as const };
    }
    const options: HostOptions = { hostId: context.hostId ?? resource.hostId, signal: context.signal, timeoutMs: 300000 };
    const target: Target = { resource, environmentId: context.environment?.id ?? context.pathKey, projectId: context.environment?.projectId ?? null };
    const worktreeTarget = { repoPath: resource.repoPath, path: resource.path };
    let pullRequest = unknownPullRequest;
    try {
      const worktree = decideWorktree(resource, await client.call("inspectWorktree", worktreeTarget, options));
      if (worktree.action === "pending") { await keepDirtyWorktree(target, worktree.reason, log); return { status: "removed" as const }; }
      // Read the pull request while the workspace still exists for bb's pull request plugin.
      if (branchOrigin(resource) !== "existing") pullRequest = await pullRequestInfo(context.environment, resource, options, log);
      if (worktree.action === "keep") log(`Keeping ${resource.path}: ${worktree.reason}.`);
      if (worktree.action === "remove") {
        context.report.step("Removing gt worktree");
        const removed = await client.call("removeWorktree", { ...worktreeTarget, force: false }, options);
        if (!removed.removed) { await keepDirtyWorktree(target, `Kept the worktree and its branch: ${removed.message}`, log); return { status: "removed" as const }; }
        log(removed.message);
      }
    } catch (error) {
      if (context.signal.aborted) throw error;
      return { status: "failed" as const, message: error instanceof Error ? error.message : String(error) };
    }
    try { await settleBranch(target, pullRequest, options, log); }
    catch (error) {
      if (context.signal.aborted) throw error;
      log(`Keeping branch ${resource.branch}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { status: "removed" as const };
  }

  bb.experimental_environments.register({
    id: providerId, displayName: "gt Worktree",
    description: "Create or reuse a worktree with gt. Worktrees bb created are removed after their threads are archived.",
    icon: "FolderGit", requires: { gitCheckout: true }, inputs: inputsSchema,
    policy: { retireGraceMs: 5 * 60 * 1000, pathKeys: "per-attempt" },
    validate(context) {
      return context.inputs.requireExisting && !context.inputs.branch
        ? { action: "refuse", message: "Name the existing branch to check out: \"Must already exist\" never creates one." }
        : { action: "accept" };
    },
    async availability(context) {
      try {
        const result = await client.call("probe", { executable: (await settings.get()).executable }, { hostId: context.host.id, timeoutMs: 10000 });
        return result.available ? { status: "available" } : { status: "setup-required", message: result.message };
      } catch (error) { return { status: "unavailable", message: error instanceof Error ? error.message : String(error) }; }
    },
    create, restore: create, remove,
  });
}
