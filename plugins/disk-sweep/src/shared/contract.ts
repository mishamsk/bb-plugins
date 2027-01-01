/**
 * RPC contracts. Lead-owned.
 *
 * - `hostContract`: server → this plugin's host worker on the chosen machine.
 * - `uiContract`: page → server. The page passes only machine ids, item/action ids from a server
 *   report, and a plan token; never paths, commands or environment.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  dockerSchema, extraCapacitySchema, itemSchema, machineFreeSpaceSchema, machineSchema, machineStateSchema, operationSchema, outcomeSchema, refusalSchema, reportSchema,
  reviewedPlanSchema, selectionSchema, shellInfoSchema, snapshotsSchema, sourceStatusSchema, toolStatusSchema, uncoveredSchema, volumeSchema,
} from "./model.ts";
import { limits, resolvedMachineSchema } from "./settings.ts";

/** RPC tag of free-space readings and the badge. */
export const freeSpaceTag = "free-space";

const machine = resolvedMachineSchema;
/**
 * One measured path. `bytes` is set only for a complete measurement: a path that does not exist
 * measures 0 with no error and `missing: true`; an unreadable, partly readable or timed-out path has `bytes: null` and
 * an `error`.
 */
const sizeResultSchema = z.object({
  id: z.string(),
  bytes: z.number().int().nonnegative().nullable(),
  error: z.string().nullable(),
  missing: z.boolean().optional(),
}).strict();
export type SizeResult = z.infer<typeof sizeResultSchema>;

const folderCheckSchema = z.object({ path: z.string(), identity: z.string().nullable(), changedAt: z.number().nullable(), problem: z.string().nullable() }).strict();
export type FolderCheck = z.infer<typeof folderCheckSchema>;

/** What one host scan returns; the server merges server-source items and builds the Report. */
export const hostScanSchema = z.object({
  platform: z.string(),
  shell: shellInfoSchema,
  volume: volumeSchema.nullable(),
  snapshots: snapshotsSchema,
  extraCapacity: extraCapacitySchema.nullish(),
  uncovered: uncoveredSchema.nullable(),
  docker: dockerSchema.nullish(),
  tools: z.array(toolStatusSchema),
  sources: z.array(sourceStatusSchema),
  items: z.array(itemSchema),
  /** Sizes of the server-resolved paths passed in `external`, in the same order. */
  external: z.array(sizeResultSchema),
  errors: z.array(z.string()),
}).strict();
export type HostScan = z.infer<typeof hostScanSchema>;

