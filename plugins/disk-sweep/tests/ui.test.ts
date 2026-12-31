import { test } from "node:test";
import assert from "node:assert/strict";
import type { Item, MachineState, Report, ReviewedPlan, Run, ThreadLink } from "../src/shared/model.ts";
import {
  imageRow, rowGain, adoptPlanSelection, activeShortcut, availableCleanup, headline, inStorageView, isLiveWorktree, planTotals, selectView, splitNotes, applyArchivedShortcut, applyRequest, archivedCounts, commandLine, compactSum, confirmationOf, confirmationStale, estimateText, formatBytes,
  clearItems, gainText, reconcileSelection, platformName, planView, runSummary, sections, selectAll, selectionTotals, stateForVisit, threadState, toggleItem,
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
  assert.equal(compactSum({ count: 4, exactBytes: 4_200_000_000, aboutBytes: 2_100_000_000, upToBytes: 0, unknownCount: 1 }), "4.2 GB · ≈ 2.1 GB · 1 unknown");
  assert.deepEqual(["macos", "darwin", "windows", "linux", "other"].map(platformName), ["macOS", "macOS", "Windows", "Linux", "Other OS"]);
  assert.equal(threadState(thread("t", true, "active")).tone, "warning");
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
  const heldTree = item("worktrees", "tree-e", { group: "worktree-held", threads: [thread("t8", true)] });
  const unlinkedTree = item("worktrees", "tree-f");
  const cache = item("caches", "npm");
  const scan = report([cache, archivedTree, liveTree, blockedTree, pending, storage, failedTree, heldTree, unlinkedTree]);

  assert.deepEqual(archivedCounts(scan), { worktree: { eligible: 1, blocked: 3 }, storage: { eligible: 1, blocked: 0 } });
  const bulk = selectAll(new Map(), scan.items);
  assert.equal(bulk.has(heldTree.id) || bulk.has(unlinkedTree.id), false, "kept and unlinked worktrees are never bulk-selected");
  assert.equal(applyArchivedShortcut(new Map(), scan, "both").has(heldTree.id), false);
  assert.equal(toggleItem(new Map(), heldTree, true).get(heldTree.id), "remove", "a checkbox still selects a kept worktree");
  assert.equal(toggleItem(new Map(), failedTree, true).size, 0, "recovery is chosen only by name");
  assert.equal(selectAll(new Map(), scan.items).has(failedTree.id), false, "recovery is never bulk-selected");
  assert.deepEqual(sections(scan).find(section => section.id === "worktrees")?.groups.map(group => group.group), ["gt-pending", "worktree", "worktree-held"]);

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

test("storage views count and select threads by state, largest first, and open threads only on purpose", () => {
  const storage = (key: string, bytes: number, link: ThreadLink, actionId: string | null) => item("thread-storage", key, {
    allocatedBytes: bytes, gain: { kind: "exact", bytes }, threads: [{ ...link, relation: "storage" }],
    actions: [{ id: actionId ?? "clear-idle", label: "Clear", mode: "apply", extraConfirm: "Only copy", disabledReason: actionId ? null : "Working" }], disabledReason: actionId ? null : "Working",
  });
  const rows = [
    storage("old", 10, thread("old", true), "clear"), storage("idle", 30, thread("idle", false), "clear-idle"),
    storage("busy", 40, thread("busy", false, "active"), null), storage("odd", 20, thread("odd", false, null), null),
  ];
  const scan = report([...rows, item("caches", "npm")]);
  const items = sections(scan).find(section => section.id === "thread-storage")!.items;
  assert.deepEqual(items.map(row => row.key), ["busy", "idle", "odd", "old"]);
  assert.deepEqual((["all", "idle", "archived"] as const).map(view => items.filter(row => inStorageView(row, view)).length), [4, 1, 1]);
  const picked = (view: "all" | "idle" | "archived") => [...selectView(new Map(), items.filter(row => inStorageView(row, view)), view).values()];
  assert.deepEqual([picked("all"), picked("idle"), picked("archived")], [["clear"], ["clear-idle"], ["clear"]]);
  assert.equal(selectAll(new Map(), scan.items).has("thread-storage:idle"), false);
  assert.equal(applyArchivedShortcut(new Map(), scan, "both").has("thread-storage:idle"), false);
  assert.equal(toggleItem(new Map(), items[1]!, true).get("thread-storage:idle"), "clear-idle");
});

test("the available estimate covers routine cleanup only and says what it leaves out", () => {
  const forced = item("versions", "blocked", { allocatedBytes: 500, actions: [
    { id: "remove", label: "Remove", mode: "apply", extraConfirm: null, disabledReason: "In use" },
    { id: "force-remove", label: "Force remove", mode: "apply", extraConfirm: "Breaks it", disabledReason: null },
  ] });
  const live = item("worktrees", "live", { threads: [thread("a", true), thread("b", false)], disabledReason: "Live thread" });
  const scan = report([
    item("caches", "npm"), item("caches", "npm-nested", { paths: ["/fixture/caches/npm/inner"] }),
    item("caches", "uv", { gain: { kind: "upTo", bytes: 3000 } }), item("caches", "go", { gain: { kind: "unknown", bytes: null } }),
    item("worktrees", "done", { threads: [thread("c", true)], gain: { kind: "about", bytes: 200 } }), item("worktrees", "held", { group: "worktree-held" }),
    live, forced, item("artifacts", "venv", { actions: [], allocatedBytes: 9000 }), item("artifacts", "venv-bb", { group: "bb-artifact", actions: [] }),
  ]);
  const available = availableCleanup(scan);
  assert.deepEqual(available.categories.map(({ id, sum }) => [id, sum.exactBytes, sum.aboutBytes, sum.upToBytes, sum.unknownCount]), [["caches", 1000, 0, 3000, 1], ["worktrees", 0, 200, 0, 0]]);
  assert.equal(headline(available.total).value, `Up to ${formatBytes(4200)}`);
  assert.deepEqual(available.excluded.map(entry => [entry.key, entry.count, entry.bytes]), [["individual", 1, 1000], ["force", 1, 500], ["blocked", 1, 1000], ["report", 1, 9000]]);
  assert.deepEqual(scan.items.filter(isLiveWorktree).map(row => row.key), ["live"]);

  const chosen = new Map([[forced.id, "force-remove"], ["caches:npm", "remove"]]);
  const totals = selectionTotals(scan, chosen);
  assert.equal(totals.forced, 1);
  assert.equal(totals.apply.exactBytes, 1000);
  const operation = { id: "x", itemId: forced.id, source: "versions" as const, actionId: "force-remove", title: "", effects: "", steps: [], gain: { kind: "exact" as const, bytes: 500 }, measurePaths: ["/fixture/x"], extraConfirm: "Breaks it", fingerprint: "f", digest: "d" };
  assert.deepEqual([planTotals([operation]).sum.exactBytes, planTotals([operation]).forced], [0, 1]);
});

test("a row shows notes about its state and keeps fixed explanations in its details", () => {
  const partial = "Not fully measured, so no estimate: /fixture/a: unreadable";
  assert.deepEqual(splitNotes(item("caches", "go", { notes: ["The module cache is never touched.", partial] })), { state: [partial], fixed: ["The module cache is never touched."] });
  const notes = ["Has commits not merged into its base branch.", "3 uncommitted or untracked files."];
  assert.deepEqual(splitNotes(item("worktrees", "a", { notes: [...notes, "No thread runs in or links this worktree."] })).state, notes);
  const risk = "The version is unknown. Removing it may break remote connections.";
  assert.deepEqual(splitNotes(item("versions", "b", { notes: [risk] })).state, [risk], "a risk stays in view");
});

test("unverified releases require individual selection in every scope", () => {
  const risky = item("versions", "unknown", { group: "vscode-server", actions: [{
    id: "remove-unverified", label: "Remove unverified release", mode: "apply", extraConfirm: "Unverified", disabledReason: null,
  }] });
  const scan = report([risky, item("versions", "old")]);
  const section = sections(scan)[0]!;
  for (const scope of [scan.items, section.items, ...section.groups.map(group => group.items)]) {
    assert.equal(selectAll(new Map(), scope).has(risky.id), false);
  }
  const chosen = toggleItem(new Map(), risky, true);
  assert.equal(chosen.get(risky.id), "remove-unverified");
  assert.equal(selectionTotals(scan, chosen).risky, 1);
});

test("Docker images are chosen one by one, only while nothing uses them, and are in no estimate", () => {
  const image = (id: string, overrides = {}) => ({ name: `example/${id}`, id, links: 0, bytes: 10, uniqueBytes: 5, containers: [], ...overrides });
  const row = (key: string, disabledReason: string | null = null) => item("docker-images", key, {
    detail: key, paths: [], allocatedBytes: null, gain: { kind: "unknown", bytes: null }, disabledReason,
    actions: [{ id: "remove-image", label: "Remove image", mode: "apply", extraConfirm: "Sure?", disabledReason: null }],
  });
  const free = row("free");
  const scan = report([item("caches", "npm"), free, row("used", "Used by container shop-db-1 (exited)")]);
  assert.equal(imageRow(image("free"), scan.items).item, free);
  assert.deepEqual(imageRow(image("used"), scan.items), { item: null, use: "Used by container shop-db-1 (exited)" });
  assert.deepEqual(imageRow(image("free", { links: 2 }), scan.items), { item: null, use: "Used by 2 containers" }, "two reads that disagree offer nothing");
  assert.equal(imageRow(image("old-report"), scan.items).item, null);
  assert.deepEqual([...selectAll(new Map(), scan.items).keys()], ["caches:npm"]);
  assert.deepEqual([availableCleanup(scan).total.count, availableCleanup(scan).total.unknownCount, availableCleanup(scan).excluded.length], [1, 0, 0]);
  const chosen = toggleItem(new Map(), free, true);
  assert.equal(chosen.get(free.id), "remove-image");
  assert.deepEqual([selectionTotals(scan, chosen).risky, selectionTotals(scan, chosen).apply.unknownCount], [1, 1]);
});

test("a blocked release does not say it frees its size until Force remove is chosen", () => {
  const offer = (id: string, disabledReason: string | null) => ({ id, label: id, mode: "apply" as const, extraConfirm: null, disabledReason });
  const forced = item("versions", "forced", { actions: [offer("remove", "In use"), offer("force-remove", null)] });
  assert.equal(rowGain(item("versions", "current", { actions: [], disabledReason: "Current release" }), null), null);
  assert.deepEqual([rowGain(forced, null), rowGain(forced, "force-remove"), rowGain(item("versions", "old"), null)], [null, "Frees 1.0 KB", "Frees 1.0 KB"]);
});

test("clearing a whole cache is picked only on its own row, and blocked rows promise no space", () => {
  const offer = (id: string, overrides = {}) => ({ id, label: id, mode: "apply" as const, extraConfirm: "Sure?", disabledReason: null, individual: true, ...overrides });
  const go = item("caches", "go", { actions: [offer("trim-2d", { individual: undefined, disabledReason: "Nothing is old enough" }), offer("clean-all", { command: "go clean -cache", gain: { kind: "exact", bytes: 900 } })] });
  const uv = item("caches", "uv", { actions: [offer("prune", { individual: undefined }), offer("clean-all")] });
  const separate = item("caches", "uv-cache@/fixture/uv", { actions: [offer("prune"), offer("clean-all")] });
  const orphan = item("thread-storage", "thr_gone", { actions: [offer("remove-orphan")] });
  const agent = item("agent-temp", "ended@/fixture", { actions: [offer("remove-ended")] });
  const scan = report([go, uv, separate, orphan, agent]);
  assert.deepEqual([...selectAll(new Map(), scan.items)], [["caches:uv", "prune"]]);
  assert.equal(toggleItem(new Map(), go, true).get(go.id), "clean-all");
  assert.equal(toggleItem(new Map(), separate, true).size, 0, "two one-by-one actions need a choice");
  assert.equal(rowGain(go, null), "Frees 900 B");
  assert.equal(selectionTotals(scan, new Map([[go.id, "clean-all"]])).apply.exactBytes, 900);
  assert.equal(rowGain(item("thread-storage", "thr_held", { actions: [offer("remove-orphan", { disabledReason: "In use" })] }), null), null);
  assert.deepEqual(scan.items.filter(entry => inStorageView(entry, "leftover")), [orphan]);
  assert.deepEqual(sections(scan).map(section => section.id), ["caches", "thread-storage", "agent-temp"]);
});

test("an empty first response cannot expose late stale inventory or errors on refresh or failed rescans", () => {
  const previous: MachineState = {
    machineId: "machine-a", report: report([]), plan: null, run: null,
    scan: { state: "failed", startedAt: 1000, progress: null, error: "Old failure" },
  };
  const now = 1000 + 15 * 60_000;
  const open = stateForVisit(now - 1);
  const reenter = stateForVisit(now);
  assert.deepEqual(open(previous), previous);
  const empty: MachineState = {
    ...previous, report: null, scan: { state: "idle", startedAt: null, progress: null, error: null },
  };
  assert.deepEqual(reenter(empty), empty);
  assert.deepEqual(reenter(previous), empty);
  const retry = { ...previous, scan: { ...previous.scan, startedAt: now, error: "New failure" } };
  assert.deepEqual(reenter(retry), { ...retry, report: null });
  const fresh = { ...report([]), scanId: "scan-2", finishedAt: now + 1 };
  assert.equal(reenter({ ...previous, report: fresh }).report, fresh);
});

test("a long scan already running on entry can still report a new failure", () => {
  const visit = stateForVisit(2_000_000);
  const active: MachineState = {
    machineId: "machine-a", report: null, plan: null, run: null,
    scan: { state: "running", startedAt: 1000, progress: "Measuring", error: null },
  };
  assert.equal(visit(active).scan.state, "running");
  const failed = { ...active.scan, state: "failed" as const, error: "New failure", progress: null };
  assert.equal(visit({ ...active, scan: failed }).scan, failed);
});

test("a held plan restores operations and refusals on return and still requires matching confirmation", () => {
  const cache = item("caches", "npm");
  const scan = report([cache, item("versions", "zed-1")]);
  const plan: ReviewedPlan = {
    token: "token-1", machineId: "machine-a", scanId: "scan-1", createdAt: 2_000_000,
    operations: [{ id: "caches:npm#remove", itemId: "caches:npm", source: "caches", actionId: "remove", title: "Clean npm", effects: "Removes the cache.",
      steps: [{ type: "remove", root: "/fixture/caches", paths: ["/fixture/caches/npm"] }], gain: { kind: "exact", bytes: 1000 },
      measurePaths: ["/fixture/caches/npm"], extraConfirm: "Sure?", fingerprint: "f", digest: "d" }],
    refused: [{ itemId: "versions:zed-1", actionId: "remove", status: "preview-only", reason: "Preview only" }],
    totals: { operations: 1, exactBytes: 1000, aboutBytes: 0, upToBytes: 0, unknownCount: 0 },
  };
  const reviewing: MachineState = { machineId: "machine-a", report: scan, plan, run: null,
    scan: { state: "done", startedAt: 0, progress: null, error: null } };
  // Return to this machine while a review of an older report is still being prepared.
  const visit = stateForVisit(plan.createdAt - 1);
  const withoutPlan = { ...reviewing, plan: null };
  assert.equal(visit(withoutPlan).report, null);
  const arrived = visit(reviewing);
  assert.equal(arrived.plan, plan);
  assert.equal(arrived.report, scan);
  assert.equal(visit(withoutPlan).report, scan, "Back keeps the reviewed inventory");
  const later = stateForVisit(plan.createdAt + 15 * 60_000);
  assert.equal(later(reviewing).plan, null);
  assert.equal(later(reviewing).report, null);
  const same = new Map([["caches:npm", "remove"], ["versions:zed-1", "remove"]]);
  const view = planView(plan, scan, same, "machine-a");
  assert.equal(view.blocker, null);
  assert.equal(view.selectionChanged, false);
  assert.deepEqual(view.needsAcknowledgement, ["caches:npm#remove"]);
  assert.equal(view.previews.length, 1);
  assert.equal(planView(plan, scan, new Map([["caches:npm", "remove"]]), "machine-a").selectionChanged, true);
  const restored = adoptPlanSelection(new Map(), arrived.plan, arrived.report, "machine-a");
  assert.deepEqual(restored, same);
  assert.equal(planView(plan, scan, restored, "machine-a").blocker, null);
  assert.equal(adoptPlanSelection(new Map(), plan, scan, "machine-b").size, 0);
  assert.equal(adoptPlanSelection(new Map(), plan, { ...scan, scanId: "new" }, "machine-a").size, 0);
  assert.equal(planView(plan, scan, same, "machine-b").blocker, "This dry run belongs to another machine.");

  // The confirmation is a copy bound to one token and machine; acknowledgements cover only its operations.
  const confirmation = confirmationOf(plan);
  assert.equal(applyRequest(confirmation, new Set()), null, "every extra confirmation must be ticked");
  assert.deepEqual(applyRequest(confirmation, new Set(["caches:npm#remove", "other#op"])),
    { machineId: "machine-a", token: "token-1", confirmCount: 1, acknowledged: ["caches:npm#remove"] });
  assert.equal(confirmationStale(confirmation, view, "machine-a"), null);
  assert.match(confirmationStale(confirmation, planView({ ...plan, token: "token-2" }, scan, same, "machine-a"), "machine-a") ?? "", /replaced/);
  assert.match(confirmationStale(confirmation, null, "machine-a") ?? "", /discarded/);
  assert.match(confirmationStale(confirmation, view, "machine-b") ?? "", /Another machine/);
  assert.match(confirmationStale(confirmation, planView(plan, scan, new Map(), "machine-a"), "machine-a") ?? "", /selection changed/);

  // Review totals count an operation inside another one's paths once.
  const nested = { ...plan.operations[0]!, id: "worktrees:w#remove", itemId: "worktrees:w", measurePaths: ["/fixture/caches/npm/inner"], gain: { kind: "about" as const, bytes: 900 } };
  const totals = planView({ ...plan, operations: [plan.operations[0]!, nested] }, scan, same, "machine-a").totals;
  assert.deepEqual(totals.sum, { count: 2, exactBytes: 1000, aboutBytes: 0, upToBytes: 0, unknownCount: 0 });
  assert.equal(totals.covered, 1);

  const run: Run = { runId: "r", planToken: "token-1", machineId: "machine-a", state: "done", startedAt: plan.createdAt, finishedAt: 4_000_000, freeBefore: 10_000, freeAfter: 10_900,
    outcomes: [
      { operationId: "a", status: "done", reason: null, beforeBytes: 1000, afterBytes: 100, output: "" },
      { operationId: "b", status: "skipped", reason: "Busy", beforeBytes: null, afterBytes: null, output: "" },
    ] };
  assert.deepEqual(runSummary(run), { done: 1, skipped: 1, failed: 0, measured: 900, unmeasured: 1, freeChange: 900 });
  const finished = { ...reviewing, plan: null, run };
  const active = { ...finished, run: { ...run, state: "running" as const, finishedAt: null } };
  assert.equal(stateForVisit(4_000_000)(active).run, active.run);
  assert.equal(visit(finished).run, run);
  assert.equal(stateForVisit(4_000_000)(finished).run, run);
  assert.equal(stateForVisit(5_000_000)(finished).run, null);
});

test("group selection and clear stay scoped and skip protected releases", () => {
  const versions = report([
    item("versions", "codex", { group: "codex" }), item("versions", "zed", { group: "zed" }),
    item("versions", "old-a", { group: "vscode-server" }),
    item("versions", "old-b", { group: "vscode-server" }),
    item("versions", "current", { group: "vscode-server", disabledReason: "Current" }),
  ]);
  const group = sections(versions)[0]!.groups.find(group => group.label === "VS Code Server")!;
  const other = new Map([["caches:npm", "clean"]]);
  const chosen = selectAll(other, group.items);
  assert.deepEqual([...chosen.keys()], ["caches:npm", "versions:old-a", "versions:old-b"]);
  assert.deepEqual(clearItems(chosen, group.items), other);
});

test("empty rows disappear from inventory, shortcuts and stale selections, independent of gain", () => {
  const empty = item("worktrees", "empty", { allocatedBytes: 0, threads: [thread("a", true)] });
  const unknown = item("caches", "npm", { allocatedBytes: null });
  const kept = item("caches", "go", { gain: { kind: "exact", bytes: 0 } });
  const scan = report([empty, unknown, kept, item("caches", "uv", { allocatedBytes: 0 })]);
  assert.deepEqual(sections(scan).map(section => section.groups.map(group => group.group)), [["npm", "go"]]);
  assert.deepEqual([...selectAll(new Map(), scan.items).keys()], [unknown.id, kept.id]);
  assert.deepEqual(archivedCounts(scan).worktree, { eligible: 0, blocked: 0 });
  const stale = new Map([[empty.id, "remove"]]);
  assert.equal(reconcileSelection(stale, scan).size, 0);
  assert.equal(applyArchivedShortcut(stale, scan, "both").size, 0);
  assert.equal(selectionTotals(scan, stale).apply.count, 0);
});
