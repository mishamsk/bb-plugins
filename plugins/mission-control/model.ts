import { attentionOf, HUMAN_ATTENTION, rollup, type Initiative as Root, type IssueRecord } from "bb-initiative-rollup/index.ts";
import type { BlockedEntry, Coordinator, CoordinatorStatus, DecisionEntry, Initiative, MissionSnapshot, UnavailablePart, Work } from "./contract.ts";
import type { KataIssue, KataList, KataPeer } from "./kata.ts";
import { recordedPrs } from "./prs.ts";
import type { Config } from "./settings.ts";

export type BoardInput = {
  config: Config;
  index: ReturnType<typeof initiativeIndex>;
  ready?: KataList | null;
  nowRows?: ReadonlyMap<string, ThreadRow>;
  workerWaits?: Map<string, Workers["waiting"]>;
  threads: Map<string, Coordinator>;
  threadsUnavailable?: boolean;
  unavailable?: UnavailablePart[];
  fetchedAt: number;
};

const meta = (issue: KataIssue, key: string) => key ? issue.metadata[key]?.trim() || null : null;

export function hillOf(issue: KataIssue, config: Config): Initiative["hill"] {
  const raw = meta(issue, config.hillKey);
  if (!raw) return null;
  const direction = config.hillUphillValue && raw === config.hillUphillValue ? "up"
    : config.hillDownhillValue && raw === config.hillDownhillValue ? "down" : null;
  return { raw, direction };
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

const linkOf = (peer: KataPeer) => ({ ref: peer.qualified_id, uid: peer.uid, status: peer.status });
// The rollup must reconstruct the same qualified ref used by the issue and link indexes.
const recordOf = (issue: KataIssue): IssueRecord => ({
  project: issue.qualified_id.slice(0, issue.qualified_id.indexOf("#")),
  shortId: issue.qualified_id.slice(issue.qualified_id.indexOf("#") + 1), uid: issue.uid ?? null,
  status: issue.status, closedReason: issue.closed_reason ?? null, labels: issue.labels, metadata: issue.metadata,
  owner: issue.owner ?? null, parent: issue.parent ? linkOf(issue.parent) : null, blockedBy: issue.blocked_by.map(linkOf),
  childCount: issue.child_counts?.total, updatedAt: issue.updated_at,
});
const ticket = (issue: KataIssue) => ({ ref: issue.qualified_id, uid: issue.uid ?? null, title: issue.title, url: issue.web_url });
type Lane = "now" | "next";
type Owner = { ref: string; role: MissionSnapshot["inactive"][number]["role"] };

/** One set of placements for progress, attention, Ready, PRs and thread discovery. */
export function initiativeIndex(config: Config, list: KataList, projectListStale = false) {
  const records = list.issues.map(recordOf);
  const rolled = rollup(records, config, projectListStale ? { projectListStale } : { projects: list.truncated ? ["all"] : [] });
  const issues = new Map(list.issues.map(issue => [issue.qualified_id, issue]));
  const lanes = new Map<string, { lane: Lane; root: Root; issue: KataIssue }>();
  const owners = new Map<string, Owner>();
  const roots = rolled.initiatives.filter(root => root.open).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
  for (const lane of ["now", "next"] as const) {
    const value = lane === "now" ? config.laneNowValue : config.laneNextValue;
    for (const root of roots) {
      if (!value || root.lane !== value || lanes.has(root.ref)) continue;
      lanes.set(root.ref, { lane, root, issue: issues.get(root.ref)! });
      if (lane !== "now") continue;
      if (root.lead && !owners.has(root.lead)) owners.set(root.lead, { ref: root.ref, role: "lead" });
      for (const delivery of root.deliveries) {
        if (delivery.thread && !owners.has(delivery.thread) && delivery.state !== "done" && delivery.state !== "dropped") {
          owners.set(delivery.thread, { ref: root.ref, role: "delivery owner" });
        }
      }
    }
  }
  const initiativeFor = (ref: string) => lanes.has(ref) ? ref : rolled.placement.get(ref)?.initiative ?? null;
  return { rolled, issues, lanes, owners, initiativeFor, truncated: list.truncated, projectListStale };
}

function readyByInitiative({ index, config, ready }: BoardInput) {
  const grouped = new Map<string, KataIssue[]>();
  const time = (issue: KataIssue) => Date.parse(issue.updated_at ?? "") || 0;
  const sorted = [...ready?.issues ?? []].sort((a, b) =>
    (a.priority ?? Infinity) - (b.priority ?? Infinity) || time(b) - time(a) || a.qualified_id.localeCompare(b.qualified_id));
  for (const issue of sorted) {
    const ref = index.rolled.placement.get(issue.qualified_id)?.initiative;
    if (!ref || index.lanes.get(ref)?.lane !== "now") continue;
    const current = index.issues.get(issue.qualified_id)!;
    if (issue.hidden || current.status !== "open" || current.labels.includes(config.initiativeLabel)
      || current.labels.includes(config.decisionLabel) || attentionOf(recordOf(current), config) || attentionOf(recordOf(issue), config)) continue;
    const tasks = grouped.get(ref) ?? [];
    if (tasks.length < 2 && !tasks.some(task => task.qualified_id === issue.qualified_id)) tasks.push(issue);
    grouped.set(ref, tasks);
  }
  return grouped;
}

/** A decision can name waiting threads without assigning the ticket to them. */
function decisionThreads(issue: KataIssue): string[] {
  const raw = meta(issue, "decision.links");
  if (!raw) return [];
  let links: unknown;
  try { links = JSON.parse(raw); } catch { return []; }
  return Array.isArray(links) ? links.flatMap(link =>
    (link?.kind === "thread" || link?.kind === "thread-storage") && typeof link.threadId === "string"
      ? [link.threadId.trim()] : []) : [];
}

/** Only explicitly linked Now leads and open delivery owners can be inactive. */
function inactiveOwners(input: BoardInput, covered: Set<string>): MissionSnapshot["inactive"] {
  const cutoff = input.fetchedAt - input.config.inactiveHours * 3_600_000;
  const inactive: MissionSnapshot["inactive"] = [];
  for (const { lane, root, issue } of input.index.lanes.values()) {
    if (lane !== "now") continue;
    const waiting = issue.blocked_by.some(link => (link.status ?? input.index.issues.get(link.qualified_id)?.status) !== "closed");
    if (root.lead && (root.totals.partial || waiting)) covered.add(root.lead);
    for (const delivery of root.deliveries) {
      if (delivery.state === "done" || delivery.state === "dropped") continue;
      const owner = delivery.thread ?? root.lead;
      if (owner && (root.totals.partial || delivery.state === "waiting")) covered.add(owner);
    }
  }
  for (const [id, { role }] of input.index.owners) {
    const row = input.nowRows?.get(id);
    const status = input.threads.get(id)?.status;
    if (!row || covered.has(id) || status !== "idle" || row.hasPendingInteraction || input.workerWaits?.get(id)?.length || row.queuedWork === "waiting"
      || row.activity?.activePlanModeCount || row.updatedAt === undefined || !Number.isFinite(row.updatedAt) || row.updatedAt >= cutoff) continue;
    inactive.push({ threadId: id, title: row.title || row.titleFallback || id, updatedAt: row.updatedAt, role });
  }
  return inactive.sort((a, b) => a.updatedAt - b.updatedAt);
}

/** Build the board from Kata and thread data. Pure: all I/O happens before. */
export function buildBoard(input: BoardInput) {
  const { config, index } = input;
  const { issues, lanes, owners, rolled, truncated, initiativeFor } = index;
  const warnings: string[] = [];
  const unavailable = new Set(input.unavailable);
  // Unplaced tickets and child-count gaps are local. Only a list gap compromises the whole snapshot.
  if (truncated || index.projectListStale) {
    unavailable.add("work");
    warnings.push("Kata returned only part of the work. All totals are partial.");
  } else if ([...lanes.values()].some(({ root }) => root.totals.partial)) {
    warnings.push("Some child tickets could not be read. Affected totals are partial.");
  }
  if (rolled.unplaced.length) warnings.push("Some parents could not be read. Their tickets are listed with the missing references.");
  if (input.ready === null || input.ready?.truncated) unavailable.add("ready");
  const group = (ref: string | null) => {
    const target = ref ? lanes.get(ref) : undefined;
    return { initiativeRef: target ? ref : null, initiativeTitle: target?.issue.title ?? null, lane: target?.lane ?? null };
  };
  const blocked: BlockedEntry[] = [];
  const other: BlockedEntry[] = [];
  const requests: BlockedEntry[] = [];
  const decisions: DecisionEntry[] = [];
  const stalled = new Set<string>();
  const cardOwners = new Set<string>();
  const covered = new Set<string>();
  const human = new Set(rolled.needsYou);
  const decisionStates = new Map(rolled.decisions.map(d => [d.ref, d.state]));
  const work = (ref: string): Work => {
    const issue = issues.get(ref)!;
    const decision = decisionStates.get(ref);
    return {
      ...ticket(issue), thread: meta(issue, config.threadKey), target: meta(issue, config.targetKey),
      kind: decision ? "decision" : issue.labels.includes(config.reviewLabel) ? "review" : issue.labels.includes(config.fixLabel) ? "fix" : "task",
      status: decision ?? issue.closed_reason ?? issue.status, missingParent: rolled.placement.get(ref)?.missingParent ?? null,
    };
  };
  const awaitingCreator: Work[] = [];
  const standalone: Work[] = [];
  let triage = 0, decay = 0;
  for (const [ref, placement] of rolled.placement) {
    const issue = issues.get(ref)!;
    if (issue.status !== "open") {
      if (placement.missingParent) standalone.push(work(ref));
      continue;
    }
    if (issue.labels.includes(config.ideaLabel) && meta(issue, config.stageKey) === config.triageStageValue) triage++;
    if (Object.hasOwn(issue.metadata, config.decayKey)) decay++;
    if (decisionStates.get(ref) === "answered") {
      awaitingCreator.push(work(ref));
      continue;
    }
    if (placement.missingParent || (!placement.initiative && !issue.labels.includes(config.initiativeLabel))) standalone.push(work(ref));
    const signal = attentionOf(recordOf(issue), config);
    if (!signal || (signal === HUMAN_ATTENTION && !human.has(ref))) continue;
    const message = meta(issue, config.attentionMessageKey);
    const context = group(initiativeFor(ref));
    if (human.has(ref)) {
      const thread = meta(issue, config.threadKey);
      if (thread) cardOwners.add(thread);
      // A threadless request covers the nearest explicit owner for inactivity only.
      const delivery = placement.delivery && issues.get(placement.delivery);
      const owner = thread || (delivery && meta(delivery, config.threadKey)) || lanes.get(context.initiativeRef ?? "")?.root.lead;
      if (owner) covered.add(owner);
      if (decisionStates.get(ref) === "needs-you") {
        for (const id of decisionThreads(issue)) covered.add(id);
        decisions.push({ id: `decision:${ref}`, ...ticket(issue), question: message, attention: signal, ...context });
        continue;
      }
    } else stalled.add(ref);
    const entries = human.has(ref) ? requests : context.initiativeRef ? blocked : other;
    entries.push({
      id: `kata:${ref}`, source: "kata", signal, reason: message ?? `Marked ${signal}.`,
      itemRef: ref, uid: issue.uid ?? null, itemTitle: issue.title, itemUrl: issue.web_url, threadId: null, ...context,
    });
  }
  const previews = readyByInitiative(input);
  const activity = (id: string): Coordinator => input.threads.get(id) ?? (input.threadsUnavailable
    ? { threadId: id, title: null, status: "unknown", detail: null } : classifyThread(id, undefined));
  const now: Initiative[] = [], next: Initiative[] = [];
  for (const [ref, { root, lane, issue }] of lanes) {
    const coordinator = root.lead && lane === "now" ? activity(root.lead) : null;
    const ready = input.ready === null ? null : (previews.get(ref) ?? []).map(task => {
      const thread = meta(task, config.threadKey);
      if (thread) covered.add(thread);
      return ticket(task);
    });
    (lane === "now" ? now : next).push({
      ...ticket(issue), rank: root.rank, stage: root.stage, site: root.site, appetite: meta(issue, config.appetiteKey), hill: hillOf(issue, config),
      parent: root.parent, assignee: root.owner, lead: root.lead, coordinator, updatedAt: issue.updated_at,
      totals: root.totals, members: root.members.map(work),
      deliveries: root.deliveries.map(delivery => {
        const child = issues.get(delivery.ref)!;
        return {
          ...ticket(child), project: recordOf(child).project, target: delivery.target, thread: delivery.thread, assignee: delivery.owner,
          activity: lane === "now" && delivery.thread && delivery.state !== "done" && delivery.state !== "dropped" ? activity(delivery.thread) : null,
          state: delivery.state, stalled: delivery.stalled, waitingOn: delivery.waitingOn, members: delivery.members.map(work),
          prs: recordedPrs(child).targets.map(({ url, label }) => ({ url, label })),
        };
      }),
      blocked: stalled.has(ref) || (coordinator?.status === "failed" && !input.threadsUnavailable),
      ready, readyPartial: Boolean(root.totals.partial || input.ready?.truncated),
    });
  }

  // A bb prompt belongs to its own thread. Prefer an explicit owner over a worker observation.
  const seenThreads = new Set<string>();
  const addThread = (ref: string, id: string, reason: string, failure = false) => {
    if (seenThreads.has(id)) return;
    seenThreads.add(id);
    (failure ? blocked : requests).push({
      id: `bb:${id}`, source: "bb", signal: failure ? "failed" : "waiting for input", reason,
      itemRef: null, uid: null, itemTitle: null, itemUrl: null, threadId: id, ...group(ref),
    });
  };
  if (!input.threadsUnavailable) {
    for (const [id, { ref, role }] of owners) {
      const thread = input.threads.get(id);
      if (thread?.status === "failed") addThread(ref, id, [`The ${role}'s last turn failed.`, thread.detail].filter(Boolean).join(" "), true);
      else if (thread?.status === "waiting" && !thread.waitingThreadId) addThread(ref, id, thread.detail ?? `The ${role} is waiting for your input.`);
    }
    for (const [id, { ref }] of owners) {
      for (const worker of input.workerWaits?.get(id) ?? []) {
        addThread(ref, worker.threadId, `Worker ${worker.title ? `“${worker.title}”` : worker.threadId} is waiting for your input.`);
      }
    }
  }
  const order = new Map([...lanes.keys()].map((ref, index) => [ref, index]));
  const rank = (entry: { initiativeRef: string | null }) => order.get(entry.initiativeRef ?? "") ?? order.size;
  for (const entries of [blocked, decisions, requests]) entries.sort((a, b) => rank(a) - rank(b));
  const leads = new Map(now.flatMap(item => item.coordinator ? [[item.coordinator.threadId, item.coordinator] as const] : []));
  const count = (...statuses: CoordinatorStatus[]) => [...leads.values()].filter(thread => statuses.includes(thread.status)).length;
  const running = count("running"), waiting = count("waiting"), failed = count("failed"), idle = count("idle", "question");
  const threadCountsPartial = unavailable.has("work") || unavailable.has("coordinators") || [...owners.keys()].some(id => input.threads.get(id)?.status === "missing");
  return {
    fetchedAt: input.fetchedAt, truncated, now, next, standalone, awaitingCreator, blocked, other, decisions, requests, warnings,
    counters: {
      triage: config.ideaLabel && config.stageKey && config.triageStageValue ? triage : null,
      decay: config.decayKey ? decay : null,
    },
    unavailable: [...unavailable],
    inactive: input.threadsUnavailable || unavailable.size ? [] : inactiveOwners(input, covered),
    summary: {
      ...(input.nowRows ? { nowThreads: countNowThreads(input.nowRows, cardOwners, threadCountsPartial) } : {}),
      inFlight: now.length, running, waiting, failed, idle, unstaffed: now.filter(item => !item.lead).length,
      other: leads.size - running - waiting - failed - idle,
      blocked: blocked.length + other.length, needsYou: rolled.needsYou.length + requests.filter(entry => entry.source === "bb").length,
    },
  };
}
