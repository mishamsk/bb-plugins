import { DEFAULT_LABELS } from "bb-initiative-rollup/index.ts";
import { z } from "zod";
import { parseEnv } from "./exec.ts";

export const diskMachineSchema = z.object({
  label: z.string().trim().min(1),
  rexHost: z.string().trim().min(1),
  mounts: z.array(z.string().min(1)).optional(),
}).strict();
export type DiskMachine = z.infer<typeof diskMachineSchema>;

const envSchema = z.string().refine(value => {
  try { parseEnv(value); return true; } catch { return false; }
}, "Use KEY=VALUE entries separated by ;");

const machineListSchema = z.array(diskMachineSchema)
  .refine(machines => new Set(machines.map(machine => machine.label)).size === machines.length, "Each label must be unique");

const machinesSchema = z.string().refine(value => {
  try { return machineListSchema.safeParse(JSON.parse(value || "[]")).success; } catch { return false; }
}, 'Use a JSON list with unique labels, such as [{"label":"Laptop","rexHost":"laptop"}]');

const usageMachinesSchema = z.string().refine(value => parseUsageMachines(value).every(entry => entry.valid),
  "Use machine ids or names, or provider:machine, separated by commas");

/** KATA_SERVER forms kata accepts: an http(s) URL, `unix:///absolute/path`, or `host:port`. */
const serverSchema = z.string().refine(value => !value.trim() || /^(https?:\/\/\S+|unix:\/\/\/\S+|[\w.-]+:\d+)$/.test(value.trim()),
  "Use an http(s):// URL, unix:///absolute/path/to/socket or host:port");

const seconds = (min: number, max: number) => z.number().int().min(min).max(max);
const refreshSecondsSchema = seconds(15, 3600);
const DEFAULT_REFRESH_SECONDS = 300;
const text = (label: string, description: string) => ({ type: "string" as const, label, description, default: "" });

