import { z } from "zod";
import { ANSWER_KEY, decisionState, rollup, type Gaps, type Initiative, type IssueLink, type IssueRecord, type Rollup } from "bb-initiative-rollup/index.ts";
import { ANY, NONE, type Coordinator, type CoordinatorStatus, type Decision, type DecisionGroups, type DecisionLink, type Facets, type InitiativeNode, type Item, type Tab, type TaskDetail, type TaskFilters, type TaskView } from "./contract.ts";
import { projectOf, type KataCloseRow, type KataDigest, type KataIssue, type KataPeer, type KataShow } from "./kata.ts";
import { rulesOf, type Config } from "./settings.ts";

/** Close details from `kata audit closes`, keyed by qualified id. */
export type Closes = Map<string, KataCloseRow>;

/** Data read for a view; a missing part was not needed or could not be read. */
export type ViewData = {
  open?: KataIssue[];
  ready?: KataIssue[];
  /** Every issue, open and closed, in every project, with what could not be read. */
  work?: { issues: KataIssue[]; gaps: Gaps };
  recent?: { issues: KataIssue[]; closes: Closes };
  threads?: Map<string, Coordinator>;
  /** bb could not be read: a linked thread missing from `threads` is unknown, not a broken link. */
  threadsUnavailable?: boolean;
  /** Open decision cards. */
  decisions?: KataIssue[];
  /** Decision cards closed in the recent window; absent when they could not be read. */
  decisionsClosed?: KataIssue[];
};

const meta = (issue: KataIssue, key: string) => key ? issue.metadata[key]?.trim() || null : null;

export const isVisible = (issue: KataIssue, config: Config) =>
  !config.excludedProjects.includes(projectOf(issue)) && !issue.labels.some(label => config.excludedLabels.includes(label));

/** Someday is set to anything but an explicit false. */
export const isSomeday = (issue: KataIssue, config: Config) => {
  const value = meta(issue, config.somedayKey);
  return value !== null && value !== "false" && value !== "0";
};

/** A peer is open unless kata says closed; kata includes a peer's status, but it is not guaranteed. */
const isOpenPeer = (peer: { status?: string }) => (peer.status ?? "open") !== "closed";

const linkOf = (peer: KataPeer): IssueLink => ({ ref: peer.qualified_id, uid: peer.uid ?? null, status: peer.status ?? null });

/**
 * A Kata issue as the shared initiative rules read it. Project and short ID come from the qualified
 * ref, so the rules' refs are always the keys every lookup here uses.
 */
export const recordOf = (issue: KataIssue): IssueRecord => ({
  project: issue.qualified_id.slice(0, issue.qualified_id.indexOf("#")), shortId: issue.qualified_id.slice(issue.qualified_id.indexOf("#") + 1),
  uid: issue.uid, status: issue.status, closedReason: issue.closed_reason,
  labels: issue.labels, metadata: issue.metadata, owner: issue.owner,
  parent: issue.parent ? linkOf(issue.parent) : null, blockedBy: issue.blocked_by.map(linkOf),
  childCount: issue.child_counts?.total ?? null, updatedAt: issue.updated_at,
});

/** Turns Kata issues into rows, looking titles and initiatives up in every issue read. */
export class ItemBuilder {
  private readonly config: Config;
  private readonly byRef = new Map<string, KataIssue>();
  private readonly closes: Closes;
  /** The shared initiative rules applied to every issue read. */
  readonly rolled: Rollup;

  constructor(config: Config, known: Iterable<KataIssue>, closes: Closes = new Map(), gaps: Gaps = {}) {
    this.config = config;
    const issues = [...known];
    for (const issue of issues) this.byRef.set(issue.qualified_id, issue);
    this.closes = closes;
    this.rolled = rollup(issues.map(recordOf), rulesOf(config), gaps);
  }

  title(ref: string): string | null { return this.byRef.get(ref)?.title ?? null; }

