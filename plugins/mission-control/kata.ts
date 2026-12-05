import { z } from "zod";
import type { KataErrorKind } from "./contract.ts";
import { ExecutableMissingError, resolveExecutable, runProcess } from "./exec.ts";
import type { Config } from "./settings.ts";

const peerSchema = z.object({
  qualified_id: z.string(),
  short_id: z.string().optional(),
  project: z.string().optional(),
  status: z.string().optional(),
}).loose();
export type KataPeer = z.infer<typeof peerSchema>;

const metadataSchema = z.record(z.string(), z.unknown()).nullish().transform(value => {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value ?? {})) {
    if (raw === null || raw === undefined) continue;
    out[key] = typeof raw === "string" ? raw : JSON.stringify(raw);
  }
  return out;
});

export const issueSchema = z.object({
  qualified_id: z.string(),
  short_id: z.string(),
  title: z.string().default(""),
  status: z.string().default("open"),
  labels: z.array(z.string()).nullish().transform(value => value ?? []),
  metadata: metadataSchema,
  updated_at: z.string().nullish().transform(value => value ?? null),
  web_url: z.string().nullish().transform(value => value ?? null),
  parent: peerSchema.nullish().transform(value => value ?? null),
  blocked_by: z.array(peerSchema).nullish().transform(value => value ?? []),
  child_counts: z.object({ open: z.number(), total: z.number() }).loose().nullish().transform(value => value ?? null),
}).loose();
export type KataIssue = z.infer<typeof issueSchema>;

export const listSchema = z.object({
  issues: z.array(issueSchema).nullish().transform(value => value ?? []),
  truncated: z.boolean().nullish().transform(value => value ?? false),
  total: z.number().nullish().transform(value => value ?? null),
}).loose();
export type KataList = z.infer<typeof listSchema>;

export const showSchema = z.object({
  web_url: z.string().nullish(),
  issue: issueSchema,
  links: z.array(z.object({ type: z.string(), from: peerSchema, to: peerSchema }).loose()).nullish().transform(value => value ?? []),
  children: z.array(issueSchema).nullish().transform(value => value ?? []),
}).loose();
export type KataShow = z.infer<typeof showSchema>;

export class KataError extends Error {
  readonly kind: KataErrorKind;
  constructor(kind: KataErrorKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = "KataError";
  }
}

export type ListFilters = {
  project?: string;
  all?: boolean;
  labels?: string[];
  noLabels?: string[];
  status?: "open" | "closed" | "all";
  meta?: string[];
  includeTotal?: boolean;
};

export function listArgs(filters: ListFilters): string[] {
  const args = ["list"];
  if (filters.all) args.push("--all");
  else if (filters.project) args.push("--project", filters.project);
  for (const label of filters.labels ?? []) args.push("--label", label);
  for (const label of filters.noLabels ?? []) args.push("--no-label", label);
  if (filters.status) args.push("--status", filters.status);
  for (const meta of filters.meta ?? []) args.push("--meta", meta);
  if (filters.includeTotal) args.push("--include-total");
  args.push("--json");
  return args;
}

const DNS_FALLBACK = "netdns=go";

/**
 * Runs kata read-only commands. The first call runs without `GODEBUG`; when kata times out while
 * connecting, it retries once with `GODEBUG=netdns=go` and keeps whichever variant worked until
 * the plugin reloads. A `GODEBUG` in the configured environment always wins.
 */
export class KataClient {
  private useDnsFallback = false;
  private readonly getConfig: () => Config;

  constructor(getConfig: () => Config) {
    this.getConfig = getConfig;
  }

  async list(filters: ListFilters, signal?: AbortSignal): Promise<KataList> {
    return listSchema.parse(await this.json(listArgs(filters), signal));
  }

  async show(ref: string, signal?: AbortSignal): Promise<KataShow> {
    return showSchema.parse(await this.json(["show", ref, "--json"], signal));
  }

  private env(config: Config, dnsFallback: boolean): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (config.kata.server) env.KATA_SERVER = config.kata.server;
    if (config.kata.authToken) env.KATA_AUTH_TOKEN = config.kata.authToken;
    if (dnsFallback) env.GODEBUG = env.GODEBUG ? `${env.GODEBUG},${DNS_FALLBACK}` : DNS_FALLBACK;
    return { ...env, ...config.kata.env };
  }

  private async json(args: string[], signal?: AbortSignal): Promise<unknown> {
    const config = this.getConfig();
    const configuredGodebug = "GODEBUG" in config.kata.env;
    try {
      return await this.attempt(config, args, this.useDnsFallback && !configuredGodebug, signal);
    } catch (error) {
      const retry = !this.useDnsFallback && !configuredGodebug && error instanceof KataError
        && error.kind === "daemon_unavailable" && /timed out while connecting/i.test(error.message);
      if (!retry) throw error;
      const result = await this.attempt(config, args, true, signal);
      this.useDnsFallback = true;
      return result;
    }
  }

  private async attempt(config: Config, args: string[], dnsFallback: boolean, signal?: AbortSignal): Promise<unknown> {
    const executable = resolveExecutable(config.kata.executable);
    let result;
    try {
      result = await runProcess(executable, args, { env: this.env(config, dnsFallback), timeoutMs: config.kata.timeoutMs, signal });
    } catch (error) {
      if (error instanceof ExecutableMissingError) {
        throw new KataError("executable_missing", `kata was not found at "${config.kata.executable}". Set kataExecutable to its absolute path.`);
      }
      throw error;
    }
    if (result.timedOut) throw new KataError("daemon_unavailable", `kata did not answer within ${Math.round(config.kata.timeoutMs / 1000)}s`);
    if (result.code !== 0) throw kataFailure(result.code, result.stderr || result.stdout);
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new KataError("failed", `kata ${args[0]} printed output that is not JSON`);
    }
  }
}

/** Map kata's error envelope (`{"error":{code,message,exit_code}}` on stderr) to a KataError. */
export function kataFailure(code: number | null, output: string): KataError {
  let message = output.trim().split("\n").slice(-3).join(" ").slice(0, 400) || `kata exited with ${code}`;
  let kind: KataErrorKind = code === 7 ? "daemon_unavailable" : "failed";
  const start = output.indexOf("{");
  if (start >= 0) {
    try {
      const envelope = JSON.parse(output.slice(start)) as { error?: { code?: string; message?: string } };
      if (envelope.error?.message) message = envelope.error.message;
      if (envelope.error?.code === "daemon_unavailable") kind = "daemon_unavailable";
    } catch { /* keep the text */ }
  }
  return new KataError(kind, message);
}