/** Setting descriptors. Every user-specific value defaults to empty; a feature without its settings hides itself. */
export const settingsDescriptors = {
  kataExecutable: { type: "string", label: "Kata executable", description: "Path to kata. The bb server's PATH may not include your version manager.", default: "kata" },
  kataServer: { ...text("Kata server", "Kata daemon address for KATA_SERVER: an https:// URL, or unix:///absolute/path for a local socket. Required, so kata never starts or picks a local daemon on its own."), experimental_schema: serverSchema },
  kataAuthToken: { type: "string", label: "Kata auth token", description: "Sets KATA_AUTH_TOKEN for kata when set.", secret: true },
  kataEnv: { type: "string", label: "Kata environment", description: "Extra KEY=VALUE entries for kata's environment, separated by ;. Secret: it can hold credentials.", secret: true, experimental_schema: envSchema },
  kataTimeoutSeconds: { type: "number", label: "Kata timeout (seconds)", description: "Time limit for each kata call.", default: 20, experimental_schema: seconds(5, 120) },

  initiativeLabel: { ...text("Initiative label", "Label identifying initiative roots in any Kata project. Required."), default: DEFAULT_LABELS.initiative },
  reviewLabel: { ...text("Review label", "Review rounds grouped under a delivery."), default: DEFAULT_LABELS.review },
  fixLabel: { ...text("Fix label", "Review fixes grouped under a delivery."), default: DEFAULT_LABELS.fix },
  targetKey: { ...text("Target repository key", "Metadata key for the target bb project."), default: "bb.project" },
  excludedLabels: text("Excluded labels", "Comma-separated labels; exclude these items and their descendants."),
  laneKey: text("Lane key", "Metadata key for the lane. Required."),
  laneNowValue: text("Now lane value", "Lane value for Now. Required."),
  laneNextValue: text("Next lane value", "Lane value for Next."),
  rankKey: text("Rank key", "Metadata key to sort by, ascending; items without a rank go last."),
  stageKey: text("Stage key", "Metadata key for the stage."),
  appetiteKey: text("Appetite key", "Metadata key for the appetite (S, M or L)."),
  hillKey: text("Hill key", "Metadata key for the hill position."),
  hillUphillValue: text("Uphill value", "Hill value shown as uphill."),
  hillDownhillValue: text("Downhill value", "Hill value shown as downhill."),
  threadKey: text("Thread key", "Metadata key holding the initiative lead’s or delivery owner’s bb thread ID. Decision replies use the Kata task view's thread key on the card itself."),
  inactiveHours: { type: "number", label: "Inactive threads (hours)", description: "Show Now leads and delivery owners inactive longer than this.", default: 48, experimental_schema: z.number().int().positive() },
  attentionKey: text("Attention key", "Metadata key that flags an item as needing attention."),
  attentionValues: text("Attention values", "Comma-separated flags. needs-human requests input. Other values indicate a stall."),
  attentionMessageKey: text("Attention message key", "Metadata key with the reason text."),
  decisionLabel: { ...text("Decision label", "One ticket per question in any Kata project."), default: DEFAULT_LABELS.decision },
  ideaLabel: text("Idea label", "Label for ideas, for the triage counter."),
  triageStageValue: text("Triage stage value", "Stage value of ideas waiting for triage."),
  decayKey: text("Decay key", "Metadata key set on decay candidates."),

  ghExecutable: { type: "string", label: "gh executable", description: "Path to the GitHub CLI on the bb server, logged in with gh auth login. A bare name is looked up on PATH, then in Homebrew's locations. Empty turns pull requests off.", default: "gh" },
  prLimit: { type: "number", label: "Pull requests", description: "Total rows across Active and Merged.", default: 10, experimental_schema: z.number().int().positive() },
  prMaxAgeDays: { type: "number", label: "Pull request age (days)", description: "Rolling window for updates and merges.", default: 7, experimental_schema: z.number().int().positive() },

  usageMachines: { ...text("Usage machines", "Comma-separated bb machines to read provider usage from, by id or name. Prefix an entry with a provider id, as in claude-code:<machine>, to limit only that provider. Empty reads every machine."), experimental_schema: usageMachinesSchema },

  cacheSeconds: { type: "number", label: "Cache (seconds)", description: "How long Kata, GitHub, bb and usage data are cached.", default: 60, experimental_schema: seconds(5, 3600) },
  refreshSeconds: { type: "number", label: "Background refresh (seconds)", description: "How often the bb server reads the board from Kata for the navigation badge, also while the page is closed. A refresh still running when the next is due drops the new one.", default: DEFAULT_REFRESH_SECONDS, experimental_schema: refreshSecondsSchema },
  rexExecutable: { type: "string", label: "Rex executable", description: "Path to rex. A bare name is looked up on PATH, then in Rex's usual install locations.", default: "rex" },
  rexEnv: { type: "string", label: "Rex environment", description: "Extra KEY=VALUE entries for rex's environment, separated by ;, such as the REX_HOME your shell sets. Secret: it can hold credentials.", secret: true, experimental_schema: envSchema },
  diskMachines: { type: "string", label: "Disk machines", description: 'JSON list of {"label", "rexHost", "mounts"?}. The label is shown; rexHost is the rex host label.', default: "[]", experimental_multiline: true, experimental_schema: machinesSchema },
  dyskCommand: { type: "string", label: "dysk command", description: "Command run on each host through rex; the login-shell PATH applies.", default: "dysk" },
  diskTimeoutSeconds: { type: "number", label: "Disk timeout (seconds)", description: "Time limit for each machine's collection.", default: 20, experimental_schema: seconds(5, 120) },
  diskCacheMinutes: { type: "number", label: "Disk cache (minutes)", description: "How long disk results are cached.", default: 30, experimental_schema: seconds(1, 1440) },
} as const;

export type RawSettings = { [Key in keyof typeof settingsDescriptors]?: string | number | boolean | undefined };

export type Config = {
  kata: {
    executable: string; server: string; authToken: string | null;
    env: Record<string, string>; timeoutMs: number;
  };
  targetKey: string; reviewLabel: string; fixLabel: string;
  initiativeLabel: string;
  excludedLabels: string[];
  laneKey: string; laneNowValue: string; laneNextValue: string;
  rankKey: string; stageKey: string; appetiteKey: string;
  hillKey: string; hillUphillValue: string; hillDownhillValue: string;
  threadKey: string;
  inactiveHours: number;
  attentionKey: string; attentionValues: string[]; attentionMessageKey: string;
  decisionLabel: string;
  ideaLabel: string; triageStageValue: string; decayKey: string;
  /** `executable` is empty when pull requests are off. */
  prs: { executable: string; limit: number; days: number };
  cacheMs: number;
  /** Time between background refreshes of the board. */
  refreshMs: number;
  /** Machines usage is read from; an empty list reads every machine. */
  usageMachines: UsageMachine[];
  disk: { rexExecutable: string; rexEnv: Record<string, string>; machines: DiskMachine[]; dyskCommand: string; timeoutMs: number; cacheMs: number };
};

