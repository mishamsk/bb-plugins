import type { Coordinator, CoordinatorStatus, InitiativeNode, Item, Tab, TaskDetail, TaskView } from "./contract.ts";
import { projectOf, type KataCloseRow, type KataDigest, type KataIssue, type KataShow } from "./kata.ts";
import type { Config } from "./settings.ts";

/** Close details from `kata audit closes`, keyed by qualified id. */
export type Closes = Map<string, KataCloseRow>;

/** Data read for a view; a missing part was not needed or could not be read. */
export type ViewData = {
  open?: KataIssue[];
  ready?: KataIssue[];
  lanes?: { value: string; issues: KataIssue[] }[];
  recent?: { issues: KataIssue[]; closes: Closes };
  threads?: Map<string, Coordinator>;
  /** bb could not be read: a linked thread missing from `threads` is unknown, not a broken link. */
  threadsUnavailable?: boolean;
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

/** Turns Kata issues into rows, looking titles and ancestors up in every issue read. */
export class ItemBuilder {
  private readonly config: Config;
  private readonly byRef = new Map<string, KataIssue>();
  private readonly closes: Closes;

  constructor(config: Config, known: Iterable<KataIssue>, closes: Closes = new Map()) {
    this.config = config;
    for (const issue of known) this.byRef.set(issue.qualified_id, issue);
    this.closes = closes;
  }

  title(ref: string): string | null { return this.byRef.get(ref)?.title ?? null; }

  /** The nearest ancestor in the initiative project, or the topmost known ancestor when no project is set. */
  initiativeOf(issue: KataIssue): { ref: string; title: string | null } | null {
    let ref = issue.parent?.qualified_id ?? null;
    let top: string | null = null;
    for (let depth = 0; ref && depth < 12; depth++) {
      if (this.config.initiativeProject) {
        if (projectOf({ qualified_id: ref }) === this.config.initiativeProject) return { ref, title: this.title(ref) };
      } else top = ref;
      ref = this.byRef.get(ref)?.parent?.qualified_id ?? null;
    }
    return top ? { ref: top, title: this.title(top) } : null;
  }

  item(issue: KataIssue): Item {
    const { config } = this;
    const attentionValue = meta(issue, config.attentionKey);
    const attention = attentionValue && config.attentionValues.includes(attentionValue) ? attentionValue : null;
    const close = issue.status === "closed" ? this.closes.get(issue.qualified_id) : undefined;
    return {
      ref: issue.qualified_id,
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
    };
  }
}

/** Priority ascending (0 first, unset last), then most recently updated. */
export function sortItems<T extends Pick<Item, "priority" | "updatedAt">>(items: readonly T[]): T[] {
  const time = (value: string | null) => { const at = value ? Date.parse(value) : NaN; return Number.isFinite(at) ? at : 0; };
  return [...items].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99) || time(b.updatedAt) - time(a.updatedAt));
}

export const isBlocked = (item: Item) => item.attention !== null || item.blockedBy.length > 0;

/** The rows of a list tab, filtered and sorted. */
export function tabItems(tab: Exclude<Tab, "initiatives">, config: Config, data: ViewData): Item[] | null {
  const builder = new ItemBuilder(config, [...data.open ?? [], ...data.lanes?.flatMap(lane => lane.issues) ?? []], data.recent?.closes);
  const rows = (issues: KataIssue[] | undefined) => issues ? issues.filter(issue => isVisible(issue, config)).map(issue => builder.item(issue)) : null;
  let items: Item[] | null;
  switch (tab) {
    case "ready": items = rows(data.ready); break;
    case "in-progress": items = rows(data.open)?.filter(item => item.owner) ?? null; break;
    case "blocked": items = rows(data.open)?.filter(isBlocked) ?? null; break;
    case "recent": items = rows(data.recent?.issues); break;
  }
  return items ? sortItems(items) : null;
}

/** Initiatives in lane order, each with its open (and, when read, recently closed) children and grandchildren. */
export function buildInitiatives(config: Config, data: ViewData): InitiativeNode[] {
  const lanes = data.lanes ?? [];
  const known = [...data.open ?? [], ...lanes.flatMap(lane => lane.issues)];
  const builder = new ItemBuilder(config, known, data.recent?.closes);
  const pool = [...data.open ?? [], ...data.recent?.issues ?? []].filter(issue => isVisible(issue, config));
  const childrenOf = new Map<string, KataIssue[]>();
  for (const issue of pool) {
    const parent = issue.parent?.qualified_id;
    if (parent) childrenOf.set(parent, [...childrenOf.get(parent) ?? [], issue]);
  }
  const seen = new Set<string>();
  const nodes: InitiativeNode[] = [];
  for (const { value, issues } of lanes) {
    for (const issue of issues) {
      if (seen.has(issue.qualified_id) || issue.labels.some(label => config.excludedLabels.includes(label))) continue;
      seen.add(issue.qualified_id);
      const threadId = meta(issue, config.threadKey);
      const coordinator = !threadId ? null : data.threads?.get(threadId)
        ?? (data.threadsUnavailable ? { threadId, title: null, status: "unknown" as const } : { threadId, title: null, status: "missing" as const });
      const counts = issue.child_counts;
      nodes.push({
        item: builder.item(issue),
        lane: value,
        coordinator,
        counts: { open: counts?.open ?? 0, closed: counts ? counts.total - counts.open : 0 },
        children: sortItems((childrenOf.get(issue.qualified_id) ?? []).map(child => builder.item(child))).map(child => ({
          item: child,
          children: sortItems((childrenOf.get(child.ref) ?? []).map(grandchild => builder.item(grandchild))),
        })),
      });
    }
  }
  return nodes;
}

/** Row counts per tab from the data at hand; null for a tab whose data was not read. */
export function tabCounts(config: Config, data: ViewData): TaskView["counts"] {
  const count = (items: Item[] | null) => items ? { total: items.length, someday: items.filter(item => item.someday).length } : null;
  const initiatives = data.lanes ? buildInitiatives(config, data) : null;
  return {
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
