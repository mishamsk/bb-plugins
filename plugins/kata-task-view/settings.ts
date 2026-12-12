import { z } from "zod";
import { parseEnv } from "./exec.ts";
import { isValidActor, type KataSettings } from "./kata.ts";

const envSchema = z.string().refine(value => {
  try { parseEnv(value); return true; } catch { return false; }
}, "Use KEY=VALUE entries separated by ;");

/** KATA_SERVER forms kata accepts: an http(s) URL, `unix:///absolute/path`, or `host:port`. */
const serverSchema = z.string().refine(value => !value.trim() || /^(https?:\/\/\S+|unix:\/\/\/\S+|[\w.-]+:\d+)$/.test(value.trim()),
  "Use an http(s):// URL, unix:///absolute/path/to/socket or host:port");

/** An actor name kata accepts as `--as`; it never starts with a dash. */
/** Kata's own actor rule: anything but blank or the reserved "bootstrap" (and not starting with "-"). */
const actorSchema = z.string().refine(value => !value.trim() || isValidActor(value.trim()), "Use a Kata actor: not \"bootstrap\", and not starting with \"-\"");

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const text = (label: string, description: string) => ({ type: "string" as const, label, description, default: "" });

/** Setting descriptors. Every user-specific value defaults to empty; a feature without its settings hides itself. */
export const settingsDescriptors = {
  kataExecutable: { type: "string", label: "Kata executable", description: "Path to kata. The bb server's PATH may not include your version manager.", default: "kata" },
  kataServer: { ...text("Kata server", "Kata daemon address for KATA_SERVER: an https:// URL, or unix:///absolute/path for a local socket. Required, so kata never starts or picks a local daemon on its own."), experimental_schema: serverSchema },
  kataAuthToken: { type: "string", label: "Kata auth token", description: "Sets KATA_AUTH_TOKEN for kata when set.", secret: true },
  kataEnv: { type: "string", label: "Kata environment", description: "Extra KEY=VALUE entries for kata's environment, separated by ;. Secret: it can hold credentials.", secret: true, experimental_schema: envSchema },
  kataTimeoutSeconds: { type: "number", label: "Kata timeout (seconds)", description: "Time limit for each kata call.", default: 20, experimental_schema: int(5, 120) },
  cacheSeconds: { type: "number", label: "Cache (seconds)", description: "How long Kata data is cached.", default: 60, experimental_schema: int(5, 3600) },

  excludedProjects: text("Excluded projects", "Comma-separated Kata projects whose items are never shown as rows. Their items can still name a row's parent or initiative."),
  excludedLabels: text("Excluded labels", "Comma-separated labels; items with any of them are always hidden."),
  initiativeProject: text("Initiative project", "Project that holds your initiatives. By initiative needs it."),
  initiativeLabel: text("Initiative label", "Label that marks initiatives; leave empty to take every item in the lanes."),
  laneKey: text("Lane key", "Metadata key for an initiative's lane. By initiative needs it."),
  initiativeLaneValues: text("Initiative lanes", "Comma-separated lane values whose initiatives By initiative shows, in order, such as the Now and Next values."),
  threadKey: text("Thread key", "Metadata key holding the bb thread id that coordinates an initiative."),
  attentionKey: text("Attention key", "Metadata key that flags an item as needing attention. Blocked, Comment and Resolve need it."),
  attentionValues: text("Attention values", "Comma-separated attention values that count as blocked."),
  attentionMessageKey: text("Attention message key", "Metadata key with the attention reason."),
  somedayKey: text("Someday key", "Metadata key that parks an item; parked items are hidden unless you show them."),
  recentDays: { type: "number", label: "Recent window (days)", description: "How far back Recent and the closed toggle look.", default: 7, experimental_schema: int(1, 30) },
  decisionLabel: { type: "string", label: "Decision label", description: "Label that marks decision cards in the initiative project. The Decisions tab lists them even when that project is excluded. Empty turns Decisions off.", default: "decision" },
  decisionNotifyThread: { ...text("Decision notify thread", "bb thread id told when you answer a decision card with Reply, such as the thread that routes your decisions. Empty: nobody is told; the reply stays on the card."), experimental_schema: z.string().refine(value => /^[A-Za-z0-9_-]*$/.test(value.trim()), "Use a bb thread id such as thr_abc123") },
  decisionNotifyProvider: { ...text("Decision notify provider", "Provider whose usage limit holds the Reply notice, by provider id such as claude-code: while its five-hour or weekly window is full (100%), the notice is queued on the decision thread until 2 minutes after the reset. provider:machine reads only that machine's accounts (a bb machine id or name); provider:machine:model, or provider::model, also counts that model's own windows (such as opus), which are ignored otherwise. Empty sends the notice right away, as does usage that cannot be read."), experimental_schema: z.string().refine(value => !value.trim() || parseProviderTarget(value) !== null, "Use a provider id such as claude-code, optionally with :machine and :model") },
  decisionFileHost: text("Decision file host", "bb host id that file links on decision cards open on when a link names none. Empty shows such paths as text to copy."),
  writeActor: { ...text("Write actor", "Kata actor that comments and resolves are posted as (--as). Empty keeps the page read-only. When the Kata token carries an identity, it must be this actor, or writes stay off."), experimental_schema: actorSchema },
} as const;

