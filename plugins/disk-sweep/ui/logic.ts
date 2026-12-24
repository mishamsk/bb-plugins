// Owner: C. Pure page logic: selection, archived shortcuts, totals and formatting. No React, so
// tests/ui.test.ts covers it directly.
import { inInventory } from "../src/shared/model.ts";
import type { ActionOffer, Estimate, Item, Machine, MachineState, Operation, Outcome, Report, ReviewedPlan, Run, Selection, SourceId, ThreadLink } from "../src/shared/model.ts";
import { limits } from "../src/shared/settings.ts";

// ── Formatting ────────────────────────────────────────────────────────────────────────────────

/** Decimal units for display; arithmetic always stays in raw bytes. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "Unknown";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (Math.abs(value) >= 1000 && unit < units.length - 1) { value /= 1000; unit += 1; }
  if (unit === 0) return `${value} B`;
  const digits = Math.abs(value) >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

/** A signed change, such as "+1.2 GB" freed or "−300 MB". Zero stays "0 B". */
export function formatSigned(bytes: number | null): string {
  if (bytes === null) return "Unavailable";
  if (bytes === 0) return "0 B";
  return `${bytes > 0 ? "+" : "−"}${formatBytes(Math.abs(bytes))}`;
}

export function estimateText(estimate: Estimate): string {
  if (estimate.kind === "unknown" || estimate.bytes === null) return "Unknown gain";
  if (estimate.kind === "exact") return formatBytes(estimate.bytes);
  if (estimate.kind === "about") return `About ${formatBytes(estimate.bytes)}`;
  return `Up to ${formatBytes(estimate.bytes)}`;
}

/** The same estimate phrased as what an action gives back, for rows and operations. */
export function gainText(estimate: Estimate): string {
  if (estimate.kind === "unknown" || estimate.bytes === null) return "Gain unknown";
  if (estimate.kind === "exact") return `Frees ${formatBytes(estimate.bytes)}`;
  return `Frees ${estimate.kind === "about" ? "about" : "up to"} ${formatBytes(estimate.bytes)}`;
}

export const estimateKindLabel: Record<Estimate["kind"], string> = {
  exact: "Exact", about: "About", upTo: "Up to", unknown: "Unknown",
};

