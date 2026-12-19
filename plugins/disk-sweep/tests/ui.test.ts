import { test } from "node:test";
import assert from "node:assert/strict";
import type { Item, Report, ReviewedPlan, ThreadLink } from "../src/shared/model.ts";
import {
  activeShortcut, applyArchivedShortcut, archivedCounts, commandLine, estimateText, formatBytes, gainText, planView, runSummary, sections, selectAll,
  selectionTotals, toggleItem,
} from "../ui/logic.ts";

const thread = (threadId: string, archived: boolean, status: string | null = "idle"): ThreadLink =>
  ({ threadId, title: `Thread ${threadId}`, relation: "primary", archived, archivedAt: archived ? 1 : null, status });

function item(source: Item["source"], key: string, overrides: Partial<Item> = {}): Item {
  return {
    id: `${source}:${key}`, source, key, group: source === "worktrees" ? "worktree" : source === "caches" ? key : source,
    label: key, detail: null, paths: [`/fixture/${source}/${key}`], allocatedBytes: 1000, gain: { kind: "exact", bytes: 1000 },
    provenance: [], actions: [{ id: "remove", label: "Remove", mode: "apply", extraConfirm: null, disabledReason: null }],
    disabledReason: null, threads: [], notes: [], ...overrides,
  };
}

const report = (items: Item[]): Report => ({
  scanId: "scan-1", machineId: "machine-a", platform: "darwin", startedAt: 0, finishedAt: 1000,
  shell: { mode: "login", path: null, message: null }, volume: null,
  snapshots: { state: "not-applicable", count: null, privateBytes: null, message: null },
  uncovered: null, tools: [], sources: [], items, errors: [],
});

test("formats decimal sizes, estimates and display commands", () => {
  assert.equal(formatBytes(1_234_000_000), "1.2 GB");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(estimateText({ kind: "upTo", bytes: 3_000_000 }), "Up to 3.0 MB");
  assert.equal(estimateText({ kind: "unknown", bytes: null }), "Unknown gain");
  assert.equal(gainText({ kind: "about", bytes: 2_100_000_000 }), "Frees about 2.1 GB");
  assert.equal(commandLine(["/fake/bin/npm", "cache", "clean", "--force", "it's here"]), `/fake/bin/npm cache clean --force 'it'\\''s here'`);
});

test("archived shortcuts replace only the archived selection and never cross scopes", () => {
  const archivedTree = item("worktrees", "tree-a", { threads: [thread("t1", true), thread("t2", true)] });
  const liveTree = item("worktrees", "tree-b", { threads: [thread("t3", true), thread("t4", false, "running")] });
  const blockedTree = item("worktrees", "tree-c", { threads: [thread("t5", true)], disabledReason: "Dirty checkout" });
  const pending = item("worktrees", "kept-1", { group: "gt-pending", threads: [thread("t6", true)] });
  const storage = item("thread-storage", "t1", { threads: [{ ...thread("t1", true), relation: "storage" }],
    actions: [{ id: "clear", label: "Clear thread storage", mode: "apply", extraConfirm: "Saved files may be the only copy", disabledReason: null }] });
  const failedTree = item("worktrees", "tree-d", { threads: [thread("t7", true)], actions: [
    { id: "remove", label: "Remove worktree", mode: "apply", extraConfirm: null, disabledReason: "Its last removal failed and needs recovery; use Recover." },
    { id: "recover", label: "Recover failed removal", mode: "apply", extraConfirm: "I inspected the failed removal.", disabledReason: null },
  ] });
  const cache = item("caches", "npm");
  const scan = report([cache, archivedTree, liveTree, blockedTree, pending, storage, failedTree]);

  assert.deepEqual(archivedCounts(scan), { worktree: { eligible: 1, blocked: 2 }, storage: { eligible: 1, blocked: 0 } });
  assert.equal(toggleItem(new Map(), failedTree, true).size, 0, "recovery is chosen only by name");
  assert.equal(selectAll(new Map(), scan.items).has(failedTree.id), false, "recovery is never bulk-selected");
  assert.deepEqual(sections(scan).find(section => section.id === "worktrees")?.groups.map(group => group.group), ["gt-pending", "worktree"]);

  const manual = toggleItem(toggleItem(new Map(), cache, true), liveTree, true);
  const trees = applyArchivedShortcut(manual, scan, "worktrees");
  assert.deepEqual([...trees.keys()].sort(), ["caches:npm", "worktrees:tree-a", "worktrees:tree-b"]);
  assert.equal(activeShortcut(trees, scan), "worktrees");

  const stored = applyArchivedShortcut(trees, scan, "storage");
  assert.deepEqual([...stored.keys()].sort(), ["caches:npm", "thread-storage:t1", "worktrees:tree-b"]);
  assert.equal(activeShortcut(applyArchivedShortcut(stored, scan, "both"), scan), "both");
  assert.equal(selectAll(new Map(), scan.items).has(pending.id), false, "a pending gt decision is never bulk-selected");
});

