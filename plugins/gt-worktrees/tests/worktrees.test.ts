import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir, readFile, realpath, rename, symlink, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createFakePluginHost, experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../host.ts";
import plugin from "../server.ts";
import { run, parseWorktrees, remoteBranchState, summarizePullRequests } from "../worktrees.ts";
import { decideWorktree, decideBranch, branchOrigin, pullRequestStateFromStatus, type Resource } from "../cleanup.ts";
import type { BranchOrigin, BranchState, PendingItem, Plan, PullRequest, WorktreeState } from "../contract.ts";

// Throwaway repos never sign, whatever the developer's global git config says; child processes (including gt) inherit this.
const configured = Number(process.env.GIT_CONFIG_COUNT ?? 0);
Object.assign(process.env, {
  GIT_CONFIG_COUNT: String(configured + 2),
  [`GIT_CONFIG_KEY_${configured}`]: "commit.gpgsign", [`GIT_CONFIG_VALUE_${configured}`]: "false",
  [`GIT_CONFIG_KEY_${configured + 1}`]: "tag.gpgsign", [`GIT_CONFIG_VALUE_${configured + 1}`]: "false",
});

async function repository() {
  const root = await mkdtemp(join(tmpdir(), "bb-gt-test-"));
  await run("git", ["init", "-b", "main", root]);
  await run("git", ["-c", "user.name=BB Plugin Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "initial"], root);
  return root;
}

test("Git worktree list parsing handles spaces and locks", () => {
  assert.deepEqual(parseWorktrees("worktree /repo with spaces\0HEAD abc\0branch refs/heads/main\0\0worktree /repo/.worktrees/topic\0HEAD abc\0branch refs/heads/topic\0locked reason\0\0").map(e => [e.path, e.branch, e.locked]), [["/repo with spaces", "main", false], ["/repo/.worktrees/topic", "topic", true]]);
});

test("real gt creation, restore/retry and local branch reuse", async () => {
  const root = await repository();
  const harness = experimental_createHostEntryHarness(hostEntry);
  try {
    const baseCommit = (await git(root, "rev-parse", "HEAD")).trim();
    await git(root, "commit", "-q", "--allow-empty", "-m", "advance main");
    const input = { sourcePath: root, executable: "gt", branch: "test/topic", baseBranch: baseCommit };
    const probe = await harness.experimental_call("probe", { executable: "gt" });
    assert.equal(probe.available, true, probe.message);
    const plan = await harness.experimental_call("plan", input);
    assert.deepEqual([plan.existing, plan.path], [false, null]);
    const created = await harness.experimental_call("create", { plan, operationId: "test-create" });
    // gt chose the destination from its configuration.
    assert.equal(basename(created.path), "test-topic");
    assert.equal((await git(created.path, "rev-parse", "HEAD")).trim(), baseCommit);
    assert.equal((await run("git", ["branch", "--show-current"], created.path)).trim(), "test/topic");
    assert.equal((await run("git", ["branch", "--show-current"], root)).trim(), "main");
    // The retry skips gt completely, including post_create; even an unavailable executable works.
    const retry = await harness.experimental_call("create", { plan: { ...plan, executable: "/missing/gt" }, operationId: "test-retry" });
    assert.equal(retry.path, created.path);
    await run("git", ["worktree", "remove", created.path], root);
    const restorePlan = await harness.experimental_call("plan", input);
    assert.equal(restorePlan.reuseBranch, true);
    assert.equal((await harness.experimental_call("create", { plan: restorePlan, operationId: "test-restore" })).path, created.path);
    await run("git", ["worktree", "remove", created.path], root);
  } finally { await harness.experimental_dispose(); await rm(root, { recursive: true, force: true }); }
});

test("invalid names, existing directories, missing gt and cancellation", async () => {
  const root = await repository();
  const harness = experimental_createHostEntryHarness(hostEntry);
  const input = { sourcePath: root, executable: "gt", branch: "test/conflict", baseBranch: "main" };
  try {
    await assert.rejects(harness.experimental_call("plan", { ...input, branch: "-bad" }), /cannot begin/);
    await assert.rejects(harness.experimental_call("plan", { ...input, baseBranch: "-bad" }), /cannot begin/);
    await assert.rejects(harness.experimental_call("plan", { ...input, branch: "main" }), /main checkout/);
    await assert.rejects(harness.experimental_call("plan", { ...input, baseBranch: "no-such-ref" }), /exited/);
    const plan = await harness.experimental_call("plan", input);
    // gt refuses a destination that already holds files, and they stay.
    const destination = join(root, ".worktrees", "test-conflict");
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, "keep"), "preserve me");
    await assert.rejects(harness.experimental_call("create", { plan, operationId: "conflict" }), /exited/);
    assert.equal(await readFile(join(destination, "keep"), "utf8"), "preserve me");
    const probe = await harness.experimental_call("probe", { executable: "/missing/gt" });
    assert.equal(probe.available, false);
    const controller = new AbortController();
    const pending = run("sh", ["-c", "sleep 30"], root, controller.signal);
    setTimeout(() => controller.abort(new Error("test cancellation")), 30);
    await assert.rejects(pending, /test cancellation/);
  } finally { await harness.experimental_dispose(); await rm(root, { recursive: true, force: true }); }
});

const git = (cwd: string, ...args: string[]) => run("git", ["-c", "user.name=BB Plugin Test", "-c", "user.email=test@example.invalid", ...args], cwd);

/** A repository with a bare origin, plus a second clone that can publish branches the repository never fetched. */
async function repositoryWithOrigin() {
  const root = await mkdtemp(join(tmpdir(), "bb-gt-remote-test-"));
  const origin = join(root, "origin.git"), repo = join(root, "repo"), other = join(root, "other");
  await run("git", ["init", "-q", "--bare", "-b", "main", origin]);
  await run("git", ["init", "-q", "-b", "main", repo]);
  await git(repo, "commit", "-q", "--allow-empty", "-m", "initial");
  await git(repo, "remote", "add", "origin", origin);
  await git(repo, "push", "-q", "origin", "main");
  await run("git", ["clone", "-q", origin, other]);
  return { root, origin, repo, other };
}

test("branch provenance: new, local, remote-only, unreachable remote and attached worktrees", async () => {
  const { root, repo, other } = await repositoryWithOrigin();
  const harness = experimental_createHostEntryHarness(hostEntry);
  const make = async (branch: string, baseBranch = "") => {
    const plan = await harness.experimental_call("plan", { sourcePath: repo, executable: "gt", branch, baseBranch });
    return { plan, created: await harness.experimental_call("create", { plan, operationId: branch }) };
  };
  try {
    const fresh = await make("bb/fresh");
    assert.equal(fresh.plan.remoteBranch, "absent");
    assert.deepEqual([fresh.created.createdWorktree, fresh.created.branchOrigin], [true, "created"]);
    assert.equal(fresh.created.repoPath, fresh.plan.cwd);

    await git(repo, "branch", "local-topic");
    const local = await make("local-topic");
    assert.equal(local.plan.remoteBranch, null);
    assert.deepEqual([local.created.createdWorktree, local.created.branchOrigin], [true, "existing"]);

    // Published by another clone and never fetched here: gt fetches it and checks it out instead of branching.
    await git(other, "checkout", "-q", "-b", "remote-only");
    await git(other, "commit", "-q", "--allow-empty", "-m", "remote work");
    await git(other, "push", "-q", "origin", "remote-only");
    const remoteTip = (await git(other, "rev-parse", "HEAD")).trim();
    const remote = await make("remote-only", "main");
    assert.equal(remote.plan.remoteBranch, "present");
    assert.deepEqual([remote.created.createdWorktree, remote.created.branchOrigin], [true, "fetched"]);
    assert.equal((await git(remote.created.path, "rev-parse", "HEAD")).trim(), remoteTip);
    assert.equal((await git(remote.created.path, "rev-parse", "--abbrev-ref", "@{upstream}")).trim(), "origin/remote-only");

    // "Must already exist" accepts local and remote branches and refuses before anything is created.
    const required = (branch: string) => harness.experimental_call("plan", { sourcePath: repo, executable: "gt", branch, baseBranch: "", requireExisting: true });
    assert.equal((await required("local-topic")).existing, true);
    assert.equal((await required("bb/fresh")).existing, true);
    await git(other, "push", "-q", "origin", "main:review-me");
    const review = await required("review-me");
    assert.deepEqual([review.remoteBranch, review.requireExisting], ["present", true]);
    await assert.rejects(required("bb/typo"), /bb\/typo does not exist locally or on any remote; nothing was created/);
    // The recheck right before gt runs enforces it too.
    await git(other, "push", "-q", "origin", "--delete", "review-me");
    await git(repo, "fetch", "-q", "--prune", "origin");
    await assert.rejects(harness.experimental_call("create", { plan: review, operationId: "review" }), /does not exist locally or on any remote/);
    assert.equal((await git(repo, "branch", "--list", "review-me")).trim(), "");

    const attached = await make("bb/fresh");
    assert.equal(attached.plan.existing, true);
    assert.deepEqual([attached.created.createdWorktree, attached.created.branchOrigin], [false, "existing"]);

    // A remote that cannot be asked never counts as proof that the branch is new.
    await git(repo, "remote", "add", "broken", join(root, "missing.git"));
    assert.equal(await remoteBranchState(repo, "bb/offline"), "unknown");
    const offline = await make("bb/offline", "main");
    assert.equal(offline.plan.remoteBranch, "unknown");
    await assert.rejects(harness.experimental_call("plan", { sourcePath: repo, executable: "gt", branch: "bb/offline-2", baseBranch: "", requireExisting: true }), /a remote could not be checked/);
    assert.deepEqual([offline.created.createdWorktree, offline.created.branchOrigin], [true, "existing"]);
  } finally { await harness.experimental_dispose(); await rm(root, { recursive: true, force: true }); }
});

