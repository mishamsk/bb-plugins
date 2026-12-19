/**
 * Owner: A. Cache tools inventory and actions: npm (_cacache only), pnpm store prune, uv cache prune,
 * ccache age eviction, Go build cache age trim, local Docker build cache, brew cleanup, mise prune.
 * Host side. Tools come from `ctx.tools` (shell environment + per-machine overrides); a missing or
 * disabled tool yields no items. See src/shared/source.ts for the contract and ./tools.ts for the
 * exact queries and commands.
 *
 * `plan` rediscovers the cache from scratch and never reads sizes, so an unchanged machine gives
 * the same operation at dry run and at apply. A moved cache, another tool binary, a changed prune
 * set or a new Docker endpoint changes the digest, and the apply skips it.
 */
import { itemId, operationId, type Item, type Step, type ToolStatus } from "../../shared/model.ts";
import type { HostContext, HostSource, PlanResult } from "../../shared/source.ts";
import { adapters, ToolError, type Adapter, type Found } from "./tools.ts";

type Discovered = { adapter: Adapter; status: ToolStatus; found: Found | null; error: string | null };

async function discover(ctx: HostContext, adapter: Adapter): Promise<Discovered> {
  if (ctx.isDisabled(adapter.tool)) {
    return { adapter, found: null, error: null, status: { tool: adapter.tool, state: "disabled", argv: null, source: null, version: null, message: "Disabled in this machine's settings" } };
  }
  const status = await ctx.tools.resolve(adapter.tool);
  if (status.state !== "found") return { adapter, status, found: null, error: null };
  try {
    const result = await adapter.discover(ctx, status);
    if ("absent" in result) return { adapter, status: { ...status, message: result.absent }, found: null, error: null };
    return { adapter, status, found: result, error: null };
  } catch (error) {
    // Reports are saved: keep only messages written for them, never raw tool or system output.
    const message = error instanceof ToolError ? error.message : `Could not read ${adapter.tool}'s cache settings`;
    return { adapter, status: { ...status, state: "error", message }, found: null, error: message };
  }
}

function fingerprint(status: ToolStatus, values: Record<string, string>) {
  return Object.entries({ tool: (status.argv ?? []).join(" "), ...values })
    .sort(([left], [right]) => left < right ? -1 : 1)
    .map(([key, value]) => `${key}=${value}`).join("\n");
}

export const cachesSource: HostSource = {
  id: "caches",

  async inventory(ctx, scope) {
    const started = ctx.now();
    const wanted = adapters.filter(adapter => !scope || scope.keys.includes(adapter.tool));
    const results: Discovered[] = [];
    for (const adapter of wanted) {
      ctx.progress(`Caches: ${adapter.tool}`);
      results.push(await discover(ctx, adapter));
    }
    const present = results.filter((result): result is Discovered & { found: Found } => result.found !== null);
    const processes = present.length ? await ctx.processes() : [];
    // Apply rechecks pass a scope: sizes are not needed there and plan never uses them.
    const sizes = scope || !present.length ? new Map() : await ctx.size([...new Set(present.flatMap(result => result.found.paths))]);
    const items = present.map(({ adapter, found }): Item => {
      const measured = found.paths.map(path => sizes.get(path)?.bytes ?? null);
      let allocated = found.paths.length && measured.every(bytes => bytes !== null) ? measured.reduce((sum: number, bytes) => sum + (bytes ?? 0), 0) : null;
      let paths = found.paths;
      // Size-only paths that measure to nothing must not hide the row (a zero-byte row is dropped) or be measured again.
      if (found.sizeOnly && !scope && !(allocated && allocated > 0)) [paths, allocated] = [[], null];
      return {
        id: itemId("caches", adapter.tool),
        source: "caches",
        key: adapter.tool,
        group: adapter.tool,
        label: found.label,
        detail: found.detail,
        paths,
        allocatedBytes: allocated,
        gain: found.gain(allocated),
        provenance: found.provenance,
        actions: [{ id: found.action.id, label: found.action.label, mode: "apply", extraConfirm: null, disabledReason: found.blocked }],
        disabledReason: found.busy(processes),
        threads: [],
        notes: found.notes,
      };
    });
    const errors = results.filter(result => result.error !== null);
    return {
      items,
      tools: results.map(result => result.status),
      status: {
        source: "caches",
        state: errors.length ? "partial" : "ok",
        message: errors.length ? errors.map(result => `${result.adapter.tool}: ${result.error}`).join("; ") : null,
        durationMs: Math.max(0, ctx.now() - started),
      },
    };
  },

  async plan(ctx, { item, actionId }): Promise<PlanResult> {
    const refuse = (status: "busy" | "changed" | "unavailable" | "unsupported", reason: string): PlanResult =>
      ({ ok: false, refusal: { itemId: item.id, actionId, status, reason } });
    const adapter = adapters.find(candidate => candidate.tool === item.key);
    if (item.source !== "caches" || !adapter) return refuse("unsupported", "Not a cache item");
    const { status, found, error } = await discover(ctx, adapter);
    if (!found) return refuse("unavailable", error ?? status.message ?? `${adapter.tool} is ${status.state}`);
    if (found.action.id !== actionId) return refuse("unsupported", `Unknown action ${actionId}`);
    // Brew lists cleanup candidates here. Its prefix and cache are bound separately at Apply.
    if (adapter.tool !== "brew" && !found.sizeOnly && item.paths.length && [...item.paths].sort().join("\n") !== [...found.paths].sort().join("\n")) {
      return refuse("changed", `${found.label} changed since the scan: now ${found.paths.join(", ") || "no paths"}`);
    }
    if (found.blocked) return refuse("unavailable", found.blocked);
    const busy = found.busy(await ctx.processes());
    if (busy) return refuse("busy", busy);

    const spec = found.operation.step;
    let step: Step;
    if (spec.type === "remove") {
      step = { type: "remove", root: spec.root, paths: spec.paths };
    } else {
      const command = await ctx.tools.command(adapter.tool, spec.args, { cwd: ctx.neutralCwd, env: spec.env, timeoutMs: spec.timeoutMs });
      if (!command) return refuse("unavailable", `${adapter.tool} is not available`);
      step = { type: "command", command };
    }
    return {
      ok: true,
      operation: {
        id: operationId(item.id, actionId),
        itemId: item.id,
        source: "caches",
        actionId,
        title: found.operation.title,
        effects: found.operation.effects,
        steps: [step],
        gain: found.operation.gain,
        measurePaths: found.operation.measurePaths,
        extraConfirm: null,
        fingerprint: fingerprint(status, found.operation.fingerprint),
      },
    };
  },
};
