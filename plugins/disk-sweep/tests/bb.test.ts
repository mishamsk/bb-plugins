import { test } from "node:test";
import assert from "node:assert/strict";
import { threadStorageSource, worktreesSource } from "../src/sources/bb/index.ts";
import { applyArchivedShortcut, archivedCounts, selectAll, selectView } from "../ui/logic.ts";
import type { Report } from "../src/shared/model.ts";
import type { Item } from "../src/shared/model.ts";
import { sealOperation } from "../src/shared/digest.ts";
import type { ServerContext } from "../src/shared/source.ts";
import { fakeServerContext } from "./fakes.ts";

// Fictional bb state: one machine, a storage root and a gt Worktrees decision. Nothing real is read or changed.
const host = "host-test";
const root = "/fixture/thread-storage";
const thread = (id: string, fields: Record<string, unknown> = {}) => ({
  id, title: `Thread ${id}`, titleFallback: null, archivedAt: 1000, deletedAt: null, environmentId: null, workEnvironmentIds: [],
  status: "idle", queuedWork: "none", visibility: "visible", pinnedAt: null, ...fields,
});
const environment = (id: string, fields: Record<string, unknown> = {}) => ({
  id, hostId: host, path: `/fixture/worktrees/${id}`, additionalPaths: [], name: null, branchName: `feature-${id}`, isWorktree: true,
  workspaceProvisionType: "managed-worktree", managed: true, heldBy: null, environmentProviderId: "git-worktree",
  lifecycle: { phase: "active", retireAt: null, teardown: null }, hostLifecycle: "active", status: "ready", ...fields,
});
const pending = (fields: Record<string, unknown> = {}) => ({
  id: "pend-1", kind: "uncommitted-worktree", threadId: "thr-gt", threadTitle: "Thread thr-gt", projectId: "proj-1",
  environmentId: "env-gone", hostId: host, repoPath: "/fixture/repo", branch: "feature-gt", worktreePath: "/fixture/worktrees/gt-kept",
  branchOid: "abc123", createdBranch: true, branchOrigin: "created", pullRequest: null, reason: "It has 2 modified files.",
  createdAt: Date.UTC(2026, 0, 14), expiresAt: Date.UTC(2026, 0, 20), actions: ["keep", "delete", "force-delete", "dismiss"], ...fields,
});
const failedTeardown = { phase: "teardown", retireAt: null, teardown: { attempt: 5, message: "Fictional hook failure", needsRecovery: true, status: "failed" } };

type Location = (threadId: string) => { hostId: string; storageRootPath: string };
/** bb returns the thread's own storage folder, on the machine of its environment. */
const ownFolder: Location = threadId => ({ hostId: host, storageRootPath: `${root}/${threadId}` });

const folderBytes: Record<string, number> = { "thr-a": 4096, "thr-live": 100, "thr-unknown": 50, "thr-noenv": 70, "thr-nested": 900 };
const workingTree = { clean: { fileCount: 0, hasUncommittedChanges: false, state: "clean" }, dirty: { fileCount: 3, hasUncommittedChanges: true, state: "dirty_uncommitted" } };

