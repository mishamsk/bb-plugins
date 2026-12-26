import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Tags the page's reads depend on; the server marks them stale after a refresh. */
export const tags = { snapshot: "snapshot", prs: "prs", badge: "badge", usage: "usage", disk: "disk" } as const;

/** `queued`: created but not started. `unknown`: bb could not be read, so the state is not known. */
export const coordinatorStatusSchema = z.enum([
  "running", "queued", "idle", "waiting", "failed", "question", "offline", "archived", "missing", "unknown",
]);
export type CoordinatorStatus = z.infer<typeof coordinatorStatusSchema>;

export const coordinatorSchema = z.object({
  threadId: z.string(),
  title: z.string().nullable(),
  status: coordinatorStatusSchema,
  /** Pending question, last question text, a waiting worker or how many workers run, when there is one. */
  detail: z.string().nullable(),
  /** The worker thread waiting for the user's input, when that, not the coordinator, makes it waiting. */
  waitingThreadId: z.string().optional(),
}).strict();
export type Coordinator = z.infer<typeof coordinatorSchema>;

export const hillSchema = z.object({
  raw: z.string(),
  direction: z.enum(["up", "down"]).nullable(),
}).strict();

const ticketSchema = z.object({
  ref: z.string(), title: z.string(), url: z.string().nullable(),
}).strict();

const workSchema = ticketSchema.extend({
  kind: z.enum(["decision", "review", "fix", "task"]),
  status: z.string(),
  missingParent: z.string().nullable(),
  thread: z.string().nullable(),
  target: z.string().nullable(),
});
export type Work = z.infer<typeof workSchema>;

const deliverySchema = ticketSchema.extend({
  project: z.string(),
  target: z.string().nullable(),
  thread: z.string().nullable(),
  assignee: z.string().nullable(),
  activity: coordinatorSchema.nullable(),
  state: z.enum(["done", "in-progress", "waiting", "ready", "dropped"]),
  stalled: z.boolean(),
  waitingOn: z.array(z.string()),
  members: z.array(workSchema),
  prs: z.array(z.object({ url: z.string(), label: z.string() }).strict()),
});

export const initiativeSchema = ticketSchema.extend({
  rank: z.number().nullable(),
  stage: z.string().nullable(),
  appetite: z.string().nullable(),
  hill: hillSchema.nullable(),
  totals: z.object({
    deliveries: z.number(), done: z.number(), inProgress: z.number(), waiting: z.number(), ready: z.number(),
    dropped: z.number(), needsYou: z.number(), stalled: z.number(), partial: z.boolean(),
  }).strict(),
  deliveries: z.array(deliverySchema),
  members: z.array(workSchema),
  parent: z.string().nullable(),
  assignee: z.string().nullable(),
  lead: z.string().nullable(),
  /** Live activity for Now leads. */
  coordinator: coordinatorSchema.nullable(),
  blocked: z.boolean(),
  updatedAt: z.string().nullable(),
  /** Additional suggestions from Kata Ready, independent of delivery totals. */
  ready: z.array(ticketSchema).max(2).nullable(),
  readyPartial: z.boolean(),
});
export type Initiative = z.infer<typeof initiativeSchema>;

export const blockedEntrySchema = z.object({
  id: z.string(),
  source: z.enum(["kata", "bb"]),
  /** Short signal name: the attention value or the bb thread state. */
  signal: z.string(),
  reason: z.string(),
  itemRef: z.string().nullable(),
  itemTitle: z.string().nullable(),
  itemUrl: z.string().nullable(),
  initiativeRef: z.string().nullable(),
  initiativeTitle: z.string().nullable(),
  lane: z.enum(["now", "next"]).nullable(),
  threadId: z.string().nullable(),
}).strict();
export type BlockedEntry = z.infer<typeof blockedEntrySchema>;

/** Open unanswered decision flagged needs-human. */
export const decisionEntrySchema = z.object({
  id: z.string(),
  ref: z.string(),
  title: z.string(),
  /** The attention message: the one-line question. */
  question: z.string().nullable(),
  /** The attention value that flags it. */
  attention: z.string(),
  url: z.string().nullable(),
  initiativeRef: z.string().nullable(),
  initiativeTitle: z.string().nullable(),
  lane: z.enum(["now", "next"]).nullable(),
}).strict();
export type DecisionEntry = z.infer<typeof decisionEntrySchema>;

