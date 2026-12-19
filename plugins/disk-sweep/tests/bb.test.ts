import { test } from "node:test";
import assert from "node:assert/strict";
import { threadStorageSource, worktreesSource } from "../src/sources/bb/index.ts";
import { applyArchivedShortcut, archivedCounts } from "../ui/logic.ts";
import type { Report } from "../src/shared/model.ts";
import type { Item } from "../src/shared/model.ts";
import { sealOperation } from "../src/shared/digest.ts";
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
  workspaceProvisionType: "managed-worktree", managed: true, heldBy: null, environmentProviderId: "worktree",
  lifecycle: { phase: "active", retireAt: null, teardown: null }, hostLifecycle: "active", status: "ready", ...fields,
});
const pending = (fields: Record<string, unknown> = {}) => ({
  id: "pend-1", kind: "uncommitted-worktree", threadId: "thr-gt", threadTitle: "Thread thr-gt", projectId: "proj-1",
  environmentId: "env-gone", hostId: host, repoPath: "/fixture/repo", branch: "feature-gt", worktreePath: "/fixture/worktrees/gt-kept",
  branchOid: "abc123", createdBranch: true, branchOrigin: "created", pullRequest: null, reason: "It has 2 modified files.",
  createdAt: Date.UTC(2026, 0, 14), expiresAt: Date.UTC(2026, 0, 20), actions: ["keep", "delete", "force-delete", "dismiss"], ...fields,
});

type Location = (threadId: string) => { hostId: string; storageRootPath: string };
/** bb returns the thread's own storage folder, on the machine of its environment. */
const ownFolder: Location = threadId => ({ hostId: host, storageRootPath: `${root}/${threadId}` });

const folderBytes: Record<string, number> = { "thr-a": 4096, "thr-live": 100, "thr-unknown": 50, "thr-noenv": 70 };

function fakeBb(location: Location = ownFolder) {
  const threads = [
    thread("thr-a", { environmentId: "env-a" }),
    thread("thr-hidden", { workEnvironmentIds: ["env-a"], visibility: "hidden" }),
    thread("thr-live", { archivedAt: null, environmentId: "env-live" }),
    thread("thr-gt", { environmentId: "env-gt" }),
    thread("thr-dirty", { environmentId: "env-dirty" }),
    thread("thr-detached", { environmentId: "env-detached" }),
    thread("thr-noenv"),
  ];
  const environments = [environment("env-a"), environment("env-live"), environment("env-gt", { environmentProviderId: "gt-worktree" }), environment("env-dirty"), environment("env-detached"), environment("env-folders", { additionalPaths: [{ path: "/fixture/worktrees/env-folders-lib", replaces: null }] })];
  const calls: { method: string; input: unknown }[] = [];
  const sdk = {
    threads: {
      async list(args: { archived: boolean; includeHidden: boolean; limit: number; offset: number }) {
        assert.equal(args.includeHidden, true);
        return threads.filter(row => (row.archivedAt !== null) === args.archived).slice(args.offset, args.offset + args.limit);
      },
      async storageLocation(args: { threadId: string }) {
        calls.push({ method: "storageLocation", input: args.threadId });
        if (!threads.find(row => row.id === args.threadId)?.environmentId) throw new Error("Thread environment unavailable: never_attached");
        return location(args.threadId);
      },
    },
    environments: {
      async list(args: { hostId: string; limit: number; offset: number }) { assert.equal(args.hostId, host); return environments.slice(args.offset, args.offset + args.limit); },
      async delete(args: unknown) { calls.push({ method: "environments.delete", input: args }); return { ok: true, progress: "in-progress" }; },
    },
    hosts: { async get() { return { threadStorageRootPath: root }; } },
  };
  const rpc = (pluginId: string, method: string, input: unknown) => {
    calls.push({ method: `${pluginId}.${method}`, input });
    if (pluginId === "gt-worktrees" && method === "pendingItems") return { items: [pending(), pending({ id: "pend-other", hostId: "host-elsewhere" })] };
    if (pluginId === "gt-worktrees" && method === "resolvePendingItem") return { outcome: "done", message: "Removed the worktree.", itemRemains: false, followUp: null };
    if (pluginId === "bb--git" && method === "status") {
      const { keys } = input as { keys: string[] };
      return Object.fromEntries(keys.map(key => [key, { outcome: "available", workspace: {
        workingTree: key === "env-dirty" ? { fileCount: 3, hasUncommittedChanges: true, state: "dirty_uncommitted" }
          : key === "env-detached" ? { fileCount: 0, hasUncommittedChanges: false, state: "committed_unmerged" }
          : { fileCount: 0, hasUncommittedChanges: false, state: "clean" },
        checkout: key === "env-detached" ? { kind: "detached", headSha: "def456" } : { kind: "branch", branchName: `feature-${key}`, headSha: "abc123" },
      } }]));
    }
    if (pluginId === "bb--storage-retention" && method === "clearThread") return { removedBytes: 4096 };
    throw new Error(`Unexpected RPC ${pluginId}.${method}`);
  };
  const ctx = fakeServerContext({
    sdk, rpc,
    host: {
      async sizePaths(paths) { return paths.map(path => ({ id: path.id, bytes: folderBytes[path.id] ?? null, error: path.id in folderBytes ? null : "missing" })); },
      async sizeChildren(path) {
        assert.equal(path, root);
        return { exists: true, error: null, children: [
          { name: "thr-a", path: `${root}/thr-a`, directory: true, bytes: 4096 },
          { name: "thr-live", path: `${root}/thr-live`, directory: true, bytes: 100 },
          { name: "thr-unknown", path: `${root}/thr-unknown`, directory: true, bytes: 50 },
          { name: "thr-noenv", path: `${root}/thr-noenv`, directory: true, bytes: 70 },
          { name: "notes.txt", path: `${root}/notes.txt`, directory: false, bytes: 10 },
        ] };
      },
    },
  });
  return { ctx, calls };
}