/** Display-only shell quoting of an argv; commands never run through a shell. */
export function commandLine(argv: readonly string[]): string {
  return argv.map(arg => /^[A-Za-z0-9_./=:,@%+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${String(seconds % 60).padStart(2, "0")} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

// ── Sections and groups ───────────────────────────────────────────────────────────────────────

export type SectionId = Exclude<SourceId, "snapshots">;

export const sectionOrder: readonly { id: SectionId; title: string; blurb: string }[] = [
  { id: "caches", title: "Tool caches", blurb: "Caches the tools on this machine report for themselves. Each action is the tool's own cleanup command or an exact list of paths." },
  { id: "versions", title: "Old tool versions", blurb: "Older CLI and server releases. The current, newest and running releases stay." },
  { id: "worktrees", title: "Worktrees", blurb: "bb worktrees with every linked thread, and worktrees gt Worktrees kept for a decision." },
  { id: "thread-storage", title: "Thread storage", blurb: "Saved files of each thread. They may be the only copy; the conversation stays." },
  { id: "trash", title: "Trash", blurb: "Files already in the Trash." },
];

const groupLabels: Record<string, string> = {
  npm: "npm", pnpm: "pnpm", uv: "uv", ccache: "ccache", go: "Go", docker: "Docker build cache", brew: "Homebrew", mise: "mise",
  codex: "Codex CLI", "vscode-server": "VS Code Server", zed: "Zed server",
  worktree: "Worktrees", "worktree-held": "Worktrees you keep", "gt-pending": "Waiting for a decision in gt Worktrees", "thread-storage": "Thread storage", trash: "Trash",
};

export function groupLabel(group: string): string {
  return groupLabels[group] ?? group.replace(/[-_]+/g, " ").replace(/^\w/, letter => letter.toUpperCase());
}

/** gt Worktrees items that wait for the user's decision; never part of an archived shortcut. */
export const isGtPending = (item: Item) => item.source === "worktrees" && item.group.startsWith("gt");

/** A worktree you created to keep (bb `heldBy: user`); only ever selected by its own checkbox. */
export const isUserHeld = (item: Item) => item.source === "worktrees" && item.group === "worktree-held";

/**
 * Rows a bulk action never picks: pending gt decisions, worktrees you keep, and worktrees no thread
 * runs in or links (nothing shows whose work they hold). A checkbox can still select them.
 */
export const bulkExcluded = (item: Item) => isGtPending(item) || isUserHeld(item) || isRisky(item) || (item.source === "worktrees" && item.threads.length === 0);

/**
 * Actions on something Disk Sweep could not verify, such as an unknown VS Code build. A row's own
 * checkbox can pick one; Select all and the archived shortcuts never do, at any level.
 */
export const riskyActions: ReadonlySet<string> = new Set(["remove-unverified"]);
export const isRiskyAction = (actionId: string) => riskyActions.has(actionId);
/** The row offers a risky action, so bulk selection leaves it out entirely. */
export const isRisky = (item: Item) => item.actions.some(action => isRiskyAction(action.id));

export type ItemGroup = { group: string; label: string; items: Item[] };
export type Section = { id: SectionId; title: string; blurb: string; groups: ItemGroup[]; items: Item[] };

/** Report items by section then group, in report order; empty sections are left out. */
export function sections(report: Report): Section[] {
  return sectionOrder.map(({ id, title, blurb }) => {
    const items = report.items.filter(item => item.source === id && inInventory(item));
    const groups: ItemGroup[] = [];
    for (const item of items) {
      let entry = groups.find(group => group.group === item.group);
      if (!entry) { entry = { group: item.group, label: groupLabel(item.group), items: [] }; groups.push(entry); }
      entry.items.push(item);
    }
    // Pending gt decisions first: they are the ones that need a person.
    groups.sort((a, b) => Number(b.group.startsWith("gt")) - Number(a.group.startsWith("gt")));
    return { id, title, blurb, groups, items };
  }).filter(section => section.items.length > 0);
}

// ── Selection ─────────────────────────────────────────────────────────────────────────────────

/** One chosen action per item: itemId → actionId. */
export type SelectionMap = ReadonlyMap<string, string>;

export const enabledActions = (item: Item): ActionOffer[] => inInventory(item) && item.disabledReason === null ? item.actions.filter(action => action.disabledReason === null) : [];
export const isSelectable = (item: Item) => enabledActions(item).length > 0;

/** Actions taken only when chosen by name, never by a checkbox default or a bulk shortcut. */
export const explicitOnlyActions: ReadonlySet<string> = new Set(["recover"]);

/** The action a checkbox or bulk shortcut picks: the first enabled apply action, else the first enabled preview; never an explicit-only one. */
export function defaultAction(item: Item): ActionOffer | null {
  const actions = enabledActions(item).filter(action => !explicitOnlyActions.has(action.id));
  return actions.find(action => action.mode === "apply") ?? actions[0] ?? null;
}

/** Why a row cannot be selected, or null. */
export function blockedReason(item: Item): string | null {
  if (item.disabledReason) return item.disabledReason;
  if (item.actions.length === 0) return "Report only: no action is offered for this item.";
  if (!isSelectable(item)) return item.actions.map(action => action.disabledReason).find(Boolean) ?? "No action is available now.";
  return null;
}

export function toggleItem(selection: SelectionMap, item: Item, on: boolean): Map<string, string> {
  const next = new Map(selection);
  const action = defaultAction(item);
  if (on && action) next.set(item.id, action.id); else next.delete(item.id);
  return next;
}

export function chooseAction(selection: SelectionMap, item: Item, actionId: string): Map<string, string> {
  const next = new Map(selection);
  if (enabledActions(item).some(action => action.id === actionId)) next.set(item.id, actionId);
  return next;
}

export const bulkAction = (item: Item) => bulkExcluded(item) ? null : defaultAction(item);

/** Select every selectable item that is not selected yet, keeping chosen actions. */
export function selectAll(selection: SelectionMap, items: readonly Item[]): Map<string, string> {
  const next = new Map(selection);
  for (const item of items) {
    const action = bulkAction(item);
    if (action && !next.has(item.id)) next.set(item.id, action.id);
  }
  return next;
}

export function clearItems(selection: SelectionMap, items: readonly Item[]): Map<string, string> {
  const next = new Map(selection);
  for (const item of items) next.delete(item.id);
  return next;
}

/** Drop selections whose item or action is gone or disabled in this report. */
export function reconcileSelection(selection: SelectionMap, report: Report | null): Map<string, string> {
  const next = new Map<string, string>();
  if (!report) return next;
  const byId = new Map(report.items.map(item => [item.id, item]));
  for (const [itemId, actionId] of selection) {
    const item = byId.get(itemId);
    if (item && enabledActions(item).some(action => action.id === actionId)) next.set(itemId, actionId);
  }
  return next;
}

export const toSelections = (selection: SelectionMap): Selection[] => [...selection].map(([itemId, actionId]) => ({ itemId, actionId }));
export const selectionKey = (itemId: string, actionId: string) => `${itemId}#${actionId}`;

// ── Archived shortcuts ────────────────────────────────────────────────────────────────────────

export type ArchivedScope = "worktree" | "storage";
export type ArchivedShortcut = "worktrees" | "storage" | "both";

export function archivedScope(item: Item): ArchivedScope | null {
  if (!inInventory(item)) return null;
  if (item.source === "worktrees" && !isGtPending(item)) return "worktree";
  if (item.source === "thread-storage") return "storage";
  return null;
}

/** Every linked thread is archived. An item without any thread link is never "archived". */
export const allThreadsArchived = (item: Item) => item.threads.length > 0 && item.threads.every(thread => thread.archived);

/** The only action each archived shortcut takes: removing a worktree, or clearing thread storage. */
const archivedActionIds: Record<ArchivedScope, string> = { worktree: "remove", storage: "clear" };

/** The action an archived shortcut picks, or null when the row is not eligible. Recovery and gt decisions are never picked. */
export function archivedAction(item: Item): ActionOffer | null {
  const scope = archivedScope(item);
  if (!scope || !allThreadsArchived(item) || bulkExcluded(item)) return null;
  return enabledActions(item).find(action => action.id === archivedActionIds[scope] && action.mode === "apply") ?? null;
}

export type ScopeCounts = { eligible: number; blocked: number };

/** Included and blocked counts for each scope: rows whose threads are all archived, eligible or not. */
export function archivedCounts(report: Report): Record<ArchivedScope, ScopeCounts> {
  const counts: Record<ArchivedScope, ScopeCounts> = { worktree: { eligible: 0, blocked: 0 }, storage: { eligible: 0, blocked: 0 } };
  for (const item of report.items) {
    const scope = archivedScope(item);
    if (!scope || !allThreadsArchived(item)) continue;
    if (archivedAction(item)) counts[scope].eligible += 1; else counts[scope].blocked += 1;
  }
  return counts;
}

/**
 * Replace only the archived part of the selection: drop every selected row whose threads are all
 * archived in either scope, then add the eligible rows of the chosen scope(s). Live rows chosen by
 * hand, caches and pending gt decisions stay as they are. One scope never selects the other.
 */
export function applyArchivedShortcut(selection: SelectionMap, report: Report, shortcut: ArchivedShortcut): Map<string, string> {
  const next = reconcileSelection(selection, report);
  const wanted = new Set<ArchivedScope>(shortcut === "both" ? ["worktree", "storage"] : [shortcut === "worktrees" ? "worktree" : "storage"]);
  for (const item of report.items) {
    const scope = archivedScope(item);
    if (!scope || !allThreadsArchived(item)) continue;
    next.delete(item.id);
    const action = archivedAction(item);
    if (wanted.has(scope) && action) next.set(item.id, action.id);
  }
  return next;
}

/** Which shortcut the current archived selection matches exactly, if any. */
export function activeShortcut(selection: SelectionMap, report: Report): ArchivedShortcut | null {
  const candidates: ArchivedShortcut[] = ["both", "worktrees", "storage"];
  const archivedIds = report.items.filter(item => archivedScope(item) && allThreadsArchived(item)).map(item => item.id);
  const chosen = archivedIds.filter(id => selection.has(id));
  if (chosen.length === 0) return null;
  for (const shortcut of candidates) {
    const expected = applyArchivedShortcut(new Map(), report, shortcut);
    if (expected.size === chosen.length && chosen.every(id => expected.get(id) === selection.get(id))) return shortcut;
  }
  return null;
}

// ── Totals ────────────────────────────────────────────────────────────────────────────────────

// One rule for the selection, the review and the server's dry-run totals: nested paths count once,
// partly overlapping ones count as unknown (src/shared/overlap.ts).
import { overlaps } from "../src/shared/overlap.ts";
export { overlaps, within, type Overlap } from "../src/shared/overlap.ts";

export type Sum = { count: number; exactBytes: number; aboutBytes: number; upToBytes: number; unknownCount: number };
const emptySum = (): Sum => ({ count: 0, exactBytes: 0, aboutBytes: 0, upToBytes: 0, unknownCount: 0 });

function addEstimate(sum: Sum, estimate: Estimate) {
  sum.count += 1;
  if (estimate.kind === "unknown" || estimate.bytes === null) sum.unknownCount += 1;
  else if (estimate.kind === "exact") sum.exactBytes += estimate.bytes;
  else if (estimate.kind === "about") sum.aboutBytes += estimate.bytes;
  else sum.upToBytes += estimate.bytes;
}

/** One line for tight spaces, each kind on its own: "4.2 GB · ≈ 2.1 GB · ≤ 11.3 GB · 1 unknown". */
export function compactSum(sum: Sum): string {
  const parts: string[] = [];
  if (sum.exactBytes > 0) parts.push(formatBytes(sum.exactBytes));
  if (sum.aboutBytes > 0) parts.push(`≈ ${formatBytes(sum.aboutBytes)}`);
  if (sum.upToBytes > 0) parts.push(`≤ ${formatBytes(sum.upToBytes)}`);
  if (sum.unknownCount > 0) parts.push(`${sum.unknownCount} unknown`);
  return parts.length ? parts.join(" · ") : "no estimate";
}

export type SelectionTotals = {
  /** Selections whose action applies. */
  apply: Sum;
  /** Selections that only preview. */
  preview: Sum;
  /** Selections already counted inside another selected item. */
  covered: number;
  /** Selections that share some paths with another; counted as unknown. */
  contested: number;
  /** Selections with a risky action, such as removing an unverified release. */
  risky: number;
  overLimit: boolean;
};

/** Estimated gains of the selection; kinds are never mixed and shared paths are counted once. */
export function selectionTotals(report: Report | null, selection: SelectionMap): SelectionTotals {
  const totals: SelectionTotals = { apply: emptySum(), preview: emptySum(), covered: 0, contested: 0, risky: 0, overLimit: false };
  if (!report) return totals;
  const chosen = report.items.filter(item => inInventory(item) && selection.has(item.id));
  totals.overLimit = chosen.length > limits.maxSelections;
  const overlap = overlaps(chosen);
  for (const item of chosen) {
    const action = item.actions.find(offer => offer.id === selection.get(item.id));
    const sum = action?.mode === "preview" ? totals.preview : totals.apply;
    if (action && isRiskyAction(action.id)) totals.risky += 1;
    const state = overlap.get(item.id);
    if (state === "covered") { totals.covered += 1; sum.count += 1; continue; }
    if (state === "partial") { totals.contested += 1; addEstimate(sum, { kind: "unknown", bytes: null }); continue; }
    addEstimate(sum, item.gain);
  }
  return totals;
}

/** Allocated bytes of a list counted once across overlapping items, and how many are unmeasured. */
export function allocatedTotal(items: readonly Item[]): { bytes: number; unmeasured: number; contested: number } {
  const overlap = overlaps(items);
  let bytes = 0, unmeasured = 0, contested = 0;
  for (const item of items) {
    const state = overlap.get(item.id);
    if (state === "covered") continue;
    if (state === "partial") { contested += 1; continue; }
    if (item.allocatedBytes === null) unmeasured += 1; else bytes += item.allocatedBytes;
  }
  return { bytes, unmeasured, contested };
}

// ── Scan, plan and run state ──────────────────────────────────────────────────────────────────

/** Decide once on entry. Later responses can still carry the same report and run, even
 * after a failed scan. Match those by identity without aging the open page. */
export function stateForVisit(initial: MachineState, now: number) {
  const cutoff = now - 15 * 60_000;
  const { scan, report, plan, run } = initial;
  const oldToken = plan && plan.createdAt <= cutoff ? plan.token : null;
  // A recent review needs its original inventory, including on Back to selection.
  const reviewing = plan && plan.token !== oldToken && plan.scanId === report?.scanId;
  const oldReport = report && !reviewing && report.finishedAt <= cutoff ? report.scanId : null;
  const oldRun = run && run.state !== "running" && (run.finishedAt ?? run.startedAt) <= cutoff ? run.runId : null;
  // Failed and cancelled scans have no finish time.
  const scanTime = scan.state === "done" ? report?.finishedAt : scan.startedAt;
  const oldScan = scan.state !== "running" && (scanTime ?? 0) <= cutoff ? scan.startedAt : undefined;

  return (next: MachineState): MachineState => ({
    ...next,
    scan: next.scan.state !== "running" && next.scan.startedAt === oldScan
      ? { state: "idle", startedAt: null, progress: null, error: null } : next.scan,
    report: next.report?.scanId === oldReport ? null : next.report,
    plan: next.plan?.token === oldToken ? null : next.plan,
    run: next.run?.runId === oldRun ? null : next.run,
  });
}

export type ScanView =
  | { kind: "never" }
  | { kind: "running"; progress: string | null; startedAt: number | null; hasPrevious: boolean }
  | { kind: "failed" | "cancelled"; error: string | null; hasPrevious: boolean }
  | { kind: "done" };

export function scanView(state: MachineState | null): ScanView {
  if (!state) return { kind: "never" };
  const hasPrevious = state.report !== null;
  switch (state.scan.state) {
    case "running": return { kind: "running", progress: state.scan.progress, startedAt: state.scan.startedAt, hasPrevious };
    case "failed": case "cancelled": return { kind: state.scan.state, error: state.scan.error, hasPrevious };
    default: return state.report ? { kind: "done" } : { kind: "never" };
  }
}

/** Source and tool problems worth showing; tools that are simply not installed stay hidden. */
export function scanProblems(report: Report): { partial: boolean; sources: Report["sources"]; tools: Report["tools"]; errors: string[] } {
  const sources = report.sources.filter(source => source.state === "partial" || source.state === "error" || source.state === "unavailable");
  const tools = report.tools.filter(tool => tool.state === "error" || (tool.state === "missing" && (tool.tool === "dust" || tool.tool === "dysk")));
  return { partial: sources.length > 0 || tools.length > 0 || report.errors.length > 0 || report.uncovered === null || report.volume === null, sources, tools, errors: report.errors };
}

/** Reviewed gains counted like the selection: kinds apart, nested operations once, partial overlaps as unknown. */
export function planTotals(operations: readonly Operation[]): { sum: Sum; covered: number; contested: number } {
  const overlap = overlaps(operations.map(operation => ({ id: operation.id, paths: operation.measurePaths })));
  const sum = emptySum();
  let covered = 0, contested = 0;
  for (const operation of operations) {
    const state = overlap.get(operation.id);
    if (state === "covered") { covered += 1; sum.count += 1; continue; }
    if (state === "partial") { contested += 1; addEstimate(sum, { kind: "unknown", bytes: null }); continue; }
    addEstimate(sum, operation.gain);
  }
  return { sum, covered, contested };
}

export type PlanView = {
  plan: ReviewedPlan;
  /** The plan belongs to another machine than the one selected. */
  wrongMachine: boolean;
  totals: ReturnType<typeof planTotals>;
  /** Why Apply is unavailable for this plan, or null. A held plan never expires on the page. */
  blocker: string | null;
  /** The plan was reviewed against an older scan than the one shown. */
  staleScan: boolean;
  /** The current selection differs from what this plan reviewed. */
  selectionChanged: boolean;
  needsAcknowledgement: string[];
  previews: ReviewedPlan["refused"];
  refused: ReviewedPlan["refused"];
};

/** What a plan reviewed: every operation and refusal, as itemId → actionId. */
export function planSelection(plan: ReviewedPlan): Map<string, string> {
  const selection = new Map<string, string>();
  for (const entry of [...plan.operations, ...plan.refused]) selection.set(entry.itemId, entry.actionId);
  return selection;
}

/**
 * The selection a page should show for a held plan it has not seen yet. A page that has no choices
 * of its own for this scan (opened again later, or remounted) takes the plan's, so reopening it is
 * not mistaken for a changed selection and "Dry run again" plans the same items. Choices the user
 * already made are never replaced.
 */
export function adoptPlanSelection(selection: SelectionMap, plan: ReviewedPlan | null, report: Report | null, machineId: string | null): SelectionMap {
  if (!plan || !report || plan.machineId !== machineId || plan.scanId !== report.scanId || selection.size > 0) return selection;
  return planSelection(plan);
}

export function planView(plan: ReviewedPlan, report: Report | null, selection: SelectionMap, machineId: string | null): PlanView {
  const reviewed = new Set([...planSelection(plan)].map(([itemId, actionId]) => selectionKey(itemId, actionId)));
  const current = new Set([...selection].map(([itemId, actionId]) => selectionKey(itemId, actionId)));
  const selectionChanged = reviewed.size !== current.size || [...current].some(key => !reviewed.has(key));
  const staleScan = report !== null && report.scanId !== plan.scanId;
  const wrongMachine = plan.machineId !== machineId;
  const blocker = wrongMachine ? "This dry run belongs to another machine."
    : staleScan ? "This dry run belongs to an older scan."
    : selectionChanged ? "The selection changed after this dry run. Run it again to apply the new selection."
    : plan.operations.length === 0 ? "Nothing in this dry run can be applied." : null;
  return {
    plan, wrongMachine, blocker, totals: planTotals(plan.operations),
    staleScan,
    selectionChanged,
    needsAcknowledgement: plan.operations.filter(op => op.extraConfirm !== null).map(op => op.id),
    previews: plan.refused.filter(refusal => refusal.status === "preview-only"),
    refused: plan.refused.filter(refusal => refusal.status !== "preview-only"),
  };
}

// ── Confirmation ──────────────────────────────────────────────────────────────────────────────

/** What the confirm dialog shows and sends, copied once from the plan when it opens. */
export type Confirmation = { token: string; machineId: string; scanId: string; operations: readonly Operation[] };
export const confirmationOf = (plan: ReviewedPlan): Confirmation =>
  ({ token: plan.token, machineId: plan.machineId, scanId: plan.scanId, operations: plan.operations });

/** Why an open confirmation no longer matches the plan on the page, or null while it still does. */
export function confirmationStale(confirmation: Confirmation, view: PlanView | null, machineId: string | null): string | null {
  if (!view) return "The dry run was discarded or applied.";
  if (view.plan.token !== confirmation.token) return "The dry run was replaced by a newer one.";
  if (confirmation.machineId !== machineId) return "Another machine is selected.";
  return view.blocker;
}

/**
 * The exact apply request for a confirmation: its own token and machine, the operation count it
 * showed, and acknowledgements only for its own operations. Null until every one is acknowledged.
 */
export function applyRequest(confirmation: Confirmation, acknowledged: ReadonlySet<string>) {
  const needed = confirmation.operations.filter(operation => operation.extraConfirm !== null).map(operation => operation.id);
  if (confirmation.operations.length === 0 || !needed.every(id => acknowledged.has(id))) return null;
  return { machineId: confirmation.machineId, token: confirmation.token, confirmCount: confirmation.operations.length, acknowledged: needed };
}
export type ApplyRequest = NonNullable<ReturnType<typeof applyRequest>>;

// ── Machines ──────────────────────────────────────────────────────────────────────────────────

/** bb reports macos/linux/windows/other; a host scan reports Node's darwin/linux/win32. */
export function platformName(platform: string | null): string | null {
  switch (platform) {
    case null: return null;
    case "macos": case "darwin": return "macOS";
    case "linux": return "Linux";
    case "windows": case "win32": return "Windows";
    case "other": return "Other OS";
    default: return platform;
  }
}

export const isMacPlatform = (platform: string | null) => platform === "macos" || platform === "darwin";

/** Name and id, so two machines with similar names cannot be confused. */
export const machineLabel = (machineId: string, machine: Machine | null) =>
  machine && machine.name !== machineId ? `${machine.name} (${machineId})` : machineId;

/** Bytes an operation freed by its before/after measurement: positive when space came back. */
export const outcomeFreed = (outcome: Outcome) => outcome.beforeBytes === null || outcome.afterBytes === null ? null : outcome.beforeBytes - outcome.afterBytes;

export function runSummary(run: Run) {
  const counts = { done: 0, skipped: 0, failed: 0 };
  let measured = 0, unmeasured = 0;
  for (const outcome of run.outcomes) {
    counts[outcome.status] += 1;
    const freed = outcomeFreed(outcome);
    if (freed === null) unmeasured += 1; else measured += freed;
  }
  const freeChange = run.freeBefore === null || run.freeAfter === null ? null : run.freeAfter - run.freeBefore;
  return { ...counts, measured, unmeasured, freeChange };
}

// ── Threads ───────────────────────────────────────────────────────────────────────────────────

export const relationLabel: Record<ThreadLink["relation"], string> = { primary: "Runs here", attached: "Attached", storage: "Owns storage" };

/** bb run states that mean the thread is doing something now. */
const busyStatuses: ReadonlySet<string> = new Set(["active", "starting", "stopping", "pending", "running"]);

export function threadState(thread: ThreadLink): { label: string; tone: "calm" | "warning" | "neutral" } {
  const status = thread.status ? ` · ${thread.status}` : "";
  if (thread.archived) return { label: `Archived${status}`, tone: thread.status && busyStatuses.has(thread.status) ? "warning" : "calm" };
  return { label: `Live${status}`, tone: "warning" };
}

export const threadName = (thread: ThreadLink) => thread.title?.trim() || thread.threadId;
