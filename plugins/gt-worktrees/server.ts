import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { PluginEnvironmentProviderCreateContext, PluginEnvironmentProviderRestoreContext, PluginEnvironmentProviderRemoveContext, PluginEnvironmentProviderProgress } from "@get-bb/plugin-sdk/environment-provider";
import { z } from "zod";
import { providerId, inputsSchema, hostContract, hostSignals, pendingContract, pendingItemSchema, pendingSignalChannel,
  branchOriginSchema, type BranchOrigin, type PendingAction, type PendingItem, type PullRequest, type PullRequestState } from "./contract.ts";
import { parseResource, decideWorktree, decideBranch, branchOrigin, branchOriginOf, pullRequestStateFromStatus, pendingActions, pendingLifetimeMs, type Resource } from "./cleanup.ts";

type CreateContext = PluginEnvironmentProviderCreateContext<{ gitCheckout: true }, typeof inputsSchema>;
type Context = CreateContext | PluginEnvironmentProviderRestoreContext<{ gitCheckout: true }, typeof inputsSchema>;

const launchPrefix = "launch/";
const provenancePrefix = "provenance/";
const pendingPrefix = "pending/";
const bindingPrefix = "binding/";
/** How long one hourly sweep may spend re-checking pending branches. */
const sweepBudgetMs = 10 * 60 * 1000;
/** A create that is about to run gt: what it will make, so a retry or a removal finds the worktree gt places for `branch`. */
const launchSchema = z.object({
  createdWorktree: z.boolean(), branchOrigin: branchOriginSchema,
  branch: z.string(), repoPath: z.string(), hostId: z.string(), environmentId: z.string(), projectId: z.string(),
  /** Set for a selected extra repository: a retry or a removal leaves `repoPath` alone once it holds another repository. */
  repoIdentity: z.string().optional(),
}).strict();
/** What a destroyed environment made, for its restore: a kept branch bb created, or a kept worktree bb created. */
const provenanceSchema = z.object({ branch: z.string(), createdBranch: z.boolean(), branchOrigin: branchOriginSchema.optional(), worktreePath: z.string().nullable() }).strict();
/**
 * The machine and repository an environment's selected extra folder resolved to, by environment ID. BB drops the
 * resource once removal completes, so a restore reads this and refuses unless the folder still names that repository.
 */
const bindingSchema = z.object({ folderId: z.string(), hostId: z.string(), repoPath: z.string(), identity: z.string() }).strict();
/**
 * A resolved `repo` input: the folder ID, the real path of the repository's main checkout, its Git directory's on-disk
 * identity, and the project's shared folders, none of which is ever a thread's worktree.
 */
