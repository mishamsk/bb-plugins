import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ProviderUsage, UsageAccount } from "./contract.ts";
import { mapLimit } from "./exec.ts";
import type { UsageMachine } from "./settings.ts";

type Sdk = BbPluginApi["sdk"];

const LIST = "provider-usage.v1.listResources";
const GET = "provider-usage.v1.getResource";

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

/**
 * Whether usage is read for `resource`. Entries for its provider win over entries for every
 * provider; with neither, every machine is read. Resources not scoped to a host always are.
 */
export function usageMachineAllowed(resource: Resource, machines: readonly UsageMachine[]): boolean {
  if (resource.scope?.kind !== "host") return true;
  const provider = resource.providerId.toLowerCase();
  const own = machines.filter(entry => entry.provider === provider);
  const applicable = own.length > 0 ? own : machines.filter(entry => entry.provider === null);
  if (applicable.length === 0) return true;
  return applicable.some(entry => machineMatches(resource, entry));
}

const machineMatches = (resource: Resource, entry: UsageMachine) => entry.valid && resource.scope?.kind === "host"
  && (entry.provider === null || entry.provider === resource.providerId.toLowerCase())
  && [resource.scope.hostId, resource.scope.hostName, resource.scope.label].some(name => name?.toLowerCase() === entry.machine);

/** usageMachines entries that are invalid or match no listed machine, as messages for the page. */
function unmatchedEntries(resources: readonly Resource[], machines: readonly UsageMachine[]): string[] {
  return machines.filter(entry => !resources.some(resource => machineMatches(resource, entry)))
    .map(entry => maskEmails(entry.valid ? `usageMachines: "${entry.raw}" matches no machine` : `usageMachines: "${entry.raw}" is not valid`));
}

const accountKeyOf = (reading: Reading) => reading.result?.accountKey ?? reading.resource.accountKey ?? null;
/** The account email, hashed: used only to match readings and never returned. */
const emailOf = (reading: Reading) => {
  const email = reading.result?.usage.accountEmail?.trim().toLowerCase();
  return email ? opaqueKey(`email:${email}`) : null;
};
const isOk = (reading: Reading) => reading.result?.usage.status === "ok";
const machineName = (reading: Reading) => maskEmails(machineOf(reading.resource) ?? reading.resource.id);
const messageOf = (reading: Reading) => {
  const usage = reading.result?.usage;
  const message = reading.error ?? usage?.message ?? (usage ? STATUS_MESSAGE[usage.status] ?? null : null);
  return message === null ? null : maskEmails(message);
};
const labelOf = (resource: Resource) => {
  const label = maskEmails(resource.label);
  return label === EMAIL_MASK ? maskEmails(resource.providerId) : label;
};

/**
 * Merge readings into one card per account. Readings join a card only on a confirmed identity:
 * the same account key, or else the same account email. The best reading wins, every machine is
 * listed, and machines whose reading failed are noted on a successful card. A failed reading with
 * no identity becomes a provider notice, never part of another account's card.
 */
export function mergeReadings(readings: readonly Reading[]): Pick<ProviderUsage, "accounts" | "notices"> {
  const cards = new Map<string, { provider: string; emails: Set<string>; readings: Reading[] }>();
  const add = (key: string, reading: Reading) => {
    const card = cards.get(key) ?? { provider: reading.resource.providerId, emails: new Set<string>(), readings: [] };
    card.readings.push(reading);
    const email = emailOf(reading);
    if (email) card.emails.add(email);
    cards.set(key, card);
  };
  const notices: ProviderUsage["notices"] = [];
  const keyed = readings.filter(reading => accountKeyOf(reading));
  for (const reading of keyed) add(`${reading.resource.providerId}:${accountKeyOf(reading)}`, reading);
  for (const reading of readings.filter(reading => !accountKeyOf(reading))) {
    const provider = reading.resource.providerId;
    const email = emailOf(reading);
    if (email) {
      const matches = [...cards].filter(([, card]) => card.provider === provider && card.emails.has(email));
      // An email shared by several accounts (say, personal and team) does not say which one this is.
      if (matches.length === 1) add(matches[0]![0], reading);
      else if (matches.length === 0) add(`${provider}:${email}`, reading);
      else notices.push(noticeOf(reading));
    } else if (isOk(reading)) add(`${reading.pluginId}:${reading.resource.id}`, reading);
    else notices.push(noticeOf(reading));
  }
  const accounts = [...cards].map(([key, { readings: group }]): UsageAccount => {
    const best = [...group].sort((a, b) => score(b) - score(a))[0]!;
    const usage = best.result?.usage;
    return {
      key: opaqueKey(key),
      providerId: maskEmails(best.resource.providerId),
      label: labelOf(best.resource),
      planLabel: usage?.planLabel ? maskEmails(usage.planLabel) : null,
      status: usage?.status ?? "error",
      message: messageOf(best),
      windows: usage?.status === "ok" ? (usage.windows ?? []).map(window => ({
        // Provider-supplied ids are hashed and other strings masked: none may carry an email.
        id: opaqueKey(window.id), label: maskEmails(window.label), kind: maskEmails(window.kind),
        usedPercent: window.usedPercent ?? null, resetsAt: window.resetsAt ?? null,
      })) : [],
      machines: [...new Set(group.map(reading => machineOf(reading.resource)).filter((name): name is string => Boolean(name)).map(maskEmails))],
      // Only noted beside a successful reading; a failed card already says it failed.
      failures: isOk(best) ? group.filter(reading => !isOk(reading)).map(reading => ({ machine: machineName(reading), message: messageOf(reading) })) : [],
      observedAt: best.result?.observedAt ?? null,
    };
  });
  return { accounts, notices };
}

function noticeOf(reading: Reading): ProviderUsage["notices"][number] {
  return { providerId: maskEmails(reading.resource.providerId), label: labelOf(reading.resource), machine: machineName(reading), message: messageOf(reading) };
}

/** Rank readings: a successful one first, then the most recently observed. */
function score(reading: Reading): number {
  const ok = reading.result?.usage.status === "ok" ? 1e15 : 0;
  return ok + (reading.result?.observedAt ?? 0);
}

/** Read every account, on the configured machines, from each plugin that publishes the provider-usage contract. */
export async function readProviderUsage(sdk: Sdk, refresh: boolean, signal: AbortSignal, machines: readonly UsageMachine[] = []): Promise<ProviderUsage> {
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
  const all = listed.flat();
  const selected = all.filter(({ resource }) => usageMachineAllowed(resource, machines));
  errors.push(...unmatchedEntries(all.map(({ resource }) => resource), machines));
  const readings = await mapLimit(selected, 6, async ({ pluginId, resource }): Promise<Reading> => {
    try {
      const result = await sdk.plugins.callRpc({ pluginId, method: GET, input: { resourceId: resource.id, refresh }, outputSchema: getSchema, signal });
      return { pluginId, resource, result, error: null };
    } catch (error) {
      return { pluginId, resource, result: null, error: error instanceof Error ? error.message : String(error) };
    }
  });
  return { ...mergeReadings(readings), errors, filteredOut: all.length - selected.length, fetchedAt: Date.now() };
}
