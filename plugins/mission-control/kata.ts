import { z } from "zod";
import type { KataErrorKind } from "./contract.ts";
import { effectiveSecrets, ExecutableMissingError, holdsShortSecret, redact, redactEvery, resolveExecutable, runProcess } from "./exec.ts";
import type { Config } from "./settings.ts";

const peerSchema = z.object({
  qualified_id: z.string(),
  uid: z.string().nullish(),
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
  uid: z.string().nullish(),
  owner: z.string().nullish(),
  closed_reason: z.string().nullish(),
  title: z.string().default(""),
  status: z.string().default("open"),
  priority: z.number().nullish(),
  hidden: z.boolean().optional(),
  labels: z.array(z.string()).nullish().transform(value => value ?? []),
  metadata: metadataSchema,
  updated_at: z.string().nullish().transform(value => value ?? null),
  web_url: z.string().nullish().transform(value => value ?? null),
  parent: peerSchema.nullish().transform(value => value ?? null),
  blocked_by: z.array(peerSchema).nullish().transform(value => value ?? []),
  child_counts: z.object({ open: z.number(), total: z.number() }).loose().nullish().transform(value => value ?? null),
});
export type KataIssue = z.infer<typeof issueSchema>;

/** One page of `kata list --json`. The envelope is required: any other JSON is an error, not an empty list. */
export const listPageSchema = z.object({
  kata_api_version: z.number(),
  issues: z.array(issueSchema).nullable().transform(value => value ?? []),
  complete: z.boolean().nullish(),
  truncated: z.boolean().nullish().transform(value => value ?? false),
  total: z.number().nullish().transform(value => value ?? null),
  next_cursor: z.string().nullish().transform(value => value || null),
}).loose();

export type KataList = { issues: KataIssue[]; truncated: boolean; total: number | null };