type Selection = { folderId: string; repoPath: string; identity: string; sharedPaths: string[] };
type Placement = { host: { id: string; name: string }; projectCheckout: { path: string } };
const unknownPullRequest: PullRequest = { state: "unknown", headOid: null, number: null, url: null, author: null };
/** Resource and pending-item fields for an origin; only `created` sets the older `createdBranch` flag. */
const originFields = (origin: BranchOrigin) => ({ createdBranch: origin === "created", branchOrigin: origin });
/** The repository identity field of a record; absent without a selected repository. */
const identityField = (identity: string | undefined) => identity === undefined ? {} : { repoIdentity: identity };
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
  async function pendingThread(threadId: string, environmentId: string) {
    try {
      const thread = threadId
        ? await bb.sdk.threads.get({ threadId })
        : (await bb.sdk.threads.list({ environmentId, archived: true, includeHidden: true, limit: 1 }))[0];
      return { threadId: thread?.id ?? threadId, threadTitle: thread?.title ?? null };
    } catch { return { threadId, threadTitle: null }; }
  }
  async function addPending(fields: Omit<PendingItem, "id" | "threadTitle" | "createdAt" | "expiresAt" | "actions">) {
    const id = `${fields.environmentId}:${fields.kind}`;
    const existing = await readRecord(pendingPrefix + id, pendingItemSchema);
    const createdAt = existing?.createdAt ?? Date.now();
    const item: PendingItem = { ...fields, id, ...await pendingThread(fields.threadId, fields.environmentId), createdAt,
      expiresAt: createdAt + pendingLifetimeMs, actions: pendingActions[fields.kind] };
    await kv.set(pendingPrefix + id, item);
    notifyPending();
    return item;
  }
  async function dropPending(ids: string[]) {
    for (const id of ids) await kv.delete(pendingPrefix + id);
    if (ids.length > 0) notifyPending();
  }
  /**
   * Unpublished branches are usually merged by pushing them straight to the default branch, so the hourly sweep
   * re-checks them. A branch is deleted only while it is still at the item's recorded tip, checked out nowhere,
   * contained in the default branch locally or on origin, and its pull request allows it by the retire rules; a gone branch drops its item.
   * Each run is time-bounded; items it does not reach wait for the next run.
   */
  let sweeping = false;
  async function settleMergedPending() {
    if (sweeping) return;
    sweeping = true;
    try {
      const deadline = Date.now() + sweepBudgetMs;
      const groups = new Map<string, PendingItem[]>();
      for (const item of await listPending()) {
        if (item.kind !== "unpublished-branch" || !item.branchOid || item.branchOrigin === "existing") continue;
        const key = JSON.stringify([item.hostId, item.repoPath, item.repoIdentity ?? null]);
        groups.set(key, [...groups.get(key) ?? [], item]);
      }
      const { githubLogin } = await settings.get();
      for (const items of groups.values()) {
        if (Date.now() > deadline) break;
        const { hostId, repoPath, repoIdentity } = items[0]!;
        const options: HostOptions = { hostId, timeoutMs: 120000 };
        try {
          const replaced = await replacedRepository(repoPath, repoIdentity, options);
          if (replaced) { bb.log.warn(`Not re-checking pending branches: ${replaced}`); continue; }
          const { merged, gone } = await client.call("mergedBranches", { repoPath, branches: items.map(item => ({ branch: item.branch, oid: item.branchOid! })) }, options);
          for (const item of items.filter(entry => gone.includes(entry.branch))) {
            await dropPending([item.id]);
            await kv.delete(provenancePrefix + item.environmentId);
          }
          for (const item of items.filter(entry => merged.includes(entry.branch))) {
            if (Date.now() > deadline) break;
            const resource: Resource = { version: 1, createdWorktree: true, ...originFields(item.branchOrigin), branch: item.branch,
              path: item.worktreePath, repoPath, ...identityField(repoIdentity), hostId, threadId: item.threadId };
            const pullRequest = await pullRequestInfo(null, resource, options, text => bb.log.info(text));
            const decision = decideBranch(item.branchOrigin, pullRequest,
              { local: true, oid: item.branchOid, checkedOut: false, remote: "absent", remoteOids: [], merged: true }, githubLogin);
            if (decision.action !== "delete" || decision.remote !== "merged") continue;
            // Re-check the default branch now, then the item: the user may have kept, restored or let it expire meanwhile.
            const branches = [{ branch: item.branch, oid: item.branchOid! }];
            if (!(await client.call("mergedBranches", { repoPath, branches }, options)).merged.includes(item.branch)) continue;
            const current = await readRecord(pendingPrefix + item.id, pendingItemSchema);
            if (!current || current.expiresAt <= Date.now() || current.branchOid !== item.branchOid) continue;
            // The default branch was just re-checked, so the delete itself makes no network call: unchanged tip, checked out nowhere.
            const deleted = await client.call("deleteBranch", { repoPath, branch: item.branch, oid: item.branchOid!, remote: "any" }, options);
            bb.log.info(deleted.message);
            if (!deleted.deleted) continue;
            await dropPending([item.id]);
            await kv.delete(provenancePrefix + item.environmentId);
          }
        } catch (error) {
          bb.log.warn(`Could not re-check pending branches in ${repoPath}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally { sweeping = false; }
  }
  // Listing stays cheap for the plugins that poll it; the hourly sweep does the remote checks.
  bb.background.schedule("expire-pending", "17 * * * *", settleMergedPending);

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
    const origin = branchOrigin(resource);
    const state = await client.call("branchState", { repoPath: resource.repoPath, branch: resource.branch, checkMerged: origin !== "existing" }, options);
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
      hostId: resource.hostId, repoPath: resource.repoPath, ...identityField(resource.repoIdentity), branch: resource.branch, worktreePath: resource.path,
      branchOid: state.oid, ...originFields(origin), reason: decision.reason,
      pullRequest: pullRequest.state === "none" || pullRequest.state === "unknown" ? null
        : { number: pullRequest.number, url: pullRequest.url, headOid: pullRequest.headOid, author: pullRequest.author } });
  }
  async function keepDirtyWorktree(target: Target, reason: string, log: Log) {
    const { resource } = target;
    await kv.set(provenancePrefix + target.environmentId, { branch: resource.branch, ...originFields(branchOrigin(resource)), worktreePath: resource.path });
    log(`${reason} It is listed in gt Worktrees' pending items.`);
    return addPending({ kind: "uncommitted-worktree", threadId: resource.threadId, projectId: target.projectId, environmentId: target.environmentId,
      hostId: resource.hostId, repoPath: resource.repoPath, ...identityField(resource.repoIdentity), branch: resource.branch, worktreePath: resource.path,
      branchOid: null, ...originFields(branchOrigin(resource)), reason, pullRequest: null });
  }
  /** Null while `repoPath` still holds the repository bb recorded, or nothing was recorded; otherwise why bb leaves it alone. */
  async function replacedRepository(repoPath: string, identity: string | undefined, options: HostOptions) {
    if (identity === undefined) return null;
    const current = await client.call("repositoryIdentity", { path: repoPath }, options);
    return current.identity === identity ? null
      : `the repository at ${repoPath} was ${current.identity ? "replaced" : "removed"} since bb recorded it, so nothing there was touched.`;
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
      const replaced = await replacedRepository(item.repoPath, item.repoIdentity, options);
      if (replaced) {
        await dropPending([id]);
        return { outcome: "refused" as const, message: `Kept everything: ${replaced}`, itemRemains: false, followUp: null };
      }
      if (item.kind === "uncommitted-worktree") {
        const removed = await client.call("removeWorktree", { repoPath: item.repoPath, path: item.worktreePath, force: action === "force-delete" }, options);
        if (!removed.removed) {
          return { outcome: "refused" as const, message: `${removed.message}${action === "delete" ? " Choose force delete to discard the changes." : ""}`, itemRemains: true, followUp: null };
        }
        await dropPending([id]);
        messages.push(removed.message);
        const resource: Resource = { version: 1, createdWorktree: true, ...originFields(item.branchOrigin), branch: item.branch,
          path: item.worktreePath, repoPath: item.repoPath, ...identityField(item.repoIdentity), hostId: item.hostId, threadId: item.threadId };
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

  /**
   * The Git repository the `repo` input selects: exactly the extra folder with that ID in this project's checkout on
   * this machine, verified on the machine as another repository's main checkout. Locate has no project, so there the
   * checkout must belong to exactly one project. Any doubt fails; nothing falls back to the project's checkout.
   */
  async function resolveSelection(repo: string, { host, projectCheckout }: Placement, projectId: string | null, signal?: AbortSignal): Promise<Selection> {
    const list = `bb project folder list ${projectId ?? "<project-id>"} --machine ${host.name} --json`;
    if (!repo.trim()) throw new Error(`The repo input is blank: name an extra folder ID from ${list}, or omit repo to use the project's checkout.`);
    const abort = signal ? { signal } : {};
    const sources = projectId
      ? (await bb.sdk.projects.get({ projectId, ...abort })).sources.filter(source => source.hostId === host.id).map(source => ({ ...source, projectId }))
      : (await bb.sdk.projects.list({ includePersonal: true, ...abort })).flatMap(project => project.sources
        .filter(source => source.hostId === host.id && source.path === projectCheckout.path).map(source => ({ ...source, projectId: project.id })));
    const source = sources[0];
    if (sources.length !== 1 || source?.path !== projectCheckout.path) {
      throw new Error(`Could not identify one project checkout at ${projectCheckout.path} on machine ${host.name}, so repo ${repo} cannot be resolved.`);
    }
    const configured = await bb.sdk.projects.sources.experimental_folders.list({ projectId: source.projectId, sourceId: source.id, ...abort });
    const folders = configured.filter(folder => folder.id === repo && folder.projectSourceId === source.id);
    if (folders.length !== 1) {
      throw new Error(folders.length === 0
        ? `repo ${repo} is not an extra folder ID of this project on machine ${host.name}; list them with ${list}.`
        : `repo ${repo} matches ${folders.length} extra folders of this project on machine ${host.name}.`);
    }
    const { repoPath, identity } = await client.call("inspectRepository", { path: folders[0]!.path, defaultPath: projectCheckout.path },
      { hostId: host.id, timeoutMs: 8000, ...abort });
    return { folderId: repo, repoPath, identity, sharedPaths: [projectCheckout.path, ...configured.map(folder => folder.path)] };
  }
  const selectionFor = (context: Placement & { inputs: { repo?: string | undefined }; project?: { id: string } }, signal?: AbortSignal) =>
    context.inputs.repo === undefined ? Promise.resolve(null) : resolveSelection(context.inputs.repo, context, context.project?.id ?? null, signal);
  /** Location inputs for the selected repository; without a selection, exactly the project's checkout as before. */
  const repositoryInputs = (selection: Selection | null, projectCheckout: { path: string }) =>
    selection ? { sourcePath: selection.repoPath, repoRoot: selection.repoPath, sharedPaths: selection.sharedPaths } : { sourcePath: projectCheckout.path };

  async function pathInUse(path: string, hostId: string, signal: AbortSignal, ...environmentIds: (string | undefined)[]) {
    const attached = await bb.sdk.environments.list({ hostId, path, signal, limit: 100 });
    return attached.some(environment => environment.status !== "destroyed" && !environmentIds.includes(environment.id));
  }

  async function create(context: Context) {
    const operationId = `${context.pathKey}:${context.attempt}`;
    const previous = "previous" in context ? context.previous?.environment : undefined;
    progress.set(operationId, context.report);
    const launchKey = launchPrefix + context.pathKey;
    let completed = false;
    try {
      const launch = await readRecord(launchKey, launchSchema);
      const branch = previous?.branchName || context.inputs.branch ||
        (previous ? null : launch?.branch ?? await context.branchName());
      if (!branch) return { status: "failed" as const, message: "No branch recorded for this worktree." };
      const { executable } = await settings.get();
      if (context.inputs.repo !== undefined) context.report.step(`Resolving extra folder ${context.inputs.repo}`);
      const selection = await selectionFor(context, context.signal);
      // A selected repository's environment is restored only into the repository it was bound to, on the same machine,
      // and a refusal changes nothing: its kept worktree, branch, records and pending items stay as they are.
      if (previous && selection) {
        const bound = await readRecord(bindingPrefix + previous.id, bindingSchema);
        if (!bound) {
          return { status: "failed" as const, message: `No repository was recorded for this environment's extra folder ${selection.folderId}, ` +
            "so it cannot be restored safely; nothing was changed. Start a new thread instead." };
        }
        if (bound.hostId !== context.host.id || bound.folderId !== selection.folderId || bound.repoPath !== selection.repoPath) {
          return { status: "failed" as const, message: `This environment's worktree was in ${bound.repoPath}` +
            `${bound.hostId === context.host.id ? "" : " on another machine"} (extra folder ${bound.folderId}), but extra folder ${selection.folderId} ` +
            `is now ${selection.repoPath} on this machine; nothing was restored or changed. Point the folder back at that repository, or start a new thread.` };
        }
        if (bound.identity !== selection.identity) {
          return { status: "failed" as const, message: `The repository at ${bound.repoPath} was replaced since this environment's worktree was made there; ` +
            "nothing was restored or changed. Start a new thread instead." };
        }
      }
      context.report.step("Resolving gt worktree");
      const options = { hostId: context.host.id, signal: context.signal, timeoutMs: 900000 };
      const plan = await client.call("plan", { ...repositoryInputs(selection, context.projectCheckout), branch, baseBranch: context.inputs.baseBranch,
        requireExisting: context.inputs.requireExisting ?? false, executable }, options);
      // An interrupted attempt made its worktree in another repository than the folder names now, or in one since replaced: removal
      // still cleans the first one up and leaves a replacement alone.
      if (selection && launch && (launch.repoPath !== plan.cwd || launch.repoIdentity !== selection.identity)) {
        return { status: "failed" as const, message: `An interrupted attempt created this environment's worktree in ${launch.repoPath}, ` +
          `but extra folder ${selection.folderId} is now ${launch.repoPath === plan.cwd ? "a replaced repository at " : ""}${plan.cwd}; ` +
          "nothing was created there. Archive the thread to clean up, or start a new one." };
      }
      if (previous && !plan.existing && !plan.reuseBranch && plan.remoteBranch !== "present") {
        return { status: "failed" as const, message: plan.remoteBranch === "unknown"
          ? `Branch ${branch} is not in this repository and a remote could not be checked; restore needs the branch to check it out again.`
          : `Branch ${branch} was deleted, locally and on the remote, so this thread's worktree cannot be restored.` };
      }
      // A create retried after a restart finds its own worktree; this record keeps what the first attempt made.
      if (!plan.existing) await kv.set(launchKey, {
        createdWorktree: true, branchOrigin: branchOriginOf(plan),
        branch, repoPath: plan.cwd, ...identityField(selection?.identity), hostId: context.host.id, environmentId: context.environment.id,
        projectId: context.environment.projectId,
      });
      context.report.step(plan.existing && !launch ? "Attaching existing gt worktree" : "Creating worktree with gt");
      const result = await client.call("create", { plan, operationId }, options);
      const made = plan.existing && launch?.branch === branch ? launch : result;
      const carried = previous ? await readRecord(provenancePrefix + previous.id, provenanceSchema) : null;
      const resource: Resource = {
        version: 1,
        // A worktree bb kept for its uncommitted changes is still bb's when the restore attaches it.
        createdWorktree: made.createdWorktree || (carried?.worktreePath === result.path),
        // A restore re-checks out the branch; it keeps the origin the first create recorded.
        ...originFields(made.branchOrigin === "existing" && carried?.branch === branch && plan.reuseBranch ? branchOrigin(carried) : made.branchOrigin),
        branch: result.branch, path: result.path, repoPath: result.repoPath, ...identityField(selection?.identity), hostId: context.host.id, threadId: "",
      };
      // A worktree bb made is bb's: claiming it runs the project's BB setup now and its teardown before removal. An attached
      // worktree stays the user's, like an adopted one in BB's Worktree provider. Only a worktree gt made for this create, or
      // for its interrupted first attempt, gets the source checkout's .worktreeinclude files; a kept one being restored has them.
      if (resource.createdWorktree) {
        if (made.createdWorktree) {
          try {
            const { messages } = await client.call("copyIncluded", { sourcePath: plan.sourcePath, path: result.path }, options);
            if (messages.length > 0) context.report.log(messages.join("\n"));
          } catch (error) {
            if (context.signal.aborted) throw error;
            context.report.log(`Skipped .worktreeinclude: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        await context.setup(result.path);
      }
      if (selection) {
        await kv.set(bindingPrefix + context.environment.id,
          { folderId: selection.folderId, hostId: context.host.id, repoPath: result.repoPath, identity: selection.identity });
      }
      if (previous) {
        await dropPending((await listPending()).filter(item => item.environmentId === previous.id).map(item => item.id));
        await kv.delete(provenancePrefix + previous.id);
        // A restore into the same environment keeps the binding it just wrote.
        if (selection && previous.id !== context.environment.id) await kv.delete(bindingPrefix + previous.id);
      }
      context.report.log(`gt worktree: ${result.path}\nBranch: ${result.branch}\n` +
        (selection ? `Repository: ${result.repoPath} (extra folder ${selection.folderId})\n` : "") +
        `Created by bb: worktree ${resource.createdWorktree ? "yes" : "no"}; branch origin: ${resource.branchOrigin}`);
      completed = true;
      return { status: "created" as const, path: result.path, ownsPath: resource.createdWorktree, resource,
        ...(plan.baseBranch ? { mergeBaseBranch: plan.baseBranch } : {}) };
    } catch (error) {
      if (context.signal.aborted) throw error;
      return { status: "failed" as const, message: error instanceof Error ? error.message : String(error) };
    } finally {
      progress.delete(operationId);
      if (completed) await kv.delete(launchKey).catch(() => {});
    }
  }

  async function recoverInterruptedLaunch(launchKey: string, signal: AbortSignal): Promise<Target | null> {
    const launch = await readRecord(launchKey, launchSchema);
    if (!launch?.createdWorktree) return null;
    const { branch, repoPath, repoIdentity, hostId, environmentId, projectId } = launch;
    if (await replacedRepository(repoPath, repoIdentity, { hostId, signal, timeoutMs: 10000 })) return null;
    // A cancelled gt call, or a claim BB refused, can leave a checkout behind before BB records a resource.
    const located = await client.call("locate", { sourcePath: repoPath, branch }, { hostId, signal, timeoutMs: 10000 });
    if (!located.path || await pathInUse(located.path, hostId, signal, environmentId)) return null;
    return { environmentId, projectId, resource: {
      version: 1, createdWorktree: true, ...originFields(launch.branchOrigin),
      branch, path: located.path, repoPath, ...identityField(repoIdentity), hostId, threadId: "",
    } };
  }

  async function remove(context: PluginEnvironmentProviderRemoveContext) {
    const launchKey = context.pathKey && launchPrefix + context.pathKey;
    const resource = parseResource(context.resource);
    const target = resource
      ? { resource, environmentId: context.environment?.id ?? context.pathKey, projectId: context.environment?.projectId ?? null }
      : launchKey ? await recoverInterruptedLaunch(launchKey, context.signal) : null;
    const result = await retire(context, target);
    if (launchKey && result.status === "removed") await kv.delete(launchKey);
    return result;
  }

  async function retire(context: PluginEnvironmentProviderRemoveContext, target: Target | null) {
    const resource = target?.resource;
    const log: Log = text => context.report.log(text);
    if (!target || !resource?.createdWorktree) {
      const decision = decideWorktree(resource ?? null, null);
      log(`Keeping gt worktree and branch on disk: ${decision.action === "keep" ? decision.reason : "nothing recorded"}.`);
      return { status: "removed" as const };
    }
    const options: HostOptions = { hostId: context.hostId ?? resource.hostId, signal: context.signal, timeoutMs: 300000 };
    const worktreeTarget = { repoPath: resource.repoPath, path: resource.path };
    let pullRequest = unknownPullRequest;
    try {
      const replaced = await replacedRepository(resource.repoPath, resource.repoIdentity, options);
      if (replaced) { log(`Keeping everything: ${replaced}`); return { status: "removed" as const }; }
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
    apiVersion: 2,
    id: providerId, displayName: "gt Worktree",
    description: "Create or reuse a worktree with gt. Worktrees bb created are removed after their threads are archived.",
    icon: "FolderGit", requires: { gitCheckout: true }, inputs: inputsSchema,
    policy: { retireGraceMs: 5 * 60 * 1000, pathKeys: "per-attempt" },
    // Only an existing worktree has a path before create: gt picks a new one's path when it makes it.
    async locate(context) {
      if (!context.inputs.branch) return null;
      const selection = await selectionFor(context);
      const result = await client.call("locate", { ...repositoryInputs(selection, context.projectCheckout), branch: context.inputs.branch },
        { hostId: context.host.id, timeoutMs: 10000 });
      return result.path ? { path: result.path, reuse: true } : null;
    },
    async validate(context) {
      if (context.inputs.requireExisting && !context.inputs.branch) {
        return { action: "refuse", message: "Name the existing branch to check out: \"Must already exist\" never creates one." };
      }
      try { await selectionFor(context); }
      catch (error) { return { action: "refuse", message: (error instanceof Error ? error.message : String(error)).slice(0, 500) }; }
      return { action: "accept" };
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
