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
  /** Kata entries from the last good board for attention values that could not be read now. */
  carried?: BlockedEntry[];
  /** Decision cards from the last good board for attention values that could not be read now. */
  carriedDecisions?: DecisionEntry[];
  /** Coordinator state per linked thread id. */
  threads: Map<string, Coordinator>;
  /**
   * bb could not be read: `threads` holds states carried over from the last good board, which add
   * no Blocked entries, and a thread missing from it is unknown, not a broken link.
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
  hasPendingInteraction: boolean;
  lastReadAt: number | null;
  latestAttentionAt: number;
  runtime: { displayStatus: string };
  /** Background agents, commands and workflows still running, as `threads.list` reports them. */
  activity?: { activeBackgroundAgentCount?: number; activeBackgroundCommandCount?: number; activeWorkflowCount?: number };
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
 * still come first, and its own question comes before work that only runs elsewhere.
 *
 * With part of it unread, it shows only what its own row proves: its own pending question,
 * failure, running turn or background work, or question. Anything else is unknown, never idle.
 */
export function classifyThread(threadId: string, row: ThreadRow | undefined, extra: ClassifyExtra = {}): Coordinator {
  const base = { threadId, title: row ? row.title || row.titleFallback || null : null, detail: null };
  const as = (status: CoordinatorStatus, detail: string | null = null): Coordinator => ({ ...base, status, detail });
  if (!row) return as("missing");
  if (row.archivedAt !== null) return as("archived");
  if (row.hasPendingInteraction) return as("waiting", extra.pending ?? null);
  if (row.status === "error" || row.runtime.displayStatus === "error") return as("failed");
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
  if (RUNNING.has(row.status) || RUNNING.has(row.runtime.displayStatus)) return as("running", busy);
  if (isUnread(row) && extra.outputUnread) return as("unknown");
  if (isUnread(row) && endsWithQuestion(extra.output)) return as("question", lastParagraph(extra.output!));
  if (busy) return as("running", busy);
  if (workers === null) return as("unknown");
  return as("idle");
}

const BB_SIGNAL: Partial<Record<CoordinatorStatus, string>> = { waiting: "waiting for input", failed: "failed", question: "question" };
const BB_REASON: Partial<Record<CoordinatorStatus, string>> = {
  waiting: "The coordinator is waiting for your answer.",
  failed: "The coordinator's last turn failed.",
  question: "The coordinator asked a question.",
};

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

