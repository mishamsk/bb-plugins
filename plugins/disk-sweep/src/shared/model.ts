/**
 * Shared domain model for Disk Sweep. Lead-owned: collaborators import from here and ask the
 * lead for changes instead of editing it. Every value that crosses the host or UI boundary has a
 * schema here, so both RPC contracts validate it.
 */
import { z } from "zod";

// ── Identities ────────────────────────────────────────────────────────────────────────────────

/**
 * Where an item comes from. Each source has exactly one owner module:
 * - lead (host): `volume`, `trash`, `snapshots`, `uncovered`
 * - A (host, src/sources/caches, src/sources/versions): `caches`, `versions`
 * - lead (host, src/sources/images): `docker-images`, shown in the Docker panel, removed one by one
 * - lead (host, src/sources/artifacts): `artifacts`, report only
 * - lead (host, src/sources/agents): `agent-temp`, Claude Code's temporary folders, chosen one by one
 * - B (server, src/sources/bb): `worktrees`, `thread-storage`
 */
export const sourceIdSchema = z.enum(["trash", "snapshots", "caches", "versions", "docker-images", "artifacts", "agent-temp", "worktrees", "thread-storage"]);
export type SourceId = z.infer<typeof sourceIdSchema>;
export const hostSourceIds = ["trash", "snapshots", "caches", "versions", "docker-images", "artifacts", "agent-temp"] as const satisfies readonly SourceId[];
export const serverSourceIds = ["worktrees", "thread-storage"] as const satisfies readonly SourceId[];

/** External executables the host may run. A tool not found on the machine is hidden from the page. */
export const toolIdSchema = z.enum(["dust", "dysk", "npm", "pnpm", "uv", "ccache", "go", "docker", "brew", "mise", "pip"]);
export type ToolId = z.infer<typeof toolIdSchema>;

/** Version inventories (A) that are not a single tool call. */
export const productIdSchema = z.enum(["codex", "vscode-server", "zed"]);
export type ProductId = z.infer<typeof productIdSchema>;

/** Anything a machine's settings can turn off. dust and dysk are required and cannot be. */
export const featureIdSchema = z.union([toolIdSchema.exclude(["dust", "dysk"]), productIdSchema]);
export type FeatureId = z.infer<typeof featureIdSchema>;

// ── Sizes ─────────────────────────────────────────────────────────────────────────────────────

const bytes = z.number().int().nonnegative();

/**
 * How sure a byte count is. `exact`: measured and the action removes all of it. `about`: a
 * measured estimate. `upTo`: an upper bound (a tool prune decides the subset). `unknown`: no number
 * (bytes null). Totals sum each kind separately and never mix them.
 */
export const estimateSchema = z.object({
  kind: z.enum(["exact", "about", "upTo", "unknown"]),
  bytes: bytes.nullable(),
}).strict();
export type Estimate = z.infer<typeof estimateSchema>;

// ── Inventory ─────────────────────────────────────────────────────────────────────────────────

/** A thread an item belongs to or is linked with (B fills; UI shows). */
export const threadLinkSchema = z.object({
  threadId: z.string(),
  title: z.string().nullable(),
  /** `primary`: the environment the thread runs in; `attached`: a secondary link; `storage`: owns the storage folder. */
  relation: z.enum(["primary", "attached", "storage"]),
  archived: z.boolean(),
  archivedAt: z.number().nullable(),
  /** bb's run state, such as `running` or `idle`, when known. */
  status: z.string().nullable(),
}).strict();
export type ThreadLink = z.infer<typeof threadLinkSchema>;

/** One way to act on an item. `preview` actions dry-run but never apply. */
export const actionOfferSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  mode: z.enum(["apply", "preview"]),
  /** Text of a second confirmation the user must tick, such as "saved files may be the only copy". */
  extraConfirm: z.string().nullable(),
  /** Set when this action cannot be selected now. */
  disabledReason: z.string().nullable(),
  /** The tool's own command, for display only. The dry run derives the one that runs. */
  command: z.string().optional(),
  /** What this action gives back, when it differs from the row's estimate. */
  gain: estimateSchema.optional(),
  /** Picked only on its own row. Select all and the archived shortcuts leave it out. */
  individual: z.boolean().optional(),
}).strict();
export type ActionOffer = z.infer<typeof actionOfferSchema>;

