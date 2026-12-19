/**
 * Server logic (lead): per-machine state, scan job, the held plan and apply runs. Nothing starts on
 * its own; every scan and apply comes from a page action or the read-only scan command.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, hostSignals } from "../shared/contract.ts";
import { digestOperation, sealOperation } from "../shared/digest.ts";
import {
  itemSchema, operationId, reportSchema, type Item, type Machine, type MachineState, type Operation, type Outcome, type Refusal,
  type Report, type ReviewedPlan, type Run, type Selection, type SourceStatus,
} from "../shared/model.ts";
import { limits, resolveMachine, type ResolvedMachine } from "../shared/settings.ts";
import type { ServerContext, ServerSource } from "../shared/source.ts";

export function createHostClient(bb: BbPluginApi) {
  return bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });
}
export type HostClient = ReturnType<typeof createHostClient>;

export type ServerDeps = {
  host: HostClient;
  sources: readonly ServerSource[];
  sdk: BbPluginApi["sdk"];
  settings(): Promise<{ machines: string; scanTimeoutMinutes: number }>;
  storeDir(): string;
  publish(machineId: string): void;
  log(text: string): void;
  now(): number;
};

type Entry = {
  scan: MachineState["scan"];
  report: Report | null;
  plan: ReviewedPlan | null;
  run: Run | null;
  busy: "scan" | "apply" | null;
  abort: AbortController | null;
  loaded: boolean;
  /** The scan the last cleanup was reviewed from: its report is stale for new reviews. */
  appliedScanId: string | null;
};

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const sum = (values: readonly (number | null | undefined)[]) => {
  const known = values.filter((value): value is number => typeof value === "number");
  return known.length > 0 ? known.reduce((total, value) => total + value, 0) : null;
};
const within = (root: string, path: string) => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

export class UserError extends Error {}

/**
 * Sizes a source left empty: allocated bytes carried from the reviewed report item when the paths
 * are the same, and an `exact`/`about` gain without bytes taken from the allocated bytes.
 */
export function fillSizes(item: Item, carry?: Item): Item {
  const allocatedBytes = item.allocatedBytes ?? (carry && JSON.stringify(carry.paths) === JSON.stringify(item.paths) ? carry.allocatedBytes : null);
  const gain = item.gain.bytes === null && (item.gain.kind === "exact" || item.gain.kind === "about") && allocatedBytes !== null
    ? { kind: item.gain.kind, bytes: allocatedBytes } : item.gain;
  return { ...item, allocatedBytes, gain };
}

export class ServerService {
  private readonly entries = new Map<string, Entry>();
  private readonly deps: ServerDeps;
  constructor(deps: ServerDeps) { this.deps = deps; }

  // ── Machines and state ──────────────────────────────────────────────────────────────────────