const str = (value: unknown, fallback = "") => typeof value === "string" ? value.trim() : fallback;
const positive = (value: unknown, fallback: number) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
const num = (value: unknown, fallback: number) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
export const commaList = (value: unknown) => str(value).split(",").map(item => item.trim()).filter(Boolean);

/** Parse stored settings into typed config. Invalid multi-line values fall back to empty. */
export function parseConfig(raw: RawSettings): Config {
  const envLines = (value: unknown) => { try { return parseEnv(str(value)); } catch { return {}; } };
  const env = envLines(raw.kataEnv);
  let machines: DiskMachine[] = [];
  try { machines = machineListSchema.parse(JSON.parse(str(raw.diskMachines) || "[]")); } catch { machines = []; }
  return {
    kata: {
      executable: str(raw.kataExecutable) || "kata",
      server: str(raw.kataServer),
      authToken: str(raw.kataAuthToken) || null,
      env,
      timeoutMs: num(raw.kataTimeoutSeconds, 20) * 1000,
    },
    targetKey: str(raw.targetKey, "bb.project"),
    reviewLabel: str(raw.reviewLabel, DEFAULT_LABELS.review), fixLabel: str(raw.fixLabel, DEFAULT_LABELS.fix),
    initiativeLabel: str(raw.initiativeLabel, DEFAULT_LABELS.initiative),
    excludedLabels: commaList(raw.excludedLabels),
    laneKey: str(raw.laneKey), laneNowValue: str(raw.laneNowValue), laneNextValue: str(raw.laneNextValue),
    rankKey: str(raw.rankKey), stageKey: str(raw.stageKey), appetiteKey: str(raw.appetiteKey),
    hillKey: str(raw.hillKey), hillUphillValue: str(raw.hillUphillValue), hillDownhillValue: str(raw.hillDownhillValue),
    threadKey: str(raw.threadKey),
    inactiveHours: positive(raw.inactiveHours, 48),
    attentionKey: str(raw.attentionKey), attentionValues: commaList(raw.attentionValues), attentionMessageKey: str(raw.attentionMessageKey),
    decisionLabel: str(raw.decisionLabel, DEFAULT_LABELS.decision),
    ideaLabel: str(raw.ideaLabel), triageStageValue: str(raw.triageStageValue), decayKey: str(raw.decayKey),
    prs: {
      executable: str(raw.ghExecutable, "gh"),
      limit: positive(raw.prLimit, 10), days: positive(raw.prMaxAgeDays, 7),
    },
    cacheMs: num(raw.cacheSeconds, 60) * 1000,
    refreshMs: refreshSecondsSchema.catch(DEFAULT_REFRESH_SECONDS).parse(raw.refreshSeconds) * 1000,
    usageMachines: parseUsageMachines(raw.usageMachines),
    disk: {
      rexExecutable: str(raw.rexExecutable) || "rex",
      rexEnv: envLines(raw.rexEnv),
      machines,
      dyskCommand: str(raw.dyskCommand) || "dysk",
      timeoutMs: num(raw.diskTimeoutSeconds, 20) * 1000,
      cacheMs: num(raw.diskCacheMinutes, 30) * 60_000,
    },
  };
}

/** Settings the Kata widgets cannot work without. */
export function missingKataSettings(config: Config): string[] {
  return ([["kataServer", config.kata.server], ["initiativeLabel", config.initiativeLabel], ["laneKey", config.laneKey], ["laneNowValue", config.laneNowValue]] as const)
    .filter(([, value]) => !value).map(([key]) => key);
}

/** A usage machine entry: `machine` applies to every provider, `provider:machine` to one. */
export type UsageMachine = { raw: string; provider: string | null; machine: string; valid: boolean };

/**
 * Parse `usageMachines`. Only blank input reads every machine: an invalid entry (`provider:`,
 * `:machine`, or separators alone) stays in the list, applies to every provider and matches
 * nothing, and is reported.
 */
export function parseUsageMachines(value: unknown): UsageMachine[] {
  const entries = commaList(value);
  // Separators alone are a mistake, not a request for every machine.
  if (entries.length === 0 && str(value)) return [{ raw: str(value), provider: null, machine: "", valid: false }];
  return entries.map(raw => {
    const colon = raw.indexOf(":");
    if (colon < 0) return { raw, provider: null, machine: raw.toLowerCase(), valid: true };
    const provider = raw.slice(0, colon).trim().toLowerCase();
    const machine = raw.slice(colon + 1).trim().toLowerCase();
    return provider && machine ? { raw, provider, machine, valid: true } : { raw, provider: null, machine: "", valid: false };
  });
}
