import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Tags the page's reads depend on; the server marks them stale after a refresh or a write. */
export const tags = { view: "view", detail: "detail" } as const;
export const detailTag = (ref: string) => `detail:${ref}`;

/** `all` is All tasks: every task, filtered (see `filtersSchema`). */
export const TABS = ["decisions", "ready", "in-progress", "blocked", "initiatives", "recent", "all"] as const;
export const tabSchema = z.enum(TABS);
export type Tab = z.infer<typeof tabSchema>;

/** `conflict`: kata refused a write because the item changed (exit 5). `refused`: not an allowed kata command. */
export const kataErrorKindSchema = z.enum(["daemon_unavailable", "executable_missing", "failed", "conflict", "refused"]);
export type KataErrorKind = z.infer<typeof kataErrorKindSchema>;
const errorSchema = z.object({ kind: kataErrorKindSchema, message: z.string() }).strict();

const peerSchema = z.object({ ref: z.string(), title: z.string().nullable() }).strict();

export const closeSchema = z.object({
  reason: z.string().nullable(),
  message: z.string().nullable(),
  /** Kinds of evidence (commit, pr, test); Kata does not report the values. */
  evidence: z.array(z.string()),
  actor: z.string().nullable(),
  at: z.string().nullable(),
}).strict();

/** A decision ticket's state; see bb-initiative-rollup. */
export const decisionStateSchema = z.enum(["needs-you", "answered", "open", "closed"]);
export type DecisionState = z.infer<typeof decisionStateSchema>;

export const itemSchema = z.object({
  ref: z.string(),
  /** The issue's immutable UID: a link or a write names it, so it reaches only this issue. */
  uid: z.string().nullable(),
  shortId: z.string(),
  project: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  status: z.string(),
  /** 0 is the highest. */
  priority: z.number().nullable(),
  owner: z.string().nullable(),
  labels: z.array(z.string()),
  /** The attention value when it is one of the configured values. */
  attention: z.string().nullable(),
  attentionMessage: z.string().nullable(),
  someday: z.boolean(),
  /** Blockers Kata does not report closed. */
  blockedBy: z.array(peerSchema),
  parent: peerSchema.nullable(),
  /** The nearest ancestor with the initiative label, in any project, with its stage. */
  initiative: z.object({ ref: z.string(), title: z.string().nullable(), stage: z.string().nullable().optional() }).strict().nullable(),
  children: z.object({ open: z.number(), total: z.number() }).strict().nullable(),
  revision: z.number().nullable(),
  updatedAt: z.string().nullable(),
  close: closeSchema.nullable(),
  /** The state of a decision ticket; null on other items. Optional so a detail from an earlier build still reads. */
  decision: decisionStateSchema.nullable().optional(),
}).strict();
export type Item = z.infer<typeof itemSchema>;

export const coordinatorStatusSchema = z.enum(["running", "queued", "idle", "waiting", "failed", "offline", "archived", "missing", "unknown"]);
export type CoordinatorStatus = z.infer<typeof coordinatorStatusSchema>;
export const coordinatorSchema = z.object({ threadId: z.string(), title: z.string().nullable(), status: coordinatorStatusSchema }).strict();
export type Coordinator = z.infer<typeof coordinatorSchema>;

/** The shared counts of one initiative; see bb-initiative-rollup. */
export const totalsSchema = z.object({
  deliveries: z.number(), done: z.number(), inProgress: z.number(), waiting: z.number(), ready: z.number(), dropped: z.number(),
  needsYou: z.number(), stalled: z.number(), partial: z.boolean(),
}).strict();
export type Totals = z.infer<typeof totalsSchema>;
export const deliveryStateSchema = z.enum(["done", "in-progress", "waiting", "ready", "dropped"]);
export type DeliveryState = z.infer<typeof deliveryStateSchema>;

/**
 * An initiative: its root, totals and the rows under it. Totals count everything the reads found;
 * the rows leave out hidden items, and closed ones unless the closed toggle is on.
 */
