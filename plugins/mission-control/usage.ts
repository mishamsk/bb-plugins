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

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const ID_MASK = "[id]";
type Redact = (text: string) => string;

/**
 * A redactor for provider diagnostics: emails, the resource ids and account keys seen in this read,
 * and UUID-shaped account ids. Short values are left alone, so ordinary words are never replaced.
 */
export function redactor(identifiers: Iterable<string | null | undefined>): Redact {
  const known = [...new Set([...identifiers].filter((value): value is string => typeof value === "string" && value.length >= 6))]
    .sort((a, b) => b.length - a.length);
  return text => known.reduce((out, value) => out.split(value).join(ID_MASK), text).replace(EMAIL, EMAIL_MASK).replace(UUID, ID_MASK);
}

/**
 * A stable key for the page that does not expose what it is derived from. The salt is random per
 * installation, so a key cannot be matched against a guessed email or account key.
 */
const opaqueKey = (salt: string, key: string) => createHash("sha256").update(`${salt}\0${key}`).digest("hex").slice(0, 16);

const UNKNOWN_MACHINE = "unknown machine";
/** The machine's bb name: the resource's own, else bb's name for its host id. Never a resource id. */
const machineOf = (resource: Resource, hostNames: ReadonlyMap<string, string>) => resource.scope?.hostName
  ?? (resource.scope?.hostId ? hostNames.get(resource.scope.hostId) : undefined) ?? resource.scope?.label ?? null;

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

const isOk = (reading: Reading) => reading.result?.usage.status === "ok";
const messageOf = (reading: Reading, redact: Redact) => {
  const usage = reading.result?.usage;
  const message = reading.error ?? usage?.message ?? (usage ? STATUS_MESSAGE[usage.status] ?? null : null);
  return message === null ? null : redact(message);
};
const labelOf = (resource: Resource) => {
  const label = maskEmails(resource.label);
  return label === EMAIL_MASK ? maskEmails(resource.providerId) : label;
};

/**
 * A reading's account identity. The account read (GET) wins over the listed one (LIST); a GET key
 * that differs from the LIST key leaves the reading unidentified. A key known only from LIST is
 * `listed`: it is dropped later when the reading's email contradicts that key's card.
 */
type Identity = { key: string | null; listed: boolean; email: string | null; conflict: boolean };
function identityOf(reading: Reading, salt: string): Identity {
  const getKey = reading.result?.accountKey ?? null;
  const listKey = reading.resource.accountKey ?? null;
  const address = reading.result?.usage.accountEmail?.trim().toLowerCase();
  const email = address ? opaqueKey(salt, `email:${address}`) : null;
  if (getKey && listKey && getKey !== listKey) return { key: null, listed: false, email: null, conflict: true };
  return { key: getKey ?? listKey, listed: !getKey && Boolean(listKey), email, conflict: false };
}

type Card = { provider: string; emails: Set<string>; readings: Reading[] };

/**
 * Merge readings into one card per account. A reading joins a card only on an unambiguous
 * identity: the same account key, or, without a key, the same email when exactly one card has it.
 * A successful reading with an ambiguous identity gets its own card; a failed one becomes a
 * provider notice, never part of another account's card.
 */