  issue(ref: string): KataIssue | null { return this.byRef.get(ref) ?? null; }

  /** The nearest ancestor with the initiative label, in any project; null when there is none or a parent could not be read. */
  initiativeOf(issue: KataIssue): Item["initiative"] {
    const ref = this.rolled.placement.get(issue.qualified_id)?.initiative ?? null;
    return ref ? { ref, title: this.title(ref), stage: this.rolled.initiatives.find(initiative => initiative.ref === ref)?.stage ?? null } : null;
  }

  item(issue: KataIssue): Item {
    const { config } = this;
    const attentionValue = meta(issue, config.attentionKey);
    const attention = attentionValue && config.attentionValues.includes(attentionValue) ? attentionValue : null;
    const close = issue.status === "closed" ? this.closes.get(issue.qualified_id) : undefined;
    return {
      ref: issue.qualified_id,
      uid: issue.uid,
      shortId: issue.short_id,
      project: projectOf(issue),
      title: issue.title,
      url: issue.web_url,
      status: issue.status,
      priority: issue.priority,
      owner: issue.owner,
      labels: issue.labels,
      attention,
      attentionMessage: attention ? meta(issue, config.attentionMessageKey) : null,
      someday: isSomeday(issue, config),
      blockedBy: issue.blocked_by.filter(isOpenPeer).map(peer => ({ ref: peer.qualified_id, title: this.title(peer.qualified_id) })),
      parent: issue.parent ? { ref: issue.parent.qualified_id, title: this.title(issue.parent.qualified_id) } : null,
      initiative: this.initiativeOf(issue),
      children: issue.child_counts ? { open: issue.child_counts.open, total: issue.child_counts.total } : null,
      revision: issue.revision,
      updatedAt: issue.updated_at,
      close: issue.status !== "closed" ? null : close
        ? { reason: close.reason, message: close.message, evidence: close.evidence_types, actor: close.actor, at: close.time }
        : { reason: issue.closed_reason, message: null, evidence: [], actor: null, at: issue.closed_at },
      decision: isDecision(issue, config) ? decisionState(recordOf(issue), rulesOf(config)) : null,
    };
  }
}

const time = (value: string | null) => { const at = value ? Date.parse(value) : NaN; return Number.isFinite(at) ? at : 0; };
/** Priority ascending (0 first, unset last), then most recently updated. */
export const compareItems = (a: Pick<Item, "priority" | "updatedAt">, b: Pick<Item, "priority" | "updatedAt">) =>
  (a.priority ?? 99) - (b.priority ?? 99) || time(b.updatedAt) - time(a.updatedAt);
export function sortItems<T extends Pick<Item, "priority" | "updatedAt">>(items: readonly T[]): T[] {
  return [...items].sort(compareItems);
}

export const isBlocked = (item: Item) => item.attention !== null || item.blockedBy.length > 0;

/** The rows of a list tab, filtered and sorted. */
export function tabItems(tab: Exclude<Tab, "initiatives" | "all">, config: Config, data: ViewData): Item[] | null {
  const builder = new ItemBuilder(config, [...data.work?.issues ?? [], ...data.recent?.issues ?? [], ...data.ready ?? [], ...data.open ?? []], data.recent?.closes);
  const rows = (issues: KataIssue[] | undefined) => issues ? issues.filter(issue => isVisible(issue, config)).map(issue => builder.item(issue)) : null;
  let items: Item[] | null;
  switch (tab) {
    case "ready": items = rows(data.ready); break;
    case "in-progress": items = rows(data.open)?.filter(item => item.owner) ?? null; break;
    case "blocked": items = rows(data.open)?.filter(isBlocked) ?? null; break;
    case "recent": items = rows(data.recent?.issues); break;
    case "decisions": {
      const groups = decisionGroups(config, data);
      items = groups ? [...groups.needsYou, ...groups.answered, ...groups.open, ...groups.closed] : null;
      break;
    }
  }
  return items ? sortItems(items) : null;
}