/** One row on the page. */
export const itemSchema = z.object({
  /** `${source}:${key}`, unique within one scan. */
  id: z.string().min(1),
  source: sourceIdSchema,
  /** Module-chosen stable key, unique within the source (a tool id, a product+version, an environment id). */
  key: z.string().min(1),
  /** Grouping for bulk selection and display: a tool id, a product id, `worktree`, `thread-storage`, `trash`. */
  group: z.string().min(1),
  label: z.string(),
  detail: z.string().nullable(),
  /** Absolute paths on the machine this item covers. Measured once; counted as inventoried for uncovered space. */
  paths: z.array(z.string()),
  /** Size of each of `paths`, largest first, for rows that group many folders. */
  parts: z.array(z.object({ path: z.string(), bytes }).strict()).optional(),
  /** Names directly inside the one path that this row offers together, when it offers only some. A dry run never goes beyond the scan's. */
  members: z.array(z.string()).optional(),
  /** Allocated bytes of `paths` (dust, one filesystem). Null when not measured or unreadable. */
  allocatedBytes: bytes.nullable(),
  gain: estimateSchema,
  /** How each path was found, e.g. "npm config get cache (login shell)". */
  provenance: z.array(z.string()),
  actions: z.array(actionOfferSchema),
  /** Set when the whole row is blocked (busy, tool missing, unknown state). */
  disabledReason: z.string().nullable(),
  threads: z.array(threadLinkSchema),
  notes: z.array(z.string()),
}).strict();
export type Item = z.infer<typeof itemSchema>;

/** Older reports used a synthetic zero for branch decisions with no storage to measure. */
export const isBranchDecision = (item: Item) => item.source === "worktrees" && item.group === "gt-pending" && item.paths.length === 0;
export const inInventory = (item: Item) => item.allocatedBytes !== 0 || isBranchDecision(item);

export const toolStatusSchema = z.object({
  tool: toolIdSchema,
  state: z.enum(["found", "missing", "disabled", "error"]),
  /** Launch prefix: `[executable]` or an override launcher such as `[/abs/mise, x, --, dust]`. */
  argv: z.array(z.string()).nullable(),
  source: z.enum(["override", "shell", "worker"]).nullable(),
  version: z.string().nullable(),
  message: z.string().nullable(),
}).strict();
export type ToolStatus = z.infer<typeof toolStatusSchema>;

export const sourceStatusSchema = z.object({
  source: sourceIdSchema,
  state: z.enum(["ok", "partial", "unavailable", "disabled", "error"]),
  message: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
}).strict();
export type SourceStatus = z.infer<typeof sourceStatusSchema>;

/** The filesystem holding the host user's home, from dysk's unrounded stats. */
export const volumeSchema = z.object({
  mount: z.string(),
  filesystem: z.string(),
  totalBytes: bytes,
  usedBytes: bytes,
  availableBytes: bytes,
}).strict();
export type Volume = z.infer<typeof volumeSchema>;

/**
 * macOS local Time Machine snapshots. `privateBytes` is a lower bound of space only snapshots hold
 * (fs_snapshot_list private size), never added to free space. `state: unsupported` keeps the count
 * with unknown bytes; a successful read of none is count 0, bytes 0.
 */
export const snapshotsSchema = z.object({
  state: z.enum(["read", "unsupported", "not-applicable", "error"]),
  count: z.number().int().nonnegative().nullable(),
  privateBytes: bytes.nullable(),
  message: z.string().nullable(),
}).strict();
export type Snapshots = z.infer<typeof snapshotsSchema>;

/**
 * Extra space macOS may free on demand (src/host/capacity.ts). An estimate that can cover the same
 * space as the snapshots: never added to them, to free space or to cleanup totals.
 */
export const extraCapacitySchema = z.object({
  state: z.enum(["read", "unavailable", "not-applicable"]),
  bytes: bytes.nullable(),
  message: z.string().nullable(),
}).strict();
export type ExtraCapacity = z.infer<typeof extraCapacitySchema>;

/** used − distinct inventoried bytes on the main volume, and its largest outside paths. */
export const uncoveredSchema = z.object({
  usedBytes: bytes,
  inventoriedBytes: bytes,
  /** Null when the arithmetic is inconsistent (inventory exceeds used). */
  uncoveredBytes: bytes.nullable(),
  largest: z.array(z.object({ path: z.string(), bytes }).strict()),
  remainderBytes: bytes.nullable(),
  gaps: z.array(z.object({ path: z.string(), reason: z.string() }).strict()),
}).strict();
export type Uncovered = z.infer<typeof uncoveredSchema>;

/**
 * What a running local Docker engine reports, read only. Engine sizes are rounded by Docker and
 * logical: they live inside the engine's own disk. `physical` is what that disk takes on the
 * machine; the two are never added. No commands, environment, labels or build steps are kept.
 */