export const kataErrorKindSchema = z.enum(["daemon_unavailable", "executable_missing", "failed"]);
export type KataErrorKind = z.infer<typeof kataErrorKindSchema>;

/** Parts of the board that could not be read; they show the last good data where there is some. */
export const unavailablePartSchema = z.enum(["coordinators", "work", "ready"]);
export type UnavailablePart = z.infer<typeof unavailablePartSchema>;

export const missionSnapshotSchema = z.object({
  /** `setup`: required settings are missing. `stale`: Kata failed; the data is the last good snapshot. */
  state: z.enum(["ok", "setup", "stale", "error"]),
  missingSettings: z.array(z.string()),
  error: z.object({ kind: kataErrorKindSchema, message: z.string() }).strict().nullable(),
  /** When the data was read from Kata (ms since epoch); null before the first success. */
  fetchedAt: z.number().nullable(),
  truncated: z.boolean(),
  now: z.array(initiativeSchema),
  next: z.array(initiativeSchema),
  standalone: z.array(workSchema),
  awaitingCreator: z.array(workSchema),
  blocked: z.array(blockedEntrySchema),
  /** Blocked signals that belong to no Now or Next initiative. */
  other: z.array(blockedEntrySchema),
  /** Decision cards that need the user, Now and Next initiatives' first in lane order. Not in `blocked` or `other`. */
  decisions: z.array(decisionEntrySchema),
  /** Non-card requests for input, including each distinct waiting thread. */
  requests: z.array(blockedEntrySchema),
  inactive: z.array(z.object({
    threadId: z.string(), title: z.string(), updatedAt: z.number(), role: z.enum(["lead", "delivery owner"]),
  }).strict()),
  counters: z.object({ triage: z.number().nullable(), decay: z.number().nullable() }).strict(),
  /** Activity counts distinct threads. Unstaffed and inFlight count Now initiatives. */
  summary: z.object({
    /** Distinct live threads by own state. Absent on a failed bb read. */
    nowThreads: z.object({
      total: z.number(), running: z.number(), waiting: z.number(), failed: z.number(),
      background: z.number(), queued: z.number(), offline: z.number(), idle: z.number(),
      unknown: z.number(), partial: z.boolean(),
    }).strict().optional(),
    inFlight: z.number(), running: z.number(), waiting: z.number(), failed: z.number(), idle: z.number(),
    unstaffed: z.number(), other: z.number(), blocked: z.number(), needsYou: z.number(),
  }).strict(),
  unavailable: z.array(unavailablePartSchema),
  warnings: z.array(z.string()),
}).strict();
export type MissionSnapshot = z.infer<typeof missionSnapshotSchema>;

export const usageWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.string(),
  usedPercent: z.number().nullable(),
  resetsAt: z.string().nullable(),
}).strict();
export const usageAccountSchema = z.object({
  key: z.string(),
  providerId: z.string(),
  label: z.string(),
  planLabel: z.string().nullable(),
  status: z.string(),
  message: z.string().nullable(),
  windows: z.array(usageWindowSchema),
  machines: z.array(z.string()),
  /** Machines whose reading of this account failed, beside a successful reading. */
  failures: z.array(z.object({ machine: z.string(), message: z.string().nullable() }).strict()),
  observedAt: z.number().nullable(),
}).strict();
export type UsageAccount = z.infer<typeof usageAccountSchema>;
export const providerUsageSchema = z.object({
  accounts: z.array(usageAccountSchema),
  /** Failed readings that name no account, or one that cannot be told apart. */
  notices: z.array(z.object({ providerId: z.string(), label: z.string(), machine: z.string(), message: z.string().nullable() }).strict()),
  errors: z.array(z.string()),
  /** Accounts left out because usageMachines does not select their machine. */
  filteredOut: z.number(),
  fetchedAt: z.number(),
}).strict();
export type ProviderUsage = z.infer<typeof providerUsageSchema>;