export class KataError extends Error {
  readonly kind: KataErrorKind;
  /** kata timed out connecting (nothing was sent), read from kata's error before any redaction. */
  readonly connectTimeout: boolean;
  constructor(kind: KataErrorKind, message: string, connectTimeout = false) {
    super(message);
    this.kind = kind;
    this.connectTimeout = connectTimeout;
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
  /** Rows to read; without it every matching row is read, following kata's cursor. */
  limit?: number;
};

export function listArgs(filters: ListFilters, cursor: string | null = null): string[] {
  const args = ["list"];
  if (filters.all) args.push("--all");
  else if (filters.project) args.push("--project", filters.project);
  for (const label of filters.labels ?? []) args.push("--label", label);
  for (const label of filters.noLabels ?? []) args.push("--no-label", label);
  if (filters.status) args.push("--status", filters.status);
  for (const meta of filters.meta ?? []) args.push("--meta", meta);
  if (filters.includeTotal) args.push("--include-total");
  // Without a limit, read bounded pages in creation order and follow kata's cursor.
  if (filters.limit !== undefined) args.push("--limit", String(filters.limit));
  else args.push("--sort", "created", "--limit", String(PAGE_SIZE));
  if (cursor) args.push("--cursor", cursor);
  args.push("--json");
  return args;
}

const DNS_FALLBACK = "netdns=go";
/** Rows per list page. Each kata call costs a process and a connection, so pages are large. */
const PAGE_SIZE = 1000;
/** Rows a list reads before it counts as cut off. */
const MAX_ROWS = 10_000;
/** Output a list page may print: 8 MiB per 200 rows, as when pages held 200. */
const LIST_MAX_BYTES = 40 * 1024 * 1024;
const RETRY_PAUSE_MS = 300;

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/** Kata calls the plugin runs at once while kata resolves names its own default way. */
export const PARALLEL_CALLS = 4;

/**
 * Thrown by a call among parallel ones that timed out while connecting: the queue runs `retry`
 * alone in its place, ahead of every call that has not started, and a main read's retry ahead of
 * an `optional` one's.
 */
export class RetryAlone {
  readonly retry: () => Promise<unknown>;
  readonly optional: boolean;
  constructor(retry: () => Promise<unknown>, optional = false) { this.retry = retry; this.optional = optional; }
}

/** Queue order: a main read's retry (0), an optional read's retry (1), then every other call (2). */
type Waiting = { alone: () => boolean; rank: number; start: (alone: boolean) => void; skip: () => boolean };

/**
 * State shared by every kata call of the plugin: one queue, and the connections that needed the
 * DNS fallback, keyed by everything that picks the connection, so the preference never carries
 * over to another endpoint or environment. Reads run up to PARALLEL_CALLS at once. With Go's own
 * resolver (the DNS fallback, or a GODEBUG in kataEnv) concurrent kata calls time out while
 * connecting while sequential ones do not, so there every call runs alone, as does the retry
 * after a connect timeout.
 */
export class KataConnections {
  private readonly fallbackKeys = new Set<string>();
  /** When a main read last found Kata unavailable, per connection. */
  private readonly unavailable = new Map<string, { at: number; error: unknown }>();
  private readonly waiting: Waiting[] = [];
  private running = 0;
  private exclusive = false;
  private key(config: Config) {
    return JSON.stringify([config.kata.executable, config.kata.server, config.kata.env]);
  }
  usesDnsFallback(config: Config) { return this.fallbackKeys.has(this.key(config)); }
  rememberDnsFallback(config: Config) { this.fallbackKeys.add(this.key(config)); }
  /** Whether calls on this connection run one at a time: Go's own resolver may be in use. */
  runsAlone(config: Config) { return this.usesDnsFallback(config) || "GODEBUG" in config.kata.env; }
  /**
   * A main read found Kata unavailable: optional reads queued before then fail with it at once, as
   * a view's later parts did when one client read the whole view. Main reads never do.
   */
  rememberUnavailable(config: Config, error: unknown) { this.unavailable.set(this.key(config), { at: Date.now(), error }); }
  unavailableSince(config: Config, since: number): unknown {
    const failure = this.unavailable.get(this.key(config));
    return failure && failure.at >= since ? failure.error : null;
  }
  /**
   * Run `fn` in the order queued, once a slot is free: beside up to PARALLEL_CALLS - 1 other calls,
   * or with none when `alone()`, asked as it starts, says so; `fn` is told which. A call that
   * throws RetryAlone hands its slot to its retry, which runs alone ahead of every call not yet
   * started. When `signal` aborts, the caller stops waiting at once; the queue still waits for a
   * call that already started, and skips one that had not.
   */
  schedule<T>(fn: (alone: boolean) => Promise<T>, alone: () => boolean, signal?: AbortSignal): Promise<T> {
    const job = new Promise<T>((resolve, reject) => {
      const enqueue = (run: (alone: boolean) => Promise<unknown>, mustRunAlone: () => boolean, rank: number) => {
        const entry: Waiting = {
          alone: mustRunAlone, rank,
          skip: () => {
            if (!signal?.aborted) return false;
            reject(signal.reason);
            return true;
          },
          start: asAlone => {
            this.running += 1;
            if (asAlone) this.exclusive = true;
            new Promise<unknown>(started => started(run(asAlone))).then(value => resolve(value as T), (error: unknown) => {
              // Queued before this slot frees, so no call that has not started goes first.
              if (error instanceof RetryAlone) enqueue(() => error.retry(), () => true, error.optional ? 1 : 0);
              else reject(error);
            }).finally(() => {
              this.running -= 1;
              if (asAlone) this.exclusive = false;
              this.next();
            });
          },
        };
        // After the calls of its rank already waiting, ahead of every call of a later one.
        const at = this.waiting.findIndex(each => each.rank > rank);
        this.waiting.splice(at < 0 ? this.waiting.length : at, 0, entry);
      };
      enqueue(fn as (alone: boolean) => Promise<unknown>, alone, 2);
      this.next();
    });
    if (!signal) return job;
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(signal.reason);
      job.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
  }
  /** Start what may start now, in queue order. */
  private next() {
    while (this.waiting.length > 0 && !this.exclusive) {
      const head = this.waiting[0]!;
      if (head.skip()) { this.waiting.shift(); continue; }
      const alone = head.alone();
      if (alone ? this.running > 0 : this.running >= PARALLEL_CALLS) return;
      this.waiting.shift();
      head.start(alone);
    }
  }
}

/**
 * Runs kata read-only commands with one run's settings. The first call runs without `GODEBUG`;
 * when kata times out while connecting, it retries once with `GODEBUG=netdns=go` and keeps
 * whichever variant worked for that connection. A `GODEBUG` in `kataEnv` always wins.
 */
export class KataClient {
  private readonly config: Config;
  private readonly connections: KataConnections;
  /** Set by the first "daemon unavailable" error; later calls of this run fail at once with it. */
  private down: KataError | null = null;

