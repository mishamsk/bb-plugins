import type { BlockedEntry, Coordinator, CoordinatorStatus, DecisionEntry, Initiative, MissionSnapshot, NextItem, UnavailablePart } from "./contract.ts";
import type { KataIssue, KataList, KataShow } from "./kata.ts";
import type { Config } from "./settings.ts";

export type AttentionHits = { value: string; issues: KataIssue[] };

export type BoardInput = {
  config: Config;
  now: KataList;
  next: KataList | null;
  /** `kata show` per Now and Next initiative ref; an Error marks only that initiative. */
  shows: Map<string, KataShow | Error>;
  index?: ReturnType<typeof initiativeIndex>;
  attention: AttentionHits[];
  ready?: KataList | null;
  nowRows?: ReadonlyMap<string, ThreadRow>;
  workerWaits?: Map<string, Workers["waiting"]>;
  /** Kata entries from the last good board for attention values that could not be read now. */
  carried?: BlockedEntry[];
  /** Decision cards from the last good board for attention values that could not be read now. */
  carriedDecisions?: DecisionEntry[];
  /** Coordinator state per linked thread id. */
  threads: Map<string, Coordinator>;
  /**
   * bb could not be read: `threads` holds states carried over from the last good board, which add
   * no alerts, and a thread missing from it is unknown, not a broken link.
   */
  threadsUnavailable?: boolean;
  unavailable?: UnavailablePart[];
  counters: MissionSnapshot["counters"];
  fetchedAt: number;
};