export const dockerSchema = z.object({
  engine: z.string(),
  state: z.enum(["read", "partial", "unavailable"]),
  message: z.string().nullable(),
  summary: z.array(z.object({
    type: z.enum(["images", "containers", "volumes", "build-cache"]),
    count: z.number().int().nonnegative().nullable(), active: z.number().int().nonnegative().nullable(),
    bytes: bytes.nullable(), reclaimableBytes: bytes.nullable(),
  }).strict()),
  /** `id`: the full image ID, shortened in reports from before 0.4.0. `links`: containers Docker counts for it. */
  images: z.array(z.object({ name: z.string(), id: z.string(), links: z.number().int().nonnegative().nullish(), bytes: bytes.nullable(), uniqueBytes: bytes.nullable(), containers: z.array(z.string()) }).strict()),
  /** `bytes`: the container's own writable layer, without its image. */
  containers: z.array(z.object({ name: z.string(), image: z.string(), state: z.string(), bytes: bytes.nullable(), project: z.string().nullable() }).strict()),
  volumes: z.array(z.object({ name: z.string(), bytes: bytes.nullable(), links: z.number().int().nonnegative().nullable(), containers: z.array(z.string()), project: z.string().nullable() }).strict()),
  buildCache: z.array(z.object({ type: z.string(), count: z.number().int().nonnegative(), inUse: z.number().int().nonnegative(), bytes: bytes.nullable() }).strict()),
  physical: z.array(z.object({ label: z.string(), path: z.string(), bytes: bytes.nullable(), error: z.string().nullable() }).strict()),
}).strict();
export type DockerUsage = z.infer<typeof dockerSchema>;

export const shellInfoSchema = z.object({
  mode: z.enum(["login", "explicit", "none"]),
  path: z.string().nullable(),
  /** Set when capturing the shell environment failed and the worker environment was used instead. */
  message: z.string().nullable(),
}).strict();

export const reportSchema = z.object({
  scanId: z.string(),
  machineId: z.string(),
  platform: z.string(),
  startedAt: z.number(),
  finishedAt: z.number(),
  shell: shellInfoSchema,
  volume: volumeSchema.nullable(),
  snapshots: snapshotsSchema,
  /** Missing in reports from before 0.4.0. */
  extraCapacity: extraCapacitySchema.nullish(),
  uncovered: uncoveredSchema.nullable(),
  /** Null when the machine has no Docker; missing in reports from before 0.3.0. */
  docker: dockerSchema.nullish(),
  tools: z.array(toolStatusSchema),
  sources: z.array(sourceStatusSchema),
  items: z.array(itemSchema),
  errors: z.array(z.string()),
}).strict();
export type Report = z.infer<typeof reportSchema>;

// ── Review and apply ──────────────────────────────────────────────────────────────────────────

export const selectionSchema = z.object({ itemId: z.string().min(1), actionId: z.string().min(1) }).strict();
export type Selection = z.infer<typeof selectionSchema>;

/** An exact command, shown verbatim in review. Runs as an argv list, never through a shell. */
export const commandSpecSchema = z.object({
  /** argv[0] is an absolute executable; a configured launcher (mise x -- tool) is spelled out in full. */
  argv: z.array(z.string()).min(1),
  cwd: z.string(),
  /** Variables set on top of the machine's resolved tool environment. */
  env: z.record(z.string(), z.string()),
  timeoutMs: z.number().int().positive(),
}).strict();
export type CommandSpec = z.infer<typeof commandSpecSchema>;

/**
 * One reviewed effect. `command` and `remove` run on the host by lead code; `server` steps run
 * through the owning server source's `execute` (B), such as a gt pending-item resolution.
 */
export const stepSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("command"), command: commandSpecSchema }).strict(),
  z.object({
    type: z.literal("remove"),
    /** Every path must sit strictly inside `root`, on the same filesystem; symlinks are removed, not followed. */
    root: z.string(),
    paths: z.array(z.string()).min(1),
    /** Reviewed identities in path order, of the entry itself or, as `tree:`, of everything below it. A missing one never authorizes removal. */
    identities: z.array(z.string().nullable()).optional(),
    /** Make read-only folders inside the paths writable first. Go module caches are read-only. */
    unlock: z.boolean().optional(),
  }).strict(),
  z.object({
    type: z.literal("server"),
    action: z.string().min(1),
    /** Opaque ids the server source needs; shown in review. */
    target: z.record(z.string(), z.string()),
    description: z.string(),
  }).strict(),
]);
export type Step = z.infer<typeof stepSchema>;

export const operationSchema = z.object({
  /** `${itemId}#${actionId}`. */
  id: z.string(),
  itemId: z.string(),
  source: sourceIdSchema,
  actionId: z.string(),
  title: z.string(),
  /** Plain description of what happens and what stays. */
  effects: z.string(),
  steps: z.array(stepSchema).min(1),
  gain: estimateSchema,
  /** Paths re-measured before and after for the observed change. */
  measurePaths: z.array(z.string()),
  extraConfirm: z.string().nullable(),
  /** Source state for revalidation (identities, versions, link sets). Not sizes that drift. */
  fingerprint: z.string(),
  /** sha256 over everything above except `gain` (src/shared/digest.ts). Apply re-plans and compares. */
  digest: z.string(),
}).strict();
export type Operation = z.infer<typeof operationSchema>;
export type DraftOperation = Omit<Operation, "digest">;

