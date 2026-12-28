/**
 * The counting rules Tasks and Mission control share for initiatives owned by Kata projects.
 * Pure: plain issue records in, plain results out, no I/O. Every ref is project-qualified
 * (`project#short`); the UID identifies an issue across projects and moves.
 */

/** A link to another issue as Kata reports it: its qualified ref, and its UID and status when known. */
export type IssueLink = { ref: string; uid?: string | null; status?: string | null };

/** One Kata issue, normalized. */
export type IssueRecord = {
  project: string;
  shortId: string;
  uid: string | null;
  /** `open` or `closed`. */
  status: string;
  /** Kata's close reason, such as `done`, `wontfix` or `duplicate`; null while open. */
  closedReason: string | null;
  labels: readonly string[];
  metadata: Readonly<Record<string, string>>;
  /** The Kata assignee. */
  owner: string | null;
  parent: IssueLink | null;
  blockedBy: readonly IssueLink[];
  /** Kata's count of direct children, open and closed. More than the records hold marks totals partial. */
  childCount?: number | null;
  /** Picks the newer of two records with one UID, such as an old copy from before a move. */
  updatedAt?: string | null;
};

/** Labels and metadata keys. An empty key reads as unset. */
export type Rules = {
  initiativeLabel: string;
  decisionLabel: string;
  reviewLabel: string;
  fixLabel: string;
  /** Items with any of these labels are left out, with everything under them. */
  excludedLabels?: readonly string[];
  laneKey: string;
  stageKey?: string;
  rankKey?: string;
  /** The bb thread: an initiative's lead, a delivery's owner. */
  threadKey: string;
  /** The target bb project (repository). */
  targetKey?: string;
  attentionKey: string;
  /** Attention values that count. `needs-human` asks a person; any other counted value is a stall. */
  attentionValues: readonly string[];
};

export const HUMAN_ATTENTION = "needs-human";
/** Set when a human answers a decision: the ID of the saved reply comment. */
export const ANSWER_KEY = "decision.answer_id";
/** An initiative root's site, such as a status page or roadmap: an absolute http or https URL. */
export const SITE_KEY = "plan.site";
export const DEFAULT_LABELS = { initiative: "initiative", decision: "decision", review: "review-round", fix: "review-fix" } as const;

/** What could not be read. Work can live in any project, so either gap makes every initiative's totals partial. */
export type Gaps = {
  /** Projects read in part or not at all. */
  projects?: readonly string[];
  /** The list of projects is an older copy, so a whole project may be missing. */
  projectListStale?: boolean;
};

/**
 * `done`: closed as done. `dropped`: closed for any other reason, left out of the delivery total.
 * `waiting`: open with an open prerequisite (a blocked-by link). `in-progress`: open, assigned
 * (Kata owner or thread) and not waiting. `ready`: open, unassigned and not waiting.
 */
export type DeliveryState = "done" | "in-progress" | "waiting" | "ready" | "dropped";
/**
 * `needs-you`: open, flagged needs-human, no answer recorded. `answered`: open with an answer
 * recorded, waiting for its creator. `open`: open with neither. `closed`: handled.
 */
export type DecisionState = "needs-you" | "answered" | "open" | "closed";

export type Totals = {
  /** Deliveries that count: done, in progress, waiting and ready. */
  deliveries: number;
  done: number;
  inProgress: number;
  waiting: number;
  ready: number;
  dropped: number;
  /** Open human requests in the initiative, each issue once. */
  needsYou: number;
  /** Deliveries with a non-human attention value. A dependency wait is never a stall. */
  stalled: number;
  /** Some of the initiative's work could not be read. */
  partial: boolean;
};

export type Delivery = {
  ref: string;
  uid: string | null;
  state: DeliveryState;
  stalled: boolean;
  /** The Kata assignee. */
  owner: string | null;
  /** The delivery owner's bb thread. */
  thread: string | null;
  target: string | null;
  /** Open prerequisites. */
  waitingOn: string[];
  /** Reviews, fixes and other work under the delivery, at any depth. */
  members: string[];
};

export type Initiative = {
  ref: string;
  uid: string | null;
  project: string;
  open: boolean;
  lane: string | null;
  stage: string | null;
  /** The rank as a number; null when unset or not a number. */
  rank: number | null;
  /** The lead's bb thread. */
  lead: string | null;
  /** The Kata assignee, shown apart from the lead. */
  owner: string | null;
  target: string | null;
  /** The root's site from `plan.site`; null when unset or not an absolute http or https URL. */
  site: string | null;
  /** The initiative this one is nested in. */
  parent: string | null;
  deliveries: Delivery[];
  /** Work outside any delivery: decisions, reviews and fixes directly under the root, and what is under them. */
  members: string[];
  /** Initiatives nested in this one. Each has its own totals and none of its work counts here. */
  nested: string[];
  /** Open human requests in the initiative. */
  needsYou: string[];
  totals: Totals;
};