export const initiativeNodeSchema = z.object({
  item: itemSchema,
  /** Null only on an initiative All tasks shows by itself that has no lane. */
  lane: z.string().nullable(),
  stage: z.string().nullable(),
  /** The lead: the root's thread. The Kata assignee is `item.owner`. */
  lead: coordinatorSchema.nullable(),
  /** The target repository (bb project). */
  target: z.string().nullable(),
  /** The site from `plan.site`: an absolute http or https URL. */
  site: z.string().nullable(),
  /** The initiative this one is nested in. */
  parent: peerSchema.nullable(),
  totals: totalsSchema,
  deliveries: z.array(z.object({
    item: itemSchema,
    state: deliveryStateSchema,
    stalled: z.boolean(),
    /** The delivery owner: its thread. */
    owner: coordinatorSchema.nullable(),
    target: z.string().nullable(),
    /** Reviews, fixes and other work under the delivery. */
    members: z.array(itemSchema),
  }).strict()),
  /** Work outside any delivery: decisions, and reviews or fixes directly under the root. */
  members: z.array(itemSchema),
  /** Initiatives nested in this one, each with its own totals. */
  nested: z.array(peerSchema),
}).strict();
export type InitiativeNode = z.infer<typeof initiativeNodeSchema>;

/**
 * Decision tickets by state: open and flagged needs-human with no answer (needs you), open with an
 * answer recorded (waiting for the creator), open with neither, and closed in the recent window.
 */
export const decisionGroupsSchema = z.object({
  needsYou: z.array(itemSchema),
  answered: z.array(itemSchema),
  open: z.array(itemSchema),
  closed: z.array(itemSchema),
}).strict();
export type DecisionGroups = z.infer<typeof decisionGroupsSchema>;

/**
 * A link a decision card carries in `decision.links`, checked on the server. A kind the page
 * does not know, or a link missing its fields, is `text`: only its label shows.
 */
export const decisionLinkSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread"), label: z.string(), threadId: z.string() }).strict(),
  z.object({ kind: z.literal("thread-storage"), label: z.string(), threadId: z.string(), path: z.string() }).strict(),
  /** An absolute path on a bb host; `hostId` null when neither the link nor `decisionFileHost` names one. */
  z.object({ kind: z.literal("file"), label: z.string(), path: z.string(), hostId: z.string().nullable() }).strict(),
  z.object({ kind: z.literal("url"), label: z.string(), href: z.string() }).strict(),
  z.object({ kind: z.literal("text"), label: z.string() }).strict(),
]);
export type DecisionLink = z.infer<typeof decisionLinkSchema>;

/** The recorded answer: the comment whose UID `decision.answer_id` holds; `body` null when that comment was not read. */
export const decisionAnswerSchema = z.object({ id: z.string(), author: z.string().nullable(), body: z.string().nullable(), at: z.string().nullable() }).strict();

/**
 * Delivery of a recorded answer to the card's creator, kept per issue UID and answer id in the
 * plugin's storage. `pending`: not sent yet. `failed`: certainly not sent (`reason`). `sending`: a
 * send is running. `unconfirmed`: a send started and its outcome is not known, so it is never sent
 * again. `sent`, `queued`: bb took it; `at` is when it went or goes out.
 */
export const decisionDeliverySchema = z.object({
  state: z.enum(["pending", "sending", "sent", "queued", "failed", "unconfirmed"]),
  to: z.string().nullable(),
  at: z.number().nullable(),
  reason: z.string().nullable(),
}).strict();

/**
 * What a decision card says. Every metadata field is optional on the card: a missing or malformed
 * one is empty here, named in `unreadable`, and the body still shows. The state comes from the
 * card's status and fields only, never from comment text.
 */