export const refusalSchema = z.object({
  itemId: z.string(),
  actionId: z.string(),
  status: z.enum(["busy", "changed", "unavailable", "unsupported", "preview-only"]),
  reason: z.string(),
}).strict();
export type Refusal = z.infer<typeof refusalSchema>;

export const totalsSchema = z.object({
  operations: z.number().int().nonnegative(),
  exactBytes: bytes, aboutBytes: bytes, upToBytes: bytes,
  unknownCount: z.number().int().nonnegative(),
}).strict();

/**
 * A dry run the server holds in memory: single use, bound to one machine, scan and user, kept until
 * applied, discarded, replaced or a new scan starts.
 */
export const reviewedPlanSchema = z.object({
  token: z.string(),
  machineId: z.string(),
  scanId: z.string(),
  createdAt: z.number(),
  operations: z.array(operationSchema),
  refused: z.array(refusalSchema),
  totals: totalsSchema,
}).strict();
export type ReviewedPlan = z.infer<typeof reviewedPlanSchema>;

export const outcomeSchema = z.object({
  operationId: z.string(),
  status: z.enum(["done", "skipped", "failed"]),
  reason: z.string().nullable(),
  beforeBytes: bytes.nullable(),
  afterBytes: bytes.nullable(),
  /** Bounded tail of command output. */
  output: z.string(),
}).strict();
export type Outcome = z.infer<typeof outcomeSchema>;

export const runSchema = z.object({
  runId: z.string(),
  planToken: z.string(),
  machineId: z.string(),
  state: z.enum(["running", "done", "cancelled", "failed"]),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  freeBefore: bytes.nullable(),
  freeAfter: bytes.nullable(),
  outcomes: z.array(outcomeSchema),
}).strict();
export type Run = z.infer<typeof runSchema>;

// ── Machines and page state ───────────────────────────────────────────────────────────────────

export const machineSchema = z.object({
  id: z.string(),
  name: z.string(),
  connected: z.boolean(),
  platform: z.string().nullable(),
}).strict();
export type Machine = z.infer<typeof machineSchema>;

/**
 * One machine's main volume as dysk last read it, without a scan. `volume` and `readAt` keep the
 * last good reading when a later read fails (`error`) or the machine is offline. `lowSpaceBytes` is
 * the machine's threshold, null when none is set; `low` is true only below a set threshold.
 */
export const machineFreeSpaceSchema = z.object({
  machineId: z.string(),
  volume: volumeSchema.nullable(),
  readAt: z.number().nullable(),
  error: z.string().nullable(),
  lowSpaceBytes: bytes.nullable(),
  low: z.boolean(),
}).strict();
export type MachineFreeSpace = z.infer<typeof machineFreeSpaceSchema>;

export const scanJobSchema = z.object({
  state: z.enum(["idle", "running", "done", "failed", "cancelled"]),
  startedAt: z.number().nullable(),
  progress: z.string().nullable(),
  error: z.string().nullable(),
}).strict();

export const machineStateSchema = z.object({
  machineId: z.string(),
  scan: scanJobSchema,
  /** The last report; stale once a newer scan starts. */
  report: reportSchema.nullable(),
  plan: reviewedPlanSchema.nullable(),
  run: runSchema.nullable(),
}).strict();
export type MachineState = z.infer<typeof machineStateSchema>;

/**
 * A gain marked exact, about or up to but without bytes takes the measured allocated bytes. Without
 * a complete measurement it becomes unknown; an unknown gain stays unknown.
 */
export function fillGain(gain: Estimate, allocatedBytes: number | null): Estimate {
  if (gain.bytes !== null || gain.kind === "unknown") return gain;
  return allocatedBytes === null ? { kind: "unknown", bytes: null } : { kind: gain.kind, bytes: allocatedBytes };
}

/** Removes an old release or a live agent folder despite a block. Chosen by name only, and left out of every total. */
export const forceActionId = "force-remove";
/** Removes the listed temporary folders of one project's ended agent sessions. */
export const removeEndedActionId = "remove-ended";
/** Removes one unused Docker image. Chosen by its own checkbox only, and left out of the available estimate. */
export const removeImageActionId = "remove-image";

export const itemId = (source: SourceId, key: string) => `${source}:${key}`;
export const operationId = (itemIdValue: string, actionId: string) => `${itemIdValue}#${actionId}`;
