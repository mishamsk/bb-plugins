import { test } from "node:test";
import assert from "node:assert/strict";
import { archivedSelection, threadStorageSource, worktreesSource } from "../src/sources/bb/index.ts";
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
  id, hostId: host, path: `/fixture/worktrees/${id}`, name: null, branchName: `feature-${id}`, isWorktree: true,
  workspaceProvisionType: "managed-worktree", managed: true, heldBy: null, environmentProviderId: "worktree",
  lifecycle: { phase: "active", retireAt: null, teardown: null }, hostLifecycle: "active", status: "ready", ...fields,
});
const pending = (fields: Record<string, unknown> = {}) => ({
  id: "pend-1", kind: "uncommitted-worktree", threadId: "thr-gt", threadTitle: "Thread thr-gt", projectId: "proj-1",
  environmentId: "env-gone", hostId: host, repoPath: "/fixture/repo", branch: "feature-gt", worktreePath: "/fixture/worktrees/gt-kept",
  branchOid: "abc123", createdBranch: true, branchOrigin: "created", pullRequest: null, reason: "It has 2 modified files.",
  createdAt: Date.UTC(2026, 0, 14), expiresAt: Date.UTC(2026, 0, 20), actions: ["keep", "delete", "force-delete", "dismiss"], ...fields,
});

function fakeBb() {
  const threads = [
    thread("thr-a", { environmentId: "env-a" }),
    thread("thr-hidden", { workEnvironmentIds: ["env-a"], visibility: "hidden" }),
    thread("thr-live", { archivedAt: null, environmentId: "env-live" }),
    thread("thr-gt", { environmentId: "env-gt" }),
    thread("thr-dirty", { environmentId: "env-dirty" }),
  ];
  const environments = [environment("env-a"), environment("env-live"), environment("env-gt", { environmentProviderId: "gt-worktree" }), environment("env-dirty")];
  const calls: { method: string; input: unknown }[] = [];
  const sdk = {
    threads: {
      async list(args: { archived: boolean; includeHidden: boolean; limit: number; offset: number }) {
        assert.equal(args.includeHidden, true);
        return threads.filter(row => (row.archivedAt !== null) === args.archived).slice(args.offset, args.offset + args.limit);
      },
      async storageLocation(args: { threadId: string }) { calls.push({ method: "storageLocation", input: args.threadId }); return { hostId: host, storageRootPath: `${root}/` }; },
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
      return Object.fromEntries(keys.map(key => [key, { outcome: "available", workspace: { workingTree: key === "env-dirty"
        ? { fileCount: 3, hasUncommittedChanges: true, state: "dirty_uncommitted" }
        : { fileCount: 0, hasUncommittedChanges: false, state: "clean" } } }]));
    }
    if (pluginId === "bb--storage-retention" && method === "clearThread") return { removedBytes: 4096 };
    throw new Error(`Unexpected RPC ${pluginId}.${method}`);
  };
  const ctx = fakeServerContext({
    sdk, rpc,
    host: {
      async sizePaths(paths) { return paths.map(path => ({ id: path.id, bytes: path.id === "thr-a" ? 4096 : null, error: null })); },
      async sizeChildren(path) {
        assert.equal(path, root);
        return { exists: true, error: null, children: [
          { name: "thr-a", path: `${root}/thr-a`, directory: true, bytes: 4096 },
          { name: "thr-live", path: `${root}/thr-live`, directory: true, bytes: 100 },
          { name: "thr-unknown", path: `${root}/thr-unknown`, directory: true, bytes: 50 },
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
  assert.deepEqual(items.map(item => item.key).sort(), ["env-a", "env-dirty", "env-gt", "env-live", "gt:pend-1"]);

  const archived = byKey(items, "env-a");
  assert.deepEqual(archived.threads.map(link => [link.threadId, link.relation, link.archived]), [["thr-a", "primary", true], ["thr-hidden", "attached", true]]);
  assert.ok(archived.notes.includes("Thread thr-hidden is hidden."));
  assert.equal(action(archived, "remove").disabledReason, null);
  assert.match(action(byKey(items, "env-live"), "remove").disabledReason!, /live thread/);
  assert.match(action(byKey(items, "env-dirty"), "remove").disabledReason!, /3 uncommitted or untracked files/);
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
  assert.deepEqual(removal.operation.steps, [{ type: "server", action: "environment-delete", target: { environmentId: "env-a", hostId: host }, description: "bb environment delete env-a" }]);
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
  assert.deepEqual(items.map(item => item.key), ["thr-a", "thr-live", "thr-unknown"]);
  const archived = byKey(items, "thr-a");
  assert.deepEqual(archived.threads.map(link => [link.threadId, link.relation]), [["thr-a", "storage"]]);
  assert.equal(action(archived, "clear").disabledReason, null);
  assert.match(action(archived, "clear").extraConfirm!, /only copy/);
  assert.match(byKey(items, "thr-live").disabledReason!, /not archived/);
  assert.deepEqual(byKey(items, "thr-unknown").actions, []);

  const planned = await threadStorageSource.plan(ctx, { item: archived, actionId: "clear" });
  assert.ok(planned.ok);
  assert.match(planned.operation.effects, /conversation and uploaded attachments stay/);
  assert.deepEqual(planned.operation.gain, { kind: "exact", bytes: 4096 });
  assert.deepEqual(planned.operation.steps[0], { type: "server", action: "clear-thread", target: { threadId: "thr-a", hostId: host }, description: "bb storage clear-thread --thread thr-a" });

  assert.equal((await threadStorageSource.execute(ctx, sealOperation(planned.operation))).status, "done");
  assert.deepEqual(calls.find(call => call.method === "bb--storage-retention.clearThread")?.input, { threadId: "thr-a" });
});

test("archived shortcuts select worktrees, storage or both and list what they leave out", async () => {
  const { ctx } = fakeBb();
  const items = [...(await worktreesSource.inventory(ctx)).items, ...(await threadStorageSource.inventory(ctx)).items];
  const worktrees = archivedSelection(items, "worktrees");
  assert.deepEqual(worktrees.selections, [{ itemId: "worktrees:env-a", actionId: "remove" }, { itemId: "worktrees:env-gt", actionId: "remove" }]);
  assert.deepEqual(worktrees.blocked.map(entry => entry.itemId), ["worktrees:env-dirty"]);
  assert.deepEqual(archivedSelection(items, "storage").selections, [{ itemId: "thread-storage:thr-a", actionId: "clear" }]);
  assert.equal(archivedSelection(items, "both").selections.length, 3);
});