export const decisionSchema = z.object({
  state: decisionStateSchema,
  /** The one-line question: the attention message. */
  question: z.string().nullable(),
  options: z.array(z.object({ key: z.string(), label: z.string() }).strict()),
  /** The recommended option's key when it names one, else null. */
  recommendedKey: z.string().nullable(),
  /** A recommendation that names no option, as text. */
  recommendation: z.string().nullable(),
  links: z.array(decisionLinkSchema),
  /** The metadata keys that were set but could not be read. */
  unreadable: z.array(z.string()),
  /** The answer `decision.answer_id` records; null without one. */
  answer: decisionAnswerSchema.nullable(),
  /** Delivery of that answer to the creator, when Tasks recorded it; null otherwise. */
  delivery: decisionDeliverySchema.nullable(),
  /** Tasks started saving an answer and has not recorded it: Finish records it, posting it at most once. */
  saving: z.boolean(),
  /** The answer is recorded, but the needs-human flag or the message is still set: Finish clears them. */
  leftover: z.boolean(),
}).strict();
export type Decision = z.infer<typeof decisionSchema>;
export type DecisionDelivery = z.infer<typeof decisionDeliverySchema>;

/** Parts of a view that could not be read; the rest still shows. */
/** `tasks` is All tasks' read of every issue (the one By initiative reads, as `initiatives`). */
export const unavailablePartSchema = z.enum(["open", "ready", "initiatives", "tasks", "recent", "close-details", "coordinators", "decisions", "decisions-closed"]);
export type UnavailablePart = z.infer<typeof unavailablePartSchema>;

/** bb thread names by thread id. */
export const threadNamesSchema = z.record(z.string(), z.string());
export type ThreadNames = z.infer<typeof threadNamesSchema>;

const countSchema = z.object({ total: z.number(), someday: z.number() }).strict().nullable();

const values = z.array(z.string().min(1).max(200)).max(50).default([]);
/**
 * All tasks' filters; every field must match (AND). Within a list field any value matches (OR),
 * except `label`, which needs every label, like `kata list --label`. In `owner`, `thread`,
 * `initiative`, `lane`, `stage`, `attention` and `priority`, `-` matches an item without one;
 * in `attention`, `*` matches any flag. `lane` and `stage` match the item's own value, else its
 * initiative's; `initiative` matches the initiative itself and everything under it, nested
 * initiatives and their work included.
 */
export const filtersSchema = z.object({
  /** Words in the title or ref, ignoring case. */
  text: z.string().max(200).default(""),
  project: values,
  status: z.enum(["open", "closed", "all"]).default("open"),
  label: values,
  /** The Kata owner (assignee). */
  owner: values,
  /** The `threadKey` metadata (`bb.thread`). */
  thread: values,
  initiative: values,
  lane: values,
  stage: values,
  attention: values,
  /** `0` to `4`, or `-` for unset. */
  priority: values,
  /** `ready`: in Kata's ready list. `blocked`: open with an open blocker. */
  state: z.enum(["any", "ready", "blocked"]).default("any"),
  /** Closed items only when closed within this many days; open items are unaffected. */
  closedWithin: z.number().int().min(1).max(365).nullable().default(null),
}).strict();
export type TaskFilters = z.infer<typeof filtersSchema>;
export const DEFAULT_FILTERS: TaskFilters = filtersSchema.parse({});
/** List filters, in the order the route writes them. */
export const LIST_FILTERS = ["project", "label", "owner", "thread", "initiative", "lane", "stage", "attention", "priority"] as const satisfies readonly (keyof TaskFilters)[];
export type ListFilter = typeof LIST_FILTERS[number];
/** Matches an item without the field (`owner`, `lane`, ...). */
export const NONE = "-";
/** In `attention`: matches any flag. */
export const ANY = "*";

/**
 * The values All tasks can filter by, among the tasks its status and closed-within filters
 * allow: projects, labels, owners, threads, lanes and stages in use. Initiatives are every
 * initiative root, open or closed, in any project; attention values are the configured ones.
 */
export const facetsSchema = z.object({
  projects: z.array(z.string()),
  labels: z.array(z.string()),
  owners: z.array(z.string()),
  threads: z.array(z.string()),
  initiatives: z.array(z.object({ ref: z.string(), title: z.string(), open: z.boolean(), stage: z.string().nullable() }).strict()),
  lanes: z.array(z.string()),
  stages: z.array(z.string()),
  attention: z.array(z.string()),
}).strict();
export type Facets = z.infer<typeof facetsSchema>;

