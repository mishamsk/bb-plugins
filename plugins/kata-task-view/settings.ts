import { z } from "zod";
import { parseEnv } from "./exec.ts";
import { DEFAULT_LABELS, HUMAN_ATTENTION, type Rules } from "bb-initiative-rollup/index.ts";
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

  excludedProjects: text("Excluded projects", "Comma-separated Kata projects whose items are never shown as rows. Their items still count toward initiatives and can name a row's parent or initiative."),
  excludedLabels: text("Excluded labels", "Comma-separated labels; items with any of them are always hidden, and left out of initiative totals with everything under them."),
  initiativeLabel: { type: "string", label: "Initiative label", description: "Label that marks an initiative's own ticket, in any Kata project. Initiatives on All tasks need it.", default: DEFAULT_LABELS.initiative },
  laneKey: text("Lane key", "Metadata key for an initiative's lane, which All tasks can filter by."),
  initiativeLaneValues: text("Initiative lanes", "Comma-separated lane values, in order, such as the Now and Next values. All tasks lists them first in its lane filter; agents' initiatives view shows these lanes."),
  stageKey: text("Stage key", "Metadata key for an initiative's stage, shown on its header."),
  rankKey: text("Rank key", "Metadata key that orders initiatives within a lane, lowest first; unranked go last."),
  threadKey: text("Thread key", "Metadata key for a bb thread: an initiative's lead, a delivery's owner, or the thread that requested a decision. Reply reads it on the decision card itself."),
  targetKey: text("Target repository key", "Metadata key naming the bb project (repository) an initiative or delivery targets, shown beside it."),
  reviewLabel: { type: "string", label: "Review label", description: "Label of review rounds. They sit under their delivery and never count as deliveries.", default: DEFAULT_LABELS.review },
  fixLabel: { type: "string", label: "Fix label", description: "Label of review fixes. They sit under their delivery and never count as deliveries.", default: DEFAULT_LABELS.fix },
  attentionKey: text("Attention key", "Metadata key that flags an item as needing attention. Blocked, Decisions, Comment and Resolve need it."),
  attentionValues: text("Attention values", `Comma-separated attention values that count as blocked. ${HUMAN_ATTENTION} asks you and counts toward Needs you; any other value counts as a stall.`),
  attentionMessageKey: text("Attention message key", "Metadata key with the attention reason."),
  somedayKey: text("Someday key", "Metadata key that parks an item; parked items are hidden unless you show them."),
  recentDays: { type: "number", label: "Recent window (days)", description: "How far back Recent and an item's Activity look.", default: 7, experimental_schema: int(1, 30) },
  decisionLabel: { type: "string", label: "Decision label", description: "Label that marks decision tickets, in any Kata project. The Decisions tab lists them even when their project is excluded. Empty turns Decisions off.", default: DEFAULT_LABELS.decision },
  decisionFileHost: text("Decision file host", "bb host id that file links on decision cards open on when a link names none. Empty shows such paths as text to copy."),
  writeActor: { ...text("Write actor", "Kata actor that comments and resolves are posted as (--as). Empty keeps the page read-only. When the Kata token carries an identity, it must be this actor, or writes stay off."), experimental_schema: actorSchema },
  threadKataAuthor: { type: "boolean", label: "Thread Kata author", description: "Sets KATA_AUTHOR to the bb thread ID in Claude Code and Codex agent sessions started after you turn this on. It is a default actor for kata calls, not an authenticated identity: --as still wins, and a KATA_AUTHOR set in bb's environment variables is kept.", default: false },
} as const;

export type RawSettings = { [Key in keyof typeof settingsDescriptors]?: string | number | boolean | undefined };

export type Config = KataSettings & {
  cacheMs: number;
  excludedProjects: string[];
  excludedLabels: string[];
  initiativeLabel: string;
  laneKey: string;
  laneValues: string[];
  stageKey: string;
  rankKey: string;
  threadKey: string;
  targetKey: string;
  reviewLabel: string;
  fixLabel: string;
  attentionValues: string[];
  somedayKey: string;
  recentDays: number;
  decisionLabel: string;
  decisionFileHost: string;
  threadKataAuthor: boolean;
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
    initiativeLabel: str(raw.initiativeLabel, DEFAULT_LABELS.initiative),
    laneKey: str(raw.laneKey),
    laneValues: commaList(raw.initiativeLaneValues),
    stageKey: str(raw.stageKey),
    rankKey: str(raw.rankKey),
    threadKey: str(raw.threadKey),
    targetKey: str(raw.targetKey),
    reviewLabel: str(raw.reviewLabel, DEFAULT_LABELS.review),
    fixLabel: str(raw.fixLabel, DEFAULT_LABELS.fix),
    attentionKey: str(raw.attentionKey),
    attentionValues: commaList(raw.attentionValues),
    attentionMessageKey: str(raw.attentionMessageKey),
    somedayKey: str(raw.somedayKey),
    recentDays: Math.min(30, Math.max(1, Math.round(num(raw.recentDays, 7)))),
    decisionLabel: str(raw.decisionLabel, DEFAULT_LABELS.decision),
    decisionFileHost: str(raw.decisionFileHost),
    writeActor: isValidActor(actor) ? actor : "",
    threadKataAuthor: raw.threadKataAuthor === true,
  };
}

/** Settings the page cannot work without. */
export function missingSettings(config: Config): string[] {
  return config.kata.server ? [] : ["kataServer"];
}

/** Settings agents' By initiative view (`initiatives`) cannot work without. */
export function missingInitiativeSettings(config: Config): string[] {
  return ([["initiativeLabel", config.initiativeLabel], ["laneKey", config.laneKey], ["initiativeLaneValues", config.laneValues.join(",")]] as const)
    .filter(([, value]) => !value).map(([key]) => key);
}

/** Settings Decisions cannot work without: the label, and the attention key that says a decision needs you. */
export function missingDecisionSettings(config: Config): string[] {
  return ([["decisionLabel", config.decisionLabel], ["attentionKey", config.attentionKey]] as const)
    .filter(([, value]) => !value).map(([key]) => key);
}

/** The initiative counting rules, shared with Mission control. */
export const rulesOf = (config: Config): Rules => ({
  initiativeLabel: config.initiativeLabel, decisionLabel: config.decisionLabel, reviewLabel: config.reviewLabel, fixLabel: config.fixLabel,
  excludedLabels: config.excludedLabels, laneKey: config.laneKey, stageKey: config.stageKey, rankKey: config.rankKey,
  threadKey: config.threadKey, targetKey: config.targetKey, attentionKey: config.attentionKey, attentionValues: config.attentionValues,
});

/**
 * Comment and Resolve need the actor they post as and the attention keys they answer and clear.
 * The server also checks that Kata would record them as that actor (see the detail's writer).
 */
export const writesEnabled = (config: Config) => Boolean(config.writeActor && config.attentionKey && config.attentionValues.length > 0);