test("worktree removal keeps uncommitted work unless forced and branch deletion rechecks its guards", async () => {
  const { root, repo, other } = await repositoryWithOrigin();
  const harness = experimental_createHostEntryHarness(hostEntry);
  try {
    const plan = await harness.experimental_call("plan", { sourcePath: repo, executable: "gt", branch: "bb/work", baseBranch: "main" });
    const { path } = await harness.experimental_call("create", { plan, operationId: "work" });
    const target = { repoPath: plan.cwd, path };
    await writeFile(join(path, ".gitignore"), "build/\n");
    await git(path, "add", ".gitignore");
    await git(path, "commit", "-q", "-m", "ignore build output");
    await writeFile(join(path, "notes.txt"), "unsaved");
    const dirty = await harness.experimental_call("inspectWorktree", target);
    assert.deepEqual([dirty.registered, dirty.isMain, dirty.dirtyCount, dirty.dirty], [true, false, 1, ["notes.txt"]]);
    assert.deepEqual(await harness.experimental_call("removeWorktree", { ...target, force: false }), { removed: false, message: `${path} has uncommitted changes.` });
    await mkdir(join(path, "build"));
    await writeFile(join(path, "build", "artifact"), "ignored output goes with the worktree");
    await assert.rejects(harness.experimental_call("removeWorktree", { repoPath: plan.cwd, path: plan.cwd, force: true }), /main checkout/);
    assert.match((await harness.experimental_call("removeWorktree", { ...target, force: true })).message, /discarding 1 uncommitted file/);
    assert.deepEqual(await harness.experimental_call("removeWorktree", { ...target, force: false }), { removed: true, message: "Worktree already removed." });

    const branch = { repoPath: plan.cwd, branch: "bb/work" };
    const state = await harness.experimental_call("branchState", branch);
    assert.deepEqual([state.local, state.checkedOut, state.remote, state.remoteOids], [true, false, "absent", []]);
    const oid = state.oid!;
    assert.match((await harness.experimental_call("deleteBranch", { ...branch, oid: "0".repeat(40), remote: "any" })).message, /tip changed/);
    // Published with a different tip: neither "absent" nor "matches" deletes, and the remote is never touched.
    await git(other, "push", "-q", "origin", "main:bb/work");
    const published = await harness.experimental_call("branchState", branch);
    assert.deepEqual([published.remote, published.remoteOids.length, published.remoteOids.includes(oid)], ["present", 1, false]);
    assert.match((await harness.experimental_call("deleteBranch", { ...branch, oid, remote: "absent" })).message, /now exists on a remote/);
    assert.match((await harness.experimental_call("deleteBranch", { ...branch, oid, remote: "matches" })).message, /no remote has its tip/);
    // The same tip on the remote makes the local branch recoverable.
    await git(plan.cwd, "push", "-q", "--force", "origin", `bb/work:bb/work`);
    assert.equal((await harness.experimental_call("deleteBranch", { ...branch, oid, remote: "matches" })).deleted, true);
    assert.equal((await harness.experimental_call("branchState", branch)).local, false);
    assert.equal((await git(other, "ls-remote", "origin", "refs/heads/bb/work")).split("\t")[0], oid);

    // Force delete still refuses a branch checked out in another worktree.
    const busyPlan = await harness.experimental_call("plan", { sourcePath: repo, executable: "gt", branch: "bb/busy", baseBranch: "main" });
    await harness.experimental_call("create", { plan: busyPlan, operationId: "busy" });
    const busy = await harness.experimental_call("branchState", { repoPath: plan.cwd, branch: "bb/busy" });
    assert.match((await harness.experimental_call("deleteBranch", { repoPath: plan.cwd, branch: "bb/busy", oid: busy.oid!, remote: "any" })).message, /checked out/);

    // A paused rebase detaches HEAD but still owns the branch: Git refuses the delete and the branch stays.
    const busyPath = (await harness.experimental_call("locate", { sourcePath: repo, branch: "bb/busy" })).path!;
    await git(busyPath, "commit", "-q", "--allow-empty", "-m", "busy work");
    await assert.rejects(git(busyPath, "rebase", "-q", "--exec", "false", "HEAD~1"));
    const rebasing = await harness.experimental_call("branchState", { repoPath: plan.cwd, branch: "bb/busy" });
    assert.equal(rebasing.checkedOut, false);
    const kept = await harness.experimental_call("deleteBranch", { repoPath: plan.cwd, branch: "bb/busy", oid: rebasing.oid!, remote: "any" });
    assert.deepEqual([kept.deleted, kept.message.startsWith("Kept branch bb/busy: Git refused")], [false, true]);
    assert.equal((await harness.experimental_call("branchState", { repoPath: plan.cwd, branch: "bb/busy" })).oid, rebasing.oid);
  } finally { await harness.experimental_dispose(); await rm(root, { recursive: true, force: true }); }
});

const resource: Resource = { version: 1, createdWorktree: true, createdBranch: true, branch: "bb/topic",
  path: "/repo/.worktrees/bb-topic", repoPath: "/repo", hostId: "host-test", threadId: "thr_test" };
const tip = "a".repeat(40), prHead = "b".repeat(40), remoteTip = "c".repeat(40);
const cleanWorktree: WorktreeState = { registered: true, exists: true, isMain: false, dirtyCount: 0, dirty: [] };
const goneRemote: BranchState = { local: true, oid: tip, checkedOut: false, remote: "absent", remoteOids: [], merged: false };
const pr = (state: PullRequest["state"], headOid: string | null = null, author: string | null = null): PullRequest =>
  ({ state, headOid, number: state === "none" || state === "unknown" ? null : 7, url: null, author });