export const viewSchema = z.object({
  tab: tabSchema,
  /** `setup`: settings are missing (listed). `stale`: Kata failed; the data is the last good copy. */
  state: z.enum(["ok", "setup", "stale", "error"]),
  missingSettings: z.array(z.string()),
  error: errorSchema.nullable(),
  /** When the oldest data shown was read from Kata (ms since epoch). */
  fetchedAt: z.number().nullable(),
  truncated: z.boolean(),
  /** Parts that may miss items: Kata cut them off at a row limit, or (Recent) some closes could not be dated. */
  incomplete: z.array(unavailablePartSchema),
  /** Whether the reads establish this tab's whole list: false when its own part is incomplete. */
  complete: z.boolean(),
  unavailable: z.array(unavailablePartSchema),
  warnings: z.array(z.string()),
  features: z.object({
    attention: z.boolean(),
    someday: z.boolean(),
    initiatives: z.boolean(),
    /** The configured write actor, if any. The detail's writer says who writes really run as. */
    writeActor: z.string().nullable(),
    /** The metadata keys Resolve clears, to show what it will write. */
    attentionKey: z.string().nullable(),
    attentionMessageKey: z.string().nullable(),
    recentDays: z.number(),
    /** Decisions: the label that marks decision cards, when the Decisions tab can work. */
    decisionLabel: z.string().nullable(),
  }).strict(),
  items: z.array(itemSchema),
  initiatives: z.array(initiativeNodeSchema),
  /** Decisions only: the open cards split by state, and the cards closed in the recent window. */
  decisions: decisionGroupsSchema.nullable(),
  /** All tasks only: what the filters can pick from. With one initiative in the filter, `initiatives` holds its tree, its rows filtered too. */
  facets: facetsSchema.nullable(),
  /** Names of the bb threads the view names (owners, closers), by thread id; a thread bb does not know is left out. */
  threadNames: threadNamesSchema,
  /** Row counts of the tabs whose data is cached; someday counts the parked rows within. Decisions counts the cards that need you. */
  counts: z.object({ decisions: countSchema, ready: countSchema, "in-progress": countSchema, blocked: countSchema, initiatives: countSchema, recent: countSchema }).strict(),
}).strict();
export type TaskView = z.infer<typeof viewSchema>;

/**
 * A write's target as of one detail read. `scope` is an opaque nonce: a new one is issued on a
 * restart, when where, as whom or on what writes land changes, and after three days (or a clock
 * reset); a write under any other scope, actor or attention key writes nothing. `issue` says
 * why the current scope was issued. `actor` is the one Kata will record: the token's identity
 * (`actorFrom: token`), or `writeActor` when the token has none.
 */
export const writerSchema = z.object({
  scope: z.string(),
  actor: z.string(),
  actorFrom: z.enum(["token", "setting"]),
  attentionKey: z.string(),
  attentionMessageKey: z.string().nullable(),
  issue: z.enum(["start", "settings", "expired"]),
}).strict();
export type Writer = z.infer<typeof writerSchema>;