function fakeBb(location: Location = ownFolder) {
  const threads = [
    thread("thr-a", { environmentId: "env-a" }),
    thread("thr-hidden", { workEnvironmentIds: ["env-a"], visibility: "hidden" }),
    thread("thr-live", { archivedAt: null, environmentId: "env-live" }),
    thread("thr-gt", { environmentId: "env-gt" }),
    thread("thr-dirty", { environmentId: "env-dirty" }),
    thread("thr-detached", { environmentId: "env-detached" }),
    thread("thr-noenv"),
    thread("thr-nested", { environmentId: "env-nested" }),
  ];
  const environments = [
    environment("env-a"), environment("env-live"), environment("env-gt", { environmentProviderId: "gt-worktree", environmentProviderSelection: { inputs: { branch: "feature-env-gt" }, machine: { type: "existing", hostId: host } } }), environment("env-dirty"), environment("env-detached"),
    environment("env-folders", { additionalPaths: [{ path: "/fixture/worktrees/env-folders-lib", replaces: null }] }),
    environment("env-recover", { lifecycle: failedTeardown }),
    environment("env-other-provider", { environmentProviderId: "fictional-provider" }),
    environment("env-held", { heldBy: "user" }),
    environment("env-nested", { path: `${root}/thr-nested/checkout` }),
    environment("env-b", { hostId: "host-b" }),
  ];
  const gitTrees: Record<string, { workingTree: object; checkout: object }> = {};
  const tree = (key: string) => gitTrees[key] ?? {
    workingTree: key === "env-dirty" || key === "env-recover" ? workingTree.dirty
      : key === "env-detached" ? { fileCount: 0, hasUncommittedChanges: false, state: "committed_unmerged" } : workingTree.clean,
    checkout: key === "env-detached" ? { kind: "detached", headSha: "def456" } : { kind: "branch", branchName: `feature-${key}`, headSha: "abc123" },
  };
  const pendingItems = [pending(), pending({ id: "pend-other", hostId: "host-elsewhere" })];
  const branches: Record<string, string | null> = { "/fixture/worktrees/gt-kept": "feature-gt" };
  const calls: { method: string; input: unknown }[] = [];
  /** What the read right before a clear returns, when it differs from the thread list. */
  const finalRead: Record<string, Record<string, unknown>> = {};
  const sdk = {
    threads: {
      async list(args: { archived: boolean; includeHidden: boolean; limit: number; offset: number }) {
        assert.equal(args.includeHidden, true);
        return threads.filter(row => (row.archivedAt !== null) === args.archived).slice(args.offset, args.offset + args.limit);
      },
      async get(args: { threadId: string }) {
        const row = threads.find(entry => entry.id === args.threadId)!;
        return { ...row, activeBackgroundAgentCount: 0, queuedMessageCount: 0, ...finalRead[args.threadId] };
      },
      async storageLocation(args: { threadId: string }) {
        calls.push({ method: "storageLocation", input: args.threadId });
        if (!threads.find(row => row.id === args.threadId)?.environmentId) throw new Error("Thread environment unavailable: never_attached");
        return location(args.threadId);
      },
    },
    environments: {
      async list(args: { hostId: string; limit: number; offset: number }) { return environments.filter(row => row.hostId === args.hostId).slice(args.offset, args.offset + args.limit); },
      async delete(args: unknown) { calls.push({ method: "environments.delete", input: args }); return { ok: true, progress: "in-progress" }; },
      async experimental_cleanup(args: unknown) { calls.push({ method: "environments.cleanup", input: args }); return { ok: true, progress: "in-progress" }; },
    },
    hosts: { async get() { return { threadStorageRootPath: root }; } },
  };
  const rpc = (pluginId: string, method: string, input: unknown) => {
    calls.push({ method: `${pluginId}.${method}`, input });
    if (pluginId === "gt-worktrees" && method === "pendingItems") return { items: pendingItems };
    if (pluginId === "gt-worktrees" && method === "resolvePendingItem") return { outcome: "done", message: "Removed the worktree.", itemRemains: false, followUp: null };
    if (pluginId === "bb--git" && method === "status") {
      return Object.fromEntries((input as { keys: string[] }).keys.map(key => [key, { outcome: "available", workspace: tree(key) }]));
    }
    if (pluginId === "bb--git" && method === "workspaceStatus") return { outcome: "available", workspace: tree((input as { environmentId: string }).environmentId) };
    if (pluginId === "bb--storage-retention" && method === "clearThread") return { ok: true };
    throw new Error(`Unexpected RPC ${pluginId}.${method}`);
  };
  const ctx = fakeServerContext({
    sdk, rpc,
    host: {
      async sizePaths(paths) { return paths.map(path => ({ id: path.id, bytes: folderBytes[path.id] ?? null, error: path.id in folderBytes ? null : "missing" })); },
      async sizeChildren(path) {
        assert.equal(path, root);
        return { exists: true, error: null, children: [
          ...["thr-a", "thr-live", "thr-unknown", "thr-noenv", "thr-nested"].map(name => ({ name, path: `${root}/${name}`, directory: true, bytes: folderBytes[name]! })),
          { name: "notes.txt", path: `${root}/notes.txt`, directory: false, bytes: 10 },
        ] };
      },
      // The lead's host reads add this; until then the source refuses to delete a kept checkout.
      async worktreeBranch(path: string) { return branches[path] ?? null; },
    } as ServerContext["host"],
  });
  return { ctx, calls, threads, environments, pendingItems, branches, gitTrees, finalRead };
}