  /** The client of an optional read, whose failure never stops the main read (see `jsonWithRetry`). */
  private readonly optional: boolean;

  constructor(config: Config, connections: KataConnections, options: { optional?: boolean } = {}) {
    this.config = config;
    this.connections = connections;
    this.optional = options.optional ?? false;
  }

  /** List issues. Without a limit, every page is read before returning, so callers can sort the whole set. */
  async list(filters: ListFilters, signal?: AbortSignal): Promise<KataList> {
    const issues: KataIssue[] = [];
    let cursor: string | null = null;
    for (let read = PAGE_SIZE; ; read += PAGE_SIZE) {
      const page: z.infer<typeof listPageSchema> = parseOutput(listPageSchema, await this.json(listArgs(filters, cursor), signal), "list");
      issues.push(...page.issues);
      cursor = filters.limit === undefined ? page.next_cursor : null;
      // A last page that says it is not complete, yet gives no cursor, leaves rows unread.
      if (!cursor) return { issues, truncated: page.truncated || (filters.limit === undefined && page.complete === false), total: page.total };
      if (read >= MAX_ROWS) return { issues, truncated: true, total: page.total };
    }
  }

  async ready(signal?: AbortSignal): Promise<KataList> {
    const page = parseOutput(listPageSchema, await this.json(["ready", "--all", "--json"], signal), "ready");
    const truncated = page.truncated || page.complete === false || !!page.next_cursor || (page.total ?? 0) > page.issues.length;
    return { issues: page.issues, total: page.total, truncated };
  }

  /**
   * kata's environment. KATA_SERVER is always the configured endpoint: kata never replaces an
   * explicit target, while without one it may start or pick a local daemon. A `--daemon`
   * default from the environment would outrank it, so KATA_DAEMON is dropped.
   */
  private env(config: Config, dnsFallback: boolean): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (config.kata.authToken) env.KATA_AUTH_TOKEN = config.kata.authToken;
    if (dnsFallback) env.GODEBUG = env.GODEBUG ? `${env.GODEBUG},${DNS_FALLBACK}` : DNS_FALLBACK;
    // kata's connect and request budget stays under the watchdog, so a connect timeout surfaces
    // as kata's own error (which triggers the DNS retry) instead of the watchdog killing it.
    env.KATA_HTTP_TIMEOUT = `${connectSeconds(config.kata.timeoutMs)}s`;
    const merged: NodeJS.ProcessEnv = { ...env, ...config.kata.env, KATA_SERVER: config.kata.server };
    delete merged.KATA_DAEMON;
    return merged;
  }

  /** Run kata and parse its JSON. Error text never carries the token, `kataEnv` values or other credentials. */
  private async json(args: string[], signal?: AbortSignal): Promise<unknown> {
    const config = this.config;
    if (this.down) throw new KataError(this.down.kind, this.down.message, this.down.connectTimeout);
    const queued = Date.now();
    try {
      // Whether the call runs alone is settled as it starts: the fallback may be found meanwhile.
      return await this.connections.schedule(alone => this.guarded(config, queued, () => this.jsonWithRetry(config, args, signal, !alone, queued)),
        () => this.connections.runsAlone(config), signal);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const secrets = secretsOf(this.env(config, false), config);
      let failure: KataError;
      // A KataError's text is the plugin's own, or kata's output already redacted or withheld.
      if (error instanceof KataError) failure = error;
      else if (signal?.aborted && (signal.reason as Error | undefined)?.name === "TimeoutError") {
        failure = new KataError("daemon_unavailable", "Kata did not finish reading the board in time");
      } else if (error.name === "AbortError" || signal?.aborted) throw error;
      else failure = new KataError("failed", redactEvery(error.message, secrets));
      // Once Kata is unavailable, the rest of the run does not wait for it again.
      if (failure.kind === "daemon_unavailable") this.down = failure;
      throw failure;
    }
  }