export const detailSchema = z.object({
  state: z.enum(["ok", "setup", "stale", "error"]),
  error: errorSchema.nullable(),
  fetchedAt: z.number().nullable(),
  item: itemSchema.nullable(),
  body: z.string().nullable(),
  /** Every comment, oldest first; `id` is its UID. */
  comments: z.array(z.object({ id: z.string().nullable(), author: z.string(), body: z.string(), at: z.string().nullable() }).strict()),
  commentsTruncated: z.boolean(),
  links: z.array(z.object({ type: z.string(), direction: z.enum(["out", "in"]), ref: z.string(), title: z.string().nullable(), status: z.string().nullable() }).strict()),
  activity: z.array(z.object({ actor: z.string(), actions: z.array(z.string()) }).strict()),
  activityDays: z.number(),
  /** Why activity could not be read; the rest still shows. */
  activityError: z.string().nullable(),
  /** What a write about this item does, as of this read; the composer shows these and sends them back. Null when writes are off. */
  writer: writerSchema.nullable(),
  /** Why writes are off although the settings ask for them, such as a token acting as someone other than `writeActor`. */
  writesOff: z.string().nullable(),
  /** Set when the item is a decision card: its question, options, recommendation and links. Comment and Resolve give way to Reply. */
  decision: decisionSchema.nullable(),
  /**
   * Set when the requested card is not there: the ref is not in its project, or now names an issue
   * with another UID. `movedTo` is the ref of the requested UID when a read found it elsewhere.
   */
  missing: z.object({ movedTo: z.string().nullable() }).strict().nullable(),
  /** Names of the bb threads the detail names (owner, closer, comment authors, activity), by thread id. */
  threadNames: threadNamesSchema.optional(),
}).strict();
export type TaskDetail = z.infer<typeof detailSchema>;

export const writeResultSchema = z.object({
  /**
   * `ok`: everything was written. `conflict`: the item changed first, so nothing was written.
   * `partial`: the comment was posted but the attention was not (fully) cleared. `unknown`: Kata
   * did not answer during a write, so whether it landed is not known. `error`: nothing was written.
   */
  status: z.enum(["ok", "conflict", "partial", "unknown", "error"]),
  /** The step that stopped the write. */
  step: z.enum(["preflight", "comment", "answer", "attention", "message"]).nullable(),
  /** Whether the comment reached Kata; `unknown` when Kata did not answer the comment itself. */
  posted: z.enum(["yes", "no", "unknown"]),
  message: z.string(),
  /**
   * Why this request id cannot be sent again until you check the comments: Kata holds an earlier
   * version under it (`mismatch`), or it may have been posted under a write scope that is no
   * longer live (`scope`), whose key Kata would not match.
   */
  reconcile: z.enum(["mismatch", "scope"]).optional(),
  /** The actor Kata recorded a write as, when it is not the one shown. */
  wroteAs: z.string().optional(),
  /** Delivery to the creator: sent, queued, or certainly or possibly not sent (`failed`, see the message). `off` is never sent. */
  notified: z.enum(["yes", "failed", "off", "queued"]).optional(),
  queuedUntil: z.number().optional(),
  queuedFor: z.string().optional(),
  /** The item's attention as last read from Kata, when it was read. */
  fresh: z.object({ revision: z.number(), attention: z.string().nullable(), attentionMessage: z.string().nullable() }).strict().nullable(),
}).strict();
export type WriteResult = z.infer<typeof writeResultSchema>;

/** A project-qualified Kata ref: a bare short ID could resolve in another project, so it is never taken. */
export const refInput = z.string().max(200).regex(/^[A-Za-z0-9][\w.-]*#[A-Za-z0-9]+$/, "Use a project-qualified Kata ref such as project#abc4");
/** An issue UID as Kata prints it. */
export const uidInput = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const bodyInput = z.string().max(20_000).refine(value => value.trim().length > 0, "Write a comment");
/** Reused when retrying the same write, so Kata posts the comment once. */
const requestIdInput = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);
/**
 * The `writer` of the detail read the write acts on: its scope, actor and attention key. Kata's
 * idempotency key comes from the scope and the request id, so a request id reused under a new
 * scope is a new comment.
 */
const writerInput = { scope: z.string().min(1).max(64), actor: z.string().min(1).max(200), attentionKey: z.string().min(1).max(200) };

/** `null` (what `bb plugin rpc call` sends without an input file) reads the cache. */
const viewInput = z.object({
  tab: tabSchema.default("ready"),
  refresh: z.boolean().default(false),
  /** By initiative only: also list work closed in the recent window. */
  closed: z.boolean().default(false),
  /** All tasks only: which tasks to list; the defaults list every open task. */
  filters: filtersSchema.default(DEFAULT_FILTERS),
}).strict().nullable().transform(value => value ?? { tab: "ready" as const, refresh: false, closed: false, filters: DEFAULT_FILTERS });