/** A second request context for another machine, sharing the same bb server. */
const onMachine = (ctx: ServerContext, hostId: string): ServerContext => ({ ...ctx, hostId });

const byKey = (items: Item[], key: string) => items.find(item => item.key === key)!;
const action = (item: Item, id: string) => item.actions.find(candidate => candidate.id === id)!;

test("worktrees list every linked thread, block live or dirty ones, and remove through bb", async () => {
  const { ctx, calls } = fakeBb();
  const { items, status } = await worktreesSource.inventory(ctx);
  assert.equal(status.state, "ok");
  assert.deepEqual(items.map(item => item.key).sort(), ["env-a", "env-detached", "env-dirty", "env-folders", "env-gt", "env-held", "env-live", "env-nested", "env-other-provider", "env-recover", "gt:pend-1"]);

  const archived = byKey(items, "env-a");
  assert.deepEqual(archived.threads.map(link => [link.threadId, link.relation, link.archived]), [["thr-a", "primary", true], ["thr-hidden", "attached", true]]);
  assert.ok(archived.notes.includes("Thread thr-hidden is hidden."));
  assert.equal(action(archived, "remove").disabledReason, null);
  assert.match(action(archived, "remove").extraConfirm!, /Ignored files/);
  assert.match(action(byKey(items, "env-live"), "remove").disabledReason!, /live thread/);
  assert.match(action(byKey(items, "env-dirty"), "remove").disabledReason!, /3 uncommitted or untracked files/);
  assert.match(action(byKey(items, "env-detached"), "remove").disabledReason!, /detached with commits on no branch/);
  assert.match(action(byKey(items, "env-folders"), "remove").disabledReason!, /other repository/);
  assert.equal(action(byKey(items, "env-gt"), "remove").disabledReason, null, "gt Worktrees keeps dirty worktrees itself");
  assert.match(action(byKey(items, "env-other-provider"), "remove").disabledReason!, /does not know how provider fictional-provider/);
  assert.equal(byKey(items, "env-held").group, "worktree-held", "worktrees you created to keep are never bulk-selected");
  assert.equal(action(byKey(items, "env-held"), "remove").disabledReason, null);
  assert.match(action(byKey(items, "env-recover"), "recover").disabledReason!, /3 uncommitted or untracked files/, "Recover keeps removal's safeguards");
  const gitKeys = calls.filter(call => call.method === "bb--git.status").flatMap(call => (call.input as { keys: string[] }).keys);
  assert.ok(gitKeys.includes("env-gt"), "gt worktrees get a fresh checkout check too");

  const gt = byKey(items, "gt:pend-1");
  assert.equal(gt.group, "gt-pending");
  assert.deepEqual(gt.actions.map(offer => offer.id), ["keep", "delete", "force-delete", "dismiss"]);
  assert.match(action(gt, "force-delete").extraConfirm!, /discarded permanently/);
  assert.ok(gt.notes.includes("It has 2 modified files."));

  const removal = await worktreesSource.plan(ctx, { item: { ...archived, allocatedBytes: 2048 }, actionId: "remove" });
  assert.ok(removal.ok);
  assert.deepEqual(removal.operation.steps, [{ type: "server", action: "environment-delete", target: { environmentId: "env-a", hostId: host },
    description: 'bb SDK environments.delete({"environmentId":"env-a"}), the call behind bb environment delete env-a' }]);
  assert.deepEqual(removal.operation.gain, { kind: "about", bytes: 2048 });
  const again = await worktreesSource.plan(ctx, { item: { ...archived, allocatedBytes: 2048 }, actionId: "remove" });
  assert.ok(again.ok);
  assert.equal(sealOperation(again.operation).digest, sealOperation(removal.operation).digest, "an unchanged machine plans the same operation");
  const refused = await worktreesSource.plan(ctx, { item: byKey(items, "env-live"), actionId: "remove" });
  assert.ok(!refused.ok && refused.refusal.status === "unavailable");

  assert.equal((await worktreesSource.execute(ctx, sealOperation(removal.operation))).status, "done");
  assert.deepEqual(calls.find(call => call.method === "environments.delete")?.input, { environmentId: "env-a" });

  const resolve = await worktreesSource.plan(ctx, { item: gt, actionId: "force-delete" });
  assert.ok(resolve.ok);
  assert.equal((await worktreesSource.execute(ctx, sealOperation(resolve.operation))).status, "done");
  assert.deepEqual(calls.find(call => call.method === "gt-worktrees.resolvePendingItem")?.input, { id: "pend-1", action: "force-delete" });
  assert.match(removal.operation.effects, /stops every process whose working directory is inside the worktree/);
  assert.match(removal.operation.effects, /git worktree remove --force/);
});