test("remove decision table", () => {
  assert.equal(decideWorktree(null, cleanWorktree).action, "keep");
  assert.equal(decideWorktree({ ...resource, createdWorktree: false }, cleanWorktree).action, "keep");
  assert.equal(decideWorktree(resource, cleanWorktree).action, "remove");
  assert.equal(decideWorktree(resource, { ...cleanWorktree, exists: false }).action, "remove");
  assert.equal(decideWorktree(resource, { ...cleanWorktree, registered: false, exists: false }).action, "gone");
  assert.equal(decideWorktree(resource, { ...cleanWorktree, registered: false }).action, "keep");
  assert.equal(decideWorktree(resource, { ...cleanWorktree, isMain: true }).action, "keep");
  const dirty = decideWorktree(resource, { ...cleanWorktree, dirtyCount: 22, dirty: ["a.rs", "b.rs"] });
  assert.equal(dirty.action, "pending");
  assert.match(dirty.action === "pending" ? dirty.reason : "", /uncommitted changes \(a\.rs, b\.rs, and 20 more\)/);

  const sameTip: Partial<BranchState> = { remote: "present", remoteOids: [tip] };
  const otherTip: Partial<BranchState> = { remote: "present", remoteOids: [remoteTip] };
  const rows: [BranchOrigin, PullRequest, Partial<BranchState>, string][] = [
    ["existing", pr("merged", tip), {}, "keep"],
    ["existing", pr("open", null, "someone"), sameTip, "keep"],
    ["existing", pr("none"), {}, "keep"],
    ["created", pr("none"), { local: false, oid: null }, "keep"],
    ["created", pr("merged", tip), { checkedOut: true }, "keep"],
    ["created", pr("unknown"), {}, "keep"],
    // Open PRs: the user's own are kept; someone else's go only when the local copy equals the remote.
    ["created", pr("open", null, "developer"), sameTip, "keep"],
    ["fetched", pr("open", null, "Developer"), sameTip, "keep"],
    ["fetched", pr("open", null, null), sameTip, "keep"],
    ["fetched", pr("open", null, "someone"), sameTip, "delete:matches"],
    ["created", pr("open", null, "someone"), sameTip, "delete:matches"],
    ["fetched", pr("open", null, "someone"), otherTip, "pending:branch-differs-from-remote"],
    ["fetched", pr("open", null, "someone"), {}, "keep"],
    ["fetched", pr("open", null, "someone"), { remote: "unknown" }, "keep"],
    ["created", pr("none"), sameTip, "delete:matches"],
    ["fetched", pr("none"), sameTip, "delete:matches"],
    ["created", pr("merged", tip), { remote: "present", remoteOids: [remoteTip, tip] }, "delete:matches"],
    ["created", pr("none"), otherTip, "pending:branch-differs-from-remote"],
    ["fetched", pr("closed", tip), otherTip, "pending:branch-differs-from-remote"],
    ["created", pr("none"), { remote: "unknown" }, "keep"],
    ["created", pr("merged", tip), {}, "delete:absent"],
    ["fetched", pr("merged", tip), {}, "delete:absent"],
    ["created", pr("closed", tip), {}, "delete:absent"],
    ["created", pr("merged", prHead), {}, "pending:branch-differs-from-pull-request"],
    ["fetched", pr("merged", prHead), {}, "pending:branch-differs-from-pull-request"],
    ["created", pr("closed"), {}, "pending:branch-differs-from-pull-request"],
    // Contained in the default branch, locally or on origin: nothing is lost, except an open PR is still kept.
    ["created", pr("none"), { merged: true }, "delete:merged"],
    ["fetched", pr("closed", prHead), { merged: true, remote: "unknown" }, "delete:merged"],
    ["created", pr("open", null, "developer"), { merged: true }, "keep"],
    ["created", pr("unknown"), { merged: true }, "keep"],
    // Origin unreachable: still unpublished.
    ["created", pr("none"), { merged: null }, "pending:unpublished-branch"],
    ["existing", pr("none"), { merged: true }, "keep"],
    ["created", pr("none"), {}, "pending:unpublished-branch"],
    ["fetched", pr("none"), {}, "pending:unpublished-branch"],
  ];
  for (const [origin, pullRequest, stateChange, expected] of rows) {
    const decision = decideBranch(origin, pullRequest, { ...goneRemote, ...stateChange }, " Developer ");
    const label = decision.action === "delete" ? `delete:${decision.remote}` : decision.action === "pending" ? `pending:${decision.kind}` : decision.action;
    assert.equal(label, expected, JSON.stringify([origin, pullRequest, stateChange]));
  }
  assert.equal(decideBranch("fetched", pr("open", null, "someone"), { ...goneRemote, ...sameTip }, "").action, "keep");
  assert.equal(branchOrigin({ createdBranch: true }), "created");
  assert.equal(branchOrigin({ createdBranch: false }), "existing");
  assert.equal(branchOrigin({ createdBranch: false, branchOrigin: "fetched" }), "fetched");

  const row = (state: string, headRefName = "bb/topic") => ({ outcome: "available", pullRequest: { number: 1, state, headRefName } });
  assert.equal(pullRequestStateFromStatus({ outcome: "absent" }, "bb/topic"), "none");
  assert.equal(pullRequestStateFromStatus(row("draft"), "bb/topic"), "open");
  assert.equal(pullRequestStateFromStatus(row("merged"), "bb/topic"), "merged");
  assert.equal(pullRequestStateFromStatus(row("merged", "other"), "bb/topic"), null);
  assert.equal(pullRequestStateFromStatus({ outcome: "unavailable", message: "offline" }, "bb/topic"), null);
  assert.equal(pullRequestStateFromStatus(undefined, "bb/topic"), null);
  assert.deepEqual(summarizePullRequests([]), { state: "none", headOid: null, number: null, url: null, author: null });
  assert.deepEqual(summarizePullRequests([{ state: "CLOSED", headRefOid: "old", number: 1 }, { state: "MERGED", headRefOid: prHead, number: 2, url: "u" }]),
    { state: "merged", headOid: prHead, number: 2, url: "u", author: null });
  assert.equal(summarizePullRequests([{ state: "MERGED" }, { state: "OPEN" }]).state, "open");
});

type Answer = unknown | ((input: Record<string, unknown>) => unknown);
function fakeProvider(answers: Record<string, Answer> = {}, options: { plan?: Partial<Plan>; created?: object; pullRequestRow?: unknown; githubLogin?: string;
  /** Answers every host call, such as the real host entry against a throwaway repository. */
  host?: (method: string, input: unknown) => Promise<unknown>; projects?: object } = {}) {
  const calls: string[] = [];
  const inputs: { method: string; input: Record<string, unknown> }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "gt-worktrees", experimental_hostEntry: true,
    settings: { githubLogin: options.githubLogin ?? "" },
    sdk: {
      environments: { list: async () => [] },
      threads: { get: async () => ({ id: "thr_test", title: "Throwaway thread" }) as never, list: async () => [] },
      plugins: { callRpc: async () => { calls.push("pullRequests"); return { env_test: options.pullRequestRow ?? { outcome: "absent" } }; } },
      ...(options.projects ? { projects: options.projects } : {}),
    },
    experimental_callHostRpc: async ({ method, input }) => {
      calls.push(method);
      inputs.push({ method, input: input as Record<string, unknown> });
      if (options.host) return options.host(method, input);
      if (method === "locate") return { cwd: options.plan?.cwd ?? "/repo", path: options.plan?.existing ? options.plan.path ?? "/repo/.worktrees/topic" : null };
      if (method === "plan") return { ...(input as object), cwd: "/repo", path: options.plan?.existing ? "/repo/.worktrees/topic" : null, existing: false, reuseBranch: false, remoteBranch: "absent", ...options.plan };
      if (method === "create") return { path: "/repo/.worktrees/topic", branch: (input as { plan: { branch: string } }).plan.branch, output: "", repoPath: "/repo", createdWorktree: true, branchOrigin: "created", ...options.created };
      if (method in answers) { const answer = answers[method]; return typeof answer === "function" ? answer(input as Record<string, unknown>) : answer; }
      throw new Error(`Unexpected method ${method}`);
    },
  });
  plugin(bb);
  const pending = async () => ((await harness.callRpc("pendingItems", null)) as { items: PendingItem[] }).items;
  const resolve = (id: string, action: string) => harness.callRpc("resolvePendingItem", { id, action }) as Promise<{ outcome: string; message: string; itemRemains: boolean; followUp: PendingItem | null }>;
  return { bb, calls, inputs, harness, pending, resolve, provider: harness.registrations.environmentProviders.get("gt-worktree")! };
}
const report = { step() {}, log() {} };
const removeContext = (resourceValue: unknown) => ({
  environment: { id: "env_test", branchName: "bb/topic", projectId: "proj_test" }, hostId: "host-test", path: resource.path,
  pathKey: "attempt-test", resource: resourceValue, attempt: 1, report, signal: new AbortController().signal,
}) as never;
const createContext = (calls: string[] = []) => ({
  projectCheckout: { path: "/repo" }, host: { id: "host-test" },
  environment: { id: "env_new", projectId: "proj_test", name: null },
  inputs: { branch: "topic", baseBranch: "main" },
  branchName: async () => { calls.push("branchName"); return "bb/test"; },
  setup: async () => { calls.push("setup"); },
  pathKey: "attempt-test", attempt: 1, signal: new AbortController().signal, report,
});
const restoreContext = () => ({
  ...createContext(),
  inputs: { branch: "", baseBranch: "" }, pathKey: "restore-test", attempt: 2, signal: new AbortController().signal, report,
  previous: { environment: { id: "env_test", branchName: "bb/topic" }, resource: null },
}) as never;
const noPullRequest = { state: "none", headOid: null, number: null, url: null, author: null, message: "" };
const removal: Record<string, Answer> = {
  inspectWorktree: cleanWorktree, removeWorktree: { removed: true, message: "Removed worktree." }, branchState: goneRemote,
  deleteBranch: { deleted: true, message: "Deleted branch." }, githubPullRequest: noPullRequest,
};
const merged = { outcome: "available", pullRequest: { number: 7, state: "merged", headRefName: "bb/topic" } };
const openRow = { ...merged, pullRequest: { ...merged.pullRequest, state: "open" } };