/** A write bound to the request the user reviewed. */
const guardedInput = z.object({
  ref: refInput, body: bodyInput, requestId: requestIdInput, ...writerInput,
  revision: z.number().int().nonnegative(), attention: z.string().min(1), message: z.string().nullable(),
}).strict();

/** The one-click closes; what each writes is fixed (see `CLOSES` in kata.ts). */
export const closeKindSchema = z.enum(["not-doing", "duplicate", "already-done"]);
export type CloseKind = z.infer<typeof closeKindSchema>;

/** An initiative a bb thread works on, with its site. */
export const threadInitiativeSchema = z.object({ ref: z.string(), uid: z.string().nullable(), title: z.string(), site: z.string() }).strict();
export type ThreadInitiative = z.infer<typeof threadInitiativeSchema>;

export const rpcContract = defineRpcContract({
  view: {
    experimental_description: "One tab of the task view: decisions, ready, in-progress, blocked, initiatives, recent, or all (All tasks, with filters), from cached Kata reads.",
    input: viewInput,
    output: viewSchema,
    tags: () => [tags.view],
  },
  detail: {
    experimental_description: "One Kata item with its body, comments, links and recent activity.",
    input: z.object({ ref: refInput, uid: uidInput.optional(), refresh: z.boolean().default(false) }).strict(),
    output: detailSchema,
    tags: input => [tags.detail, detailTag(input.ref)],
  },
  // Untagged on purpose: an open Info tab reads once, instead of reading Kata again whenever the cache expires.
  threadInitiatives: {
    experimental_description: "The initiatives with a site that a bb thread leads or holds a ticket under, or else those of its nearest ancestor thread that has any. Empty when there are none or Kata cannot be read.",
    input: z.object({ threadId: z.string().min(1).max(200) }).strict(),
    output: z.object({ initiatives: z.array(threadInitiativeSchema) }).strict(),
  },
  links: {
    experimental_description: "Which sibling plugins are installed, for links between their pages.",
    input: z.object({}).strict().nullable(),
    output: z.object({ missionControl: z.boolean() }).strict(),
  },
  replyStatus: {
    experimental_description: "Whether decision replies are enabled. Does not contact Kata.",
    input: z.object({}).strict().nullable(),
    output: z.object({ reply: z.boolean(), directReply: z.literal(true) }).strict(),
  },
  comment: {
    experimental_description: "Post a comment as the configured write actor on an item flagged for attention.",
    input: z.object({ ref: refInput, body: bodyInput, requestId: requestIdInput, ...writerInput }).strict(),
    output: writeResultSchema,
  },
  reply: {
    experimental_description: "Answer a decision card that needs you: post the reply as one comment, record its UID in decision.answer_id and clear the needs-human flag and message, only if the card has not changed since it was read, then send the answer once to the card's creator. With an empty body, finish what an earlier reply left: record an answer being saved, clear a flag left behind, send a pending answer.",
    input: z.object({
      ref: refInput, uid: uidInput, body: z.string().max(20_000), requestId: requestIdInput, ...writerInput,
      /** The revision, attention value and message the user saw. */
      revision: z.number().int().nonnegative(), attention: z.string().min(1).nullable(), message: z.string().nullable(),
    }).strict(),
    output: writeResultSchema,
  },
  resolve: {
    experimental_description: "Post a comment and clear the item's attention flag and message, only if the item has not changed since it was read.",
    input: guardedInput,
    output: writeResultSchema,
  },
  close: {
    experimental_description: "The human's one-click close of an open item as not doing, duplicate or already done, with a fixed message, only if the item has not changed since it was read.",
    input: z.object({ ref: refInput, as: closeKindSchema, requestId: requestIdInput, ...writerInput, revision: z.number().int().nonnegative() }).strict(),
    output: writeResultSchema,
  },
});