export function mergeReadings(readings: readonly Reading[], salt: string, hostNames: ReadonlyMap<string, string> = new Map(), redact: Redact = maskEmails): Pick<ProviderUsage, "accounts" | "notices"> {
  const cards = new Map<string, Card>();
  const notices: ProviderUsage["notices"] = [];
  const machine = (reading: Reading) => maskEmails(machineOf(reading.resource, hostNames) ?? UNKNOWN_MACHINE);
  const add = (key: string, reading: Reading, identity: Identity) => {
    const card = cards.get(key) ?? { provider: reading.resource.providerId, emails: new Set<string>(), readings: [] };
    card.readings.push(reading);
    if (identity.email) card.emails.add(identity.email);
    cards.set(key, card);
  };
  const alone = (reading: Reading) => {
    if (isOk(reading)) add(`resource:${reading.pluginId}:${reading.resource.id}`, reading, { key: null, listed: false, email: null, conflict: false });
    else notices.push({ providerId: maskEmails(reading.resource.providerId), label: labelOf(reading.resource), machine: machine(reading), message: messageOf(reading, redact) });
  };
  const identified = readings.map(reading => ({ reading, identity: identityOf(reading, salt) }));
  const keyOf = (reading: Reading, identity: Identity) => `key:${reading.resource.providerId}:${identity.key}`;
  // Keys confirmed by the account read first, so a listed key is checked against their emails.
  for (const { reading, identity } of identified) if (identity.key && !identity.listed) add(keyOf(reading, identity), reading, identity);
  const unkeyed: typeof identified = [];
  for (const entry of identified) {
    const { reading, identity } = entry;
    if (identity.conflict) alone(reading);
    else if (identity.key && identity.listed) {
      const card = cards.get(keyOf(reading, identity));
      const contradicts = identity.email && card && card.emails.size > 0 && !card.emails.has(identity.email);
      if (contradicts) alone(reading);
      else add(keyOf(reading, identity), reading, identity);
    } else if (!identity.key) unkeyed.push(entry);
  }
  for (const { reading, identity } of unkeyed) {
    if (!identity.email) { alone(reading); continue; }
    const matches = [...cards].filter(([, card]) => card.provider === reading.resource.providerId && card.emails.has(identity.email!));
    if (matches.length === 1) add(matches[0]![0], reading, identity);
    else if (matches.length === 0) add(`email:${reading.resource.providerId}:${identity.email}`, reading, identity);
    else alone(reading);
  }

  const seen = new Map<string, number>();
  const accounts = [...cards].map(([key, { readings: group }]): UsageAccount => {
    const best = [...group].sort((a, b) => score(b) - score(a))[0]!;
    const usage = best.result?.usage;
    const base = labelOf(best.resource);
    // Several accounts of one provider are told apart by number, never by an identifier.
    const index = (seen.get(base) ?? 0) + 1;
    seen.set(base, index);
    return {
      key: opaqueKey(salt, key),
      providerId: maskEmails(best.resource.providerId),
      label: index > 1 ? `${base} · account ${index}` : base,
      planLabel: usage?.planLabel ? maskEmails(usage.planLabel) : null,
      status: usage?.status ?? "error",
      message: messageOf(best, redact),
      windows: usage?.status === "ok" ? (usage.windows ?? []).map(window => ({
        // Provider-supplied ids are hashed and other strings masked: none may carry an email.
        id: opaqueKey(salt, window.id), label: maskEmails(window.label), kind: maskEmails(window.kind),
        usedPercent: window.usedPercent ?? null, resetsAt: window.resetsAt ?? null,
      })) : [],
      machines: [...new Set(group.map(machine))],
      // Every failed machine with its own diagnostic, on a successful card and a failed one alike.
      failures: group.filter(reading => !isOk(reading)).map(reading => ({ machine: machine(reading), message: messageOf(reading, redact) })),
      observedAt: best.result?.observedAt ?? null,
    };
  });
  return { accounts, notices };
}

/** Rank readings: a successful one first, then the most recently observed. */
function score(reading: Reading): number {
  const ok = reading.result?.usage.status === "ok" ? 1e15 : 0;
  return ok + (reading.result?.observedAt ?? 0);
}

/** Read every account, on the configured machines, from each plugin that publishes the provider-usage contract. */
export async function readProviderUsage(sdk: Sdk, options: { refresh: boolean; signal: AbortSignal; machines: readonly UsageMachine[]; salt: string }): Promise<ProviderUsage> {
  const { refresh, signal, machines, salt } = options;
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
  const redact = redactor(readings.flatMap(({ resource, result }) => [resource.id, resource.accountKey, result?.accountKey]));
  const merged = mergeReadings(readings, salt, await hostNamesFor(sdk, selected.map(({ resource }) => resource)), redact);
  return { ...merged, errors: errors.map(redact), filteredOut: all.length - selected.length, fetchedAt: Date.now() };
}

/** bb's names for hosts that resources name only by id; empty when bb cannot be asked. */
async function hostNamesFor(sdk: Sdk, resources: readonly Resource[]): Promise<Map<string, string>> {
  if (!resources.some(resource => resource.scope?.hostId && !resource.scope.hostName)) return new Map();
  try {
    const hosts = await sdk.hosts.list() as { id: string; name?: string | null }[];
    return new Map(hosts.filter(host => host.name).map(host => [host.id, host.name!]));
  } catch {
    return new Map();
  }
}
