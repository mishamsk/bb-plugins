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
 *
 * Besides the cache each tool reports, ./standalone.ts adds caches found elsewhere, such as an
 * isolated agent's. Clearing a whole cache is picked on its own row, never in bulk.
 */
import { shortCommand } from "../../shared/command.ts";
import { fillGain, itemId, operationId, type ActionOffer, type Item, type Step, type ToolId, type ToolStatus } from "../../shared/model.ts";
import type { HostContext, HostSource, PlanResult } from "../../shared/source.ts";
import { findStandalone, parseStandaloneKey, readStandalone, standaloneKey, standaloneTools } from "./standalone.ts";
import { adapterKey, adapters, ToolError, type Adapter, type CacheTool, type Extra, type Found } from "./tools.ts";

type Discovered = { key: string; adapter: Pick<Adapter, "tool">; status: ToolStatus; found: Found | null; error: string | null };

const messages = new WeakMap<HostContext, Map<ToolId, string>>();
/** Why an installed tool offered no row in this scan, such as a Homebrew of another user. */
export const cacheToolMessage = (ctx: HostContext, tool: ToolId) => messages.get(ctx)?.get(tool) ?? null;

/** Discover the row a key names: a tool's own cache, or a standalone one read again from its folder. */
function discoverKey(ctx: HostContext, key: string): Promise<Discovered> | null {
  const adapter = adapters.find(candidate => adapterKey(candidate) === key);
  if (adapter) return discover(ctx, key, adapter);
  const entry = parseStandaloneKey(key);
  return entry && discover(ctx, key, {
    tool: standaloneTools[entry.kind],
    discover: async (_ctx, status) => await readStandalone(ctx, entry, status) ?? { absent: "This cache is gone or no longer recognized" },
  });
}

async function discover(ctx: HostContext, key: string, adapter: Adapter): Promise<Discovered> {
  if (ctx.isDisabled(adapter.tool)) {
    return { key, adapter, found: null, error: null, status: { tool: adapter.tool, state: "disabled", argv: null, source: null, version: null, message: "Disabled in this machine's settings" } };
  }
  const status = await ctx.tools.resolve(adapter.tool);
  if (status.state !== "found") return { key, adapter, status, found: null, error: null };
  try {
    const result = await adapter.discover(ctx, status);
    if ("absent" in result) return { key, adapter, status: { ...status, message: result.absent }, found: null, error: null };
    return { key, adapter, status, found: result, error: null };
  } catch (error) {
    // Reports are saved: keep only messages written for them, never raw tool or system output.
    const message = error instanceof ToolError ? error.message : `Could not read ${adapter.tool}'s cache settings`;
    return { key, adapter, status: { ...status, state: "error", message }, found: null, error: message };
  }
}

function fingerprint(status: ToolStatus, values: Record<string, string>) {
  return Object.entries({ tool: (status.argv ?? []).join(" "), ...values })
    .sort(([left], [right]) => left < right ? -1 : 1)
    .map(([key, value]) => `${key}=${value}`).join("\n");
}

/** Every action of a row: the main one, then the ones picked only by name on the row. */
const actionsOf = (found: Found): (Omit<Extra, "warning"> & { warning: string | null; main: boolean })[] => [
  { ...found.action, warning: found.warning ?? null, blocked: found.blocked, gain: found.gain, operation: found.operation, main: true },
  ...(found.more ?? []).map(extra => ({ ...extra, main: false })),
];

async function stepOf(ctx: HostContext, tool: CacheTool, work: Extra["operation"]): Promise<Step | null> {
  const spec = work.step;
  if (spec.type === "remove") return { type: "remove", root: spec.root, paths: spec.paths };
  const command = await ctx.tools.command(tool, spec.args, { cwd: ctx.neutralCwd, env: spec.env, timeoutMs: spec.timeoutMs });
  return command && { type: "command", command };
}