  /**
   * One try of a call, in its queue slot. It never runs once this client, or (for an optional read)
   * a main read since the call was `queued`, found Kata unavailable. A failure that finds Kata
   * unavailable is latched before the slot frees, so the queue never starts this client's next
   * call or retry before it knows.
   */
  private async guarded<T>(config: Config, queued: number, attempt: () => Promise<T>): Promise<T> {
    if (this.down) throw this.down;
    const found = this.optional ? this.connections.unavailableSince(config, queued) : null;
    if (found) throw found;
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof KataError && error.kind === "daemon_unavailable") {
        this.down ??= error;
        if (!this.optional) this.connections.rememberUnavailable(config, error);
      }
      throw error;
    }
  }

  /**
   * A connect timeout is retried once: with the DNS fallback unless `kataEnv` sets GODEBUG, after
   * a short pause when the fallback was already in use. A fallback that worked is remembered. A
   * call running `parallel` with others hands its retry to the queue to run alone, without the
   * pause, as its first try did not use the fallback; `first` is then that try's failure. Each
   * try runs through `guarded`.
   */
  private async jsonWithRetry(config: Config, args: string[], signal: AbortSignal | undefined, parallel: boolean, queued: number, first?: KataError): Promise<unknown> {
    const configuredGodebug = "GODEBUG" in config.kata.env;
    const useFallback = this.connections.usesDnsFallback(config) && !configuredGodebug;
    if (!first) {
      try {
        return await this.attempt(config, args, useFallback, signal);
      } catch (error) {
        const connectTimeout = error instanceof KataError && error.kind === "daemon_unavailable" && error.connectTimeout;
        if (!connectTimeout) throw error;
        if (parallel) {
          throw new RetryAlone(() => this.guarded(config, queued, () => this.jsonWithRetry(config, args, signal, false, queued, error)), this.optional);
        }
      }
      if (useFallback || configuredGodebug) await pause(RETRY_PAUSE_MS, signal);
    }
    const result = await this.attempt(config, args, !configuredGodebug, signal);
    if (!configuredGodebug) this.connections.rememberDnsFallback(config);
    return result;
  }

  private async attempt(config: Config, args: string[], dnsFallback: boolean, signal?: AbortSignal): Promise<unknown> {
    if (!config.kata.server) throw new KataError("failed", "Set kataServer so kata talks to an explicit daemon.");
    const env = this.env(config, dnsFallback);
    const executable = resolveExecutable(config.kata.executable, [], env.PATH);
    let result;
    try {
      result = await runProcess(executable, args, { env, timeoutMs: config.kata.timeoutMs, signal, ...args[0] === "list" ? { maxBytes: LIST_MAX_BYTES } : {} });
    } catch (error) {
      if (error instanceof ExecutableMissingError) {
        // The plugin's own message is never withheld; every secret in the path is redacted, however short.
        throw new KataError("executable_missing", redactEvery(`kata was not found at "${config.kata.executable}". Set kataExecutable to its absolute path.`, secretsOf(env, config)));
      }
      throw error;
    }
    // A timeout goes first: output cut off by it is still Kata not answering, which stops the run early.
    if (result.timedOut) throw new KataError("daemon_unavailable", `kata did not answer within ${Math.round(config.kata.timeoutMs / 1000)}s`);
    if (result.truncated) throw new KataError("failed", `kata ${args[0]} output was too large or incomplete`);
    // Only diagnostics are redacted, before anything shortens them; parsed output stays as printed.
    if (result.code !== 0) throw kataFailure(result.code, result.stderr || result.stdout, { command: commandOf(args), secrets: secretsOf(env, config) });
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new KataError("failed", `kata ${args[0]} printed output that is not JSON`);
    }
  }
}

function parseOutput<T>(schema: z.ZodType<T>, raw: unknown, command: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new KataError("failed", `kata ${command} printed JSON in an unexpected shape`);
  return parsed.data;
}