/** Where a record sits: its nearest initiative and, inside it, its delivery. */
export type Placement = {
  initiative: string | null;
  delivery: string | null;
  /** A parent on the way up could not be read, so the initiative is unknown. */
  missingParent: string | null;
};

export type Rollup = {
  /** Every initiative root, open or closed, in record order. */
  initiatives: Initiative[];
  /** By ref, every record that is not excluded. */
  placement: Map<string, Placement>;
  /** Every decision, with or without an initiative. */
  decisions: { ref: string; state: DecisionState; initiative: string | null }[];
  /** Every open human request, each issue once. */
  needsYou: string[];
  /** Records whose initiative is unknown because a parent could not be read. */
  unplaced: { ref: string; parent: string }[];
  /** A project gap or an unplaced record: something may be missing somewhere. */
  partial: boolean;
};

export const refOf = (record: Pick<IssueRecord, "project" | "shortId">) => `${record.project}#${record.shortId}`;

const value = (record: IssueRecord, key: string | undefined) => key ? record.metadata[key]?.trim() || null : null;
const isOpen = (record: IssueRecord) => record.status !== "closed";
const siteOf = (record: IssueRecord) => {
  const site = value(record, SITE_KEY);
  return site && /^https?:\/\/\S+$/i.test(site) && URL.canParse(site) ? site : null;
};

/** The attention value when it is one that counts, else null. */
export const attentionOf = (record: IssueRecord, rules: Rules) => {
  const flag = value(record, rules.attentionKey);
  return flag && rules.attentionValues.includes(flag) ? flag : null;
};

/** An open request for a person: flagged needs-human with no answer recorded. */
export const needsYou = (record: IssueRecord, rules: Rules) =>
  isOpen(record) && attentionOf(record, rules) === HUMAN_ATTENTION && !value(record, ANSWER_KEY);

export function decisionState(record: IssueRecord, rules: Rules): DecisionState {
  if (!isOpen(record)) return "closed";
  if (value(record, ANSWER_KEY)) return "answered";
  return attentionOf(record, rules) === HUMAN_ATTENTION ? "needs-you" : "open";
}

const newer = (a: IssueRecord, b: IssueRecord) => {
  const time = (record: IssueRecord) => { const at = record.updatedAt ? Date.parse(record.updatedAt) : NaN; return Number.isFinite(at) ? at : -Infinity; };
  return time(b) >= time(a) ? b : a;
};