test("each request and machine reads bb on its own", async () => {
  const { ctx } = fakeBb();
  await worktreesSource.inventory(ctx);
  const other = (await worktreesSource.inventory(onMachine(ctx, "host-b"))).items;
  assert.deepEqual(other.map(item => item.key), ["env-b"]);
  const crossed = await worktreesSource.plan(onMachine(ctx, "host-b"), { item: { id: "worktrees:env-a", key: "env-a" } as Item, actionId: "remove" });
  assert.ok(!crossed.ok && crossed.refusal.status === "changed");
});

test("execute reads bb again and skips what changed since the dry run", async () => {
  const { ctx, calls, threads, gitTrees } = fakeBb();
  const item = byKey((await worktreesSource.inventory(ctx)).items, "env-a");
  const removal = await worktreesSource.plan(ctx, { item, actionId: "remove" });
  assert.ok(removal.ok);
  const reviewed = sealOperation(removal.operation);

  gitTrees["env-a"] = { workingTree: workingTree.dirty, checkout: { kind: "branch", branchName: "feature-env-a", headSha: "abc123" } };
  assert.match((await worktreesSource.execute(ctx, reviewed)).reason!, /uncommitted or untracked files/);
  delete gitTrees["env-a"];
  threads.find(row => row.id === "thr-hidden")!.archivedAt = null as never;
  assert.match((await worktreesSource.execute(ctx, reviewed)).reason!, /live thread/);
  threads.find(row => row.id === "thr-hidden")!.archivedAt = 1000;
  assert.equal((await worktreesSource.execute(onMachine(ctx, "host-b"), reviewed)).status, "skipped", "another machine's request never deletes it");
  assert.ok(!calls.some(call => call.method === "environments.delete"));
  assert.equal((await worktreesSource.execute(ctx, reviewed)).status, "done");
});