/** kata's own time limit: at most 5s (its default), and at most half the watchdog. */
export function connectSeconds(timeoutMs: number): number {
  return Math.max(1, Math.min(5, Math.floor(timeoutMs / 2000)));
}

/** The kata command, without its values. */
const commandOf = (args: readonly string[]) => (["meta", "audit", "projects"].includes(args[0]!) ? args.slice(0, 2) : args.slice(0, 1)).join(" ");
/** The secrets a kata process may hold: kataAuthToken (even when kataEnv overrides it), every kataEnv value and credential-like variables. */
const secretsOf = (env: NodeJS.ProcessEnv, config: { kata: { authToken: string | null; env: Record<string, string> } }) =>
  [...effectiveSecrets(env, config.kata.env), config.kata.authToken].filter((value): value is string => Boolean(value));

/**
 * kata's error envelope: the last balanced JSON object in its output that has an `error` object.
 * Searched from the end, so a brace in a preamble never hides it, and a prefix on the same line
 * or text after it does not either. The search is bounded: the last 64 KiB, and at most 256 braces.
 */
function errorEnvelope(full: string): { code?: unknown; message?: unknown } | null {
  const output = full.length > ENVELOPE_WINDOW ? full.slice(-ENVELOPE_WINDOW) : full;
  let attempts = 0;
  for (let start = output.lastIndexOf("{"); start >= 0 && attempts++ < ENVELOPE_ATTEMPTS; start = start > 0 ? output.lastIndexOf("{", start - 1) : -1) {
    const end = balancedEnd(output, start);
    if (end < 0) continue;
    try {
      const parsed = JSON.parse(output.slice(start, end + 1)) as unknown;
      const error = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { error?: unknown }).error : undefined;
      if (error && typeof error === "object" && !Array.isArray(error)) return error as { code?: unknown; message?: unknown };
    } catch { /* not an object */ }
  }
  return null;
}

const ENVELOPE_WINDOW = 64 * 1024;
const ENVELOPE_ATTEMPTS = 256;

/** Where the object opening at `start` closes, skipping braces inside JSON strings; -1 when it does not. */
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
    } else if (char === "\"") inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return index;
  }
  return -1;
}

/**
 * Map kata's error envelope (`{"error":{code,message,exit_code}}` on stderr) to a KataError. The
 * connect timeout that earns the DNS retry is read before any redaction: when kata printed its
 * envelope, from the envelope's code and message only, never a preamble; otherwise, as in 0.2.0,
 * from its last three lines. Only the text shown is redacted, before anything shortens it, or
 * withheld whole when it holds a secret too short to redact.
 */
export function kataFailure(code: number | null, output: string, shown: { command?: string; secrets?: string[] } = {}): KataError {
  let kind: KataErrorKind = code === 7 ? "daemon_unavailable" : "failed";
  let envelopeMessage: string | null = null;
  let envelopeCode = "";
  const envelope = errorEnvelope(output);
  const structured = envelope !== null;
  if (envelope) {
    if (typeof envelope.code === "string") envelopeCode = envelope.code;
    if (typeof envelope.message === "string" && envelope.message) envelopeMessage = envelope.message;
    if (envelope.code === "daemon_unavailable") kind = "daemon_unavailable";
  }
  const error = structured ? `${envelopeCode} ${envelopeMessage ?? ""}` : output.trim().split("\n").slice(-3).join(" ");
  const connectTimeout = /timed out while connecting/i.test(error);
  const secrets = shown.secrets ?? [];
  const text = envelopeMessage ?? output;
  let message: string;
  if (holdsShortSecret(text, secrets)) {
    message = `kata ${shown.command ?? "command"} failed${connectTimeout ? " (timed out while connecting)" : ""}; its diagnostic was withheld because it may contain a credential too short to redact`;
  } else {
    const clean = redact(text, secrets);
    message = envelopeMessage !== null ? clean : clean.trim().split("\n").slice(-3).join(" ").slice(0, 400) || `kata exited with ${code}`;
  }
  return new KataError(kind, message, connectTimeout);
}