/** Group records by initiative and count each initiative's work. */
export function rollup(records: readonly IssueRecord[], rules: Rules, gaps: Gaps = {}): Rollup {
  // One record per issue: by UID, so a copy from before a move gives way to the newer record.
  const byKey = new Map<string, IssueRecord>();
  for (const record of records) {
    const key = record.uid ? `uid:${record.uid}` : `ref:${refOf(record)}`;
    const seen = byKey.get(key);
    byKey.set(key, seen ? newer(seen, record) : record);
  }
  const all = [...byKey.values()];
  const byUid = new Map(all.filter(record => record.uid).map(record => [record.uid!, record]));
  const byRef = new Map(all.map(record => [refOf(record), record]));
  const resolve = (link: IssueLink) => (link.uid ? byUid.get(link.uid) : undefined) ?? byRef.get(link.ref) ?? null;
  const has = (record: IssueRecord, label: string) => Boolean(label) && record.labels.includes(label);
  const isRoot = (record: IssueRecord) => has(record, rules.initiativeLabel);
  const excludedLabels = rules.excludedLabels ?? [];

  // Ancestors, nearest first, up to the first initiative root or a parent that cannot be read.
  const climb = (record: IssueRecord) => {
    const chain: IssueRecord[] = [];
    const seen = new Set([record]);
    let link = record.parent;
    while (link) {
      const parent = resolve(link);
      if (!parent) return { chain, root: null, missing: link.ref };
      if (seen.has(parent)) break;
      seen.add(parent);
      chain.push(parent);
      if (isRoot(parent)) return { chain, root: parent, missing: null };
      link = parent.parent;
    }
    return { chain, root: null, missing: null };
  };
  const climbs = new Map(all.map(record => [record, climb(record)]));
  // Excluded with everything under it, nested initiatives included.
  const exclusions = new Map<IssueRecord, boolean>();
  const excluded = (record: IssueRecord, seen = new Set<IssueRecord>()): boolean => {
    const known = exclusions.get(record);
    if (known !== undefined) return known;
    if (excludedLabels.length === 0 || seen.has(record)) return false;
    seen.add(record);
    const parent = record.parent ? resolve(record.parent) : null;
    const result = record.labels.some(label => excludedLabels.includes(label)) || (parent !== null && excluded(parent, seen));
    exclusions.set(record, result);
    return result;
  };

  const known = new Map<IssueRecord, number>();
  for (const record of all) {
    const parent = record.parent ? resolve(record.parent) : null;
    if (parent) known.set(parent, (known.get(parent) ?? 0) + 1);
  }
  const childrenMissing = (record: IssueRecord) => (record.childCount ?? 0) > (known.get(record) ?? 0);
  const projectGap = (gaps.projects?.length ?? 0) > 0 || gaps.projectListStale === true;

  const kept = all.filter(record => !excluded(record));
  const initiatives = new Map<IssueRecord, Initiative & { scope: IssueRecord[] }>();
  const deliveries = new Map<IssueRecord, Delivery>();
  const placement = new Map<string, Placement>();
  const unplaced: Rollup["unplaced"] = [];

  for (const root of kept.filter(isRoot)) {
    initiatives.set(root, {
      ref: refOf(root), uid: root.uid, project: root.project, open: isOpen(root),
      lane: value(root, rules.laneKey), stage: value(root, rules.stageKey), rank: rankOf(value(root, rules.rankKey)),
      lead: value(root, rules.threadKey), owner: root.owner, target: value(root, rules.targetKey), site: siteOf(root),
      parent: null, deliveries: [], members: [], nested: [], needsYou: [],
      totals: { deliveries: 0, done: 0, inProgress: 0, waiting: 0, ready: 0, dropped: 0, needsYou: 0, stalled: 0, partial: false },
      scope: [root],
    });
  }
  const isPrerequisiteOpen = (link: IssueLink) => (link.status ?? resolve(link)?.status ?? "open") !== "closed";
  const deliveryOf = (record: IssueRecord): Delivery => {
    const waitingOn = record.blockedBy.filter(isPrerequisiteOpen).map(link => resolve(link) ? refOf(resolve(link)!) : link.ref);
    const thread = value(record, rules.threadKey);
    const attention = attentionOf(record, rules);
    const state: DeliveryState = !isOpen(record) ? (record.closedReason === "done" ? "done" : "dropped")
      : waitingOn.length > 0 ? "waiting" : record.owner || thread ? "in-progress" : "ready";
    return {
      ref: refOf(record), uid: record.uid, state, stalled: isOpen(record) && attention !== null && attention !== HUMAN_ATTENTION,
      owner: record.owner, thread, target: value(record, rules.targetKey), waitingOn, members: [],
    };
  };
  // The direct child of a root that the record sits under (or is): a delivery unless it is labelled otherwise.
  const isDelivery = (record: IssueRecord) => !isRoot(record) && ![rules.decisionLabel, rules.reviewLabel, rules.fixLabel].some(label => has(record, label));

  for (const record of kept) {
    const { chain, root, missing } = climbs.get(record)!;
    const initiative = root ? initiatives.get(root)! : null;
    const top = root ? [record, ...chain][chain.length - 1]! : null;
    let delivery: Delivery | null = null;
    if (initiative && top && isDelivery(top)) {
      delivery = deliveries.get(top) ?? deliveryOf(top);
      if (!deliveries.has(top)) { deliveries.set(top, delivery); initiative.deliveries.push(delivery); }
    }
    placement.set(refOf(record), { initiative: initiative?.ref ?? null, delivery: delivery?.ref ?? null, missingParent: missing });
    if (missing) unplaced.push({ ref: refOf(record), parent: missing });
    if (!initiative) continue;
    if (isRoot(record)) {
      initiatives.get(record)!.parent = initiative.ref;
      initiative.nested.push(refOf(record));
      continue;
    }
    initiative.scope.push(record);
    if (delivery && delivery.ref !== refOf(record)) delivery.members.push(refOf(record));
    else if (!delivery) initiative.members.push(refOf(record));
  }

  for (const initiative of initiatives.values()) {
    const { totals } = initiative;
    for (const delivery of initiative.deliveries) {
      if (delivery.state === "done") totals.done++;
      else if (delivery.state === "in-progress") totals.inProgress++;
      else if (delivery.state === "waiting") totals.waiting++;
      else if (delivery.state === "ready") totals.ready++;
      else totals.dropped++;
      if (delivery.stalled) totals.stalled++;
    }
    totals.deliveries = totals.done + totals.inProgress + totals.waiting + totals.ready;
    initiative.needsYou = initiative.scope.filter(record => needsYou(record, rules)).map(refOf);
    totals.needsYou = initiative.needsYou.length;
    totals.partial = projectGap || initiative.scope.some(childrenMissing);
  }

  return {
    initiatives: [...initiatives.values()].map(({ scope: _scope, ...initiative }) => initiative),
    placement,
    decisions: kept.filter(record => has(record, rules.decisionLabel))
      .map(record => ({ ref: refOf(record), state: decisionState(record, rules), initiative: placement.get(refOf(record))!.initiative })),
    needsYou: kept.filter(record => needsYou(record, rules)).map(refOf),
    unplaced,
    partial: projectGap || unplaced.length > 0,
  };
}

function rankOf(raw: string | null): number | null {
  if (raw === null) return null;
  const rank = Number(raw);
  return Number.isFinite(rank) ? rank : null;
}