test("provider resolves the final branch, claims gt's worktree for BB setup and keeps legacy workspaces", async () => {
  const { bb, calls, inputs, harness, provider, pending } = fakeProvider();
  try {
    assert.equal(provider.policy.retireGraceMs, 300000);
    assert.equal(provider.policy.pathKeys, "per-attempt");
    const context = createContext(calls);
    assert.equal(provider.apiVersion, 2);
    // A new worktree has no path until gt makes it.
    assert.equal(await provider.locate!(context as never), null);
    const automatic = { ...context, inputs: { branch: "", baseBranch: "main" } };
    assert.equal(await provider.locate!(automatic as never), null);
    const result = await provider.create(automatic as never);
    assert.equal(result.status, "created");
    assert.equal("ownsPath" in result && result.ownsPath, true);
    assert.deepEqual("resource" in result && result.resource, { version: 1, createdWorktree: true, createdBranch: true, branchOrigin: "created",
      branch: "bb/test", path: "/repo/.worktrees/topic", repoPath: "/repo", hostId: "host-test", threadId: "" });
    // .worktreeinclude files are copied before setup; the fake host refuses the copy, which never fails the create.
    assert.deepEqual(calls, ["locate", "branchName", "plan", "create", "copyIncluded", "setup"]);
    assert.deepEqual(inputs.find(call => call.method === "plan")?.input,
      { branch: "bb/test", baseBranch: "main", executable: "gt", requireExisting: false, sourcePath: "/repo" });
    // A claim BB refuses fails the create and keeps the launch record, so removal can still find what gt made.
    const refused = { ...context, setup: async () => { throw new Error("Workspace path is already claimed by another provisioning."); } };
    const failure = await provider.create(refused as never);
    assert.equal(failure.status, "failed");
    assert.equal((await bb.storage.kv.get("launch/attempt-test") as { branch: string }).branch, "topic");
    calls.length = 0;
    assert.deepEqual(await provider.remove({ report } as never), { status: "removed" });
    // The refused launch's removal looks up the branch's worktree; finding none, it keeps everything.
    assert.deepEqual(await provider.remove(removeContext(null)), { status: "removed" });
    assert.deepEqual(await provider.remove(removeContext({ ...resource, createdWorktree: false })), { status: "removed" });
    assert.deepEqual(calls, ["locate"]);
    assert.deepEqual(await pending(), []);
    // Without a repo input nothing looks up project folders.
    assert.deepEqual(harness.sdk.calls.filter(call => call.path.startsWith("projects")), []);
    const scan = await experimental_scanPublicSdkOnly(new URL("..", import.meta.url).pathname, { allow: [/@get-bb\/plugin-sdk\/environment-provider$/, /^react$/] });
    assert.deepEqual(scan.violations, []);
    assert.deepEqual(scan.privateDependencies, []);
  } finally { await harness.lifecycle.dispose(); }
});

test("a create retried after a restart keeps the first attempt's provenance", async () => {
  // The interrupted attempt made the worktree, so the retry plans an attach and the host reports nothing created.
  const { bb, harness, provider, pending } = fakeProvider(removal, {
    plan: { existing: true, reuseBranch: true, remoteBranch: null }, created: { createdWorktree: false, branchOrigin: "existing" } });
  try {
    const launch = { createdWorktree: true, branchOrigin: "created", branch: "topic", repoPath: "/repo", hostId: "host-test", environmentId: "env_new", projectId: "proj_test" };
    await bb.storage.kv.set("launch/attempt-test", launch);
    assert.deepEqual(await provider.locate!(createContext() as never), { path: "/repo/.worktrees/topic", reuse: true });
    const retried = await provider.create(createContext() as never);
    assert.deepEqual("resource" in retried && retried.resource, { ...resource, branchOrigin: "created", branch: "topic", path: "/repo/.worktrees/topic", threadId: "" });
    assert.equal(await bb.storage.kv.get("launch/attempt-test"), undefined);
    const attached = await provider.create(createContext() as never);
    assert.equal("resource" in attached && (attached.resource as Resource).createdWorktree, false);

    // Cancellation after the checkout was made still lets BB retire it without a create result.
    await bb.storage.kv.set("launch/attempt-test", launch);
    const cancelled = { ...removeContext(null) as object, environment: null, path: null } as never;
    assert.deepEqual(await provider.remove(cancelled), { status: "removed" });
    assert.equal(await bb.storage.kv.get("launch/attempt-test"), undefined);
    assert.deepEqual((await pending()).map(item => [item.environmentId, item.threadId, item.kind]),
      [["env_new", "", "unpublished-branch"]]);
  } finally { await harness.lifecycle.dispose(); }
});

test("removal deletes, keeps, or records a pending decision per the table", async () => {
  const cases: [string, Parameters<typeof fakeProvider>, unknown, string[], string | null][] = [
    ["merged PR at this tip, remote gone", [{ ...removal, githubPullRequest: { ...noPullRequest, state: "merged", headOid: tip, number: 7 } }, { pullRequestRow: merged }], resource,
      ["inspectWorktree", "pullRequests", "githubPullRequest", "removeWorktree", "branchState", "deleteBranch"], null],
    ["merged PR, local has more commits", [{ ...removal, githubPullRequest: { ...noPullRequest, state: "merged", headOid: prHead, number: 7 } }, { pullRequestRow: merged }], resource,
      ["inspectWorktree", "pullRequests", "githubPullRequest", "removeWorktree", "branchState"], "branch-differs-from-pull-request"],
    ["remote has the same tip", [{ ...removal, branchState: { ...goneRemote, remote: "present", remoteOids: [tip] } }], resource,
      ["inspectWorktree", "pullRequests", "removeWorktree", "branchState", "deleteBranch"], null],
    ["remote has another tip", [{ ...removal, branchState: { ...goneRemote, remote: "present", remoteOids: [remoteTip] } }], resource,
      ["inspectWorktree", "pullRequests", "removeWorktree", "branchState"], "branch-differs-from-remote"],
    ["your open PR", [{ ...removal, githubPullRequest: { ...noPullRequest, state: "open", number: 7, author: "developer" }, branchState: { ...goneRemote, remote: "present", remoteOids: [tip] } }, { pullRequestRow: openRow, githubLogin: "developer" }], resource,
      ["inspectWorktree", "pullRequests", "githubPullRequest", "removeWorktree", "branchState"], null],
    ["someone else's open PR, remote has the same tip", [{ ...removal, githubPullRequest: { ...noPullRequest, state: "open", number: 7, author: "reviewee" }, branchState: { ...goneRemote, remote: "present", remoteOids: [tip] } }, { pullRequestRow: openRow, githubLogin: "developer" }], { ...resource, createdBranch: false, branchOrigin: "fetched" },
      ["inspectWorktree", "pullRequests", "githubPullRequest", "removeWorktree", "branchState", "deleteBranch"], null],
    ["someone else's open PR, local has review commits", [{ ...removal, githubPullRequest: { ...noPullRequest, state: "open", number: 7, author: "reviewee" }, branchState: { ...goneRemote, remote: "present", remoteOids: [remoteTip] } }, { pullRequestRow: openRow, githubLogin: "developer" }], { ...resource, createdBranch: false, branchOrigin: "fetched" },
      ["inspectWorktree", "pullRequests", "githubPullRequest", "removeWorktree", "branchState"], "branch-differs-from-remote"],
    ["fetched branch, merged PR at this tip", [{ ...removal, githubPullRequest: { ...noPullRequest, state: "merged", headOid: tip, number: 7, author: "reviewee" } }, { pullRequestRow: merged }], { ...resource, createdBranch: false, branchOrigin: "fetched" },
      ["inspectWorktree", "pullRequests", "githubPullRequest", "removeWorktree", "branchState", "deleteBranch"], null],
    ["pre-existing local branch is never touched", [{ ...removal, branchState: { ...goneRemote, remote: "present", remoteOids: [tip] } }, { pullRequestRow: merged }], { ...resource, createdBranch: false, branchOrigin: "existing" },
      ["inspectWorktree", "removeWorktree", "branchState"], null],
    ["no PR, not on a remote", [removal], resource, ["inspectWorktree", "pullRequests", "removeWorktree", "branchState"], "unpublished-branch"],
    ["bb PR status unavailable falls back to gh", [{ ...removal, githubPullRequest: { ...noPullRequest, state: "closed", headOid: tip } }, { pullRequestRow: { outcome: "unavailable", message: "offline" } }], resource,
      ["inspectWorktree", "pullRequests", "githubPullRequest", "removeWorktree", "branchState", "deleteBranch"], null],
    ["existing branch is never touched", [removal, { pullRequestRow: merged }], { ...resource, createdBranch: false }, ["inspectWorktree", "removeWorktree", "branchState"], null],
  ];
  for (const [name, args, resourceValue, expected, kind] of cases) {
    const { calls, inputs, harness, provider, pending } = fakeProvider(...args);
    try {
      assert.deepEqual(await provider.remove(removeContext(resourceValue)), { status: "removed" }, name);
      assert.deepEqual(calls, expected, name);
      const deletion = inputs.find(call => call.method === "deleteBranch");
      if (deletion) assert.equal(deletion.input.remote, name.includes("same tip") ? "matches" : "absent", name);
      assert.deepEqual((await pending()).map(item => item.kind), kind ? [kind] : [], name);
    } finally { await harness.lifecycle.dispose(); }
  }
});