/** All tasks showing one initiative: its root, in any lane or none, open or closed, and the rows to list under it. */
export type OnlyInitiative = { ref: string; keep: (issue: KataIssue) => boolean };

/**
 * The initiatives in the configured lanes: lane order, then rank, then priority. Totals follow the
 * shared rules over every issue read; rows leave out hidden items, and closed ones unless `closed`
 * asks for those closed in the recent window. With `only`, just that initiative, whatever its
 * lane, with the rows `only.keep` allows.
 */
export function buildInitiatives(config: Config, data: ViewData, closed = false, only?: OnlyInitiative): { nodes: InitiativeNode[]; unplaced: Rollup["unplaced"] } {
  if (!data.work) return { nodes: [], unplaced: [] };
  const builder = new ItemBuilder(config, data.work.issues, data.recent?.closes, data.work.gaps);
  const since = Date.now() - config.recentDays * 86_400_000;
  const current = only ? only.keep : (issue: KataIssue) => issue.status !== "closed" || (closed && (issue.closed_at ? Date.parse(issue.closed_at) : NaN) >= since);
  const issues = (refs: string[]) => refs.map(ref => builder.issue(ref)).filter((issue): issue is KataIssue => issue !== null);
  const rows = (refs: string[]) => sortItems(issues(refs).filter(issue => isVisible(issue, config) && current(issue)).map(issue => builder.item(issue)));
  const thread = (threadId: string | null): Coordinator | null => !threadId ? null : data.threads?.get(threadId)
    ?? { threadId, title: null, status: data.threadsUnavailable || !data.threads ? "unknown" : "missing" };
  const lane = (value: string | null) => value === null ? -1 : config.laneValues.indexOf(value);
  const peer = (ref: string) => ({ ref, title: builder.title(ref) });
  const roots = builder.rolled.initiatives.filter(initiative => only ? initiative.ref === only.ref : initiative.open && lane(initiative.lane) >= 0)
    .flatMap(initiative => issues([initiative.ref]).map(issue => ({ initiative, item: builder.item(issue) })))
    .sort((a, b) => lane(a.initiative.lane) - lane(b.initiative.lane)
      || (a.initiative.rank ?? Infinity) - (b.initiative.rank ?? Infinity) || compareItems(a.item, b.item));
  const nodes = roots.map(({ initiative, item }) => ({
    item,
    lane: initiative.lane,
    stage: initiative.stage,
    lead: thread(initiative.lead),
    target: initiative.target,
    site: initiative.site,
    parent: initiative.parent ? peer(initiative.parent) : null,
    totals: initiative.totals,
    deliveries: initiative.deliveries.flatMap(delivery => issues([delivery.ref]).map(issue => ({ delivery, members: rows(delivery.members), issue })))
      // Exclusions always apply; a delivery the closed toggle hides still shows while work under it is listed.
      .filter(({ issue, members }) => isVisible(issue, config) && (current(issue) || members.length > 0))
      .map(({ delivery, members, issue }) => ({
        item: builder.item(issue), state: delivery.state, stalled: delivery.stalled, owner: thread(delivery.thread), target: delivery.target, members,
      }))
      .sort((a, b) => compareItems(a.item, b.item)),
    members: rows(initiative.members),
    nested: initiative.nested.map(peer),
  }));
  return { nodes, unplaced: builder.rolled.unplaced };
}

const DAY_MS = 86_400_000;
const closedAtOf = (issue: KataIssue) => { const at = issue.closed_at ? Date.parse(issue.closed_at) : NaN; return Number.isFinite(at) ? at : null; };

/**
 * All tasks: every task shown (not in an excluded project, without an excluded label) that the
 * filters allow, sorted; what the filters can pick from; and, when they name exactly one
 * initiative, its tree with the rows the other filters allow. `ready` holds the refs in Kata's
 * ready list, null when it was not read: then the ready filter matches nothing.
 */