test("a kept gt worktree is deleted only while its path is unused and still on its branch", async () => {
  const { ctx, environments, branches } = fakeBb();
  const decide = async () => byKey((await worktreesSource.inventory(onMachine(ctx, host))).items, "gt:pend-1");
  assert.equal(action(await decide(), "force-delete").disabledReason, null);

  branches["/fixture/worktrees/gt-kept"] = "someone-else";
  assert.match(action(await decide(), "force-delete").disabledReason!, /now on someone-else/);
  branches["/fixture/worktrees/gt-kept"] = "feature-gt";

  environments.push(environment("env-reused", { path: "/fixture/worktrees/gt-kept/" }));
  const reused = await decide();
  assert.match(action(reused, "delete").disabledReason!, /env-reused now uses/);
  assert.match(action(reused, "force-delete").disabledReason!, /env-reused now uses/);
  assert.equal(action(reused, "keep").disabledReason, null);
  assert.equal(action(reused, "dismiss").disabledReason, null);
  environments.pop();

  const noBranchReads = { ...ctx, host: { sizePaths: ctx.host.sizePaths, sizeChildren: ctx.host.sizeChildren } };
  const unverified = byKey((await worktreesSource.inventory(noBranchReads)).items, "gt:pend-1");
  assert.match(action(unverified, "force-delete").disabledReason!, /cannot read a checkout's branch/);
});

test("thread storage clears one archived thread through Storage & retention and shows its effects", async () => {
  const { ctx, calls } = fakeBb();
  const { items } = await threadStorageSource.inventory(ctx);
  assert.deepEqual(items.map(item => item.key), ["thr-a", "thr-live", "thr-unknown", "thr-noenv", "thr-nested"]);
  assert.match(byKey(items, "thr-nested").disabledReason!, /Contains bb worktree .*Remove it from the worktree list first/);
  const archived = byKey(items, "thr-a");
  assert.deepEqual(archived.threads.map(link => [link.threadId, link.relation]), [["thr-a", "storage"]]);
  assert.equal(action(archived, "clear").disabledReason, null);
  assert.match(action(archived, "clear").extraConfirm!, /only copy/);
  assert.deepEqual(byKey(items, "thr-unknown").actions, []);
  assert.match(byKey(items, "thr-noenv").disabledReason!, /no environment/);
  const noEnvironment = await threadStorageSource.plan(ctx, { item: byKey(items, "thr-noenv"), actionId: "clear" });
  assert.ok(!noEnvironment.ok && noEnvironment.refusal.status === "unsupported");

  const planned = await threadStorageSource.plan(ctx, { item: archived, actionId: "clear" });
  assert.ok(planned.ok);
  assert.match(planned.operation.effects, /conversation and uploaded attachments stay/);
  assert.deepEqual(planned.operation.gain, { kind: "exact", bytes: 4096 });
  assert.deepEqual(planned.operation.steps[0], { type: "server", action: "clear-thread", target: { threadId: "thr-a", hostId: host },
    description: 'bb--storage-retention RPC clearThread({"threadId":"thr-a"}), the call behind bb storage clear-thread --thread thr-a --yes' });

  assert.equal((await threadStorageSource.execute(ctx, sealOperation(planned.operation))).status, "done");
  assert.deepEqual(calls.find(call => call.method === "bb--storage-retention.clearThread")?.input, { threadId: "thr-a" });
});

test("leftover storage folders are planned one exact path at a time, and any doubt blocks them", async () => {
  const orphan = "thr_gone1", trash = ".bb-trash-thr_gone2-0a1b2c3d-1111-4222-8333-444455556666";
  const names = [orphan, trash, ".bb-trash-other"];
  const { ctx: base, environments } = fakeBb();
  let answer: unknown = Object.assign(new Error("Thread not found"), { code: "thread_not_found" });
  let check: { identity: string | null; changedAt: number | null; problem: string | null } = { identity: "1:2:3", changedAt: 0, problem: null };
  const threads = { ...base.sdk.threads, async get() { throw answer; } };
  const ctxOf = (): ServerContext => ({ ...base, sdk: { ...base.sdk, threads } as unknown as ServerContext["sdk"], host: { ...base.host,
    async sizePaths(paths) { return paths.map(path => ({ id: path.id, bytes: 700, error: null })); },
    async sizeChildren() { return { exists: true, error: null, children: names.map(name => ({ name, path: `${root}/${name}`, directory: true, bytes: 700 })) }; },
    async inspectFolders(paths) { return paths.map(path => ({ path, ...check })); },
  } });
  const { items } = await threadStorageSource.inventory(ctxOf());
  assert.deepEqual(items.map(item => item.actions.map(offer => [offer.id, offer.individual, offer.disabledReason])), [[["remove-orphan", true, null]], [["remove-trash", true, null]], []]);
  assert.equal(selectAll(new Map(), items).size, 0);
  const plan = (key: string, actionId: string) => threadStorageSource.plan(ctxOf(), { item: byKey(items, key), actionId });
  for (const [key, actionId] of [[orphan, "remove-orphan"], [trash, "remove-trash"]] as const) {
    const planned = await plan(key, actionId);
    assert.ok(planned.ok, planned.ok ? "" : planned.refusal.reason);
    assert.deepEqual(planned.operation.steps, [{ type: "remove", root, paths: [`${root}/${key}`], identities: ["1:2:3"], unlock: true }]);
    assert.ok(planned.operation.extraConfirm);
  }
  assert.ok(!(await plan(orphan, "clear")).ok);
  // Only bb's own answer that the thread does not exist counts.
  answer = new Error("bb is restarting");
  assert.ok(!(await plan(orphan, "remove-orphan")).ok);
  answer = Object.assign(new Error("Thread not found"), { code: "thread_not_found" });
  check = { identity: null, changedAt: null, problem: "Process 7 uses it" };
  assert.ok(!(await plan(trash, "remove-trash")).ok);
  check = { identity: "1:2:3", changedAt: base.now(), problem: null };
  assert.ok(!(await plan(trash, "remove-trash")).ok, "bb may still be deleting it");
  check = { identity: "1:2:3", changedAt: 0, problem: null };
  environments.push(environment("env-inside", { path: `${root}/${orphan}/checkout` }));
  assert.ok(!(await plan(orphan, "remove-orphan")).ok);
});

test("a storage clear re-reads bb before the call and skips a thread that came back", async () => {
  const { ctx, calls, threads } = fakeBb();
  const planned = await threadStorageSource.plan(ctx, { item: byKey((await threadStorageSource.inventory(ctx)).items, "thr-a"), actionId: "clear" });
  assert.ok(planned.ok);
  threads.find(row => row.id === "thr-a")!.archivedAt = null as never;
  assert.match((await threadStorageSource.execute(ctx, sealOperation(planned.operation))).reason!, /unarchived since/);
  assert.ok(!calls.some(call => call.method === "bb--storage-retention.clearThread"));
});

test("an idle open thread clears only through its own action, and never once it works again", async () => {
  const { ctx, calls, threads, finalRead } = fakeBb();
  const live = threads.find(row => row.id === "thr-live")!;
  const scan = async () => (await threadStorageSource.inventory(ctx)).items;
  const items = await scan();
  const item = byKey(items, "thr-live");
  assert.deepEqual(item.actions.map(offer => [offer.id, offer.disabledReason]), [["clear-idle", null]]);
  assert.match(action(item, "clear-idle").extraConfirm!, /still open.*only copy/);
  assert.deepEqual([...selectView(new Map(), items, "idle")], [["thread-storage:thr-live", "clear-idle"]]);
  assert.ok(!(await threadStorageSource.plan(ctx, { item, actionId: "clear" })).ok, "the archived action never clears an open thread");
  const planned = await threadStorageSource.plan(ctx, { item, actionId: "clear-idle" });
  assert.ok(planned.ok);
  const reviewed = sealOperation(planned.operation);

  for (const [change, reason] of [
    [{ status: "active" }, /still active/], [{ status: "pending" }, /state is pending|still pending/], [{ status: "error" }, /state is error/],
    [{ queuedWork: "queued" }, /queued/], [{ activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 1, activeWorkflowCount: 0 } }, /background work/],
  ] as const) {
    const before = { ...live };
    Object.assign(live, change);
    assert.match(byKey(await scan(), "thr-live").disabledReason!, reason);
    assert.match((await threadStorageSource.execute(ctx, reviewed)).reason!, reason);
    for (const key of Object.keys(change)) delete (live as Record<string, unknown>)[key];
    Object.assign(live, before);
  }
  // Work that starts after the full read is caught by the read right before the call.
  for (const [change, reason] of [
    [{ status: "active" }, /still active/], [{ activeBackgroundAgentCount: 1 }, /background work/],
    [{ queuedMessageCount: 1 }, /queued message/], [{ archivedAt: 1000 }, /archive state changed/],
  ] as const) {
    finalRead["thr-live"] = change;
    const outcome = await threadStorageSource.execute(ctx, reviewed);
    assert.equal(outcome.status, "skipped");
    assert.match(outcome.reason!, reason);
  }
  assert.ok(!calls.some(call => call.method === "bb--storage-retention.clearThread"));
  delete finalRead["thr-live"];
  assert.equal((await threadStorageSource.execute(ctx, reviewed)).status, "done");
  assert.deepEqual(calls.filter(call => call.method === "bb--storage-retention.clearThread").map(call => call.input), [{ threadId: "thr-live" }]);
});