  async machines(): Promise<Machine[]> {
    const hosts = await this.deps.sdk.hosts.list();
    return hosts
      .filter(host => host.lifecycle.phase === "active")
      .map(host => ({ id: host.id, name: host.name, connected: host.status === "connected", platform: host.os?.family ?? null }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /** A machine by exact id, else by unique name. */
  async machine(idOrName: string): Promise<Machine> {
    const machines = await this.machines();
    const byId = machines.find(machine => machine.id === idOrName);
    if (byId) return byId;
    const byName = machines.filter(machine => machine.name === idOrName);
    if (byName.length === 1) return byName[0]!;
    throw new UserError(byName.length > 1 ? `More than one machine is named ${idOrName}; use its id` : `No machine ${idOrName}`);
  }

  private reportFile(machineId: string) {
    return join(this.deps.storeDir(), "reports", `${createHash("sha256").update(machineId).digest("hex").slice(0, 32)}.json`);
  }

  private async entry(machineId: string): Promise<Entry> {
    let entry = this.entries.get(machineId);
    if (!entry) {
      entry = { scan: { state: "idle", startedAt: null, progress: null, error: null }, report: null, plan: null, run: null, busy: null, abort: null, loaded: false, appliedScanId: null };
      this.entries.set(machineId, entry);
    }
    if (!entry.loaded) {
      entry.loaded = true;
      try {
        const parsed = reportSchema.safeParse(JSON.parse(await readFile(this.reportFile(machineId), "utf8")));
        if (parsed.success && parsed.data.machineId === machineId && !entry.report) entry.report = parsed.data;
      } catch { /* no saved report */ }
    }
    return entry;
  }

  async state(machineId: string): Promise<MachineState> {
    const entry = await this.entry(machineId);
    if (entry.plan && entry.plan.expiresAt <= this.deps.now()) entry.plan = null;
    return { machineId, scan: entry.scan, report: entry.report, plan: entry.plan, run: entry.run };
  }

  /** Host progress for a running scan. */
  progress(jobId: string, text: string) {
    for (const [machineId, scanId] of this.scanIds) {
      const entry = this.entries.get(machineId);
      if (scanId !== jobId || entry?.busy !== "scan") continue;
      entry.scan = { ...entry.scan, progress: text };
      this.deps.publish(machineId);
    }
  }
  private readonly scanIds = new Map<string, string>();

  private async resolved(machine: Machine): Promise<ResolvedMachine> {
    return resolveMachine((await this.deps.settings()).machines, machine);
  }

  private context(machine: Machine, resolved: ResolvedMachine, signal: AbortSignal): ServerContext {
    const options = { hostId: machine.id, signal, timeoutMs: 10 * 60 * 1000 };
    return {
      hostId: machine.id, machine: resolved, sdk: this.deps.sdk, signal, now: () => this.deps.now(), log: this.deps.log,
      callPluginRpc: (pluginId, method, input) => this.deps.sdk.plugins.callRpc({ pluginId, method, input: input as never, outputSchema: z.unknown(), signal }),
      host: {
        sizePaths: async paths => (await this.deps.host.call("sizePaths", { machine: resolved, paths: [...paths] }, options)).sizes,
        sizeChildren: root => this.deps.host.call("sizeChildren", { machine: resolved, root }, options),
      },
    };
  }

  // ── Scan ────────────────────────────────────────────────────────────────────────────────────

  /** Start a scan in the background. */
  async startScan(machineId: string): Promise<MachineState> {
    const { done } = await this.beginScan(machineId);
    void done.catch(() => {});
    return this.state(machineId);
  }

  /** Scan and wait for the report (the CLI). */
  async scanNow(machineId: string): Promise<Report> {
    return (await this.beginScan(machineId)).done;
  }

  private async beginScan(machineId: string): Promise<{ done: Promise<Report> }> {
    const machine = await this.machine(machineId);
    if (!machine.connected) throw new UserError(`${machine.name} is offline`);
    const entry = await this.entry(machine.id);
    if (entry.busy) throw new UserError(entry.busy === "scan" ? "A scan is already running" : "A cleanup is running");
    const abort = new AbortController();
    const scanId = randomUUID();
    this.scanIds.set(machine.id, scanId);
    Object.assign(entry, { busy: "scan", abort, plan: null, scan: { state: "running", startedAt: this.deps.now(), progress: "Starting", error: null } });
    this.deps.publish(machine.id);
    return { done: this.runScan(machine, entry, scanId, abort.signal) };
  }

  async cancelScan(machineId: string): Promise<MachineState> {
    const entry = await this.entry(machineId);
    if (entry.busy === "scan") entry.abort?.abort();
    return this.state(machineId);
  }

  private async runScan(machine: Machine, entry: Entry, scanId: string, signal: AbortSignal): Promise<Report> {
    const startedAt = this.deps.now();
    try {
      const resolved = await this.resolved(machine);
      const ctx = this.context(machine, resolved, signal);
      const serverItems: Item[] = [];
      const statuses: SourceStatus[] = [];
      const errors: string[] = [];
      for (const source of this.deps.sources) {
        const started = this.deps.now();
        try {
          const inventory = await source.inventory(ctx);
          for (const raw of inventory.items) {
            const parsed = itemSchema.safeParse(raw);
            if (parsed.success && parsed.data.source === source.id && parsed.data.id === `${source.id}:${parsed.data.key}`) serverItems.push(parsed.data);
            else errors.push(`${source.id} returned an invalid item`);
          }
          statuses.push(inventory.status);
        } catch (error) {
          statuses.push({ source: source.id, state: "error", message: errorText(error), durationMs: this.deps.now() - started });
        }
      }
      if (signal.aborted) throw new Error("Cancelled");
      // An item a source already measured passes its size, so the host does not run dust for it again.
      const external = serverItems.flatMap(item => item.paths.map((path, index) => ({
        id: `${item.id}|${index}`, path, ...(item.paths.length === 1 && item.allocatedBytes !== null ? { bytes: item.allocatedBytes } : {}),
      })));
      const { scanTimeoutMinutes } = await this.deps.settings();
      const scan = await this.deps.host.call("scan", { scanId, machine: resolved, external }, { hostId: machine.id, signal, timeoutMs: scanTimeoutMinutes * 60 * 1000 });
      const sizes = new Map(scan.external.map(result => [result.id, result.bytes]));
      const filled = serverItems.map(item => fillSizes({ ...item, allocatedBytes: item.allocatedBytes ?? sum(item.paths.map((_, index) => sizes.get(`${item.id}|${index}`))) }));
      const report = reportSchema.parse({
        scanId, machineId: machine.id, platform: scan.platform, startedAt, finishedAt: this.deps.now(), shell: scan.shell,
        volume: scan.volume, snapshots: scan.snapshots, uncovered: scan.uncovered, tools: scan.tools,
        sources: [...scan.sources, ...statuses], items: [...scan.items, ...filled], errors: [...scan.errors, ...errors],
      });
      entry.report = report;
      entry.scan = { state: "done", startedAt, progress: null, error: null };
      await this.save(machine.id, report).catch(error => this.deps.log(`Could not save the report: ${errorText(error)}`));
      return report;
    } catch (error) {
      entry.scan = { state: signal.aborted ? "cancelled" : "failed", startedAt, progress: null, error: signal.aborted ? null : errorText(error) };
      throw error;
    } finally {
      entry.busy = null;
      entry.abort = null;
      this.deps.publish(machine.id);
    }
  }

  private async save(machineId: string, report: Report) {
    const file = this.reportFile(machineId);
    await mkdir(join(this.deps.storeDir(), "reports"), { recursive: true, mode: 0o700 });
    await writeFile(`${file}.partial`, JSON.stringify(report), { mode: 0o600 });
    await rename(`${file}.partial`, file);
  }

  // ── Review ──────────────────────────────────────────────────────────────────────────────────

  /** Re-read one server item and derive its operation; mirrors the host's checks. */
  private async planServer(ctx: ServerContext, source: ServerSource, target: { id: string; actionId: string }, carry?: Item): Promise<{ ok: true; operation: Operation } | { ok: false; refusal: Refusal }> {
    const refuse = (status: Refusal["status"], reason: string) => ({ ok: false as const, refusal: { itemId: target.id, actionId: target.actionId, status, reason } });
    const key = target.id.slice(source.id.length + 1);
    let fresh: Item | undefined;
    try { fresh = (await source.inventory(ctx, { keys: [key] })).items.find(item => item.id === target.id); } catch (error) {
      return refuse("unavailable", `Could not read it again: ${errorText(error)}`);
    }
    if (!fresh) return refuse("changed", "It is no longer there");
    fresh = fillSizes(fresh, carry);
    if (fresh.disabledReason) return refuse("unavailable", fresh.disabledReason);
    const offer = fresh.actions.find(action => action.id === target.actionId);
    if (!offer) return refuse("changed", "This action is no longer offered");
    if (offer.disabledReason) return refuse("unavailable", offer.disabledReason);
    const result = await source.plan(ctx, { item: fresh, actionId: target.actionId });
    if (!result.ok) return result;
    const operation = result.operation;
    if (operation.id !== operationId(fresh.id, target.actionId) || operation.itemId !== fresh.id || operation.source !== source.id || operation.actionId !== target.actionId) {
      return refuse("unsupported", "Refused: operation identity does not match the item");
    }
    for (const step of operation.steps) {
      if (step.type === "command") return refuse("unsupported", "Refused: server sources cannot run commands");
      if (step.type === "remove" && !step.paths.every(path => path !== step.root && within(step.root, path) && fresh!.paths.some(root => within(root, path)))) {
        return refuse("unsupported", "Refused: a removal is outside the item");
      }
    }
    const sealed = sealOperation(operation);
    if (offer.mode === "preview") return refuse("preview-only", `Preview only. ${sealed.effects}`);
    return { ok: true, operation: sealed };
  }

  async dryRun(machineId: string, scanId: string, selections: readonly Selection[]): Promise<ReviewedPlan> {
    const machine = await this.machine(machineId);
    const entry = await this.entry(machine.id);
    if (entry.busy) throw new UserError("Wait for the running scan or cleanup to finish");
    const report = entry.report;
    if (!report || report.scanId !== scanId) throw new UserError("This selection is from an older scan. Scan again.");
    if (entry.appliedScanId === report.scanId) throw new UserError("Scan again after a cleanup before reviewing more.");
    if (!machine.connected) throw new UserError(`${machine.name} is offline`);
    const resolved = await this.resolved(machine);
    const signal = new AbortController().signal;
    const ctx = this.context(machine, resolved, signal);
    const unique = [...new Map(selections.map(selection => [operationId(selection.itemId, selection.actionId), selection])).values()];
    const refused: Refusal[] = [];
    const hostSelections: { item: Item; actionId: string }[] = [];
    const operations: Operation[] = [];
    for (const selection of unique) {
      const item = report.items.find(candidate => candidate.id === selection.itemId);
      if (!item) { refused.push({ ...selection, status: "changed", reason: "Not in the latest scan" }); continue; }
      const source = this.deps.sources.find(candidate => candidate.id === item.source);
      if (!source) { hostSelections.push({ item, actionId: selection.actionId }); continue; }
      const result = await this.planServer(ctx, source, { id: item.id, actionId: selection.actionId }, item);
      if (result.ok) operations.push(result.operation); else refused.push(result.refusal);
    }
    if (hostSelections.length > 0) {
      const planned = await this.deps.host.call("plan", { machine: resolved, selections: hostSelections }, { hostId: machine.id, timeoutMs: 10 * 60 * 1000 });
      const asked = new Set(hostSelections.map(selection => operationId(selection.item.id, selection.actionId)));
      operations.push(...planned.operations.filter(operation => asked.has(operation.id) && digestOperation(operation) === operation.digest));
      refused.push(...planned.refused);
    }
    const now = this.deps.now();
    const totals = { operations: operations.length, exactBytes: 0, aboutBytes: 0, upToBytes: 0, unknownCount: 0 };
    for (const operation of operations) {
      const { kind, bytes } = operation.gain;
      if (kind === "unknown" || bytes === null) totals.unknownCount += 1;
      else if (kind === "exact") totals.exactBytes += bytes;
      else if (kind === "about") totals.aboutBytes += bytes;
      else totals.upToBytes += bytes;
    }
    const plan: ReviewedPlan = { token: randomUUID(), machineId: machine.id, scanId, createdAt: now, expiresAt: now + limits.planTtlMs, operations, refused, totals };
    entry.plan = plan;
    this.deps.publish(machine.id);
    return plan;
  }

  async discardPlan(machineId: string): Promise<MachineState> {
    (await this.entry(machineId)).plan = null;
    this.deps.publish(machineId);
    return this.state(machineId);
  }

  // ── Apply ───────────────────────────────────────────────────────────────────────────────────

  async apply(input: { machineId: string; token: string; confirmCount: number; acknowledged: readonly string[] }): Promise<MachineState> {
    const { done } = await this.beginApply(input);
    void done.catch(error => this.deps.log(`Cleanup run failed: ${errorText(error)}`));
    return this.state(input.machineId);
  }

  /** Validate and consume the held plan, then return the running cleanup. Exposed for tests. */
  async beginApply(input: { machineId: string; token: string; confirmCount: number; acknowledged: readonly string[] }): Promise<{ done: Promise<Run> }> {
    const entry = await this.entry(input.machineId);
    const plan = entry.plan;
    if (entry.busy) throw new UserError("A scan or cleanup is already running");
    if (!plan || plan.token !== input.token || plan.machineId !== input.machineId) throw new UserError("This review is no longer valid. Run the dry run again.");
    if (plan.expiresAt <= this.deps.now()) { entry.plan = null; throw new UserError("This review expired. Run the dry run again."); }
    if (plan.operations.length === 0) throw new UserError("Nothing in this review can be applied");
    if (input.confirmCount !== plan.operations.length) throw new UserError(`Confirm all ${plan.operations.length} operations`);
    const missing = plan.operations.filter(operation => operation.extraConfirm && !input.acknowledged.includes(operation.id));
    if (missing.length > 0) throw new UserError(`Confirm the warning for ${missing.map(operation => operation.title).join(", ")}`);
    const machine = await this.machine(input.machineId);
    if (!machine.connected) throw new UserError(`${machine.name} is offline`);
    // Single use: consumed before anything runs.
    entry.plan = null;
    entry.appliedScanId = plan.scanId;
    entry.busy = "apply";
    entry.run = { runId: randomUUID(), planToken: plan.token, machineId: machine.id, state: "running", startedAt: this.deps.now(), finishedAt: null, freeBefore: null, freeAfter: null, outcomes: [] };
    this.deps.publish(machine.id);
    return { done: this.runApply(machine, entry, plan) };
  }

  private async runApply(machine: Machine, entry: Entry, plan: ReviewedPlan): Promise<Run> {
    const run = entry.run!;
    const signal = new AbortController().signal;
    try {
      const resolved = await this.resolved(machine);
      const ctx = this.context(machine, resolved, signal);
      const free = async () => (await this.deps.host.call("volume", { machine: resolved }, { hostId: machine.id, timeoutMs: 60000 }).catch(() => null))?.volume?.availableBytes ?? null;
      run.freeBefore = await free();
      for (const operation of plan.operations) {
        const outcome = await this.applyOne(ctx, resolved, machine, operation).catch((error): Outcome => ({
          operationId: operation.id, status: "failed", reason: errorText(error), beforeBytes: null, afterBytes: null, output: "",
        }));
        run.outcomes.push(outcome);
        this.deps.publish(machine.id);
      }
      run.freeAfter = await free();
      run.state = "done";
    } catch (error) {
      run.state = "failed";
      this.deps.log(`Cleanup stopped: ${errorText(error)}`);
    } finally {
      run.finishedAt = this.deps.now();
      entry.busy = null;
      this.deps.publish(machine.id);
    }
    return run;
  }

  private async applyOne(ctx: ServerContext, resolved: ResolvedMachine, machine: Machine, reviewed: Operation): Promise<Outcome> {
    const timeoutMs = reviewed.steps.reduce((total, step) => total + (step.type === "command" ? step.command.timeoutMs : 0), 10 * 60 * 1000);
    const source = this.deps.sources.find(candidate => candidate.id === reviewed.source);
    if (!source) return this.deps.host.call("apply", { machine: resolved, operation: reviewed }, { hostId: machine.id, timeoutMs });
    const skipped = (reason: string): Outcome => ({ operationId: reviewed.id, status: "skipped", reason, beforeBytes: null, afterBytes: null, output: "" });
    const fresh = await this.planServer(ctx, source, { id: reviewed.itemId, actionId: reviewed.actionId });
    if (!fresh.ok) return skipped(fresh.refusal.reason);
    if (fresh.operation.digest !== reviewed.digest) return skipped("It changed since the dry run. Scan and review again.");
    const operation = fresh.operation;
    const measure = async () => sum((await ctx.host.sizePaths(operation.measurePaths.map(path => ({ id: path, path })))).map(result => result.bytes));
    const beforeBytes = await measure().catch(() => null);
    const executed = await source.execute(ctx, operation);
    if (executed.status !== "done") return { operationId: operation.id, status: executed.status, reason: executed.reason, beforeBytes, afterBytes: null, output: executed.output };
    if (operation.steps.some(step => step.type === "remove")) {
      const removed = await this.deps.host.call("runSteps", { machine: resolved, operation }, { hostId: machine.id, timeoutMs });
      return { ...removed, beforeBytes, output: [executed.output, removed.output].filter(Boolean).join("\n") };
    }
    return { operationId: operation.id, status: "done", reason: null, beforeBytes, afterBytes: await measure().catch(() => null), output: executed.output };
  }
}