export function allTasks(config: Config, data: ViewData, filters: TaskFilters, ready: ReadonlySet<string> | null, now = Date.now()):
  { items: Item[]; facets: Facets; initiative: InitiativeNode | null; unplaced: Rollup["unplaced"] } {
  const issues = latestByRef(data.work?.issues ?? []);
  const builder = new ItemBuilder(config, issues, data.recent?.closes, data.work?.gaps);
  const roots = new Map(builder.rolled.initiatives.map(initiative => [initiative.ref, initiative]));
  const rows = issues.filter(issue => isVisible(issue, config)).map(issue => ({ issue, item: builder.item(issue) }));
  const own = (issue: KataIssue, key: string) => meta(issue, key);
  /** The task's initiative: an initiative's own ticket is in itself. */
  const initiativeOf = (item: Item) => roots.has(item.ref) ? item.ref : item.initiative?.ref ?? null;
  /** The task's initiative and every initiative it is nested in, nearest first. */
  const initiativesOf = (item: Item) => {
    const chain: string[] = [];
    for (let ref = initiativeOf(item); ref && !chain.includes(ref); ref = roots.get(ref)?.parent ?? null) chain.push(ref);
    return chain;
  };
  const laneOf = (issue: KataIssue, item: Item) => own(issue, config.laneKey) ?? roots.get(initiativeOf(item) ?? "")?.lane ?? null;
  const stageOf = (issue: KataIssue, item: Item) => own(issue, config.stageKey) ?? roots.get(initiativeOf(item) ?? "")?.stage ?? null;
  const any = (wanted: readonly string[], value: string | null) => wanted.length === 0 || wanted.includes(value ?? NONE);
  const words = filters.text.toLowerCase().split(/\s+/).filter(Boolean);
  const inScope = (issue: KataIssue, item: Item) => {
    const closed = item.status === "closed";
    if (filters.status === "open" ? closed : filters.status === "closed" ? !closed : false) return false;
    // Kata's close time, else the one the row shows (from the close log Recent read).
    const closedAt = closedAtOf(issue) ?? (item.close?.at ? Date.parse(item.close.at) : NaN);
    return !(closed && filters.closedWithin !== null && !(closedAt >= now - filters.closedWithin * DAY_MS));
  };
  const matches = (issue: KataIssue, item: Item, initiative = true) => {
    if (!inScope(issue, item)) return false;
    const text = `${item.ref} ${item.title}`.toLowerCase();
    if (!words.every(word => text.includes(word))) return false;
    if (!any(filters.project, item.project) || !filters.label.every(label => item.labels.includes(label))) return false;
    if (!any(filters.owner, item.owner) || !any(filters.thread, own(issue, config.threadKey))) return false;
    if (initiative && filters.initiative.length > 0) {
      const chain = initiativesOf(item);
      if (chain.length === 0 ? !filters.initiative.includes(NONE) : !chain.some(ref => filters.initiative.includes(ref))) return false;
    }
    if (!any(filters.lane, laneOf(issue, item)) || !any(filters.stage, stageOf(issue, item))) return false;
    if (filters.attention.length > 0 && !(filters.attention.includes(ANY) && item.attention !== null) && !any(filters.attention, item.attention)) return false;
    if (!any(filters.priority, item.priority === null ? null : String(item.priority))) return false;
    if (filters.state === "ready") return item.status !== "closed" && Boolean(ready?.has(item.ref));
    if (filters.state === "blocked") return item.status !== "closed" && item.blockedBy.length > 0;
    return true;
  };
  const scoped = rows.filter(({ issue, item }) => inScope(issue, item));
  const distinct = (values: (string | null)[]) => [...new Set(values.filter((value): value is string => Boolean(value)))].sort((a, b) => a.localeCompare(b));
  const lanes = distinct(scoped.map(({ issue, item }) => laneOf(issue, item)));
  const facets: Facets = {
    projects: distinct(scoped.map(({ item }) => item.project)),
    labels: distinct(scoped.flatMap(({ item }) => item.labels)),
    owners: distinct(scoped.map(({ item }) => item.owner)),
    threads: distinct(scoped.map(({ issue }) => own(issue, config.threadKey))),
    // Every initiative, open first, then by title. One in an excluded project still holds work shown here.
    initiatives: [...roots.values()].map(root => ({ ref: root.ref, title: builder.title(root.ref) ?? root.ref, open: root.open, stage: root.stage }))
      .sort((a, b) => Number(b.open) - Number(a.open) || a.title.localeCompare(b.title)),
    // The configured lanes first, in their order.
    lanes: [...config.laneValues.filter(lane => lanes.includes(lane)), ...lanes.filter(lane => !config.laneValues.includes(lane))],
    stages: distinct(scoped.map(({ issue, item }) => stageOf(issue, item))),
    attention: config.attentionValues,
  };
  const single = filters.initiative.length === 1 && roots.has(filters.initiative[0]!) ? filters.initiative[0]! : null;
  const initiative = single ? buildInitiatives(config, data, false, {
    ref: single, keep: issue => matches(issue, builder.item(issue), false),
  }).nodes[0] ?? null : null;
  return { items: sortItems(rows.filter(({ issue, item }) => matches(issue, item)).map(({ item }) => item)), facets, initiative, unplaced: builder.rolled.unplaced };
}