export const cachesSource: HostSource = {
  id: "caches",

  async inventory(ctx, scope) {
    const started = ctx.now();
    const results: Discovered[] = [];
    if (scope) {
      for (const key of scope.keys) { const result = await discoverKey(ctx, key); if (result) results.push(result); }
    } else {
      for (const adapter of adapters) {
        ctx.progress(`Caches: ${adapterKey(adapter)}`);
        results.push(await discover(ctx, adapterKey(adapter), adapter));
      }
      messages.set(ctx, new Map(results.filter(result => !result.found && result.key === result.adapter.tool && result.status.message).map(result => [result.adapter.tool, result.status.message!])));
      ctx.progress("Looking for separate caches");
      for (const entry of await findStandalone(ctx, results.flatMap(result => result.found?.paths ?? []))) {
        const result = await discoverKey(ctx, standaloneKey(entry));
        // Without its tool nothing can clean it; the artifacts source lists it with that reason.
        if (result?.found) results.push(result);
      }
    }
    const present = results.filter((result): result is Discovered & { found: Found } => result.found !== null);
    const processes = present.length ? await ctx.processes() : [];
    // Apply rechecks pass a scope: sizes are not needed there and plan never uses them.
    const sizes = scope || !present.length ? new Map() : await ctx.size([...new Set(present.flatMap(result => result.found.paths))]);
    const items = await Promise.all(present.map(async ({ key, adapter, found }): Promise<Item> => {
      const measured = found.paths.map(path => sizes.get(path)?.bytes ?? null);
      let allocated = found.paths.length && measured.every(bytes => bytes !== null) ? measured.reduce((sum: number, bytes) => sum + (bytes ?? 0), 0) : null;
      let paths = found.paths;
      // Size-only paths that measure to nothing must not hide the row (a zero-byte row is dropped) or be measured again.
      if (found.sizeOnly && !scope && !(allocated && allocated > 0)) [paths, allocated] = [[], null];
      const actions = await Promise.all(actionsOf(found).map(async (action): Promise<ActionOffer> => {
        const step = await stepOf(ctx, adapter.tool, action.operation);
        return {
          id: action.id, label: action.label, mode: "apply", extraConfirm: action.warning, disabledReason: action.blocked,
          ...step?.type === "command" ? { command: shortCommand(step.command) } : {},
          ...action.main ? {} : { gain: fillGain(action.gain(allocated), allocated) },
          ...action.warning === null ? {} : { individual: true },
        };
      }));
      return {
        id: itemId("caches", key),
        source: "caches",
        key,
        group: adapter.tool,
        label: found.label,
        detail: found.detail,
        paths,
        allocatedBytes: allocated,
        gain: found.gain(allocated),
        provenance: found.provenance,
        actions,
        disabledReason: found.busy(processes),
        threads: [],
        notes: found.notes,
      };
    }));
    const errors = results.filter(result => result.error !== null);
    return {
      items,
      tools: results.filter(result => result.key === result.adapter.tool).map(result => result.status),
      status: {
        source: "caches",
        state: errors.length ? "partial" : "ok",
        message: errors.length ? errors.map(result => `${result.key}: ${result.error}`).join("; ") : null,
        durationMs: Math.max(0, ctx.now() - started),
      },
    };
  },

  async plan(ctx, { item, actionId }): Promise<PlanResult> {
    const refuse = (status: "busy" | "changed" | "unavailable" | "unsupported", reason: string): PlanResult =>
      ({ ok: false, refusal: { itemId: item.id, actionId, status, reason } });
    const discovered = item.source === "caches" && item.id === itemId("caches", item.key) ? await discoverKey(ctx, item.key) : null;
    if (!discovered) return refuse("unsupported", "Not a cache item");
    const { adapter, status, found, error } = discovered;
    if (!found) return refuse("unavailable", error ?? status.message ?? `${adapter.tool} is ${status.state}`);
    const action = actionsOf(found).find(candidate => candidate.id === actionId);
    if (!action) return refuse("unsupported", `Unknown action ${actionId}`);
    // Brew lists cleanup candidates here. Its prefix and cache are bound separately at Apply.
    if (adapter.tool !== "brew" && !found.sizeOnly && item.paths.length && [...item.paths].sort().join("\n") !== [...found.paths].sort().join("\n")) {
      return refuse("changed", `${found.label} changed since the scan: now ${found.paths.join(", ") || "no paths"}`);
    }
    if (action.blocked) return refuse("unavailable", action.blocked);
    const busy = found.busy(await ctx.processes());
    if (busy) return refuse("busy", busy);
    const step = await stepOf(ctx, adapter.tool, action.operation);
    if (!step) return refuse("unavailable", `${adapter.tool} is not available`);
    return {
      ok: true,
      operation: {
        id: operationId(item.id, actionId),
        itemId: item.id,
        source: "caches",
        actionId,
        title: action.operation.title,
        effects: action.operation.effects,
        steps: [step],
        gain: action.operation.gain,
        measurePaths: action.operation.measurePaths,
        extraConfirm: action.warning,
        fingerprint: fingerprint(status, action.operation.fingerprint),
      },
    };
  },
};