test("thread storage refuses a clear that bb would aim at another machine or folder", async () => {
  for (const [location, pattern] of [
    [(threadId: string) => ({ hostId: "host-elsewhere", storageRootPath: `${root}/${threadId}` }), /on machine host-elsewhere/],
    [(threadId: string) => ({ hostId: host, storageRootPath: `/fixture/other-data/thread-storage/${threadId}` }), /not \/fixture\/thread-storage\/thr-a/],
  ] as const) {
    const { ctx, calls } = fakeBb(location);
    const { items } = await threadStorageSource.inventory(ctx);
    const planned = await threadStorageSource.plan(ctx, { item: byKey(items, "thr-a"), actionId: "clear" });
    assert.ok(!planned.ok && planned.refusal.status === "unsupported");
    assert.match(planned.refusal.reason, pattern);
    assert.ok(!calls.some(call => call.method === "bb--storage-retention.clearThread"));
  }
});

test("the page's archived shortcuts pick worktrees, storage or both from real rows, never gt decisions", async () => {
  const { ctx } = fakeBb();
  const items = [...(await worktreesSource.inventory(ctx)).items, ...(await threadStorageSource.inventory(ctx)).items];
  const report = { items } as Report;
  const bulk = selectAll(new Map(), items);
  assert.equal(bulk.has("worktrees:env-live"), false);
  assert.equal(bulk.has("thread-storage:thr-live"), false);
  const pick = (shortcut: "worktrees" | "storage" | "both") => [...applyArchivedShortcut(new Map(), report, shortcut)].sort();
  assert.deepEqual(pick("worktrees"), [["worktrees:env-a", "remove"], ["worktrees:env-gt", "remove"], ["worktrees:env-nested", "remove"]]);
  assert.equal(archivedCounts(report).worktree.blocked, 2);
  assert.deepEqual(pick("storage"), [["thread-storage:thr-a", "clear"]]);
  assert.equal(pick("both").length, 4);
  assert.ok(!pick("both").some(([id]) => id.startsWith("worktrees:gt:")));
});