/** One copy of each issue, the most recently updated: a list read across pages can return one twice. */
function latestByRef(issues: readonly KataIssue[]): KataIssue[] {
  const latest = new Map<string, KataIssue>();
  for (const issue of issues) {
    const seen = latest.get(issue.qualified_id);
    if (!seen || time(issue.updated_at) > time(seen.updated_at)) latest.set(issue.qualified_id, issue);
  }
  return [...latest.values()];
}

/** The bb threads an initiative view names: leads and delivery owners. */
export const initiativeThreads = (nodes: InitiativeNode[]) => [...new Set(nodes.flatMap(node =>
  [node.lead?.threadId, ...node.deliveries.map(delivery => delivery.owner?.threadId)]).filter((id): id is string => Boolean(id)))];

/**
 * The initiatives each bb thread works on, by thread id: the ones it leads, and the nearest one
 * above each ticket whose `threadKey` names it. A ticket under no initiative adds nothing. One whose
 * initiative is unknown, as a parent could not be read, gives its thread an entry, empty without a match.
 */
export function initiativesByThread(config: Config, issues: KataIssue[]): Map<string, Set<Initiative>> {
  const { rolled } = new ItemBuilder(config, issues);
  const byRef = new Map(rolled.initiatives.map(initiative => [initiative.ref, initiative]));
  const found = new Map<string, Set<Initiative>>();
  for (const issue of issues) {
    const threadId = meta(issue, config.threadKey);
    const place = rolled.placement.get(issue.qualified_id);
    const initiative = byRef.get(issue.qualified_id) ?? byRef.get(place?.initiative ?? "");
    if (!threadId || !(initiative || place?.missingParent)) continue;
    const entry = found.get(threadId) ?? new Set();
    if (initiative) entry.add(initiative);
    found.set(threadId, entry);
  }
  return found;
}

/** Row counts per tab from the data at hand; null for a tab whose data was not read. */
export function tabCounts(config: Config, data: ViewData): TaskView["counts"] {
  const count = (items: Item[] | null) => items ? { total: items.length, someday: items.filter(item => item.someday).length } : null;
  const initiatives = data.work ? buildInitiatives(config, data).nodes : null;
  const decisions = decisionGroups(config, data);
  return {
    // Decisions counts the cards that need you; parked cards are never hidden there.
    decisions: decisions ? { total: decisions.needsYou.length, someday: 0 } : null,
    ready: count(tabItems("ready", config, data)),
    "in-progress": count(tabItems("in-progress", config, data)),
    blocked: count(tabItems("blocked", config, data)),
    // Initiatives are never hidden as someday; only their tasks are.
    initiatives: initiatives ? { total: initiatives.length, someday: 0 } : null,
    recent: count(tabItems("recent", config, data)),
  };
}