test("pending branch decisions resolve with guards, persist across reloads and expire into keep", async () => {
  const first = fakeProvider(removal);
  const { inputs } = first;
  let { harness, provider } = first;
  const pending = async () => ((await harness.callRpc("pendingItems", null)) as { items: PendingItem[] }).items;
  const resolve = (id: string, action: string) => harness.callRpc("resolvePendingItem", { id, action }) as Promise<{ outcome: string; itemRemains: boolean }>;
  try {
    await provider.remove(removeContext(resource));
    let [item] = await pending();
    assert.deepEqual({ ...item!, createdAt: 0, expiresAt: 0 }, {
      id: "env_test:unpublished-branch", kind: "unpublished-branch", threadId: "thr_test", threadTitle: "Throwaway thread",
      projectId: "proj_test", environmentId: "env_test", hostId: "host-test", repoPath: "/repo", branch: "bb/topic",
      worktreePath: resource.path, branchOid: tip, createdBranch: true, branchOrigin: "created", pullRequest: null,
      reason: "The branch has no pull request and is on no remote.", createdAt: 0, expiresAt: 0, actions: ["keep", "delete", "dismiss"] });
    assert.equal(item!.expiresAt - item!.createdAt, 7 * 24 * 60 * 60 * 1000);
    const reloaded = await harness.lifecycle.reload(plugin);
    harness = reloaded.harness;
    provider = harness.registrations.environmentProviders.get("gt-worktree")!;
    assert.deepEqual((await pending()).map(entry => entry.id), [item!.id]);
    assert.equal((await resolve(item!.id, "force-delete")).outcome, "refused");
    const deleted = await resolve(item!.id, "delete");
    assert.deepEqual([deleted.outcome, deleted.itemRemains], ["done", false]);
    assert.deepEqual(inputs.filter(call => call.method === "deleteBranch").map(call => call.input), [{ repoPath: "/repo", branch: "bb/topic", oid: tip, remote: "absent" }]);
    assert.deepEqual(await pending(), []);
    assert.equal((await resolve(item!.id, "delete")).itemRemains, false);

    await provider.remove(removeContext(resource));
    [item] = await pending();
    assert.equal((await resolve(item!.id, "keep")).outcome, "done");
    assert.deepEqual(await pending(), []);
    await provider.remove(removeContext(resource));
    [item] = await pending();
    await reloaded.bb.storage.kv.set(`pending/${item!.id}`, { ...item!, expiresAt: Date.now() - 1 });
    assert.deepEqual(await pending(), []);
  } finally { await harness.lifecycle.dispose(); }
});

test("a resolve guard that fails keeps the branch and drops the stale item; differing branches force delete", async () => {
  const stale = fakeProvider({ ...removal, deleteBranch: { deleted: false, message: "Kept branch bb/topic: its tip changed since the decision." } });
  try {
    await stale.provider.remove(removeContext(resource));
    const [item] = await stale.pending();
    assert.deepEqual(await stale.resolve(item!.id, "delete"),
      { outcome: "refused", message: "Kept branch bb/topic: its tip changed since the decision.", itemRemains: false, followUp: null });
    assert.deepEqual(await stale.pending(), []);
  } finally { await stale.harness.lifecycle.dispose(); }
  const differs = fakeProvider({ ...removal, branchState: { ...goneRemote, remote: "present", remoteOids: [remoteTip] } });
  try {
    await differs.provider.remove(removeContext(resource));
    const [item] = await differs.pending();
    assert.deepEqual(item!.actions, ["keep", "force-delete", "dismiss"]);
    assert.equal((await differs.resolve(item!.id, "delete")).outcome, "refused");
    assert.equal((await differs.resolve(item!.id, "force-delete")).outcome, "done");
    assert.deepEqual(differs.inputs.filter(call => call.method === "deleteBranch").map(call => call.input.remote), ["any"]);
  } finally { await differs.harness.lifecycle.dispose(); }
});

test("a dirty worktree is kept and listed; deleting it later settles its branch", async () => {
  const { calls, inputs, harness, provider, pending, resolve } = fakeProvider({
    ...removal,
    inspectWorktree: { ...cleanWorktree, dirtyCount: 1, dirty: ["notes.txt"] },
    removeWorktree: (input: Record<string, unknown>) => !input.force
      ? { removed: false, message: `${resource.path} has uncommitted changes.` } : { removed: true, message: "Removed worktree." },
  });
  try {
    assert.deepEqual(await provider.remove(removeContext(resource)), { status: "removed" });
    assert.deepEqual(calls, ["inspectWorktree"]);
    const [item] = await pending();
    assert.deepEqual([item!.kind, item!.worktreePath, item!.branchOid, item!.actions], ["uncommitted-worktree", resource.path, null, ["keep", "delete", "force-delete", "dismiss"]]);
    assert.match(item!.reason, /uncommitted changes \(notes\.txt\)/);
    const refused = await resolve(item!.id, "delete");
    assert.deepEqual([refused.outcome, refused.itemRemains], ["refused", true]);
    assert.match(refused.message, /force delete/);
    const forced = await resolve(item!.id, "force-delete");
    assert.deepEqual([forced.outcome, forced.followUp?.kind], ["done", "unpublished-branch"]);
    assert.deepEqual(inputs.filter(call => call.method === "removeWorktree").map(call => call.input.force), [false, true]);
    // The environment is gone, so the branch's pull request comes from gh.
    assert.ok(calls.includes("githubPullRequest"));
    assert.deepEqual((await pending()).map(entry => entry.kind), ["unpublished-branch"]);
  } finally { await harness.lifecycle.dispose(); }
});

test("restore fails when the branch is gone, keeps bb's provenance and clears the environment's pending items", async () => {
  const gone = fakeProvider();
  try {
    const failed = await gone.provider.restore!(restoreContext());
    assert.equal(failed.status, "failed");
    assert.match(failed.status === "failed" ? failed.message : "", /Branch bb\/topic was deleted, locally and on the remote/);
    assert.deepEqual(gone.calls, ["plan"]);
  } finally { await gone.harness.lifecycle.dispose(); }
  const kept = fakeProvider(removal, { plan: { reuseBranch: true, remoteBranch: null }, created: { branchOrigin: "existing" } });
  try {
    await kept.provider.remove(removeContext(resource));
    assert.equal((await kept.pending()).length, 1);
    const restored = await kept.provider.restore!(restoreContext());
    assert.equal(restored.status, "created");
    const made = "resource" in restored ? restored.resource as Resource : null;
    assert.deepEqual([made?.createdWorktree, made?.createdBranch], [true, true]);
    assert.deepEqual(await kept.pending(), []);
    assert.equal(await kept.bb.storage.kv.get("provenance/env_test"), undefined);
  } finally { await kept.harness.lifecycle.dispose(); }
  // Restoring onto a worktree bb kept for its changes attaches it, and it remains bb's worktree.
  const dirty = fakeProvider({ ...removal, inspectWorktree: { ...cleanWorktree, dirtyCount: 1, dirty: ["notes.txt"] } },
    { plan: { existing: true, reuseBranch: true, remoteBranch: null, path: resource.path },
      created: { path: resource.path, createdWorktree: false, branchOrigin: "existing" } });
  try {
    await dirty.provider.remove(removeContext(resource));
    const restored = await dirty.provider.restore!(restoreContext());
    const made = "resource" in restored ? restored.resource as Resource : null;
    assert.deepEqual([made?.createdWorktree, made?.createdBranch], [true, true]);
  } finally { await dirty.harness.lifecycle.dispose(); }
  const remote = fakeProvider({}, { plan: { remoteBranch: "present" }, created: { branchOrigin: "fetched" } });
  try {
    const restored = await remote.provider.restore!(restoreContext());
    const made = "resource" in restored ? restored.resource as Resource : null;
    assert.deepEqual([made?.createdBranch, made?.branchOrigin], [false, "fetched"]);
  } finally { await remote.harness.lifecycle.dispose(); }
});

test("\"Must already exist\" needs a branch name and a refused plan creates nothing", async () => {
  const { calls, inputs, harness, provider } = fakeProvider({}, {});
  try {
    const validate = (value: object) => provider.validate!({ inputs: { branch: "", baseBranch: "", requireExisting: false, ...value } } as never);
    assert.deepEqual(await validate({}), { action: "accept" });
    assert.deepEqual(await validate({ branch: "review-me", requireExisting: true }), { action: "accept" });
    const refused = await validate({ requireExisting: true });
    assert.equal(refused.action, "refuse");
    await provider.create({ ...createContext(calls), inputs: { branch: "review-me", baseBranch: "", requireExisting: true } } as never);
    assert.equal(inputs.find(call => call.method === "plan")?.input.requireExisting, true);
  } finally { await harness.lifecycle.dispose(); }
  const missing = createFakePluginHost({ pluginId: "gt-worktrees", experimental_hostEntry: true,
    sdk: { environments: { list: async () => [] } },
    experimental_callHostRpc: async ({ method }) => {
      if (method === "plan") throw new Error("Branch review-me does not exist locally or on any remote; nothing was created because the branch must already exist.");
      throw new Error(`Unexpected method ${method}`);
    } });
  try {
    plugin(missing.bb);
    const claims: string[] = [];
    const result = await missing.harness.registrations.environmentProviders.get("gt-worktree")!.create(
      { ...createContext(claims), inputs: { branch: "review-me", baseBranch: "", requireExisting: true } } as never);
    assert.equal(result.status, "failed");
    assert.match(result.status === "failed" ? result.message : "", /does not exist locally or on any remote; nothing was created/);
    assert.deepEqual(claims, []);
  } finally { await missing.harness.lifecycle.dispose(); }
});

