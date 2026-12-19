/**
 * Plugin settings and per-machine configuration. Lead-owned.
 *
 * Machine settings are owner-written configuration, never caller input: the page and CLI pass only
 * a machine id. A binary override is an absolute path or a fixed argv launcher; nothing is ever
 * evaluated by a shell.
 */
import { z } from "zod";
import { featureIdSchema, toolIdSchema, type FeatureId, type ToolId } from "./model.ts";

const absolutePath = z.string().min(2).refine(value => value.startsWith("/") && !value.includes("\0"), "Use an absolute path");

/**
 * How to launch a tool: an absolute executable, or a fixed argv whose first entry is absolute,
 * such as ["/opt/tools/mise", "x", "--", "dust"]. Tool arguments are appended after it.
 */
export const binarySchema = z.union([
  absolutePath,
  z.array(z.string().min(1)).min(1).max(16).refine(argv => absolutePath.safeParse(argv[0]).success, "The first entry must be an absolute path"),
]);
export type Binary = z.infer<typeof binarySchema>;

/**
 * `login`: the host user's login shell resolves PATH and tool environment (the default).
 * An absolute path: that shell, started as a login shell. `none`: the bb worker's environment.
 */
export const shellSchema = z.union([z.literal("login"), z.literal("none"), absolutePath]);

export const machineSettingsSchema = z.object({
  shell: shellSchema.optional(),
  binaries: z.partialRecord(toolIdSchema, binarySchema).optional(),
  disabled: z.array(featureIdSchema).optional(),
}).strict();
export type MachineSettings = z.infer<typeof machineSettingsSchema>;

/** Keys are a bb machine id, a machine name, or "*" for every machine. */
export const machinesSettingSchema = z.record(z.string().min(1), machineSettingsSchema);

/** What the host receives for one scan or apply: merged and validated. */
export const resolvedMachineSchema = z.object({
  machineId: z.string(),
  shell: shellSchema,
  binaries: z.partialRecord(toolIdSchema, z.array(z.string().min(1)).min(1)),
  disabled: z.array(featureIdSchema),
}).strict();
export type ResolvedMachine = z.infer<typeof resolvedMachineSchema>;

export function parseMachinesSetting(text: string): z.infer<typeof machinesSettingSchema> {
  let value: unknown;
  try { value = JSON.parse(text.trim() || "{}"); } catch { throw new Error("Machines must be a JSON object"); }
  return machinesSettingSchema.parse(value);
}

/** Merge "*" then the entry for the machine's name, then its id. Later keys win per field; disabled lists are unioned. */
export function resolveMachine(text: string, machine: { id: string; name: string }): ResolvedMachine {
  const entries = parseMachinesSetting(text);
  const layers = [entries["*"], machine.name !== machine.id ? entries[machine.name] : undefined, entries[machine.id]]
    .filter((layer): layer is MachineSettings => layer !== undefined);
  const binaries: Partial<Record<ToolId, string[]>> = {};
  const disabled = new Set<FeatureId>();
  let shell: ResolvedMachine["shell"] = "login";
  for (const layer of layers) {
    if (layer.shell) shell = layer.shell;
    for (const [tool, binary] of Object.entries(layer.binaries ?? {}) as [ToolId, Binary][]) {
      binaries[tool] = typeof binary === "string" ? [binary] : [...binary];
    }
    for (const feature of layer.disabled ?? []) disabled.add(feature);
  }
  return { machineId: machine.id, shell, binaries, disabled: [...disabled] };
}

const machinesExample = '{"*": {"shell": "login"}, "<machine>": {"binaries": {"dust": ["/path/to/mise", "x", "--", "dust"]}, "disabled": ["brew"]}}';

export const settingsDescriptors = {
  machines: {
    type: "string",
    label: "Machines",
    description: `Per-machine JSON keyed by machine id, name or "*": shell ("login", "none" or an absolute path), binaries (absolute path or fixed argv per tool) and disabled tools. Example: ${machinesExample}`,
    default: "{}",
    experimental_multiline: true,
    experimental_schema: z.string().refine(value => {
      try { parseMachinesSetting(value); return true; } catch { return false; }
    }, `Use a JSON object such as ${machinesExample}`),
  },
  scanTimeoutMinutes: {
    type: "number",
    label: "Scan time limit (minutes)",
    description: "Time limit for one machine scan, up to 30 minutes (bb's limit for one host call).",
    default: 15,
    experimental_schema: z.number().int().min(1).max(30),
  },
} as const;

/** Fixed policy, not settings. */
export const limits = {
  planTtlMs: 5 * 60 * 1000,
  maxSelections: 2000,
  uncoveredLargest: 10,
  outputTailBytes: 4096,
  defaultCommandTimeoutMs: 5 * 60 * 1000,
  /** bb ends any host call after 30 minutes. */
  maxHostCallMs: 30 * 60 * 1000,
} as const;