/** The issue's links as seen from it, with titles where known. */
export function detailLinks(show: KataShow, ref: string, builder: ItemBuilder): TaskDetail["links"] {
  return show.links.map(link => {
    const out = link.from.qualified_id === ref;
    const other = out ? link.to : link.from;
    return { type: link.type, direction: out ? "out" as const : "in" as const, ref: other.qualified_id, title: builder.title(other.qualified_id), status: other.status ?? null };
  });
}

/**
 * The item of a `kata show`: its parent and blockers come from links, which `show` returns
 * instead of the list fields.
 */
export function showIssue(show: KataShow, ref: string): KataIssue {
  const parent = show.links.find(link => link.type === "parent" && link.from.qualified_id === ref)?.to ?? null;
  const blockedBy = show.links.filter(link => link.type === "blocks" && link.to.qualified_id === ref).map(link => link.from);
  return { ...show.issue, parent: show.issue.parent ?? parent, blocked_by: show.issue.blocked_by.length > 0 ? show.issue.blocked_by : blockedBy };
}

/** The digest actions on one issue, per actor. */
export function issueActivity(digest: KataDigest, uid: string | null): TaskDetail["activity"] {
  if (!uid) return [];
  return digest.actors.flatMap(actor => actor.issues.filter(entry => entry.issue_uid === uid).map(entry => ({ actor: actor.actor, actions: entry.actions })))
    .filter(entry => entry.actions.length > 0);
}

/** The thread fields the classification reads, as `bb.sdk.threads.list` returns them. */
export type ThreadRow = {
  id: string;
  title: string | null;
  titleFallback?: string | null;
  status: string;
  archivedAt: number | null;
  hasPendingInteraction: boolean;
  runtime?: { displayStatus?: string } | null;
};

const RUNNING = new Set(["starting", "active", "stopping", "provisioning"]);

/** How many thread IDs `bb.sdk.threads.list` takes in one call. */
export const THREADS_PER_CALL = 200;

/**
 * The bb threads with these IDs, read in calls of at most 200 IDs: first the live ones, then the
 * archived ones among those not found. A thread in neither is left out.
 */
export async function threadRows(ids: readonly string[], list: (threadIds: string[], archived?: boolean) => Promise<ThreadRow[]>): Promise<Map<string, ThreadRow>> {
  const rows = new Map<string, ThreadRow>();
  const read = async (wanted: string[], archived?: boolean) => {
    for (let start = 0; start < wanted.length; start += THREADS_PER_CALL) {
      for (const row of await list(wanted.slice(start, start + THREADS_PER_CALL), archived)) rows.set(row.id, row);
    }
  };
  const unique = [...new Set(ids)];
  await read(unique);
  await read(unique.filter(id => !rows.has(id)), true);
  return rows;
}

export function classifyThread(threadId: string, row: ThreadRow | undefined): Coordinator {
  const as = (status: CoordinatorStatus): Coordinator => ({ threadId, title: row ? row.title || row.titleFallback || null : null, status });
  const display = row?.runtime?.displayStatus ?? "";
  if (!row) return as("missing");
  if (row.archivedAt !== null) return as("archived");
  if (row.hasPendingInteraction) return as("waiting");
  if (row.status === "error" || display === "error") return as("failed");
  if (display === "waiting-for-host") return as("offline");
  if (row.status === "pending" || display === "pending") return as("queued");
  if (RUNNING.has(row.status) || RUNNING.has(display)) return as("running");
  return as("idle");
}