/** The plugin against the real host entry and a repository with an origin, with a commit on a branch bb created. */
async function mergedBranchSetup() {
  const { root, repo, other } = await repositoryWithOrigin();
  const host = experimental_createHostEntryHarness(hostEntry);
  const hooks: { beforeHost?: (method: string) => Promise<void> } = {};
  const fake = fakeProvider({}, { host: async (method, input) => {
    await hooks.beforeHost?.(method);
    // gh cannot read a throwaway repository: report no pull request.
    return method === "githubPullRequest" ? noPullRequest : host.experimental_call(method as never, input as never);
  } });
  const plan = await host.experimental_call("plan", { sourcePath: repo, executable: "gt", branch: "bb/topic", baseBranch: "" });
  const created = await host.experimental_call("create", { plan, operationId: "topic" });
  await git(created.path, "commit", "-q", "--allow-empty", "-m", "topic work");
  const retire = () => fake.provider.remove(removeContext({ ...resource, branchOrigin: "created", path: created.path, repoPath: created.repoPath }));
  const localBranch = async () => (await git(repo, "branch", "--list", "bb/topic")).trim();
  const dispose = async () => { await fake.harness.lifecycle.dispose(); await host.experimental_dispose(); await rm(root, { recursive: true, force: true }); };
  return { repo, other, created, fake, hooks, retire, localBranch, dispose };
}

test("a branch fast-forwarded into origin's default branch is deleted on retire", async () => {
  const { other, created, fake, retire, localBranch, dispose } = await mergedBranchSetup();
  try {
    // Merged by pushing straight to main, which then moves on in another clone, so the plugin fetches the new tip.
    await git(created.path, "push", "-q", "origin", "bb/topic:main");
    await git(other, "pull", "-q", "--ff-only", "origin", "main");
    await git(other, "commit", "-q", "--allow-empty", "-m", "later work");
    await git(other, "push", "-q", "origin", "main");
    assert.deepEqual(await retire(), { status: "removed" });
    assert.equal(await localBranch(), "");
    assert.deepEqual(await fake.pending(), []);
  } finally { await dispose(); }
});

test("a branch merged into the local default branch only is deleted on retire", async () => {
  const { repo, retire, localBranch, fake, dispose } = await mergedBranchSetup();
  try {
    // A coordinator merges the lane into main in the main checkout and never pushes it.
    await git(repo, "merge", "-q", "--no-ff", "-m", "merge lane", "bb/topic");
    assert.deepEqual(await retire(), { status: "removed" });
    assert.equal(await localBranch(), "");
    assert.deepEqual(await fake.pending(), []);
  } finally { await dispose(); }
});

test("the hourly sweep deletes an unpublished branch once origin's default branch contains it", async () => {
  const { repo, fake, hooks, retire, localBranch, dispose } = await mergedBranchSetup();
  try {
    await retire();
    const [item] = await fake.pending();
    assert.equal(item!.kind, "unpublished-branch");
    await fake.harness.runSchedule("expire-pending");
    assert.deepEqual((await fake.pending()).map(entry => entry.id), [item!.id]);
    await git(repo, "push", "-q", "origin", "bb/topic:main");

    // A branch moved away from the recorded tip is kept, even onto a merged commit.
    await git(repo, "branch", "-f", "bb/topic", "main");
    await fake.harness.runSchedule("expire-pending");
    assert.deepEqual((await fake.pending()).map(entry => entry.id), [item!.id]);
    await git(repo, "branch", "-f", "bb/topic", item!.branchOid!);

    // Keep chosen while the sweep re-checks origin right before deleting: the branch stays.
    let checks = 0;
    hooks.beforeHost = async method => { if (method === "mergedBranches" && ++checks === 2) await fake.resolve(item!.id, "keep"); };
    await fake.harness.runSchedule("expire-pending");
    hooks.beforeHost = undefined;
    assert.deepEqual(await fake.pending(), []);
    assert.equal(await localBranch(), "bb/topic");

    await fake.bb.storage.kv.set(`pending/${item!.id}`, item);
    await fake.harness.runSchedule("expire-pending");
    assert.deepEqual(await fake.pending(), []);
    assert.equal(await localBranch(), "");
  } finally { await dispose(); }
});

/** A project checkout and an extra repository with a file on its main branch, plus look-alike folders that must be refused. */
async function extraRepositorySetup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "bb-gt-extra-test-")));
  const project = join(root, "project"), extra = join(root, "extra");
  for (const repo of [project, extra]) {
    await run("git", ["init", "-q", "-b", "main", repo]);
    await git(repo, "commit", "-q", "--allow-empty", "-m", "initial");
  }
  await writeFile(join(extra, "extra.txt"), "from the extra repository\n");
  await git(extra, "add", "extra.txt");
  await git(extra, "commit", "-q", "-m", "extra file");
  await mkdir(join(extra, "sub"));
  await git(project, "worktree", "add", "-q", "-b", "side", join(root, "project-side"));
  await git(extra, "worktree", "add", "-q", "-b", "linked", join(root, "extra-linked"));
  // An ordinary worktree of the extra repository, shared with every thread only through a link to it.
  await git(extra, "worktree", "add", "-q", "-b", "aliased", join(root, "extra-aliased"));
  await symlink(join(root, "extra-aliased"), join(root, "aliased-link"));
  await symlink(project, join(root, "project-link"));
  const folders: Record<string, string> = { fold_extra: extra, fold_sub: join(extra, "sub"), fold_alias: join(root, "project-side"),
    fold_linked: join(root, "extra-linked"), fold_link: join(root, "project-link"), fold_missing: join(root, "missing"),
    fold_aliased: join(root, "aliased-link") };
  const state = { folders, extraProjects: 0 };
  const source = (projectId: string, path: string) => ({ id: `src_${projectId}`, hostId: "host-test", path, projectId, isDefault: true, type: "local_path" });
  const projects = {
    get: async ({ projectId }: { projectId: string }) => ({ id: projectId, name: projectId, sources: [source(projectId, projectId === "proj_test" ? project : join(root, "other"))] }),
    list: async () => [{ id: "proj_test", sources: [source("proj_test", project)] },
      ...Array.from({ length: state.extraProjects }, (_, index) => ({ id: `proj_copy${index}`, sources: [source(`proj_copy${index}`, project)] }))],
    sources: { experimental_folders: { list: async ({ sourceId }: { sourceId: string }) => sourceId !== "src_proj_test" ? []
      : Object.entries(state.folders).map(([id, path]) => ({ id, path, projectSourceId: sourceId, createdAt: 0 })) } },
  };
  const host = experimental_createHostEntryHarness(hostEntry);
  const fake = fakeProvider({}, { projects, host: async (method, input) =>
    method === "githubPullRequest" ? noPullRequest : host.experimental_call(method as never, input as never) });
  const context = (inputs: object, environmentId = "env_extra") => ({ ...createContext(), project: { id: "proj_test", name: "Test project" },
    projectCheckout: { path: project, ownsPath: false }, host: { id: "host-test", name: "test-machine" },
    environment: { id: environmentId, projectId: "proj_test", name: null }, pathKey: `key-${environmentId}`,
    inputs: { branch: "bb/same", baseBranch: "", requireExisting: false, ...inputs } });
  // BB gives locate no project.
  const locating = (inputs: object) => { const { host, projectCheckout, inputs: value } = context(inputs); return { host, projectCheckout, inputs: value } as never; };
  const worktrees = async (repo: string) => parseWorktrees(await git(repo, "worktree", "list", "--porcelain", "-z")).map(entry => entry.path);
  const dispose = async () => { await fake.harness.lifecycle.dispose(); await host.experimental_dispose(); await rm(root, { recursive: true, force: true }); };
  return { root, project, extra, state, host, fake, context, locating, worktrees, dispose };
}
const created = (result: Awaited<ReturnType<ReturnType<typeof fakeProvider>["provider"]["create"]>>) => {
  assert.equal(result.status, "created", result.status === "failed" ? result.message : "");
  return result as Extract<typeof result, { status: "created" }> & { resource: Resource };
};