test("any folder of any environment blocks deleting it, and gt worktrees must be on their branch", async () => {
  const { ctx, environments, gitTrees } = fakeBb();
  // A live main checkout (not a worktree) whose extra repository folders sit in a gt decision's
  // worktree, inside archived thread storage, and inside another worktree.
  environments.push(environment("env-main", {
    isWorktree: false, workspaceProvisionType: "existing", path: "/fixture/repo",
    additionalPaths: [{ path: "/fixture/worktrees/gt-kept", replaces: null }, { path: `${root}/thr-a/lib`, replaces: null }, { path: "/fixture/worktrees/env-a/vendor", replaces: null }],
  }));
  const items = (await worktreesSource.inventory(ctx)).items;
  const storage = (await threadStorageSource.inventory(ctx)).items;
  const action = (row: Item, id: string) => row.actions.find(candidate => candidate.id === id)!;
  const decision = items.find(row => row.key === "gt:pend-1")!;
  assert.match(action(decision, "force-delete").disabledReason ?? "", /env-main now uses \/fixture\/worktrees\/gt-kept/);
  assert.equal(action(decision, "keep").disabledReason, null, "Keep stays available");
  assert.match(byKey(storage, "thr-a").disabledReason ?? "", /Contains bb worktree .*thr-a\/lib/);
  assert.match(action(byKey(items, "env-a"), "remove").disabledReason ?? "", /env-main also uses \/fixture\/worktrees\/env-a\/vendor/);

  // Without that environment, the same rows are offered again.
  environments.pop();
  const clear = await worktreesSource.inventory(fakeBb().ctx);
  assert.equal(action(byKey(clear.items, "env-a"), "remove").disabledReason, null);
  assert.equal(action(clear.items.find(row => row.key === "gt:pend-1")!, "force-delete").disabledReason, null);
  assert.equal(action(byKey(clear.items, "env-gt"), "remove").disabledReason, null, "a gt worktree on its branch can be removed");

  gitTrees["env-gt"] = { workingTree: workingTree.clean, checkout: { kind: "detached", headSha: "def456" } };
  assert.match(action(byKey((await worktreesSource.inventory(ctx)).items, "env-gt"), "remove").disabledReason ?? "", /detached/);
  gitTrees["env-gt"] = { workingTree: workingTree.clean, checkout: { kind: "branch", branchName: "someone-else", headSha: "abc123" } };
  assert.match(action(byKey((await worktreesSource.inventory(ctx)).items, "env-gt"), "remove").disabledReason ?? "", /on someone-else, not feature-env-gt/);
});