/** The distinct values shaped like bb thread ids: the ones worth asking bb to name. */
export const threadIdsIn = (values: Iterable<string | null | undefined>) =>
  [...new Set([...values].filter((value): value is string => typeof value === "string" && THREAD_ID.test(value)))];

/** The people an item names: its owner and who closed it. */
const itemPeople = (item: Item) => [item.owner, item.close?.actor];

/** The bb threads a view names: row owners and closers, initiative and delivery threads, decision cards. */
export function viewThreadIds(view: Pick<TaskView, "items" | "initiatives" | "decisions">): string[] {
  const items = [...view.items, ...Object.values(view.decisions ?? {}).flat(),
    ...view.initiatives.flatMap(node => [node.item, ...node.members, ...node.deliveries.flatMap(delivery => [delivery.item, ...delivery.members])])];
  const coordinators = view.initiatives.flatMap(node => [node.lead?.threadId, ...node.deliveries.map(delivery => delivery.owner?.threadId)]);
  return threadIdsIn([...items.flatMap(itemPeople), ...coordinators]);
}

/** The bb threads a detail names: owner, closer, comment authors, activity and the recorded answer's author. */
export const detailThreadIds = (detail: Pick<TaskDetail, "item" | "comments" | "activity" | "decision">) => threadIdsIn([
  ...detail.item ? itemPeople(detail.item) : [], ...detail.comments.map(comment => comment.author),
  ...detail.activity.map(entry => entry.actor), detail.decision?.answer?.author,
]);

/** Thread names by id from what bb returned: only threads with a name. */
export const namesOf = (threads: Iterable<Coordinator>) =>
  Object.fromEntries([...threads].flatMap(thread => thread.title ? [[thread.threadId, thread.title]] : []));

/** A decision ticket: labelled `decisionLabel`, in any project. Without the label there are none. */
export const isDecision = (issue: Pick<KataIssue, "labels">, config: Config) =>
  Boolean(config.decisionLabel) && issue.labels.includes(config.decisionLabel);

/**
 * Decision tickets by the shared states, each once. They are listed even when their project is
 * excluded; a ticket with an excluded label stays hidden. Closed ones come only from the recent window.
 */
export function decisionGroups(config: Config, data: ViewData): DecisionGroups | null {
  if (!data.decisions) return null;
  // One card per ticket, the newest copy: open and closed cards are cached apart, so a reopened card can be in both.
  const latest = new Map<string, KataIssue>();
  for (const issue of [...data.decisions, ...data.decisionsClosed ?? []]) {
    const key = issue.uid ?? issue.qualified_id;
    const seen = latest.get(key);
    if (!seen || time(issue.updated_at) > time(seen.updated_at)) latest.set(key, issue);
  }
  const cards = [...latest.values()];
  const builder = new ItemBuilder(config, [...data.work?.issues ?? [], ...data.open ?? [], ...cards]);
  const items = cards.filter(issue => isDecision(issue, config) && !issue.labels.some(label => config.excludedLabels.includes(label)))
    .map(issue => builder.item(issue));
  const group = (state: Item["decision"]) => sortItems(items.filter(item => item.decision === state));
  return { needsYou: group("needs-you"), answered: group("answered"), open: group("open"), closed: group("closed") };
}

const optionsSchema = z.array(z.object({ key: z.string().trim().min(1).max(40), label: z.string().max(500).default("") }).loose()).max(26);
const linkInputSchema = z.object({ label: z.string().max(300).optional(), kind: z.unknown().optional() }).loose();
export const THREAD_ID = /^thr_[A-Za-z0-9]+$/;
/** A thread-storage path: relative, no `..` segments, no backslashes. */
const isStoragePath = (path: string) => path.length > 0 && path.length <= 1000 && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..");
const isAbsolutePath = (path: string) => path.startsWith("/") && path.length <= 4000 && !path.split("/").includes("..");
const str = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;