export type RawSettings = { [Key in keyof typeof settingsDescriptors]?: string | number | boolean | undefined };

export type Config = KataSettings & {
  cacheMs: number;
  excludedProjects: string[];
  excludedLabels: string[];
  initiativeProject: string;
  initiativeLabel: string;
  laneKey: string;
  laneValues: string[];
  threadKey: string;
  attentionValues: string[];
  somedayKey: string;
  recentDays: number;
  decisionLabel: string;
  decisionNotifyThread: string;
  /** The provider whose usage limit holds the Reply notice; null sends it right away. */
  decisionNotifyProvider: ProviderTarget | null;
  decisionFileHost: string;
};

const str = (value: unknown, fallback = "") => typeof value === "string" ? value.trim() : fallback;
const num = (value: unknown, fallback: number) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
export const commaList = (value: unknown) => [...new Set(str(value).split(",").map(item => item.trim()).filter(Boolean))];

/** Parse stored settings into typed config. An invalid environment falls back to empty. */
export function parseConfig(raw: RawSettings): Config {
  let env: Record<string, string> = {};
  try { env = parseEnv(str(raw.kataEnv)); } catch { env = {}; }
  const actor = str(raw.writeActor);
  return {
    kata: {
      executable: str(raw.kataExecutable) || "kata",
      server: str(raw.kataServer),
      authToken: str(raw.kataAuthToken) || null,
      env,
      timeoutMs: num(raw.kataTimeoutSeconds, 20) * 1000,
    },
    cacheMs: num(raw.cacheSeconds, 60) * 1000,
    excludedProjects: commaList(raw.excludedProjects),
    excludedLabels: commaList(raw.excludedLabels),
    initiativeProject: str(raw.initiativeProject),
    initiativeLabel: str(raw.initiativeLabel),
    laneKey: str(raw.laneKey),
    laneValues: commaList(raw.initiativeLaneValues),
    threadKey: str(raw.threadKey),
    attentionKey: str(raw.attentionKey),
    attentionValues: commaList(raw.attentionValues),
    attentionMessageKey: str(raw.attentionMessageKey),
    somedayKey: str(raw.somedayKey),
    recentDays: Math.min(30, Math.max(1, Math.round(num(raw.recentDays, 7)))),
    decisionLabel: str(raw.decisionLabel, "decision"),
    decisionNotifyThread: /^[A-Za-z0-9_-]+$/.test(str(raw.decisionNotifyThread)) ? str(raw.decisionNotifyThread) : "",
    decisionNotifyProvider: parseProviderTarget(raw.decisionNotifyProvider),
    decisionFileHost: str(raw.decisionFileHost),
    writeActor: isValidActor(actor) ? actor : "",
  };
}

/**
 * A provider to watch for usage limits, optionally the one machine whose usage counts, and the
 * model whose own windows count too (all lowercase).
 */
export type ProviderTarget = { provider: string; machine: string | null; model: string | null };

/**
 * Parse `provider`, `provider:machine`, `provider:machine:model` or `provider::model`; blank or
 * malformed is null (not watched).
 */
export function parseProviderTarget(value: unknown): ProviderTarget | null {
  const [provider = "", machine, model, ...rest] = str(value).split(":").map(part => part.trim().toLowerCase());
  if (!/^[a-z0-9._-]+$/.test(provider) || rest.length > 0) return null;
  if (machine === "" && model === undefined) return null;
  if (model === "") return null;
  return { provider, machine: machine || null, model: model ?? null };
}

/** Settings the page cannot work without. */
export function missingSettings(config: Config): string[] {
  return config.kata.server ? [] : ["kataServer"];
}

/** Settings By initiative cannot work without. */
export function missingInitiativeSettings(config: Config): string[] {
  return ([["initiativeProject", config.initiativeProject], ["laneKey", config.laneKey], ["initiativeLaneValues", config.laneValues.join(",")]] as const)
    .filter(([, value]) => !value).map(([key]) => key);
}

/** Settings Decisions cannot work without: cards live in the initiative project under a label. */
export function missingDecisionSettings(config: Config): string[] {
  return ([["initiativeProject", config.initiativeProject], ["decisionLabel", config.decisionLabel]] as const)
    .filter(([, value]) => !value).map(([key]) => key);
}

/**
 * Comment and Resolve need the actor they post as and the attention keys they answer and clear.
 * The server also checks that Kata would record them as that actor (see the detail's writer).
 */
export const writesEnabled = (config: Config) => Boolean(config.writeActor && config.attentionKey && config.attentionValues.length > 0);