test("a worktree whose checkout and bb branch moved together is refused, and Remove and Recover bind the branches", async () => {
  const { ctx, environments, gitTrees } = fakeBb();
  environments.push(environment("env-gt-unnamed", { environmentProviderId: "gt-worktree" }));
  gitTrees["env-recover"] = { workingTree: workingTree.clean, checkout: { kind: "branch", branchName: "feature-env-recover", headSha: "abc123" } };
  const action = (row: Item, id: string) => row.actions.find(candidate => candidate.id === id)!;
  const rows = async () => (await worktreesSource.inventory(ctx)).items;
  const fingerprint = async (key: string, actionId: string) => {
    const planned = await worktreesSource.plan(ctx, { item: byKey(await rows(), key), actionId });
    assert.ok(planned.ok, `${key} ${actionId} is offered`);
    return planned.operation.fingerprint;
  };

  // Ordinary actions stay available while every branch agrees.
  const before = { remove: await fingerprint("env-a", "remove"), recover: await fingerprint("env-recover", "recover"), gt: await fingerprint("env-gt", "remove") };
  assert.match(action(byKey(await rows(), "env-gt-unnamed"), "remove").disabledReason ?? "", /keeps it in its own records/);

  // gt: the checkout and bb's branch both moved away from the branch gt Worktrees recorded.
  const gt = environments.find(row => row.id === "env-gt")!;
  gt.branchName = "feature-moved";
  gitTrees["env-gt"] = { workingTree: workingTree.clean, checkout: { kind: "branch", branchName: "feature-moved", headSha: "abc123" } };
  assert.match(action(byKey(await rows(), "env-gt"), "remove").disabledReason ?? "", /not feature-env-gt, the branch gt Worktrees recorded/);

  // Built-in: a switch bb also reports stays offered, but no longer matches the reviewed operation.
  for (const id of ["env-a", "env-recover"]) {
    environments.find(row => row.id === id)!.branchName = `${id}-moved`;
    gitTrees[id] = { workingTree: workingTree.clean, checkout: { kind: "branch", branchName: `${id}-moved`, headSha: "abc123" } };
  }
  assert.notEqual(await fingerprint("env-a", "remove"), before.remove);
  assert.notEqual(await fingerprint("env-recover", "recover"), before.recover);
  // A checkout that moved while bb still lists the old branch is refused outright.
  gitTrees["env-a"] = { workingTree: workingTree.clean, checkout: { kind: "branch", branchName: "someone-else", headSha: "abc123" } };
  assert.match(action(byKey(await rows(), "env-a"), "remove").disabledReason ?? "", /on someone-else, not env-a-moved/);
  assert.ok(before.gt);
});