/** Build the board from Kata and thread data. Pure: all I/O happens before. */
export function buildBoard(input: BoardInput): Omit<MissionSnapshot, "state" | "missingSettings" | "error"> {
  const { config } = input;
  const excluded = config.excludedLabels;
  const warnings: string[] = [];
  const { nowIssues, nextIssues, truncated, lanes, initiativeFor } = input.index ?? initiativeIndex(input);
  if (truncated) warnings.push("Kata cut the list off at its row limit; some initiatives may be missing.");

  const blocked: BlockedEntry[] = [];
  const other: BlockedEntry[] = [];
  const seen = new Set<string>();
  const add = (entry: BlockedEntry) => {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    (entry.initiativeRef ? blocked : other).push(entry);
  };
  const kataEntry = (id: string, signal: string, reason: string, issue: KataIssue | null, initiativeRef: string | null): BlockedEntry => {
    const target = initiativeRef ? lanes.get(initiativeRef) : undefined;
    return {
      id, source: "kata", signal, reason,
      itemRef: issue?.qualified_id ?? null, itemTitle: issue?.title ?? null, itemUrl: issue?.web_url ?? null,
      initiativeRef, initiativeTitle: target?.issue.title ?? null, lane: target?.lane ?? null, threadId: null,
    };
  };

  const decisions: DecisionEntry[] = [];
  const decisionRefs = new Set<string>();
  const addDecision = (entry: DecisionEntry) => {
    if (decisionRefs.has(entry.ref)) return;
    decisionRefs.add(entry.ref);
    decisions.push(entry);
  };
  // The task view's rule: labelled decisionLabel and in the initiative project (here `project`).
  const isDecision = (issue: KataIssue) => Boolean(config.decisionLabel) && issue.labels.includes(config.decisionLabel) && issue.status !== "closed"
    && issue.qualified_id.slice(0, issue.qualified_id.indexOf("#")) === config.project;
  for (const { value, issues } of input.attention) {
    for (const issue of issues) {
      if (isExcluded(issue, excluded)) continue;
      // A decision card needs the user: it shows under Needs you, not as a blocker.
      if (isDecision(issue)) {
        const initiativeRef = initiativeFor(issue);
        const target = initiativeRef ? lanes.get(initiativeRef) : undefined;
        addDecision({
          id: `decision:${value}:${issue.qualified_id}`, ref: issue.qualified_id, title: issue.title, question: meta(issue, config.attentionMessageKey),
          attention: value, url: issue.web_url, initiativeRef: target ? initiativeRef : null, initiativeTitle: target?.issue.title ?? null, lane: target?.lane ?? null,
        });
        continue;
      }
      const reason = meta(issue, config.attentionMessageKey) ?? `Marked ${value}.`;
      add(kataEntry(`kata:${value}:${issue.qualified_id}`, value, reason, issue, initiativeFor(issue)));
    }
  }
  for (const entry of input.carried ?? []) {
    const initiativeRef = entry.initiativeRef && lanes.has(entry.initiativeRef) ? entry.initiativeRef : null;
    const target = initiativeRef ? lanes.get(initiativeRef)! : null;
    add({ ...entry, initiativeRef, initiativeTitle: target?.issue.title ?? null, lane: target?.lane ?? null });
  }
  for (const entry of input.carriedDecisions ?? []) {
    const target = entry.initiativeRef ? lanes.get(entry.initiativeRef) : undefined;
    addDecision({ ...entry, initiativeRef: target ? entry.initiativeRef : null, initiativeTitle: target?.issue.title ?? null, lane: target?.lane ?? null });
  }
  // Open blockers of each initiative in either lane and of its children that kata show returned.
  // Closed and excluded items are skipped, and a blocker counts unless kata reports it closed.
  const eligible = (issue: KataIssue) => issue.status !== "closed" && !isExcluded(issue, excluded);
  for (const [ref, { issue }] of lanes) {
    const show = input.shows.get(ref);
    const candidates = [issue, ...(show && !(show instanceof Error) ? show.children : [])].filter(eligible);
    for (const candidate of candidates) {
      const open = candidate.blocked_by.filter(isOpen);
      if (open.length === 0) continue;
      const refs = open.map(peer => peer.qualified_id).join(", ");
      add(kataEntry(`blocked-by:${candidate.qualified_id}`, "blocked by", `Blocked by ${refs}.`, candidate, ref));
    }
  }

  const now: Initiative[] = nowIssues.map(issue => {
    const ref = issue.qualified_id;
    const show = input.shows.get(ref);
    const threadId = meta(issue, config.threadKey);
    const coordinator = !threadId ? null : input.threads.get(threadId)
      ?? (input.threadsUnavailable ? { threadId, title: null, status: "unknown" as const, detail: null } : classifyThread(threadId, undefined));
    // A state carried over while bb cannot be read counts once, under Waiting, not in Blocked too.
    if (coordinator && BB_SIGNAL[coordinator.status] && !input.threadsUnavailable) {
      add({
        id: `bb:${coordinator.status}:${ref}`, source: "bb", signal: BB_SIGNAL[coordinator.status]!,
        reason: coordinator.detail ?? BB_REASON[coordinator.status]!,
        itemRef: ref, itemTitle: issue.title, itemUrl: issue.web_url,
        initiativeRef: ref, initiativeTitle: issue.title, lane: "now", threadId: coordinator.waitingThreadId ?? coordinator.threadId,
      });
    }
    let children: Initiative["children"] = null;
    let childrenError: string | null = null;
    if (show instanceof Error) {
      childrenError = show.message;
      if (issue.child_counts) children = { open: issue.child_counts.open, closed: issue.child_counts.total - issue.child_counts.open, total: issue.child_counts.total };
    } else if (show) {
      children = childCounts(show, ref);
    }
    return {
      ref, shortId: issue.short_id, title: issue.title, url: issue.web_url,
      rank: rankOf(issue, config.rankKey), stage: meta(issue, config.stageKey), appetite: meta(issue, config.appetiteKey),
      hill: hillOf(issue, config), children, childrenError, coordinator, blocked: false, updatedAt: issue.updated_at,
    };
  });

  const blockedRefs = new Set(blocked.map(entry => entry.initiativeRef));
  for (const initiative of now) initiative.blocked = blockedRefs.has(initiative.ref);
  const next: NextItem[] = nextIssues.map(issue => ({
    ref: issue.qualified_id, shortId: issue.short_id, title: issue.title, url: issue.web_url,
    stage: meta(issue, config.stageKey), appetite: meta(issue, config.appetiteKey), blocked: blockedRefs.has(issue.qualified_id),
  }));

  const order = new Map([...lanes.keys()].map((ref, index) => [ref, index]));
  blocked.sort((a, b) => (order.get(a.initiativeRef!) ?? 0) - (order.get(b.initiativeRef!) ?? 0));
  // Cards under an initiative in lane order, the rest last; stable within each.
  const rank = (entry: DecisionEntry) => entry.initiativeRef ? order.get(entry.initiativeRef) ?? order.size : order.size;
  decisions.sort((a, b) => rank(a) - rank(b));
  const count = (status: CoordinatorStatus[]) => now.filter(item => item.coordinator && status.includes(item.coordinator.status)).length;
  const running = count(["running"]), waiting = count(["waiting", "question"]), failed = count(["failed"]), idle = count(["idle"]);
  const unstaffed = now.filter(item => !item.coordinator).length;
  return {
    fetchedAt: input.fetchedAt, truncated, now, next, blocked, other, decisions, counters: input.counters, warnings,
    unavailable: [...new Set(input.unavailable ?? [])],
    summary: {
      inFlight: now.length, running, waiting, failed, idle, unstaffed,
      // Queued, offline, archived, broken and unknown coordinators, so the parts add up to the total.
      other: now.length - running - waiting - failed - idle - unstaffed,
      blocked: blocked.length + other.length,
      needsYou: decisions.length,
    },
  };
}
