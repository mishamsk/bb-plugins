import { createHash } from "node:crypto";
import { z } from "zod";
import type { Coordinator, CoordinatorStatus, Decision, DecisionGroups, DecisionLink, InitiativeNode, Item, Tab, TaskDetail, TaskView } from "./contract.ts";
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
    case "decisions": {
      const groups = decisionGroups(config, data);
      items = groups ? [...groups.needsYou, ...groups.answered, ...groups.closed] : null;
      break;
    }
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

/**
 * A decision card: labelled `decisionLabel` and in the initiative project. Without an initiative
 * project there are no decision cards, so the tab, the card detail and Reply are all off.
 */
export const isDecision = (issue: Pick<KataIssue, "labels" | "qualified_id" | "project_name">, config: Config) =>
  Boolean(config.decisionLabel) && Boolean(config.initiativeProject) && issue.labels.includes(config.decisionLabel)
  && projectOf(issue) === config.initiativeProject;

/**
 * Decision cards by state. They are listed even when their project is excluded (they are the
 * one exception); a card with an excluded label stays hidden. Open and flagged needs you; open
 * with the flag cleared is answered; closed ones come only from the recent window.
 */
export function decisionGroups(config: Config, data: ViewData): DecisionGroups | null {
  if (!data.decisions) return null;
  const cards = [...data.decisions, ...data.decisionsClosed ?? []];
  const builder = new ItemBuilder(config, [...data.open ?? [], ...data.lanes?.flatMap(lane => lane.issues) ?? [], ...cards]);
  const items = cards.filter(issue => isDecision(issue, config) && !issue.labels.some(label => config.excludedLabels.includes(label)))
    .map(issue => builder.item(issue));
  const open = items.filter(item => item.status !== "closed");
  return {
    needsYou: sortItems(open.filter(item => item.attention !== null)),
    answered: sortItems(open.filter(item => item.attention === null)),
    closed: sortItems(items.filter(item => item.status === "closed")),
  };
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

/**
 * A card's round, `decision.round` (`2` or `"2"`): 1 when the key is absent, null when it is set
 * to anything else, a blank value included.
 */
export function roundOf(metadata: Record<string, string>): number | null {
  if (!Object.hasOwn(metadata, "decision.round")) return 1;
  const raw = metadata["decision.round"]!.trim();
  if (!raw) return null;
  const value = jsonOrText(raw);
  const number = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * The answer comment a reply posts: the ledger line the decision sweep reads, then the reply
 * quoted. The line starts `answer r:<short>.r<round> · src button`, as the sweep parses it; `tag`,
 * when given, follows as `· req <tag>` and names the request, so a retry knows its own answer.
 */
export function answerComment(shortId: string, round: number, body: string, tag?: string): string {
  const quoted = body.trim().split(/\r?\n/).map(line => line.trimEnd() ? `> ${line.trimEnd()}` : ">").join("\n");
  return `answer r:${shortId}.r${round} · src button${tag ? ` · req ${tag}` : ""}\n${quoted}`;
}

/** A request's tag on its answer's ledger line: 8 hex characters of the request id's hash. */
export const requestTag = (requestId: string) => createHash("sha256").update(requestId).digest("hex").slice(0, 8);

/**
 * The comment that answers this round, from any source (the button, chat): its first line starts
 * `answer r:<short>.r<round>`, with no further digit, so round 1 never matches round 10.
 */
export function answerOf<T extends { body: string }>(comments: readonly T[], shortId: string, round: number): T | null {
  const head = new RegExp(`^answer r:${shortId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.r${round}(?!\\d)`);
  return comments.find(comment => head.test(comment.body.trimStart())) ?? null;
}

/** A metadata value that may be JSON: parsed when it is, else the raw string. */
function jsonOrText(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return raw; }
}

/**
 * What a decision card's metadata says, every field optional. A field that is set but cannot be
 * read is left empty and named in `unreadable`, so the page still shows the question and body.
 */
export function parseDecision(issue: KataIssue, item: Item, config: Config, comments: readonly { body: string }[] = []): Decision {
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
  const round = roundOf(metadata);
  if (round === null) unreadable.push("decision.round");
  return {
    state: item.status === "closed" ? "closed" : item.attention ? "needs-you" : "answered",
    question: meta(issue, config.attentionMessageKey), options, recommendedKey, recommendation, links, round: round ?? 1,
    messageSet: Boolean(config.attentionMessageKey) && Object.hasOwn(metadata, config.attentionMessageKey),
    answered: round !== null && answerOf(comments, issue.qualified_id.slice(issue.qualified_id.indexOf("#") + 1), round) !== null, unreadable,
  };
}