export const hostContract = defineRpcContract({
  /** Shell environment, tool resolution and platform; no sizing. */
  probe: {
    input: z.object({ machine }).strict(),
    output: z.object({ platform: z.string(), shell: shellInfoSchema, tools: z.array(toolStatusSchema) }).strict(),
    experimental_retryable: true,
  },
  /**
   * Read-only inventory of every host source plus volume, snapshots and uncovered space.
   * `external` lists server-resolved paths (worktrees, thread storage) to count as inventoried; the
   * host sizes only entries without `bytes` (a server source that already measured sends them).
   */
  scan: {
    input: z.object({
      scanId: z.string(), machine,
      external: z.array(z.object({ id: z.string(), path: z.string(), bytes: z.number().int().nonnegative().nullable().optional() }).strict()),
    }).strict(),
    output: hostScanSchema,
    experimental_retryable: true,
  },
  /** Dry run for host-source selections against a fresh read of each item. Read-only. */
  plan: {
    input: z.object({
      machine,
      selections: z.array(z.object({ item: itemSchema, actionId: z.string() }).strict()).max(limits.maxSelections),
    }).strict(),
    output: z.object({ operations: z.array(operationSchema), refused: z.array(refusalSchema) }).strict(),
    experimental_retryable: true,
  },
  /**
   * Apply one reviewed host-source operation. The host re-plans it from current state and runs the
   * freshly derived steps only within the reviewed scope; it never runs commands from its input.
   */
  apply: {
    input: z.object({ machine, operation: operationSchema }).strict(),
    output: outcomeSchema,
  },
  /**
   * Run the `remove` steps of a server-source operation the server already re-planned and matched.
   * Command steps are refused here.
   */
  runSteps: {
    input: z.object({ machine, operation: operationSchema }).strict(),
    output: outcomeSchema,
  },
  /** Free space sample for before/after reporting. */
  volume: {
    input: z.object({ machine }).strict(),
    output: z.object({ volume: volumeSchema.nullable(), error: z.string().nullable() }).strict(),
    experimental_retryable: true,
  },
  /** dust sizes of given paths, one filesystem. */
  sizePaths: {
    input: z.object({ machine, paths: z.array(z.object({ id: z.string(), path: z.string() }).strict()).max(5000) }).strict(),
    output: z.object({ sizes: z.array(sizeResultSchema) }).strict(),
    experimental_retryable: true,
  },
  /**
   * The branch checked out in the git worktree at `path`, read from its `.git` file and HEAD
   * without running git. Null when `path` is not a worktree folder or HEAD is detached.
   */
  worktreeBranch: {
    input: z.object({ machine, path: z.string() }).strict(),
    output: z.object({ branch: z.string().nullable(), error: z.string().nullable() }).strict(),
    experimental_retryable: true,
  },
  /**
   * Leftover folders right before a review or removal. `identity` changes when a folder is replaced
   * or used; `problem` says why it must stay. Nothing is followed, opened or changed.
   */
  inspectFolders: {
    input: z.object({ machine, paths: z.array(z.string()).max(5000) }).strict(),
    output: z.object({ folders: z.array(folderCheckSchema) }).strict(),
    experimental_retryable: true,
  },
  /** Direct children of `root` with their sizes; a missing root returns `exists: false`. */
  sizeChildren: {
    input: z.object({ machine, root: z.string() }).strict(),
    output: z.object({
      exists: z.boolean(),
      children: z.array(z.object({ name: z.string(), path: z.string(), directory: z.boolean(), bytes: z.number().int().nonnegative().nullable() }).strict()),
      error: z.string().nullable(),
    }).strict(),
    experimental_retryable: true,
  },
});

export const hostSignals = {
  progress: { payload: z.object({ jobId: z.string(), text: z.string() }).strict() },
};

export const uiContract = defineRpcContract({
  machines: {
    input: z.null(),
    output: z.object({ machines: z.array(machineSchema) }).strict(),
  },
  /**
   * Each machine's main volume as dysk last read it, no scan. The first call after bb starts, and
   * `refresh: true`, wait for a fresh read of every online machine; otherwise the last readings.
   */
  freeSpace: {
    input: z.object({ refresh: z.boolean().optional() }).strict().nullable(),
    output: z.object({ machines: z.array(machineFreeSpaceSchema) }).strict(),
    tags: () => [freeSpaceTag],
  },
  /** Machines whose last reading is below their set low-space threshold. Never reads a machine. */
  badge: {
    input: z.null(),
    output: z.object({ count: z.number().int().nonnegative() }).strict(),
    tags: () => [freeSpaceTag],
  },
  state: {
    input: z.object({ machineId: z.string().min(1) }).strict(),
    output: machineStateSchema,
  },
  /** Start a read-only scan; discards any plan for the machine. */
  startScan: {
    input: z.object({ machineId: z.string().min(1) }).strict(),
    output: machineStateSchema,
  },
  cancelScan: {
    input: z.object({ machineId: z.string().min(1) }).strict(),
    output: machineStateSchema,
  },
  /** Exact dry run of the selection against the latest scan. Replaces the machine's held plan. */
  dryRun: {
    input: z.object({
      machineId: z.string().min(1), scanId: z.string().min(1),
      selections: z.array(selectionSchema).min(1).max(limits.maxSelections),
    }).strict(),
    output: reviewedPlanSchema,
  },
  /**
   * Consume the held plan once and start applying it. `confirmCount` must equal the plan's operation
   * count, and `acknowledged` must list every operation with `extraConfirm`.
   */
  apply: {
    input: z.object({
      machineId: z.string().min(1), token: z.string().min(1),
      confirmCount: z.number().int().positive(),
      acknowledged: z.array(z.string()),
    }).strict(),
    output: machineStateSchema,
  },
  discardPlan: {
    input: z.object({ machineId: z.string().min(1), token: z.string().min(1) }).strict(),
    output: machineStateSchema,
  },
});

/** Realtime channel: published with `{ machineId }` whenever that machine's state changes. */
export const stateChannel = "disk-sweep-state";