test("selection totals keep kinds apart and count shared paths once", () => {
  const parent = item("caches", "go", { paths: ["/fixture/go"], gain: { kind: "about", bytes: 5000 } });
  const child = item("caches", "go-build", { paths: ["/fixture/go/build"], gain: { kind: "about", bytes: 2000 } });
  const straddling = item("caches", "mixed", { paths: ["/fixture/go/mod", "/fixture/other"], gain: { kind: "exact", bytes: 700 } });
  const prune = item("caches", "uv", { gain: { kind: "upTo", bytes: 300 } });
  const preview = item("versions", "codex-1", { gain: { kind: "exact", bytes: 50 },
    actions: [{ id: "show", label: "Show", mode: "preview", extraConfirm: null, disabledReason: null }] });
  const scan = report([parent, child, straddling, prune, preview]);
  const totals = selectionTotals(scan, selectAll(new Map(), scan.items));
  assert.deepEqual(totals.apply, { count: 4, exactBytes: 0, aboutBytes: 5000, upToBytes: 300, unknownCount: 1 });
  assert.deepEqual(totals.preview, { count: 1, exactBytes: 50, aboutBytes: 0, upToBytes: 0, unknownCount: 0 });
  assert.equal(totals.covered, 1);
  assert.equal(totals.contested, 1);
});

test("a dry run is applicable only for the same selection before it expires, and runs summarize observed change", () => {
  const cache = item("caches", "npm");
  const scan = report([cache, item("versions", "zed-1")]);
  const plan: ReviewedPlan = {
    token: "token-1", machineId: "machine-a", scanId: "scan-1", createdAt: 0, expiresAt: 300_000,
    operations: [{ id: "caches:npm#remove", itemId: "caches:npm", source: "caches", actionId: "remove", title: "Clean npm", effects: "Removes the cache.",
      steps: [{ type: "remove", root: "/fixture/caches", paths: ["/fixture/caches/npm"] }], gain: { kind: "exact", bytes: 1000 },
      measurePaths: ["/fixture/caches/npm"], extraConfirm: "Sure?", fingerprint: "f", digest: "d" }],
    refused: [{ itemId: "versions:zed-1", actionId: "remove", status: "preview-only", reason: "Preview only" }],
    totals: { operations: 1, exactBytes: 1000, aboutBytes: 0, upToBytes: 0, unknownCount: 0 },
  };
  const same = new Map([["caches:npm", "remove"], ["versions:zed-1", "remove"]]);
  const view = planView(plan, scan, same, 60_000);
  assert.equal(view.selectionChanged, false);
  assert.equal(view.expired, false);
  assert.equal(view.secondsLeft, 240);
  assert.deepEqual(view.needsAcknowledgement, ["caches:npm#remove"]);
  assert.equal(view.previews.length, 1);
  assert.equal(planView(plan, scan, new Map([["caches:npm", "remove"]]), 60_000).selectionChanged, true);
  assert.equal(planView(plan, scan, same, 300_000).expired, true);

  assert.deepEqual(runSummary({ runId: "r", planToken: "token-1", machineId: "machine-a", state: "done", startedAt: 0, finishedAt: 1, freeBefore: 10_000, freeAfter: 10_900,
    outcomes: [
      { operationId: "a", status: "done", reason: null, beforeBytes: 1000, afterBytes: 100, output: "" },
      { operationId: "b", status: "skipped", reason: "Busy", beforeBytes: null, afterBytes: null, output: "" },
    ] }), { done: 1, skipped: 1, failed: 0, measured: 900, unmeasured: 1, freeChange: 900 });
});
