import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z as Zod } from "zod";

type Sdk = BbPluginApi["sdk"];
type Z = typeof Zod;

/** bb's provider-usage contract: every plugin that reports provider usage publishes these two RPCs. */
export const LIST = "provider-usage.v1.listResources";
export const GET = "provider-usage.v1.getResource";

/**
 * The contract's response schemas, built from the caller's zod. This package has no dependencies
 * of its own: each plugin passes its `z`, so the schemas need no zod beside the plugin's.
 */
export function usageSchemas(z: Z) {
  const resourceSchema = z.object({
    id: z.string(),
    accountKey: z.string().nullish(),
    providerId: z.string(),
    label: z.string(),
    scope: z.object({ kind: z.string(), hostId: z.string().nullish(), hostName: z.string().nullish(), label: z.string().nullish() }).loose().nullish(),
  }).loose();
  const listSchema = z.object({ resources: z.array(resourceSchema) }).loose();
  const windowSchema = z.object({
    id: z.string(), kind: z.string(), label: z.string(),
    usedPercent: z.number().nullish(), resetsAt: z.string().nullish(),
    /** Set on a window that limits one model only (Claude's weekly Sonnet window: `sonnet`). */
    model: z.string().nullish(),
  }).loose();
  const getSchema = z.object({
    accountKey: z.string().nullish(),
    observedAt: z.number().nullish(),
    usage: z.object({
      status: z.string(),
      planLabel: z.string().nullish(),
      accountEmail: z.string().nullish(),
      message: z.string().nullish(),
      windows: z.array(windowSchema).nullish(),
    }).loose(),
  }).loose();
  return { resourceSchema, listSchema, windowSchema, getSchema };
}

type Schemas = ReturnType<typeof usageSchemas>;
export type UsageResource = Zod.infer<Schemas["resourceSchema"]>;
export type UsageWindow = Zod.infer<Schemas["windowSchema"]>;
export type UsageReading = Zod.infer<Schemas["getSchema"]>;

/** Whether a resource is scoped to `machine`: a bb host id or name, compared lowercase. */
export const onMachine = (resource: UsageResource, machine: string) => resource.scope?.kind === "host"
  && [resource.scope.hostId, resource.scope.hostName, resource.scope.label].some(name => name?.toLowerCase() === machine.toLowerCase());

/**
 * Whether a provider can run now. `limited` until `resetsAt` (epoch ms); `unknown` when usage
 * could not say (not read, no reading for the provider, or a full window without a reset time).
 */
export type ProviderLimit = { state: "free" } | { state: "limited"; resetsAt: number } | { state: "unknown"; reason: string };

/**
 * Whether a window limits the work in question: a general window (five-hour, weekly) always does;
 * one for a single model only when it is `model`, matched against its model or its label.
 */
export const windowApplies = (window: Pick<UsageWindow, "model" | "label">, model: string | null) => !window.model
  || (model !== null && (window.model.toLowerCase() === model.toLowerCase() || window.label.toLowerCase().includes(model.toLowerCase())));

/**
 * One account's limit from its windows: every window at or above 100% blocks use (a 5-hour
 * window, a weekly one), so it is limited until the last of their resets. A full window whose
 * reset time is missing or unreadable makes it `unknown`; resets already past count as free.
 */
export function windowsLimit(windows: readonly Pick<UsageWindow, "usedPercent" | "resetsAt">[], now: number): ProviderLimit {
  const full = windows.filter(window => typeof window.usedPercent === "number" && window.usedPercent >= 100);
  if (full.length === 0) return { state: "free" };
  const resets = full.map(window => window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN);
  if (resets.some(Number.isNaN)) return { state: "unknown", reason: "a usage window is full but has no reset time" };
  const resetsAt = Math.max(...resets);
  return resetsAt > now ? { state: "limited", resetsAt } : { state: "free" };
}

/**
 * Several accounts' limits as one: free when any account is free (the provider can still run), else
 * unknown when any account is, else limited until the earliest reset.
 */
export function combineLimits(limits: readonly ProviderLimit[]): ProviderLimit {
  if (limits.length === 0) return { state: "unknown", reason: "no usage reading" };
  if (limits.some(limit => limit.state === "free")) return { state: "free" };
  const unknown = limits.find(limit => limit.state === "unknown");
  if (unknown) return unknown;
  return { state: "limited", resetsAt: Math.min(...limits.map(limit => limit.state === "limited" ? limit.resetsAt : Infinity)) };
}

/**
 * Whether `provider` (a provider id) is held by a usage limit, from the usage every provider-usage
 * plugin reports, read from cache (no refresh).
 *
 * - With `machine`, only accounts on that host count. For an SDK host id, `exactHost` excludes
 *   names and labels that happen to match it. Without a machine, every account counts.
 * - Readings are grouped by account (its key, else the resource), and each account's newest one counts.
 * - Only general windows and, with `model`, that model's own windows count.
 * - Any failure or non-ok reading in scope, or none at all, is `unknown`: the caller fails open.
 *   Errors reading the list or the usage throw.
 */
export async function readProviderLimit(sdk: Sdk, z: Z, options: { provider: string; machine: string | null; exactHost?: boolean; model: string | null; signal: AbortSignal; now?: () => number }): Promise<ProviderLimit> {
  const { provider, machine, model, signal } = options;
  const { listSchema, getSchema } = usageSchemas(z);
  const methods = await sdk.plugins.experimental_discoverRpc({ method: LIST, signal });
  const pluginIds = [...new Set(methods.map(method => method.pluginId))];
  const listed = await Promise.all(pluginIds.map(async pluginId => {
    const { resources } = listSchema.parse(await sdk.plugins.callRpc({ pluginId, method: LIST, input: {}, outputSchema: listSchema, signal }));
    return resources.filter(resource => {
      if (resource.providerId.toLowerCase() !== provider.toLowerCase()) return false;
      if (machine === null) return true;
      return options.exactHost ? resource.scope?.kind === "host" && resource.scope.hostId === machine : onMachine(resource, machine);
    }).map(resource => ({ pluginId, resource }));
  }));
  const readings = await Promise.all(listed.flat().map(async ({ pluginId, resource }) => ({
    account: resource.accountKey ?? `resource:${pluginId}:${resource.id}`,
    reading: getSchema.parse(await sdk.plugins.callRpc({ pluginId, method: GET, input: { resourceId: resource.id, refresh: false }, outputSchema: getSchema, signal })),
  })));
  const where = `${provider}${machine ? ` on ${machine}` : ""}`;
  if (readings.length === 0) return { state: "unknown", reason: `no usage reported for ${where}` };
  const failed = readings.find(({ reading }) => reading.usage.status !== "ok");
  if (failed) return { state: "unknown", reason: `a usage reading for ${where} is ${failed.reading.usage.status}` };
  const newest = new Map<string, UsageReading>();
  for (const { account, reading } of readings) {
    const key = reading.accountKey ?? account;
    const kept = newest.get(key);
    if (!kept || (reading.observedAt ?? 0) > (kept.observedAt ?? 0)) newest.set(key, reading);
  }
  const now = (options.now ?? Date.now)();
  return combineLimits([...newest.values()].map(reading => windowsLimit((reading.usage.windows ?? []).filter(window => windowApplies(window, model)), now)));
}
