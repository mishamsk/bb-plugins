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
 * plugin reports, read from cache (no refresh). With `machine`, only that machine's host-scoped
 * resources are read; resources not scoped to a host always are. Only successful readings count:
 * none at all is `unknown`. Errors reading the list or the usage throw.
 */
export async function readProviderLimit(sdk: Sdk, z: Z, options: { provider: string; machine: string | null; signal: AbortSignal; now?: () => number }): Promise<ProviderLimit> {
  const { provider, machine, signal } = options;
  const { listSchema, getSchema } = usageSchemas(z);
  const methods = await sdk.plugins.experimental_discoverRpc({ method: LIST, signal });
  const pluginIds = [...new Set(methods.map(method => method.pluginId))];
  const listed = await Promise.all(pluginIds.map(async pluginId => {
    const { resources } = listSchema.parse(await sdk.plugins.callRpc({ pluginId, method: LIST, input: {}, outputSchema: listSchema, signal }));
    return resources.filter(resource => resource.providerId.toLowerCase() === provider.toLowerCase()
      && (machine === null || resource.scope?.kind !== "host" || onMachine(resource, machine))).map(resource => ({ pluginId, resource }));
  }));
  const readings = await Promise.all(listed.flat().map(async ({ pluginId, resource }) =>
    getSchema.parse(await sdk.plugins.callRpc({ pluginId, method: GET, input: { resourceId: resource.id, refresh: false }, outputSchema: getSchema, signal }))));
  const now = (options.now ?? Date.now)();
  const ok = readings.filter(reading => reading.usage.status === "ok");
  if (ok.length === 0) return { state: "unknown", reason: readings.length === 0 ? `no usage reported for ${provider}${machine ? ` on ${machine}` : ""}` : `no successful usage reading for ${provider}` };
  return combineLimits(ok.map(reading => windowsLimit(reading.usage.windows ?? [], now)));
}