test("an extra folder must be the main checkout of another repository", async () => {
  const { root, project, extra, host, dispose } = await extraRepositorySetup();
  try {
    const inspect = (path: string) => host.experimental_call("inspectRepository", { path, defaultPath: project });
    const inspected = await inspect(extra);
    assert.deepEqual([inspected.repoPath, /^\d+:\d+:\d+$/.test(inspected.identity)], [extra, true]);
    await assert.rejects(inspect(join(extra, "sub")), /is a subdirectory of the Git repository/);
    await assert.rejects(inspect(join(root, "extra-linked")), /is a linked worktree, submodule or separate-git-dir checkout/);
    await assert.rejects(inspect(join(root, "project-side")), /is a linked worktree/);
    await assert.rejects(inspect(join(root, "project-link")), /is a symbolic link/);
    await assert.rejects(inspect(project), /is the project's own repository/);
    await assert.rejects(inspect(join(root, "missing")), /does not exist/);
    await mkdir(join(root, "plain"));
    await assert.rejects(inspect(join(root, "plain")), /is not in a Git repository/);
  } finally { await dispose(); }
});

test("repo selects an extra folder's repository for its own gt worktree; without it the project checkout is used", async () => {
  const { project, extra, state, fake, context, locating, worktrees, dispose } = await extraRepositorySetup();
  const { provider, harness, inputs } = fake;
  try {
    // The same branch name in both repositories: each gets its own worktree.
    const plain = created(await provider.create(context({}, "env_plain") as never));
    assert.equal((await git(plain.path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim(), join(project, ".git"));
    assert.deepEqual(harness.sdk.calls.filter(call => call.path.startsWith("projects")), []);
    assert.equal(inputs.find(call => call.method === "plan")?.input.repoRoot, undefined);

    assert.deepEqual(await provider.validate!(context({ repo: "fold_extra" }) as never), { action: "accept" });
    const selected = created(await provider.create(context({ repo: "fold_extra" }) as never));
    assert.notEqual(selected.path, plain.path);
    assert.equal((await git(selected.path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim(), join(extra, ".git"));
    assert.equal(await readFile(join(selected.path, "extra.txt"), "utf8"), "from the extra repository\n");
    assert.equal((await git(selected.path, "branch", "--show-current")).trim(), "bb/same");
    assert.deepEqual([selected.ownsPath, selected.resource.repoPath, selected.resource.branchOrigin], [true, extra, "created"]);
    // Neither shared checkout changed branch or gained files, and the project repository gained no worktree.
    for (const repo of [project, extra]) {
      assert.equal((await git(repo, "branch", "--show-current")).trim(), "main");
      assert.equal((await git(repo, "status", "--porcelain")).trim(), "");
    }
    assert.deepEqual((await worktrees(project)).length, 3);
    assert.ok((await worktrees(extra)).includes(selected.path));
    // An existing isolated worktree inside the selected repository is located, so a thread can join its environment, and attached.
    assert.deepEqual(await provider.locate!(locating({ repo: "fold_extra" })), { path: selected.path, reuse: true });
    const attached = created(await provider.create(context({ repo: "fold_extra" }, "env_attach") as never));
    assert.deepEqual([attached.path, attached.ownsPath, attached.resource.repoPath], [selected.path, false, extra]);
    // A worktree that is itself one of the project's shared folders, directly or through a link, is never located or attached.
    for (const [branch, shared] of [["linked", "extra-linked"], ["aliased", "aliased-link"]]) {
      await assert.rejects(Promise.resolve(provider.locate!(locating({ repo: "fold_extra", branch }))), new RegExp(`shared folder .*${shared}`));
    }

    // Invalid selections refuse clearly and create nothing anywhere: no fallback to the project checkout.
    const before = [await worktrees(project), await worktrees(extra)];
    const refusals: [object, RegExp][] = [
      [{ repo: "" }, /repo input is blank/], [{ repo: "  " }, /repo input is blank/], [{ repo: "fold_nope" }, /not an extra folder ID of this project on machine test-machine/],
      [{ repo: " fold_extra" }, /not an extra folder ID/], [{ repo: "fold_sub" }, /subdirectory/], [{ repo: "fold_alias" }, /linked worktree/],
      [{ repo: "fold_linked" }, /linked worktree/], [{ repo: "fold_link" }, /symbolic link/], [{ repo: "fold_missing" }, /does not exist/],
      [{ repo: "fold_extra", branch: "main" }, /shared checkout/], [{ repo: "fold_extra", branch: "linked" }, /shared folder .*extra-linked/],
      [{ repo: "fold_extra", branch: "aliased" }, /shared folder .*aliased-link/],
    ];
    for (const [value, message] of refusals) {
      const decision = await provider.validate!(context(value) as never);
      if (!("branch" in value)) assert.match(decision.action === "refuse" ? decision.message : "accepted", message, JSON.stringify(value));
      const result = await provider.create(context({ branch: "bb/refused", ...value }) as never);
      assert.match(result.status === "failed" ? result.message : "created", message, JSON.stringify(value));
    }
    const elsewhere = (overrides: object) => ({ ...context({ repo: "fold_extra" }), ...overrides }) as never;
    for (const wrong of [elsewhere({ host: { id: "host-other", name: "other-machine" } }), elsewhere({ project: { id: "proj_other" } })]) {
      assert.match((await provider.create(wrong) as { message: string }).message, /Could not identify one project checkout/);
    }
    assert.deepEqual([await worktrees(project), await worktrees(extra)], before);
    assert.equal((await git(extra, "branch", "--list", "bb/refused")).trim(), "");

    // Locate has no project: two projects sharing this checkout make the folder ambiguous.
    state.extraProjects = 1;
    await assert.rejects(Promise.resolve(provider.locate!(locating({ repo: "fold_extra" }))), /Could not identify one project checkout/);
  } finally { await dispose(); }
});

test(".worktreeinclude files reach a worktree bb created before setup, never an attached one or over existing files", async () => {
  const { extra, host, fake, context, dispose } = await extraRepositorySetup();
  try {
    // Untracked include file, an ignored directory, an untracked file, a negated one and a symlink, all from the source checkout.
    await writeFile(join(extra, ".git", "info", "exclude"), ".worktreeinclude\n.bb/\n");
    await writeFile(join(extra, ".worktreeinclude"), "# local files\n.bb/\n*.local\n!skip.local\n");
    await mkdir(join(extra, ".bb"));
    await writeFile(join(extra, ".bb", "AGENTS.md"), "local memory\n");
    await writeFile(join(extra, "keep.local"), "kept\n");
    await writeFile(join(extra, "skip.local"), "negated\n");
    await symlink(join(extra, "keep.local"), join(extra, "link.local"));
    const logs: string[] = [];
    let seenBySetup = "";
    const made = created(await fake.provider.create({ ...context({ repo: "fold_extra" }), report: { step() {}, log: (text: string) => logs.push(text) },
      setup: async (path: string) => { seenBySetup = await readFile(join(path, ".bb", "AGENTS.md"), "utf8"); } } as never));
    assert.equal(seenBySetup, "local memory\n");
    assert.equal(await readFile(join(made.path, "keep.local"), "utf8"), "kept\n");
    for (const name of ["skip.local", "link.local"]) await assert.rejects(lstat(join(made.path, name)), { code: "ENOENT" });
    assert.match(logs.join("\n"), /Skipped link\.local: symlink\nCopied 2 file\(s\) from \.worktreeinclude/);

    // An attached worktree gets nothing.
    await writeFile(join(extra, ".bb", "later.md"), "later\n");
    const attached = created(await fake.provider.create(context({ repo: "fold_extra" }, "env_attach") as never));
    assert.equal(attached.ownsPath, false);
    await assert.rejects(lstat(join(made.path, ".bb", "later.md")), { code: "ENOENT" });
    // Restoring onto the worktree bb kept for its untracked file copies nothing, so a file the user deleted stays deleted.
    await rm(join(made.path, ".bb", "AGENTS.md"));
    await fake.provider.remove({ ...removeContext(made.resource) as object, environment: { id: "env_extra", branchName: "bb/same", projectId: "proj_test" },
      path: made.path, pathKey: "key-env_extra" } as never);
    logs.length = 0;
    const restored = created(await fake.provider.restore!({ ...context({ repo: "fold_extra" }, "env_kept"), report: { step() {}, log: (text: string) => logs.push(text) },
      previous: { environment: { id: "env_extra", branchName: "bb/same" }, resource: null } } as never));
    assert.deepEqual([restored.path, restored.ownsPath], [made.path, true]);
    for (const name of ["AGENTS.md", "later.md"]) await assert.rejects(lstat(join(made.path, ".bb", name)), { code: "ENOENT" });
    assert.doesNotMatch(logs.join("\n"), /worktreeinclude/);
    // A file the worktree already has is never replaced; from a subdirectory, paths stay relative to the repository root.
    await writeFile(join(made.path, "keep.local"), "edited\n");
    await writeFile(join(extra, "sub", "app.local"), "nested\n");
    const again = await host.experimental_call("copyIncluded", { sourcePath: join(extra, "sub"), path: made.path });
    assert.equal(await readFile(join(made.path, "keep.local"), "utf8"), "edited\n");
    assert.ok(again.messages.includes("Skipped keep.local: already exists in the worktree"), again.messages.join("\n"));
    assert.equal(await readFile(join(made.path, "sub", "app.local"), "utf8"), "nested\n");
    await assert.rejects(lstat(join(made.path, "app.local")), { code: "ENOENT" });
  } finally { await dispose(); }
});

test("removal and restore stay with the environment's own repository, and a retargeted folder restores nothing", async () => {
  const { root, project, extra, state, fake, context, worktrees, dispose } = await extraRepositorySetup();
  const { provider, bb, inputs, pending } = fake;
  const retire = (made: { path: string; resource: Resource }, id: string) => provider.remove({ ...removeContext(made.resource) as object,
    environment: { id, branchName: "bb/same", projectId: "proj_test" }, path: made.path, pathKey: `key-${id}` } as never);
  // BB passes no resource once removal has completed.
  const restore = (id: string, newId: string) => provider.restore!({ ...context({ repo: "fold_extra" }, newId),
    previous: { environment: { id, branchName: "bb/same" }, resource: null } } as never);
  const failure = (result: Awaited<ReturnType<typeof restore>>) => result.status === "failed" ? result.message : "created";
  try {
    const plain = created(await provider.create(context({}, "env_plain") as never));
    const selected = created(await provider.create(context({ repo: "fold_extra" }) as never));
    const identity = selected.resource.repoIdentity;
    assert.deepEqual(await bb.storage.kv.get("binding/env_extra"), { folderId: "fold_extra", hostId: "host-test", repoPath: extra, identity });
    // Retiring removes only the selected repository's worktree; its unpublished branch waits there, and the shared checkouts stay.
    assert.deepEqual(await retire(selected, "env_extra"), { status: "removed" });
    assert.equal((await worktrees(extra)).includes(selected.path), false);
    assert.deepEqual((await pending()).map(item => [item.environmentId, item.repoPath, item.branch]), [["env_extra", extra, "bb/same"]]);
    assert.ok((await worktrees(project)).includes(plain.path));
    assert.equal((await git(plain.path, "branch", "--show-current")).trim(), "bb/same");

    // The folder is retargeted to another repository with the same branch, to a link to the bound one, or to the
    // project's checkout: each restore fails before planning anything and changes no record, worktree or branch.
    const moved = join(root, "moved");
    await run("git", ["init", "-q", "-b", "main", moved]);
    await git(moved, "commit", "-q", "--allow-empty", "-m", "initial");
    await git(moved, "branch", "bb/same");
    await symlink(extra, join(root, "extra-link"));
    const snapshot = async () => ({
      kv: await Promise.all((await bb.storage.kv.list("")).sort().map(async key => [key, await bb.storage.kv.get(key)])),
      repos: await Promise.all([project, extra, moved].map(async repo => [await worktrees(repo), await git(repo, "branch", "--list"), await git(repo, "status", "--porcelain")])),
      hostCalls: inputs.filter(call => call.method === "plan" || call.method === "create").length,
    });
    const before = await snapshot();
    assert.deepEqual(before.kv.map(([key]) => key), ["binding/env_extra", "pending/env_extra:unpublished-branch", "provenance/env_extra"]);
    const retargets: [string, RegExp][] = [[moved, /worktree was in .* \(extra folder fold_extra\), but extra folder fold_extra is now .*moved on this machine; nothing was restored/],
      [join(root, "extra-link"), /symbolic link/], [project, /project's own repository/]];
    for (const [path, message] of retargets) {
      state.folders.fold_extra = path;
      assert.match(failure(await restore("env_extra", "env_moved")), message, path);
    }
    state.folders.fold_extra = extra;
    assert.match(failure(await restore("env_unbound", "env_moved")), /No repository was recorded .*nothing was changed/);
    await bb.storage.kv.set("binding/env_elsewhere", { folderId: "fold_extra", hostId: "host-other", repoPath: extra, identity });
    assert.match(failure(await restore("env_elsewhere", "env_moved")), /on another machine/);
    await bb.storage.kv.delete("binding/env_elsewhere");
    assert.deepEqual(await snapshot(), before);

    // Pointed back at the bound repository, the same restore succeeds there and carries bb's provenance.
    const restored = created(await restore("env_extra", "env_back"));
    assert.equal((await git(restored.path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim(), join(extra, ".git"));
    assert.deepEqual([restored.resource.repoPath, restored.resource.branchOrigin], [extra, "created"]);
    assert.deepEqual(await pending(), []);
    assert.deepEqual([await bb.storage.kv.get("binding/env_extra"), await bb.storage.kv.get("binding/env_back")],
      [undefined, { folderId: "fold_extra", hostId: "host-test", repoPath: extra, identity }]);
    assert.equal((await git(moved, "worktree", "list", "--porcelain")).split("\n").filter(line => line.startsWith("worktree ")).length, 1);
    // A restore into the same environment ID keeps the binding it writes.
    await retire(restored, "env_back");
    const again = created(await restore("env_back", "env_back"));
    assert.deepEqual([again.resource.repoPath, again.resource.branchOrigin], [extra, "created"]);
    assert.deepEqual(await bb.storage.kv.get("binding/env_back"), { folderId: "fold_extra", hostId: "host-test", repoPath: extra, identity });

    // A retry of an interrupted attempt whose worktree is in the earlier repository fails and keeps that record for cleanup.
    state.folders.fold_extra = moved;
    const launch = { createdWorktree: true, branchOrigin: "created", branch: "bb/same", repoPath: extra, hostId: "host-test", environmentId: "env_retry", projectId: "proj_test" };
    await bb.storage.kv.set("launch/key-env_retry", launch);
    const retried = await provider.create(context({ repo: "fold_extra" }, "env_retry") as never);
    assert.match(retried.status === "failed" ? retried.message : "", /interrupted attempt created this environment's worktree in/);
    assert.deepEqual(await bb.storage.kv.get("launch/key-env_retry"), launch);
  } finally { await dispose(); }
});

test("a repository replaced at the same path is never targeted by the original's restore, retry or cleanup", async () => {
  const { root, extra, fake, context, dispose } = await extraRepositorySetup();
  const { provider, bb, inputs, harness, pending, resolve } = fake;
  const environment = (id: string) => ({ id, branchName: "bb/same", projectId: "proj_test" });
  try {
    const live = created(await provider.create(context({ repo: "fold_extra" }, "env_live") as never));
    const kept = created(await provider.create(context({ repo: "fold_extra", branch: "bb/pend" }, "env_pend") as never));
    await provider.remove({ ...removeContext(kept.resource) as object, environment: { ...environment("env_pend"), branchName: "bb/pend" },
      path: kept.path, pathKey: "key-env_pend" } as never);
    const [item] = await pending();
    assert.deepEqual([item!.branch, item!.repoIdentity], ["bb/pend", live.resource.repoIdentity]);
    const launch = { createdWorktree: true, branchOrigin: "created", branch: "bb/same", repoPath: extra, repoIdentity: live.resource.repoIdentity,
      hostId: "host-test", environmentId: "env_crash", projectId: "proj_test" };
    await bb.storage.kv.set("launch/key-env_crash", launch);
    await bb.storage.kv.set("launch/key-env_retry", { ...launch, environmentId: "env_retry" });

    // Re-cloned at the same path: the same branches at the same tips, nothing on a remote, and a clean worktree where the old one was.
    const clone = join(root, "clone");
    await run("git", ["clone", "-q", "--no-hardlinks", extra, clone]);
    for (const branch of ["bb/same", "bb/pend"]) await git(clone, "branch", branch, `origin/${branch}`);
    await git(clone, "remote", "remove", "origin");
    await rm(extra, { recursive: true, force: true });
    await rename(clone, extra);
    await git(extra, "worktree", "add", "-q", live.path, "bb/same");
    const repository = async () => [await git(extra, "worktree", "list", "--porcelain"), await git(extra, "for-each-ref", "refs/heads"), await git(live.path, "status", "--porcelain")];
    const before = await repository();
    const records = async () => Promise.all((await bb.storage.kv.list("")).sort().map(async key => [key, await bb.storage.kv.get(key)]));
    const recorded = await records();

    // Restore refuses before planning and changes no record.
    const planned = inputs.filter(call => call.method === "plan").length;
    const restored = await provider.restore!({ ...context({ repo: "fold_extra" }, "env_back"),
      previous: { environment: { id: "env_pend", branchName: "bb/pend" }, resource: null } } as never);
    assert.match(restored.status === "failed" ? restored.message : "created", /repository at .*extra was replaced .*nothing was restored or changed/);
    assert.equal(inputs.filter(call => call.method === "plan").length, planned);
    assert.deepEqual(await records(), recorded);

    // A retry of the first attempt refuses, and cleanup of the original's worktree, launch and pending item leaves the replacement alone.
    const retried = await provider.create(context({ repo: "fold_extra" }, "env_retry") as never);
    assert.match(retried.status === "failed" ? retried.message : "", /is now a replaced repository at/);
    const touched = inputs.length;
    assert.deepEqual(await provider.remove({ ...removeContext(live.resource) as object, environment: environment("env_live"), path: live.path,
      pathKey: "key-env_live" } as never), { status: "removed" });
    assert.deepEqual(await provider.remove({ ...removeContext(null) as object, environment: null, path: null, pathKey: "key-env_crash" } as never), { status: "removed" });
    await harness.runSchedule("expire-pending");
    assert.deepEqual((await pending()).map(entry => entry.id), [item!.id]);
    const refused = await resolve(item!.id, "delete");
    assert.deepEqual([refused.outcome, refused.itemRemains], ["refused", false]);
    assert.match(refused.message, /was replaced since bb recorded it, so nothing there was touched/);
    assert.deepEqual(inputs.slice(touched).map(call => call.method), ["repositoryIdentity", "repositoryIdentity", "repositoryIdentity", "repositoryIdentity"]);
    assert.deepEqual(await repository(), before);
  } finally { await dispose(); }
});
