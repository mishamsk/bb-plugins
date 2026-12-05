import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ProviderUsage, UsageAccount } from "./contract.ts";
import { mapLimit } from "./exec.ts";

type Sdk = BbPluginApi["sdk"];

const LIST = "provider-usage.v1.listResources";
const GET = "provider-usage.v1.getResource";

const resourceSchema = z.object({
  id: z.string(),
  accountKey: z.string().nullish(),
  providerId: z.string(),
  label: z.string(),
  scope: z.object({ kind: z.string(), hostName: z.string().nullish(), label: z.string().nullish() }).loose().nullish(),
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
    message: z.string().nullish(),
    windows: z.array(windowSchema).nullish(),
  }).loose(),
}).loose();

type Resource = z.infer<typeof resourceSchema>;
type Reading = { pluginId: string; resource: Resource; result: z.infer<typeof getSchema> | null; error: string | null };

const STATUS_MESSAGE: Record<string, string> = {
  unauthenticated: "Signed out",
  expired: "Sign-in expired",
  not_installed: "Not installed",
};

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+/gu;
const EMAIL_MASK = "[email]";

/** Providers may put an account's email in labels and messages; the page never shows one. */
export function maskEmails(text: string): string {
  return text.replace(EMAIL, EMAIL_MASK);
}

/** A stable key for the page that does not expose the provider's account key. */
const opaqueKey = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);

const machineOf = (resource: Resource) => resource.scope?.hostName ?? resource.scope?.label ?? null;

/** Merge readings of the same account: the freshest reading wins and every machine is listed. */
export function mergeReadings(readings: readonly Reading[]): UsageAccount[] {
  const groups = new Map<string, Reading[]>();
  for (const reading of readings) {
    const accountKey = reading.result?.accountKey ?? reading.resource.accountKey;
    const key = accountKey ? `${reading.resource.providerId}:${accountKey}` : `${reading.pluginId}:${reading.resource.id}`;
    groups.set(key, [...groups.get(key) ?? [], reading]);
  }
  return [...groups].map(([key, group]) => {
    const ranked = [...group].sort((a, b) => score(b) - score(a));
    const best = ranked[0]!;
    const usage = best.result?.usage;
    const machines = [...new Set(group.map(reading => machineOf(reading.resource)).filter((name): name is string => Boolean(name)).map(maskEmails))];
    const label = maskEmails(best.resource.label);
    const message = best.error ?? usage?.message ?? (usage ? STATUS_MESSAGE[usage.status] ?? null : null);
    return {
      key: opaqueKey(key),
      providerId: maskEmails(best.resource.providerId),
      label: label === EMAIL_MASK ? maskEmails(best.resource.providerId) : label,
      planLabel: usage?.planLabel ? maskEmails(usage.planLabel) : null,
      status: usage?.status ?? "error",
      message: message === null ? null : maskEmails(message),
      windows: usage?.status === "ok" ? (usage.windows ?? []).map(window => ({
        // Provider-supplied ids are hashed and other strings masked: none may carry an email.
        id: opaqueKey(window.id), label: maskEmails(window.label), kind: maskEmails(window.kind),
        usedPercent: window.usedPercent ?? null, resetsAt: window.resetsAt ?? null,
      })) : [],
      machines,
      observedAt: best.result?.observedAt ?? null,
    };
  });
}

/** Rank readings: a successful one first, then the most recently observed. */
function score(reading: Reading): number {
  const ok = reading.result?.usage.status === "ok" ? 1e15 : 0;
  return ok + (reading.result?.observedAt ?? 0);
}

/** Read every account from each plugin that publishes the provider-usage contract. */
export async function readProviderUsage(sdk: Sdk, refresh: boolean, signal: AbortSignal): Promise<ProviderUsage> {
  const errors: string[] = [];
  const methods = await sdk.plugins.experimental_discoverRpc({ method: LIST, signal });
  const pluginIds = [...new Set(methods.map(method => method.pluginId))];
  const listed = await mapLimit(pluginIds, 4, async pluginId => {
    try {
      const { resources } = await sdk.plugins.callRpc({ pluginId, method: LIST, input: {}, outputSchema: listSchema, signal });
      return resources.map(resource => ({ pluginId, resource }));
    } catch (error) {
      errors.push(maskEmails(`${pluginId}: ${error instanceof Error ? error.message : String(error)}`));
      return [];
    }
  });
  const readings = await mapLimit(listed.flat(), 6, async ({ pluginId, resource }): Promise<Reading> => {
    try {
      const result = await sdk.plugins.callRpc({ pluginId, method: GET, input: { resourceId: resource.id, refresh }, outputSchema: getSchema, signal });
      return { pluginId, resource, result, error: null };
    } catch (error) {
      return { pluginId, resource, result: null, error: error instanceof Error ? error.message : String(error) };
    }
  });
  return { accounts: mergeReadings(readings), errors, fetchedAt: Date.now() };
}