const byKey = (items: Item[], key: string) => items.find(item => item.key === key)!;
const action = (item: Item, id: string) => item.actions.find(candidate => candidate.id === id)!;

test("worktrees list every linked thread, block live or dirty ones, and remove through bb", async () => {
  const { ctx, calls } = fakeBb();
  const { items, status } = await worktreesSource.inventory(ctx);
  assert.equal(status.state, "ok");
  assert.deepEqual(items.map(item => item.key).sort(), ["env-a", "env-detached", "env-dirty", "env-folders", "env-gt", "env-live", "gt:pend-1"]);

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
  const gitKeys = calls.filter(call => call.method === "bb--git.status").flatMap(call => (call.input as { keys: string[] }).keys);
  assert.ok(!gitKeys.includes("env-gt"));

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
});

test("thread storage clears one archived thread through Storage & retention and shows its effects", async () => {
  const { ctx, calls } = fakeBb();
  const { items } = await threadStorageSource.inventory(ctx);
  assert.deepEqual(items.map(item => item.key), ["thr-a", "thr-live", "thr-unknown", "thr-noenv"]);
  const archived = byKey(items, "thr-a");
  assert.deepEqual(archived.threads.map(link => [link.threadId, link.relation]), [["thr-a", "storage"]]);
  assert.equal(action(archived, "clear").disabledReason, null);
  assert.match(action(archived, "clear").extraConfirm!, /only copy/);
  assert.match(byKey(items, "thr-live").disabledReason!, /not archived/);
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
  const pick = (shortcut: "worktrees" | "storage" | "both") => [...applyArchivedShortcut(new Map(), report, shortcut)].sort();
  assert.deepEqual(pick("worktrees"), [["worktrees:env-a", "remove"], ["worktrees:env-gt", "remove"]]);
  assert.equal(archivedCounts(report).worktree.blocked, 2);
  assert.deepEqual(pick("storage"), [["thread-storage:thr-a", "clear"]]);
  assert.equal(pick("both").length, 3);
  assert.ok(!pick("both").some(([id]) => id.startsWith("worktrees:gt:")));
});