export const filesystemSchema = z.object({
  mount: z.string(),
  fsType: z.string().nullable(),
  diskType: z.string().nullable(),
  sizeBytes: z.number(),
  usedBytes: z.number(),
  availBytes: z.number(),
  usedPercent: z.number(),
}).strict();
export type Filesystem = z.infer<typeof filesystemSchema>;
export const machineDiskStatusSchema = z.enum(["ok", "unreachable", "tool-missing", "error"]);
export const machineDiskSchema = z.object({
  label: z.string(),
  status: machineDiskStatusSchema,
  message: z.string().nullable(),
  filesystems: z.array(filesystemSchema),
  /** When `filesystems` were collected; for a failed collection, the cached data's age. */
  collectedAt: z.number().nullable(),
  /** When the last attempt finished, successful or not. */
  checkedAt: z.number().nullable(),
  refreshing: z.boolean(),
}).strict();
export type MachineDisk = z.infer<typeof machineDiskSchema>;
export const diskUsageSchema = z.object({
  machines: z.array(machineDiskSchema),
  /** Set when the collector cannot run at all, such as rex missing on the server. */
  error: z.string().nullable(),
  /** Rex host labels to suggest when no machines are configured. */
  suggestions: z.array(z.string()),
}).strict();
export type DiskUsage = z.infer<typeof diskUsageSchema>;

const prLinkSchema = z.object({ ref: z.string(), url: z.string().nullable(), title: z.string() }).strict();
const prRowSchema = z.object({
  url: z.string(), label: z.string(), title: z.string(), state: z.enum(["Open", "Draft", "Merged", "Unknown"]),
  at: z.number(), checks: z.string().nullable(), review: z.string().nullable(),
  issues: z.array(z.object({ item: prLinkSchema, initiative: prLinkSchema.nullable() }).strict()),
}).strict();
export type PrRow = z.infer<typeof prRowSchema>;
const prStatusSchema = z.object({
  state: z.enum(["setup", "ok", "partial", "error", "stale"]),
  active: z.array(prRowSchema), merged: z.array(prRowSchema), days: z.number(),
  /** Why GitHub is not read: turned off, gh missing on the bb server, or gh not logged in. */
  setup: z.enum(["off", "missing", "login"]).optional(), malformed: z.number(),
  fetchedAt: z.number().nullable(), failed: z.number(), truncated: z.boolean(),
  incompleteAncestry: z.boolean(), retryAt: z.number().nullable(),
}).strict();
export type PrStatus = z.infer<typeof prStatusSchema>;

/** `null` (what `bb plugin rpc call` sends without an input file) reads the cache. */
const refreshInput = z.object({ refresh: z.boolean().default(false) }).strict().nullable().transform(value => value ?? { refresh: false });

/**
 * The board's input. `fresh` (with `refresh`): a read that starts after any read already in
 * flight instead of joining it, so it sees what changed before it was asked, such as a reply.
 */
const snapshotInput = z.object({ refresh: z.boolean().default(false), fresh: z.boolean().default(false) }).strict().nullable()
  .transform(value => value ?? { refresh: false, fresh: false });

export const rpcContract = defineRpcContract({
  missionSnapshot: {
    experimental_description: "Kata initiatives in Now and Next with delivery progress, owners, requests and stalls.",
    input: snapshotInput,
    output: missionSnapshotSchema,
    tags: () => [tags.snapshot],
  },
  prStatus: {
    experimental_description: "Recent active and merged GitHub pull requests linked from Kata.",
    input: refreshInput, output: prStatusSchema, tags: () => [tags.prs],
  },
  providerUsage: {
    experimental_description: "Provider usage windows for each account, merged across machines.",
    input: refreshInput,
    output: providerUsageSchema,
    tags: () => [tags.usage],
  },
  diskUsage: {
    experimental_description: "Free disk space per configured machine, collected through rex and dysk.",
    input: z.object({ refresh: z.boolean().default(false), machine: z.string().optional() }).strict().nullable()
      .transform(value => value ?? { refresh: false, machine: undefined }),
    output: diskUsageSchema,
    tags: () => [tags.disk],
  },
  badge: {
    experimental_description: "What needs the user from the cached snapshot (Blocked plus Needs you); never contacts Kata.",
    input: z.object({}).strict().nullable(),
    output: z.object({ count: z.number() }).strict(),
    tags: () => [tags.badge],
  },
});