export const isExcluded = (issue: { labels: string[] }, excluded: readonly string[]) =>
  issue.labels.some(label => excluded.includes(label));

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** The rank as a number; a value that is not entirely a number, such as `12 invalid`, counts as unranked. */
export function rankOf(issue: KataIssue, rankKey: string): number | null {
  const raw = rankKey ? issue.metadata[rankKey]?.trim() : undefined;
  if (!raw || !NUMBER.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** Ascending by rank; unranked items keep their relative order after ranked ones. */
export function sortByRank(issues: readonly KataIssue[], rankKey: string): KataIssue[] {
  return issues.map((issue, index) => ({ issue, index, rank: rankOf(issue, rankKey) }))
    .sort((a, b) => a.rank === null && b.rank === null ? a.index - b.index
      : a.rank === null ? 1 : b.rank === null ? -1 : a.rank - b.rank || a.index - b.index)
    .map(entry => entry.issue);
}

const meta = (issue: KataIssue, key: string) => key ? issue.metadata[key]?.trim() || null : null;

export function hillOf(issue: KataIssue, config: Config): Initiative["hill"] {
  const raw = meta(issue, config.hillKey);
  if (!raw) return null;
  const direction = config.hillUphillValue && raw === config.hillUphillValue ? "up"
    : config.hillDownhillValue && raw === config.hillDownhillValue ? "down" : null;
  return { raw, direction };
}

/** Open unless kata says closed; kata includes a peer's status, but it is not guaranteed. */
const isOpen = (peer: { status?: string }) => (peer.status ?? "open") !== "closed";

/** Child counts from the parent links of `kata show`, which also cover children in other projects. */
export function childCounts(show: KataShow, ref: string): NonNullable<Initiative["children"]> {
  const children = new Map<string, boolean>();
  for (const link of show.links) {
    if (link.type === "parent" && link.to.qualified_id === ref) children.set(link.from.qualified_id, isOpen(link.from));
  }
  for (const child of show.children) if (!children.has(child.qualified_id)) children.set(child.qualified_id, isOpen(child));
  const open = [...children.values()].filter(Boolean).length;
  return { open, closed: children.size - open, total: children.size };
}

/** True when the final paragraph of an agent's last output ends with a question mark. */
export function endsWithQuestion(text: string | null | undefined): boolean {
  const paragraphs = (text ?? "").trim().split(/\n\s*\n/);
  const last = paragraphs[paragraphs.length - 1]!.trim().replace(/[\s*_`"'”’)\]]+$/u, "");
  return last.endsWith("?");
}

export function lastParagraph(text: string, max = 240): string {
  const paragraphs = text.trim().split(/\n\s*\n/);
  const last = paragraphs[paragraphs.length - 1]!.replace(/\s+/g, " ").trim();
  return last.length > max ? `${last.slice(0, max - 1)}…` : last;
}

/** The thread fields the classification reads, as `bb.sdk.threads.list` returns them. */
export type ThreadRow = {
  id: string;
  title: string | null;
  titleFallback?: string | null;
  status: string;
  archivedAt: number | null;
  updatedAt?: number;
  queuedWork?: string;
  hasPendingInteraction: boolean;
  lastReadAt: number | null;
  latestAttentionAt: number;
  runtime: { displayStatus: string };
  /** Background agents, commands and workflows still running, as `threads.list` reports them. */
  activity?: { activeBackgroundAgentCount?: number; activeBackgroundCommandCount?: number; activeWorkflowCount?: number; activePlanModeCount?: number };
  /** Set by `threads.list`; used to bound how deep below a coordinator a worker may sit. */
  parentThreadId?: string | null;
};

/** What the coordinator's non-archived descendant threads are doing. */
export type Workers = {
  running: number;
  /** Descendants waiting for the user's input, nearest first. */
  waiting: { threadId: string; title: string | null }[];
};

const RUNNING = new Set(["starting", "active", "stopping", "provisioning"]);

export function isUnread(row: ThreadRow): boolean {
  return row.lastReadAt === null || row.lastReadAt < row.latestAttentionAt;
}

/** Background work a thread keeps running between turns, such as a subagent or a command it waits on. */
export const backgroundCount = (row: ThreadRow) => (row.activity?.activeBackgroundAgentCount ?? 0)
  + (row.activity?.activeBackgroundCommandCount ?? 0) + (row.activity?.activeWorkflowCount ?? 0);

/** A turn runs, or background work does. */
export const isRunning = (row: ThreadRow) => RUNNING.has(row.status) || RUNNING.has(row.runtime.displayStatus) || backgroundCount(row) > 0;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export type ClassifyExtra = {
  pending?: string | null;
  output?: string | null;
  /** The last output was needed but could not be read, so a question cannot be ruled out. */
  outputUnread?: boolean;
  /** The coordinator's descendants; `null` when they could not be read. */
  workers?: Workers | null;
};

/**
 * Classify a coordinator thread. `extra` carries the pending question, the last output and the
 * descendant threads when they were read. A coordinator is often idle between turns while its
 * worker threads or its own background tasks do the work, so either makes it running (a worker
 * counts when its turn or its background work runs), even when the coordinator itself is offline
 * or queued, and a worker waiting for input makes it waiting. Its own pending question and failure
 * still come first. An unread question is only a hint on an otherwise idle thread.
 *
 * With part of it unread, it shows only what its own row proves: its own pending question,
 * failure, running turn or background work. Anything else is unknown, never idle.
 */
export function classifyThread(threadId: string, row: ThreadRow | undefined, extra: ClassifyExtra = {}): Coordinator {
  const base = { threadId, title: row ? row.title || row.titleFallback || null : null, detail: null };
  const as = (status: CoordinatorStatus, detail: string | null = null): Coordinator => ({ ...base, status, detail });
  if (!row) return as("missing");
  if (row.archivedAt !== null) return as("archived");
  if (row.status === "error" || row.runtime.displayStatus === "error") {
    return as("failed", row.hasPendingInteraction ? `Also waiting for input. ${extra.pending ?? ""}`.trim() : null);
  }
  if (row.hasPendingInteraction) return as("waiting", extra.pending ?? null);
  const workers = extra.workers;
  if (workers && workers.waiting.length > 0) {
    const [first] = workers.waiting;
    return {
      ...as("waiting", workers.waiting.length === 1
        ? `Worker ${first!.title ? `“${first!.title}”` : first!.threadId} is waiting for your input.`
        : `${workers.waiting.length} workers are waiting for your input.`),
      waitingThreadId: first!.threadId,
    };
  }
  const background = backgroundCount(row);
  const busy = [
    workers && workers.running > 0 ? plural(workers.running, "worker running", "workers running") : null,
    background > 0 ? plural(background, "background task", "background tasks") : null,
  ].filter(Boolean).join(" · ") || null;
  const parked = row.runtime.displayStatus === "waiting-for-host" ? "offline"
    : row.status === "pending" || row.runtime.displayStatus === "pending" ? "queued" : null;
  if (parked) {
    if (busy) return as("running", `coordinator ${parked} · ${busy}`);
    // A worker it could not see may be running.
    return workers === null ? as("unknown") : as(parked);
  }
  if (busy || RUNNING.has(row.status) || RUNNING.has(row.runtime.displayStatus)) return as("running", busy);
  if (workers === null || (isUnread(row) && extra.outputUnread)) return as("unknown");
  if (isUnread(row) && endsWithQuestion(extra.output)) return as("question", lastParagraph(extra.output!));
  return as("idle");
}

export function initiativeIndex(input: Pick<BoardInput, "config" | "now" | "next" | "shows">) {
  const { config } = input;
  const excluded = config.excludedLabels;
  const nowIssues = sortByRank(input.now.issues.filter(issue => !isExcluded(issue, excluded)), config.rankKey);
  const nextIssues = sortByRank((input.next?.issues ?? []).filter(issue => !isExcluded(issue, excluded)), config.rankKey);
  const truncated = input.now.truncated || (input.next?.truncated ?? false);

  const lanes = new Map<string, { lane: "now" | "next"; issue: KataIssue }>();
  for (const issue of nowIssues) lanes.set(issue.qualified_id, { lane: "now", issue });
  for (const issue of nextIssues) if (!lanes.has(issue.qualified_id)) lanes.set(issue.qualified_id, { lane: "next", issue });
  /** Child ref → initiative ref, from the shows of both lanes; used to map grandchildren. */
  const childOf = new Map<string, string>();
  for (const [ref, show] of input.shows) {
    if (show instanceof Error) continue;
    for (const link of show.links) if (link.type === "parent" && link.to.qualified_id === ref) childOf.set(link.from.qualified_id, ref);
    for (const child of show.children) childOf.set(child.qualified_id, ref);
  }
  const initiativeFor = (issue: KataIssue): string | null => {
    if (lanes.has(issue.qualified_id)) return issue.qualified_id;
    const parent = issue.parent?.qualified_id;
    if (parent && lanes.has(parent)) return parent;
    if (parent && childOf.has(parent)) return childOf.get(parent)!;
    return childOf.get(issue.qualified_id) ?? null;
  };

  return { nowIssues, nextIssues, truncated, lanes, initiativeFor };
}

/** Only the two displayed tasks can cover a thread. Kata owns dependency and scheduling rules. */
function readyByInitiative(input: BoardInput, index: ReturnType<typeof initiativeIndex>, flagged: Set<string>) {
  const { config } = input;
  const grouped = new Map<string, KataIssue[]>();
  const time = (issue: KataIssue) => Date.parse(issue.updated_at ?? "") || 0;
  const sorted = [...input.ready?.issues ?? []].sort((a, b) =>
    (a.priority ?? Infinity) - (b.priority ?? Infinity) || time(b) - time(a) || a.qualified_id.localeCompare(b.qualified_id));
  for (const issue of sorted) {
    if (issue.status !== "open" || isExcluded(issue, config.excludedLabels) || issue.hidden === true
      || issue.labels.includes(config.initiativeLabel) || issue.labels.includes(config.decisionLabel)
      || index.lanes.has(issue.qualified_id) || flagged.has(issue.qualified_id)
      || config.attentionValues.includes(meta(issue, config.attentionKey) ?? "")) continue;
    const ref = index.initiativeFor(issue);
    if (!ref || index.lanes.get(ref)?.lane !== "now") continue;
    const tasks = grouped.get(ref) ?? [];
    if (tasks.length < 2 && !tasks.some(task => task.qualified_id === issue.qualified_id)) tasks.push(issue);
    grouped.set(ref, tasks);
  }
  return grouped;
}

/** Propagate evidence up to ancestors only. A parent's card cannot cover its other children. */
export function inactiveOwners(tree: { root: string; rows: Map<string, ThreadRow>; covered: Set<string> }, cutoff: number): MissionSnapshot["inactive"] {
  const { root, rows, covered } = tree;
  const skip = new Set<string>();
  for (const row of rows.values()) {
    if (covered.has(row.id) || isRunning(row) || row.hasPendingInteraction || row.queuedWork === "waiting"
      || row.status === "pending" || row.runtime.displayStatus === "pending" || row.runtime.displayStatus === "waiting-for-host"
      || row.activity?.activePlanModeCount) {
      let current: ThreadRow | undefined = row;
      while (current && !skip.has(current.id)) {
        skip.add(current.id);
        current = rows.get(current.parentThreadId ?? "");
      }
    }
  }
  const inactive: MissionSnapshot["inactive"] = [];
  for (const row of rows.values()) {
    if (skip.has(row.id) || row.archivedAt !== null || row.updatedAt === undefined || !Number.isFinite(row.updatedAt) || row.updatedAt >= cutoff) continue;
    const direct = row.parentThreadId === root;
    if (!direct && (rows.get(row.parentThreadId ?? "")?.parentThreadId !== root || !/^PR[ -]owner:/i.test(row.title ?? ""))) continue;
    inactive.push({ threadId: row.id, title: row.title || row.titleFallback || row.id, updatedAt: row.updatedAt, role: direct ? "coordinator" : "PR owner" });
  }
  return inactive.sort((a, b) => a.updatedAt - b.updatedAt);
}

function ownState(row: ThreadRow, owners: Set<string>) {
  const display = row.runtime.displayStatus;
  if (row.status === "error" || display === "error") return "failed";
  if (row.hasPendingInteraction) return "waiting";
  // On disconnect the stored status and background counters can still reflect the last turn.
  if (display === "waiting-for-host") return "offline";
  if (row.status === "active" || display === "active") return "running";
  if (row.queuedWork === "failed") return "failed";
  if (row.status === "idle" && display === "idle" && owners.has(row.id)) return "waiting";
  if (backgroundCount(row)) return "background";
  if (row.status === "pending" || display === "pending") return "queued";
  if (row.status !== "idle" || display !== "idle") return "unknown";
  return row.queuedWork === "waiting" ? "queued" : "idle";
}

function countNowThreads(rows: ReadonlyMap<string, ThreadRow>, owners: Set<string>, partial: boolean) {
  const counts = { total: rows.size, running: 0, waiting: 0, failed: 0, background: 0, queued: 0,
    offline: 0, idle: 0, unknown: 0, partial };
  for (const row of rows.values()) counts[ownState(row, owners)]++;
  return counts;
}

/** Build the board from Kata and thread data. Pure: all I/O happens before. */
export function buildBoard(input: BoardInput) {
  const { config } = input;
  const index = input.index ?? initiativeIndex(input);
  const { nowIssues, nextIssues, truncated, lanes, initiativeFor } = index;
  const warnings: string[] = [];
  if (truncated) warnings.push("Kata cut the list off at its row limit. Some initiatives may be missing.");
  const unavailable = new Set(input.unavailable);
  if (input.ready === null || input.ready?.truncated) unavailable.add("ready");
  const covered = new Set<string>();
  const cardOwners = new Set<string>();
  let incompleteLinks = false;
  const group = (ref: string | null) => {
    const target = ref ? lanes.get(ref) : undefined;
    return { initiativeRef: target ? ref : null, initiativeTitle: target?.issue.title ?? null, lane: target?.lane ?? null };
  };
  const cover = (issue: KataIssue, ref: string | null, source: "decision" | "request" | "ready") => {
    const owners = new Set<string>();
    const thread = meta(issue, config.threadKey);
    if (thread) owners.add(thread);
    if (thread && source !== "ready") cardOwners.add(thread);
    const links = source === "decision" && meta(issue, "decision.links");
    if (links) {
      try {
        const parsed: unknown = JSON.parse(links);
        if (!Array.isArray(parsed)) incompleteLinks = true;
        else for (const link of parsed) {
          if (link?.kind !== "thread" && link?.kind !== "thread-storage") continue;
          if (typeof link.threadId === "string" && link.threadId.trim()) {
            owners.add(link.threadId.trim());
            if (link.kind === "thread") cardOwners.add(link.threadId.trim());
          } else incompleteLinks = true;
        }
      } catch { incompleteLinks = true; }
    }
    const initiative = ref && lanes.get(ref);
    const fallback = initiative && meta(initiative.issue, config.threadKey);
    if (!owners.size && fallback) owners.add(fallback);
    for (const owner of owners) covered.add(owner);
  };

  const blocked: BlockedEntry[] = [];
  const other: BlockedEntry[] = [];
  const requests: BlockedEntry[] = [];
  const decisions: DecisionEntry[] = [];
  const flagged = new Set<string>();
  const stalled = new Set<string>();
  const addFlag = (entry: BlockedEntry) => {
    if (entry.signal === "needs-human") requests.push(entry);
    else {
      (entry.initiativeRef ? blocked : other).push(entry);
      if (entry.itemRef && entry.itemRef === entry.initiativeRef) stalled.add(entry.itemRef);
    }
  };

  // One identity across cards, flags and fallback, regardless of the attention value.
  for (const { value, issues } of input.attention) {
    for (const issue of issues) {
      const ref = issue.qualified_id;
      if (flagged.has(ref)) continue;
      flagged.add(ref);
      if (issue.status !== "open" || isExcluded(issue, config.excludedLabels)) continue;
      const initiativeRef = initiativeFor(issue);
      const message = meta(issue, config.attentionMessageKey);
      if (config.decisionLabel && issue.labels.includes(config.decisionLabel) && ref.startsWith(config.project + "#")) {
        decisions.push({
          id: `decision:${ref}`, ref, title: issue.title, question: message, attention: value, url: issue.web_url, ...group(initiativeRef),
        });
        cover(issue, initiativeRef, "decision");
      } else {
        addFlag({
          id: `kata:${ref}`, source: "kata", signal: value, reason: message ?? `Marked ${value}.`,
          itemRef: ref, itemTitle: issue.title, itemUrl: issue.web_url, threadId: null, ...group(initiativeRef),
        });
        if (value === "needs-human") cover(issue, initiativeRef, "request");
      }
    }
  }
  for (const entry of input.carriedDecisions ?? []) {
    if (flagged.has(entry.ref)) continue;
    flagged.add(entry.ref);
    decisions.push({ ...entry, ...group(entry.initiativeRef) });
  }
  for (const entry of input.carried ?? []) {
    if (!entry.itemRef || flagged.has(entry.itemRef)) continue;
    flagged.add(entry.itemRef);
    addFlag({ ...entry, ...group(entry.initiativeRef) });
  }

  const previews = readyByInitiative(input, index, flagged);
  const now: Initiative[] = nowIssues.map(issue => {
    const ref = issue.qualified_id;
    const show = input.shows.get(ref);
    const threadId = meta(issue, config.threadKey);
    const coordinator = !threadId ? null : input.threads.get(threadId)
      ?? (input.threadsUnavailable ? { threadId, title: null, status: "unknown" as const, detail: null } : classifyThread(threadId, undefined));
    const failed = coordinator?.status === "failed" && !input.threadsUnavailable;
    let children: Initiative["children"] = null;
    let childrenError: string | null = null;
    if (show instanceof Error) {
      childrenError = show.message;
      if (issue.child_counts) children = { open: issue.child_counts.open, closed: issue.child_counts.total - issue.child_counts.open, total: issue.child_counts.total };
    } else if (show) {
      children = childCounts(show, ref);
    }
    const ready = input.ready === null ? null : (previews.get(ref) ?? []).map(task => {
      cover(task, ref, "ready");
      return { ref: task.qualified_id, title: task.title, url: task.web_url };
    });
    return {
      ref, shortId: issue.short_id, title: issue.title, url: issue.web_url,
      rank: rankOf(issue, config.rankKey), stage: meta(issue, config.stageKey), appetite: meta(issue, config.appetiteKey),
      hill: hillOf(issue, config), children, childrenError, coordinator, blocked: stalled.has(ref) || failed, updatedAt: issue.updated_at,
      ready, readyPartial: Boolean(truncated || input.ready?.truncated || show instanceof Error || unavailable.has("attention")),
    };
  });

  // Prefer a coordinator's own failure or prompt when it is also another coordinator's worker.
  const seenThreads = new Set<string>();
  const addThread = (ref: string, id: string, reason: string, failure = false) => {
    if (seenThreads.has(id)) return;
    seenThreads.add(id);
    covered.add(id);
    (failure ? blocked : requests).push({
      id: `bb:${id}`, source: "bb", signal: failure ? "failed" : "waiting for input", reason,
      itemRef: null, itemTitle: null, itemUrl: null, threadId: id, ...group(ref),
    });
  };
  if (!input.threadsUnavailable) {
    for (const { ref, coordinator } of now) {
      if (coordinator?.status === "failed") {
        addThread(ref, coordinator.threadId, ["The coordinator's last turn failed.", coordinator.detail].filter(Boolean).join(" "), true);
      } else if (coordinator?.status === "waiting" && !coordinator.waitingThreadId) {
        addThread(ref, coordinator.threadId, coordinator.detail ?? "The coordinator is waiting for your input.");
      }
    }
    for (const { ref, coordinator } of now) {
      if (!coordinator) continue;
      for (const worker of input.workerWaits?.get(coordinator.threadId) ?? []) {
        addThread(ref, worker.threadId, `Worker ${worker.title ? `“${worker.title}”` : worker.threadId} is waiting for your input.`);
      }
    }
  }

  const next: NextItem[] = nextIssues.map(issue => ({
    ref: issue.qualified_id, shortId: issue.short_id, title: issue.title, url: issue.web_url,
    stage: meta(issue, config.stageKey), appetite: meta(issue, config.appetiteKey), blocked: stalled.has(issue.qualified_id),
  }));

  const order = new Map([...lanes.keys()].map((ref, index) => [ref, index]));
  const rank = (entry: { initiativeRef: string | null }) => entry.initiativeRef ? order.get(entry.initiativeRef) ?? order.size : order.size;
  for (const entries of [blocked, decisions, requests]) entries.sort((a, b) => rank(a) - rank(b));
  const count = (status: CoordinatorStatus[]) => now.filter(item => item.coordinator && status.includes(item.coordinator.status)).length;
  const running = count(["running"]), waiting = count(["waiting"]), failed = count(["failed"]), idle = count(["idle", "question"]);
  const unstaffed = now.filter(item => !item.coordinator).length;
  const threadCountsPartial = input.now.truncated || incompleteLinks || unavailable.has("attention")
    || unavailable.has("coordinators") || now.some(item => item.coordinator?.status === "missing");
  if (incompleteLinks) warnings.push("Inactive threads omitted because decision links could not be read.");
  return {
    fetchedAt: input.fetchedAt, truncated, now, next, blocked, other, decisions, requests, counters: input.counters, warnings,
    unavailable: [...unavailable],
    covered: truncated || unavailable.size || incompleteLinks || input.threadsUnavailable ? null : covered,
    summary: {
      ...(input.nowRows ? { nowThreads: countNowThreads(input.nowRows, cardOwners, threadCountsPartial) } : {}),
      inFlight: now.length, running, waiting, failed, idle, unstaffed,
      other: now.length - running - waiting - failed - idle - unstaffed,
      blocked: blocked.length + other.length,
      needsYou: decisions.length + requests.length,
    },
  };
}