/** One `decision.links` entry; anything unexpected keeps only its label. */
function decisionLink(raw: z.infer<typeof linkInputSchema>, config: Config): DecisionLink | null {
  const record = raw as Record<string, unknown>;
  const kind = str(record.kind);
  const fallback = str(record.label) ?? str(record.href) ?? str(record.path) ?? str(record.threadId) ?? kind;
  const label = str(record.label);
  const text: DecisionLink | null = fallback ? { kind: "text", label: fallback } : null;
  const threadId = str(record.threadId);
  const path = str(record.path);
  switch (kind) {
    case "thread":
      return threadId && THREAD_ID.test(threadId) ? { kind, label: label ?? threadId, threadId } : text;
    case "thread-storage":
      return threadId && THREAD_ID.test(threadId) && path && isStoragePath(path) ? { kind, label: label ?? path, threadId, path } : text;
    case "file": {
      if (!path || !isAbsolutePath(path)) return text;
      // The host is the setting's, never the card's: a card cannot point the page at another bb host.
      const hostId = config.decisionFileHost || null;
      return { kind, label: label ?? path, path, hostId };
    }
    case "url": {
      const href = str(record.href);
      return href && /^https?:\/\/\S+$/i.test(href) && href.length <= 4000 ? { kind, label: label ?? href, href } : text;
    }
    default:
      return text;
  }
}

/** A metadata value that may be JSON: parsed when it is, else the raw string. */
function jsonOrText(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return raw; }
}

/** The answer a decision records: `decision.answer_id`, the UID of the reply's comment; null when unset or blank. */
export const answerIdOf = (issue: Pick<KataIssue, "metadata">) => issue.metadata[ANSWER_KEY]?.trim() || null;

/**
 * What a decision card says, every metadata field optional. A field that is set but cannot be read
 * is left empty and named in `unreadable`, so the page still shows the question and body. The state
 * is the shared one, from status and fields; the answer is the comment whose UID `answer_id` names.
 */
export function parseDecision(issue: KataIssue, item: Item, config: Config, comments: readonly { uid?: string | null; author: string; body: string; created_at?: string | null }[] = []): Decision {
  const metadata = issue.metadata;
  const unreadable: string[] = [];
  let options: Decision["options"] = [];
  const rawOptions = metadata["decision.options"];
  if (rawOptions?.trim()) {
    const parsed = optionsSchema.safeParse(jsonOrText(rawOptions));
    if (parsed.success) {
      const seen = new Set<string>();
      options = parsed.data.filter(option => !seen.has(option.key) && seen.add(option.key)).map(option => ({ key: option.key, label: option.label.trim() }));
    } else unreadable.push("decision.options");
  }
  let recommendedKey: string | null = null;
  let recommendation: string | null = null;
  const rawRecommendation = metadata["decision.recommendation"];
  if (rawRecommendation?.trim()) {
    const value = jsonOrText(rawRecommendation);
    const text = typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : null;
    if (text === null) unreadable.push("decision.recommendation");
    else if (options.some(option => option.key === text)) recommendedKey = text;
    else recommendation = text.slice(0, 2000) || null;
  }
  let links: DecisionLink[] = [];
  const rawLinks = metadata["decision.links"];
  if (rawLinks?.trim()) {
    const parsed = z.array(linkInputSchema).max(50).safeParse(jsonOrText(rawLinks));
    if (parsed.success) links = parsed.data.map(link => decisionLink(link, config)).filter((link): link is DecisionLink => link !== null);
    else unreadable.push("decision.links");
  }
  const answerId = answerIdOf(issue);
  const comment = answerId ? comments.find(each => each.uid === answerId) : undefined;
  return {
    state: item.status === "closed" ? "closed" : item.decision ?? "open",
    question: meta(issue, config.attentionMessageKey), options, recommendedKey, recommendation, links, unreadable,
    answer: answerId ? { id: answerId, author: comment?.author || null, body: comment ? comment.body : null, at: comment?.created_at ?? null } : null,
    delivery: null, saving: false, leftover: false,
  };
}
