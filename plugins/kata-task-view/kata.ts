// The connection, queue, retry and error handling are copied from mission-control@c265041
// (kata.ts). Keep fixes to them in sync with that copy. The command allowlist and the write
// builders are this plugin's own.
import { KataHttp } from "bb-kata-http/index.ts";
import { z } from "zod";
import { ANSWER_KEY } from "bb-initiative-rollup/index.ts";
import type { CloseKind, KataErrorKind } from "./contract.ts";
import { effectiveSecrets, ExecutableMissingError, holdsShortSecret, redact, redactEvery, resolveExecutable, runProcess } from "./exec.ts";

/** What the kata layer needs from the settings. */
export type KataSettings = {
  kata: { executable: string; server: string; authToken: string | null; env: Record<string, string>; timeoutMs: number };
  /** The actor every write runs as; empty means no write is allowed. */
  writeActor: string;
  /** The only metadata keys a write may unset. */
  attentionKey: string;
  attentionMessageKey: string;
};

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

const optionalString = z.string().nullish().transform(value => value ?? null);

export const issueSchema = z.object({
  qualified_id: z.string(),
  short_id: z.string(),
  uid: optionalString,
  project_id: z.number().nullish().transform(value => value ?? null),
  project_name: optionalString,
  title: z.string().default(""),
  body: optionalString,
  status: z.string().default("open"),
  owner: optionalString,
  /** The actor Kata recorded as the issue's creator. */
  author: optionalString,
  priority: z.number().nullish().transform(value => value ?? null),
  labels: z.array(z.string()).nullish().transform(value => value ?? []),
  metadata: metadataSchema,
  revision: z.number().nullish().transform(value => value ?? null),
  created_at: optionalString,
  updated_at: optionalString,
  closed_at: optionalString,
  closed_reason: optionalString,
  web_url: optionalString,
  parent: peerSchema.nullish().transform(value => value ?? null),
  blocked_by: z.array(peerSchema).nullish().transform(value => value ?? []),
  child_counts: z.object({ open: z.number(), total: z.number() }).loose().nullish().transform(value => value ?? null),
}).loose();
export type KataIssue = z.infer<typeof issueSchema>;

/** The project of an issue: kata's `project_name`, or the part of the ref before `#`. */
export const projectOf = (issue: { qualified_id: string; project_name?: string | null }) =>
  issue.project_name || issue.qualified_id.slice(0, issue.qualified_id.indexOf("#"));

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

const readySchema = z.object({
  kata_api_version: z.number(),
  issues: z.array(issueSchema).nullable().transform(value => value ?? []),
  truncated: z.boolean().nullish().transform(value => value ?? false),
}).loose();

const projectsSchema = z.object({
  kata_api_version: z.number(),
  projects: z.array(z.object({ id: z.number(), name: z.string(), active: z.boolean().nullish() }).loose()).nullable().transform(value => value ?? []),
}).loose();
export type KataProject = { id: number; name: string };

const auditSchema = z.object({
  kata_api_version: z.number(),
  rows: z.array(z.object({
    time: z.string(),
    actor: optionalString,
    issue: z.string(),
    reason: optionalString,
    message: optionalString,
    evidence_types: z.array(z.string()).nullish().transform(value => value ?? []),
  }).loose()).nullable().transform(value => value ?? []),
}).loose();
export type KataCloseRow = z.infer<typeof auditSchema>["rows"][number];

const digestSchema = z.object({
  kata_api_version: z.number(),
  actors: z.array(z.object({
    actor: z.string(),
    issues: z.array(z.object({
      issue_uid: z.string(),
      issue_short_id: z.string().optional(),
      actions: z.array(z.string()).nullish().transform(value => value ?? []),
    }).loose()).nullable().transform(value => value ?? []),
  }).loose()).nullish().transform(value => value ?? []),
}).loose();
export type KataDigest = z.infer<typeof digestSchema>;

const metaGetSchema = z.object({
  kata_api_version: z.number(),
  revision: z.number(),
  metadata: metadataSchema,
}).loose();
export type KataMeta = { revision: number; metadata: Record<string, string> };

const linkSchema = z.object({ type: z.string(), from: peerSchema, to: peerSchema }).loose();
const commentSchema = z.object({
  /** The comment's immutable UID, which `decision.answer_id` records. */
  uid: optionalString,
  author: z.string().default(""),
  body: z.string().default(""),
  created_at: optionalString,
}).loose();

/**
 * `kata show --json`. Its `issue` is the full issue without `qualified_id` (and with `web_url` at
 * the top level), so it is parsed apart from list rows and keyed by the requested ref.
 */
export const showSchema = z.object({
  kata_api_version: z.number(),
  web_url: z.string().nullish(),
  issue: issueSchema.extend({ qualified_id: z.string().optional(), short_id: z.string().optional() }),
  comments: z.array(commentSchema).nullish().transform(value => value ?? []),
  comments_truncated: z.boolean().nullish().transform(value => value ?? false),
  links: z.array(linkSchema).nullish().transform(value => value ?? []),
  children: z.array(issueSchema).nullish().transform(value => value ?? []),
}).loose();
// Validate direct replies before accepting them. In particular, the CLI
// parser tolerates missing detail fields on older daemons, but accepting
// those defaults here would hide a difference in the HTTP envelope.
const httpSchemas: Record<string, z.ZodType> = {
  list: listPageSchema,
  ready: readySchema,
  projects: projectsSchema,
  audit: auditSchema,
  digest: digestSchema,
  show: showSchema.extend({
    web_url: z.string(),
    comments: z.array(commentSchema),
    links: z.array(linkSchema),
  }),
};

export type KataShow = {
  issue: KataIssue;
  comments: z.infer<typeof commentSchema>[];
  commentsTruncated: boolean;
  links: z.infer<typeof linkSchema>[];
  /** kata printed a links list, so links missing from it, such as a parent, do not exist. */
  linksRead: boolean;
  children: KataIssue[];
};

/** Parse `kata show <ref> --json`, using `ref` as the subject's qualified id. */
export function parseShow(raw: unknown, ref: string): KataShow {
  const show = showSchema.parse(raw);
  const issue: KataIssue = {
    ...show.issue,
    qualified_id: ref,
    short_id: show.issue.short_id ?? ref.slice(ref.indexOf("#") + 1),
    web_url: show.web_url ?? show.issue.web_url,
  };
  const linksRead = Array.isArray((raw as { links?: unknown } | null)?.links);
  return { issue, comments: show.comments, commentsTruncated: show.comments_truncated, links: show.links, linksRead, children: show.children };
}

export class KataError extends Error {
  readonly kind: KataErrorKind;
  /** kata's exit code, when kata ran and exited with an error. */
  readonly exitCode: number | null;
  /** The code in kata's error envelope, such as `idempotency_mismatch`. */
  readonly code: string | null;
  /** kata said a mutation may have reached the daemon ("mutation result may be unknown"). */
  readonly maybeSent: boolean;
  /** kata could not connect, so nothing was sent: it timed out connecting, or was refused. */
  readonly connect: "timeout" | "refused" | null;
  /** The write itself was never launched: the identity check before it failed. */
  readonly notLaunched: boolean;
  /** kata printed its error envelope, so the code, exit code and connect phrase are kata's own word. */
  readonly structured: boolean;
  constructor(kind: KataErrorKind, message: string, exitCode: number | null = null, code: string | null = null,
    signals: { maybeSent?: boolean; connect?: "timeout" | "refused" | null; structured?: boolean; notLaunched?: boolean } = {}) {
    super(message);
    this.kind = kind;
    this.exitCode = exitCode;
    this.code = code;
    this.maybeSent = signals.maybeSent ?? false;
    this.connect = signals.connect ?? null;
    this.structured = signals.structured ?? false;
    this.notLaunched = signals.notLaunched ?? false;
    this.name = "KataError";
  }
}

const copyOf = (error: KataError) => new KataError(error.kind, error.message, error.exitCode, error.code, { maybeSent: error.maybeSent, connect: error.connect, structured: error.structured, notLaunched: error.notLaunched });

/** kata's marker for a mutation that may have reached the daemon before the failure. */
const MAYBE_SENT = /mutation result may be unknown/i;
/** kata timed out connecting, before sending anything; read from kata's error line only. */
const CONNECT_TIMEOUT = /timed out while connecting/i;
const CONNECT_REFUSED = /connection refused|refused the connection/i;

/** Kata already holds a different comment under this idempotency key (kept for seven days). */
export function isIdempotencyMismatch(error: unknown): boolean {
  return error instanceof KataError && error.code === "idempotency_mismatch";
}

/** kata answered with a usage, validation, not-found, conflict or confirmation error: the daemon did nothing. */
const ANSWERED_EXIT_CODES = new Set([2, 3, 4, 5, 6]);

/**
 * Whether a failed write certainly did not reach Kata: the call was refused before it started,
 * kata was missing, or kata's error envelope says it could not connect or Kata answered with an
 * error. Anything else (a timeout waiting for the answer, a dropped connection, output that could
 * not be read, plain-text output without the envelope) may have landed.
 */
export function certainlyNotWritten(error: unknown): boolean {
  if (!(error instanceof KataError)) return false;
  // kata adds this to any failure after a mutation may have reached the daemon, whatever else it says.
  if (error.maybeSent) return false;
  if (error.kind === "refused" || error.kind === "executable_missing" || error.notLaunched) return true;
  if (!error.structured) return false;
  if (error.kind === "conflict") return true;
  if (error.exitCode !== null && ANSWERED_EXIT_CODES.has(error.exitCode)) return true;
  return error.kind === "daemon_unavailable" && error.connect !== null;
}

export type ListFilters = {
  project?: string;
  all?: boolean;
  labels?: string[];
  noLabels?: string[];
  status?: "open" | "closed" | "all";
  meta?: string[];
  includeTotal?: boolean;
  /** Rows to read, in pages of PAGE_SIZE in creation order following kata's cursor, before the list counts as cut off. */
  maxRows?: number;
};

export function listArgs(filters: ListFilters, cursor: string | null = null, limit = PAGE_SIZE): string[] {
  const args = ["list"];
  if (filters.all) args.push("--all");
  else if (filters.project) args.push("--project", filters.project);
  for (const label of filters.labels ?? []) args.push("--label", label);
  for (const label of filters.noLabels ?? []) args.push("--no-label", label);
  if (filters.status) args.push("--status", filters.status);
  for (const meta of filters.meta ?? []) args.push("--meta", meta);
  if (filters.includeTotal) args.push("--include-total");
  args.push("--sort", "created", "--limit", String(limit));
  if (cursor) args.push("--cursor", cursor);
  args.push("--json");
  return args;
}

/** A Kata ref such as `project#abc4`. Never starts with a dash, so it cannot pass for a flag. */
export const REF_PATTERN = /^[A-Za-z0-9][\w.-]*#[A-Za-z0-9]+$/;
export const isRef = (value: string) => REF_PATTERN.test(value);
/**
 * Kata 0.24's actor rule (internal/tokenactor), slightly stricter: not blank and not the reserved
 * `bootstrap` in any case, compared after NFKC (which folds ſ and the Kelvin sign like Go's
 * EqualFold, and also full-width letters, which Kata would accept), and no surrounding spaces. So
 * "Alice Smith" and "-alice" are actors. It is passed to kata only as one `--as=<actor>` argv
 * element, never through a shell.
 */
export const isValidActor = (actor: string) =>
  actor !== "" && actor === actor.trim() && actor.normalize("NFKC").toLowerCase() !== "bootstrap" && !actor.includes("\0");
export const MAX_BODY = 20_000;

/**
 * What each one-click close writes. Kata's own `duplicate` reason needs another issue as its
 * target, so a duplicate without one closes as wontfix and its message says so.
 */
export const CLOSES: Record<CloseKind, { reason: "--wontfix" | "--done"; message: string }> = {
  "not-doing": { reason: "--wontfix", message: "Closed as not doing by the human, with one click in the Kata task view. No further work is planned." },
  duplicate: { reason: "--wontfix", message: "Closed as a duplicate by the human, with one click in the Kata task view. No duplicate target was given." },
  "already-done": { reason: "--done", message: "Closed as already done by the human, with one click in the Kata task view." },
};
/** Kata takes `--done` only with evidence: the account that vouches for it, the write actor. */
const doneEvidence = (actor: string) => `external:${actor}`;

// ---------------------------------------------------------------------------------------------
// The command allowlist. Every kata call is checked against it before anything starts.

type FlagSpec = "bool" | "value";
type CommandSpec = {
  words: string[];
  positional: ((value: string, policy: KataSettings) => boolean)[];
  flags: Record<string, FlagSpec>;
  /** Flags that must be present. */
  required?: string[];
  /** A check of the parsed flag values. */
  check?: (flags: Map<string, string[]>, policy: KataSettings) => boolean;
  write?: boolean;
};

const anyRef = (value: string) => isRef(value);
const actorIs = (flags: Map<string, string[]>, policy: KataSettings) => {
  const as = flags.get("--as") ?? [];
  return isValidActor(policy.writeActor) && as.length === 1 && as[0] === policy.writeActor;
};
const once = (flags: Map<string, string[]>, ...names: string[]) => names.every(name => (flags.get(name)?.length ?? 0) <= 1);

/** An idempotency key of this plugin's. */
const WRITE_KEY = /^bb-ktv-[A-Za-z0-9-]{8,64}$/;

const COMMANDS: CommandSpec[] = [
  {
    words: ["list"], positional: [],
    flags: { "--all": "bool", "--project": "value", "--label": "value", "--no-label": "value", "--status": "value", "--meta": "value", "--include-total": "bool", "--limit": "value", "--sort": "value", "--cursor": "value", "--json": "bool" },
  },
  { words: ["ready"], positional: [], flags: { "--all": "bool", "--project": "value", "--limit": "value", "--json": "bool" } },
  { words: ["show"], positional: [anyRef], flags: { "--json": "bool" } },
  { words: ["projects", "list"], positional: [], flags: { "--json": "bool" } },
  { words: ["audit", "closes"], positional: [], flags: { "--project": "value", "--since": "value", "--json": "bool" } },
  { words: ["digest"], positional: [], flags: { "--project-id": "value", "--since": "value", "--json": "bool" } },
  { words: ["meta", "get"], positional: [anyRef], flags: { "--json": "bool" } },
  // The effective actor: kata status reports the daemon's identity for the token, if it has one.
  { words: ["status"], positional: [anyRef], flags: { "--json": "bool" } },
  // Writes: a comment, recording a decision's answer, clearing the two configured attention keys,
  // and the fixed one-click closes. Each runs as the write actor, and every one but the comment is
  // guarded by the issue revision.
  {
    words: ["comment"], positional: [anyRef], write: true,
    flags: { "--body": "value", "--as": "value", "--idempotency-key": "value", "--json": "bool" },
    required: ["--body", "--as", "--idempotency-key"],
    check: (flags, policy) => actorIs(flags, policy) && once(flags, "--body", "--idempotency-key") && flags.get("--body")![0]!.trim() !== ""
      && (flags.get("--body")![0]!.length <= MAX_BODY) && WRITE_KEY.test(flags.get("--idempotency-key")![0]!),
  },
  {
    words: ["meta", "set"], write: true,
    positional: [anyRef, key => key === ANSWER_KEY, value => /^[A-Za-z0-9:_-]{1,64}$/.test(value)],
    flags: { "--if-match": "value", "--as": "value", "--json": "bool" },
    required: ["--if-match", "--as"],
    check: (flags, policy) => actorIs(flags, policy) && once(flags, "--if-match") && /^\d+$/.test(flags.get("--if-match")![0]!),
  },
  {
    words: ["meta", "unset"], write: true,
    positional: [anyRef, (key, policy) => key !== "" && (key === policy.attentionKey || key === policy.attentionMessageKey)],
    flags: { "--if-match": "value", "--if-value": "value", "--as": "value", "--json": "bool" },
    required: ["--if-match", "--if-value", "--as"],
    check: (flags, policy) => actorIs(flags, policy) && once(flags, "--if-match", "--if-value") && /^\d+$/.test(flags.get("--if-match")![0]!),
  },
  {
    words: ["close"], positional: [anyRef], write: true,
    flags: { "--wontfix": "bool", "--done": "bool", "--message": "value", "--evidence": "value", "--if-match": "value", "--as": "value", "--idempotency-key": "value", "--json": "bool" },
    required: ["--message", "--if-match", "--as", "--idempotency-key"],
    check: (flags, policy) => {
      const evidence = flags.get("--evidence") ?? [];
      return actorIs(flags, policy) && once(flags, "--message", "--if-match", "--idempotency-key") && flags.has("--wontfix") !== flags.has("--done")
        && Object.values(CLOSES).some(close => flags.has(close.reason) && flags.get("--message")![0] === close.message)
        && (flags.has("--done") ? evidence.length === 1 && evidence[0] === doneEvidence(policy.writeActor) : evidence.length === 0)
        && /^\d+$/.test(flags.get("--if-match")![0]!) && WRITE_KEY.test(flags.get("--idempotency-key")![0]!);
    },
  },
];

/**
 * Throw unless `args` is one of the allowed kata commands with only its allowed flags. A value
 * may follow its flag or be joined to it with `=`; `--body`, `--message`, `--if-value` and `--as` must use `=`,
 * so free text never stands on its own as an argument.
 */
export function assertAllowed(args: readonly string[], policy: KataSettings): void {
  const refuse = (): never => { throw new KataError("refused", `The plugin does not run kata ${args.slice(0, 2).filter(arg => !arg.startsWith("-")).join(" ") || "with these arguments"}.`); };
  const spec = COMMANDS.find(command => command.words.every((word, index) => args[index] === word));
  if (!spec) return refuse();
  let index = spec.words.length;
  for (const accepts of spec.positional) {
    const value = args[index++];
    if (value === undefined || value.startsWith("-") || !accepts(value, policy)) return refuse();
  }
  const flags = new Map<string, string[]>();
  while (index < args.length) {
    const token = args[index++]!;
    const eq = token.indexOf("=");
    const name = eq > 0 ? token.slice(0, eq) : token;
    const kind = spec.flags[name];
    if (!kind || !name.startsWith("--")) return refuse();
    let value = "";
    if (kind === "value") {
      if (eq > 0) value = token.slice(eq + 1);
      else {
        if (name === "--body" || name === "--message" || name === "--if-value" || name === "--as") return refuse();
        const next = args[index++];
        if (next === undefined || next.startsWith("-")) return refuse();
        value = next;
      }
    } else if (eq > 0) return refuse();
    flags.set(name, [...flags.get(name) ?? [], value]);
  }
  if (!flags.has("--json")) return refuse();
  if (spec.required?.some(name => !flags.has(name))) return refuse();
  if (spec.write && !spec.check?.(flags, policy)) return refuse();
}

/** The write commands, built only from validated values. */
export const writeArgs = {
  comment: (ref: string, body: string, actor: string, key: string) =>
    ["comment", ref, `--body=${body}`, `--as=${actor}`, "--idempotency-key", `bb-ktv-${key}`, "--json"],
  unset: (ref: string, key: string, ifMatch: number, ifValue: string, actor: string) =>
    ["meta", "unset", ref, key, "--if-match", String(ifMatch), `--if-value=${ifValue}`, `--as=${actor}`, "--json"],
  answer: (ref: string, commentId: string, ifMatch: number, actor: string) =>
    ["meta", "set", ref, ANSWER_KEY, commentId, "--if-match", String(ifMatch), `--as=${actor}`, "--json"],
  close: (ref: string, as: CloseKind, ifMatch: number, actor: string, key: string) => {
    const { reason, message } = CLOSES[as];
    return ["close", ref, reason, `--message=${message}`, ...reason === "--done" ? [`--evidence=${doneEvidence(actor)}`] : [],
      "--if-match", String(ifMatch), `--as=${actor}`, "--idempotency-key", `bb-ktv-${key}`, "--json"];
  },
};

/** The issue revision a write printed, wherever kata put it; null when it printed none. */
/** What a write's answer says: the revision it left, the actor Kata recorded it as, and a new comment's UID. */
export type WriteReceipt = { revision: number | null; actor: string | null; id?: string | null };
const textAt = (raw: unknown, object: string, field: string): string | null => {
  const value = ((raw as Record<string, Record<string, unknown> | undefined> | null)?.[object])?.[field];
  return typeof value === "string" && value !== "" ? value : null;
};
const statusSchema = z.object({ actor: z.string().nullish(), actor_source: z.string() });
/** The token's actor from kata status, or null when the token has none; a daemon source without an actor is no answer. */
function tokenActorOf(status: z.infer<typeof statusSchema>): string | null {
  if (status.actor_source !== "daemon") return null;
  if (!status.actor?.trim()) throw new KataError("failed", "kata status reported a token identity without its actor");
  return status.actor;
}
/** The code of the refusal when Kata would record a write as someone other than shown. */
export const ACTOR_MISMATCH = "actor_mismatch";
const isWrite = (args: readonly string[]) => args[0] === "comment" || args[0] === "close" || (args[0] === "meta" && (args[1] === "unset" || args[1] === "set"));

export function revisionOf(raw: unknown): number | null {
  const record = (raw ?? {}) as Record<string, unknown>;
  for (const candidate of [record.revision, (record.issue as Record<string, unknown> | undefined)?.revision, record.issue_revision]) {
    if (typeof candidate === "number" && Number.isInteger(candidate)) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------

const DNS_FALLBACK = "netdns=go";
/** kata variables that name an actor, author or session (from kata 0.24). */
const INHERITED_IDENTITY = ["KATA_ACTOR", "KATA_AUTHOR", "KATA_TEAMMATE", "KATA_MCP_ACTOR", "KATA_ALIAS_IDENTITY", "KATA_INBOX_USER", "KATA_SESSION_ID", "KATA_TRANSCRIPT_AGENT", "KATA_TRANSCRIPT_SESSION_ID"];
/** Rows per list page, shared by both transports. */
const PAGE_SIZE = 1000;
/** A list's row cap when the caller sets none. */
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
 * alone in its place, ahead of every call that has not started.
 */
export class RetryAlone {
  readonly retry: () => Promise<unknown>;
  constructor(retry: () => Promise<unknown>) { this.retry = retry; }
}

type Waiting = { alone: () => boolean; retry: boolean; start: (alone: boolean) => void; skip: () => boolean };

/**
 * State shared by every kata call of the plugin: one queue, and the connections that needed the
 * DNS fallback, keyed by everything that picks the connection, so the preference never carries
 * over to another endpoint or environment. Reads run up to PARALLEL_CALLS at once. With Go's own
 * resolver (the DNS fallback, or a GODEBUG in kataEnv) concurrent kata calls time out while
 * connecting while sequential ones do not, so there every call runs alone, as do writes and the
 * retry after a connect timeout.
 */
export class KataConnections {
  readonly http = new KataHttp();
  private readonly fallbackKeys = new Set<string>();
  private readonly waiting: Waiting[] = [];
  private running = 0;
  private exclusive = false;
  private key(config: KataSettings) {
    return JSON.stringify([config.kata.executable, config.kata.server, config.kata.env]);
  }
  usesDnsFallback(config: KataSettings) { return this.fallbackKeys.has(this.key(config)); }
  rememberDnsFallback(config: KataSettings) { this.fallbackKeys.add(this.key(config)); }
  /** Whether calls on this connection run one at a time: Go's own resolver may be in use. */
  runsAlone(config: KataSettings) { return this.usesDnsFallback(config) || "GODEBUG" in config.kata.env; }
  /**
   * Run `fn` in the order queued, once a slot is free: beside up to PARALLEL_CALLS - 1 other calls,
   * or with none when `alone()`, asked as it starts, says so; `fn` is told which. A call that
   * throws RetryAlone hands its slot to its retry, which runs alone ahead of every call not yet
   * started. When `signal` aborts, the caller stops waiting at once; the queue still waits for a
   * call that already started, and skips one that had not.
   */
  schedule<T>(fn: (alone: boolean) => Promise<T>, alone: () => boolean, signal?: AbortSignal): Promise<T> {
    const job = new Promise<T>((resolve, reject) => {
      const enqueue = (run: (alone: boolean) => Promise<unknown>, mustRunAlone: () => boolean, retry: boolean) => {
        const entry: Waiting = {
          alone: mustRunAlone, retry,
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
              if (error instanceof RetryAlone) enqueue(() => error.retry(), () => true, true);
              else reject(error);
            }).finally(() => {
              this.running -= 1;
              if (asAlone) this.exclusive = false;
              this.next();
            });
          },
        };
        // A retry goes after the retries already waiting, ahead of every other call.
        const at = retry ? this.waiting.findIndex(each => !each.retry) : -1;
        this.waiting.splice(at < 0 ? this.waiting.length : at, 0, entry);
      };
      enqueue(fn as (alone: boolean) => Promise<unknown>, alone, false);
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
 * Runs allowed kata commands with one run's settings. The first call runs without `GODEBUG`;
 * when kata times out while connecting, it retries once with `GODEBUG=netdns=go` and keeps
 * whichever variant worked for that connection. A `GODEBUG` in `kataEnv` always wins.
 */
export class KataClient {
  private readonly config: KataSettings;
  private readonly connections: KataConnections;
  /** Set by the first "daemon unavailable" error; later calls of this client fail at once with it. */
  private down: KataError | null = null;
  /** Runs inside the queue right before each kata process starts, retries included; throwing stops it. */
  private readonly beforeLaunch: (() => Promise<void> | void) | null;

  constructor(config: KataSettings, connections: KataConnections, options: { beforeLaunch?: () => Promise<void> | void } = {}) {
    this.config = config;
    this.connections = connections;
    this.beforeLaunch = options.beforeLaunch ?? null;
  }

  /**
   * List issues. Every page is read before returning, up to `maxRows`, so callers can sort the
   * whole set. An issue on two pages (a reimport can move its creation time) is listed once, as
   * last read.
   */
  async list(filters: ListFilters, signal?: AbortSignal): Promise<KataList> {
    const byId = new Map<string, KataIssue>();
    const done = (truncated: boolean, total: number | null) => ({ issues: [...byId.values()], truncated, total });
    const maxRows = filters.maxRows ?? MAX_ROWS;
    let cursor: string | null = null;
    for (let read = 0; ;) {
      const limit = Math.min(PAGE_SIZE, maxRows - read);
      const page: z.infer<typeof listPageSchema> = parseOutput(listPageSchema, await this.run(listArgs(filters, cursor, limit), signal), "list");
      read += limit;
      for (const issue of page.issues) byId.set(issue.uid ?? issue.qualified_id, issue);
      cursor = page.next_cursor;
      // A last page that says it is not complete, yet gives no cursor, leaves rows unread.
      if (!cursor) return done(page.truncated || page.complete === false, page.total);
      if (read >= maxRows) return done(true, page.total);
    }
  }

  async ready(signal?: AbortSignal): Promise<{ issues: KataIssue[]; truncated: boolean }> {
    return parseOutput(readySchema, await this.run(["ready", "--all", "--json"], signal), "ready");
  }

  async projects(signal?: AbortSignal): Promise<KataProject[]> {
    const parsed = parseOutput(projectsSchema, await this.run(["projects", "list", "--json"], signal), "projects list");
    return parsed.projects.filter(project => project.active !== false).map(({ id, name }) => ({ id, name }));
  }

  async closes(project: string, since: string, signal?: AbortSignal): Promise<KataCloseRow[]> {
    return parseOutput(auditSchema, await this.run(["audit", "closes", "--project", project, "--since", since, "--json"], signal), "audit closes").rows;
  }

  async digest(projectId: number, days: number, signal?: AbortSignal): Promise<KataDigest> {
    return parseOutput(digestSchema, await this.run(["digest", "--project-id", String(projectId), "--since", `${days}d`, "--json"], signal), "digest");
  }

  async show(ref: string, signal?: AbortSignal): Promise<KataShow> {
    const raw = await this.run(["show", ref, "--json"], signal);
    try { return parseShow(raw, ref); } catch { throw new KataError("failed", "kata show printed JSON in an unexpected shape"); }
  }

  async meta(ref: string, signal?: AbortSignal): Promise<KataMeta> {
    const parsed = parseOutput(metaGetSchema, await this.run(["meta", "get", ref, "--json"], signal), "meta get");
    return { revision: parsed.revision, metadata: parsed.metadata };
  }

  /**
   * The actor Kata attributes writes to when the token carries an identity (kata status reports
   * it with source `daemon`; Kata then ignores `--as`), or null when writes keep `--as`.
   * Throws when kata's answer does not say.
   */
  async tokenActor(ref: string, signal?: AbortSignal): Promise<string | null> {
    return tokenActorOf(parseOutput(statusSchema, await this.run(["status", ref, "--json"], signal), "status"));
  }

  /**
   * Post a comment as the write actor; `key` makes it idempotent (`bb-ktv-<key>`), so a retry
   * posts it once. Returns the revision and the author Kata recorded, if it printed them. Never
   * aborted once started.
   */
  async comment(ref: string, body: string, key: string): Promise<WriteReceipt> {
    const raw = await this.run(writeArgs.comment(ref, body, this.config.writeActor, key));
    return { revision: revisionOf(raw), actor: textAt(raw, "comment", "author") ?? textAt(raw, "event", "actor"), id: textAt(raw, "comment", "uid") };
  }

  /** Record a decision's answer: set `decision.answer_id` to the comment's UID, only if the issue is still at `ifMatch`. */
  async setAnswer(ref: string, commentId: string, ifMatch: number): Promise<WriteReceipt> {
    const raw = await this.run(writeArgs.answer(ref, commentId, ifMatch, this.config.writeActor));
    return { revision: revisionOf(raw), actor: textAt(raw, "event", "actor") };
  }

  /** Clear one attention key only if the issue is still at `ifMatch` and the key still holds `ifValue`. */
  async unset(ref: string, key: string, ifMatch: number, ifValue: string): Promise<WriteReceipt> {
    const raw = await this.run(writeArgs.unset(ref, key, ifMatch, ifValue, this.config.writeActor));
    return { revision: revisionOf(raw), actor: textAt(raw, "event", "actor") };
  }

  /** Close the issue in one of the fixed ways, only if it is still at `ifMatch`. */
  async close(ref: string, as: CloseKind, ifMatch: number, key: string): Promise<WriteReceipt> {
    const raw = await this.run(writeArgs.close(ref, as, ifMatch, this.config.writeActor, key));
    return { revision: revisionOf(raw), actor: textAt(raw, "event", "actor") };
  }

  /**
   * kata's environment. KATA_SERVER is always the configured endpoint: kata never replaces an
   * explicit target, while without one it may start or pick a local daemon. A `--daemon`
   * default from the environment would outrank it, so KATA_DAEMON is dropped.
   */
  private env(config: KataSettings, dnsFallback: boolean): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // An identity inherited from the plugin host's environment never reaches kata; `--as` and
    // `kataEnv` say who acts.
    for (const name of INHERITED_IDENTITY) delete env[name];
    if (config.kata.authToken) env.KATA_AUTH_TOKEN = config.kata.authToken;
    if (dnsFallback) env.GODEBUG = env.GODEBUG ? `${env.GODEBUG},${DNS_FALLBACK}` : DNS_FALLBACK;
    // kata's connect and request budget stays under the watchdog, so a connect timeout surfaces
    // as kata's own error (which triggers the DNS retry) instead of the watchdog killing it.
    env.KATA_HTTP_TIMEOUT = `${connectSeconds(config.kata.timeoutMs)}s`;
    const merged: NodeJS.ProcessEnv = { ...env, ...config.kata.env, KATA_SERVER: config.kata.server };
    delete merged.KATA_DAEMON;
    return merged;
  }

  /**
   * Run one allowed kata command and parse its JSON. Error text never carries the token,
   * `kataEnv` values or other credentials. Public so the allowlist is the only gate to kata.
   */
  async run(args: string[], signal?: AbortSignal): Promise<unknown> {
    const config = this.config;
    if (this.down) throw copyOf(this.down);
    try {
      // Whether the call runs alone is settled as it starts: the fallback may be found meanwhile.
      return await this.connections.schedule(alone => this.guarded(() => this.jsonWithRetry(config, args, signal, !alone)),
        () => isWrite(args) || this.connections.runsAlone(config), signal);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const secrets = secretsOf(this.env(config, false), config);
      let failure: KataError;
      // A KataError's text is the plugin's own, or kata's output already redacted or withheld.
      if (error instanceof KataError) failure = error;
      else if (signal?.aborted && (signal.reason as Error | undefined)?.name === "TimeoutError") {
        failure = new KataError("daemon_unavailable", "Kata did not finish reading in time");
      } else if (error.name === "AbortError" || signal?.aborted) throw error;
      else failure = new KataError("failed", redactEvery(error.message, secrets));
      // Once Kata is unavailable, the rest of the run does not wait for it again.
      if (failure.kind === "daemon_unavailable") this.down = failure;
      throw failure;
    }
  }

  /**
   * One try of a call, in its queue slot. It never runs once this client found Kata unavailable,
   * and a failure that finds Kata unavailable is latched before the slot frees, so the queue never
   * starts this client's next call or retry before it knows. Only this client's own calls count.
   */
  private async guarded<T>(attempt: () => Promise<T>): Promise<T> {
    if (this.down) throw this.down;
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof KataError && error.kind === "daemon_unavailable") this.down ??= error;
      throw error;
    }
  }

  /**
   * A connect timeout is retried once: with the DNS fallback unless `kataEnv` sets GODEBUG, after
   * a short pause when the fallback was already in use. A fallback that worked is remembered.
   * Retrying is safe for writes too: kata had not reached the daemon, so nothing was sent. A read
   * running `parallel` with others hands its retry to the queue to run alone, without the pause,
   * as its first try did not use the fallback; `first` is then that try's failure. Each try runs
   * through `guarded`.
   */
  private async jsonWithRetry(config: KataSettings, args: string[], signal: AbortSignal | undefined, parallel: boolean, first?: KataError): Promise<unknown> {
    const configuredGodebug = "GODEBUG" in config.kata.env;
    const useFallback = this.connections.usesDnsFallback(config) && !configuredGodebug;
    let error: unknown = first;
    if (!first) {
      try {
        return await this.attempt(config, args, useFallback, signal);
      } catch (caught) {
        error = caught;
      }
      // Only a pure connect failure is retried: with kata's "may be unknown" marker the first try
      // may have landed, and a retry could repeat or misreport it.
      const connectTimeout = error instanceof KataError && error.kind === "daemon_unavailable"
        && error.connect === "timeout" && !error.maybeSent;
      if (!connectTimeout) throw error;
      if (parallel) {
        throw new RetryAlone(() => this.guarded(() => this.jsonWithRetry(config, args, signal, false, error as KataError)));
      }
      if (useFallback || configuredGodebug) await pause(RETRY_PAUSE_MS, signal);
    }
    let result;
    try {
      result = await this.attempt(config, args, !configuredGodebug, signal);
    } catch (retryError) {
      // A failed retry tells nothing about the first try. When that one may have landed, its
      // outcome stands, so it stays unknown; a retry refused before it started does the same.
      // Otherwise the retry's own reason is the one to report (such as a token that now acts as
      // someone else), unless only a scope check refused it.
      if (isWrite(args) && !certainlyNotWritten(error)) throw error;
      if (retryError instanceof KataError && retryError.kind === "refused" && !retryError.notLaunched) throw error;
      throw retryError;
    }
    if (!configuredGodebug) this.connections.rememberDnsFallback(config);
    return result;
  }

  /**
   * Run `kata status <ref> --json` as the write would run, and refuse the write unless Kata would
   * record it as the write actor: the token has no identity (so `--as` counts) or its identity is
   * the write actor. Any failure stops the write before it launches; a connect timeout keeps its
   * kind, so the write's own connect retry applies.
   */
  private async confirmActor(config: KataSettings, executable: string, env: NodeJS.ProcessEnv, ref: string, signal?: AbortSignal): Promise<void> {
    const command = ["status", ref, "--json"];
    assertAllowed(command, config);
    const notLaunched = (error: unknown): never => {
      const failure = error instanceof KataError ? error : new KataError("failed", redactEvery(error instanceof Error ? error.message : String(error), secretsOf(env, config)));
      throw new KataError(failure.kind === "conflict" ? "failed" : failure.kind, `Kata did not confirm the actor this write would be recorded as: ${failure.message}`,
        null, null, { connect: failure.connect, notLaunched: true });
    };
    let result;
    try { result = await runProcess(executable, command, { env, timeoutMs: config.kata.timeoutMs, signal }); } catch (error) {
      if (error instanceof ExecutableMissingError) {
        throw new KataError("executable_missing", redactEvery(`kata was not found at "${config.kata.executable}". Set kataExecutable to its absolute path.`, secretsOf(env, config)));
      }
      throw error;
    }
    if (result.timedOut) notLaunched(new KataError("daemon_unavailable", `kata status did not answer within ${Math.round(config.kata.timeoutMs / 1000)}s`));
    if (result.code !== 0) notLaunched(kataFailure(result.code, result.stderr || result.stdout, { command: "status", secrets: secretsOf(env, config) }));
    let actor: string | null;
    try { actor = tokenActorOf(statusSchema.parse(JSON.parse(result.stdout))); } catch (error) { return notLaunched(error instanceof KataError ? error : new KataError("failed", "kata status printed output in an unexpected shape")); }
    if (actor !== null && actor !== config.writeActor) {
      throw new KataError("refused", `the Kata token now acts as ${actor}, not as ${config.writeActor} as shown`, null, ACTOR_MISMATCH, { notLaunched: true });
    }
  }

  private async attempt(config: KataSettings, args: string[], dnsFallback: boolean, signal?: AbortSignal): Promise<unknown> {
    assertAllowed(args, config);
    if (!config.kata.server) throw new KataError("failed", "Set kataServer so kata talks to an explicit daemon.");
    await this.beforeLaunch?.();
    const env = this.env(config, dnsFallback);
    const executable = resolveExecutable(config.kata.executable, [], env.PATH);
    // Keep Go-specific options and retries on the CLI. If HTTP cannot handle
    // this read, the CLI gets the time left in the same queue slot.
    let timeoutMs = config.kata.timeoutMs;
    if (!dnsFallback && !("GODEBUG" in config.kata.env) && !("KATA_HTTP_TIMEOUT" in config.kata.env) && !this.beforeLaunch && !isWrite(args)) {
      const start = performance.now();
      const value = await this.connections.http.read(args, {
        schema: httpSchemas[args[0]!],
        executable, env, timeoutMs, signal, maxBytes: args[0] === "list" ? LIST_MAX_BYTES : 8 * 1024 * 1024,
      });
      if (value) return value;
      timeoutMs -= Math.floor(performance.now() - start);
      env.KATA_HTTP_TIMEOUT = `${connectSeconds(timeoutMs)}s`;
      if (timeoutMs <= 0) throw new KataError("daemon_unavailable", `kata did not answer within ${Math.round(config.kata.timeoutMs / 1000)}s`);
    }
    if (isWrite(args)) {
      // kata reads its credentials on every run (KATA_AUTH_TOKEN_FILE may change under it), so
      // right before each write, with the same environment, Kata must confirm who it would
      // record. The settings may change while it answers, so they are checked again after it,
      // and the write spawns with no other wait in between.
      await this.confirmActor(config, executable, env, args[0] === "meta" ? args[2]! : args[1]!, signal);
      await this.beforeLaunch?.();
    }
    let result;
    try {
      result = await runProcess(executable, args, { env, timeoutMs, signal, ...args[0] === "list" ? { maxBytes: LIST_MAX_BYTES } : {} });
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
    // Only diagnostics are redacted, after kata's failure is classified on them; parsed output stays as printed.
    if (result.code !== 0) throw kataFailure(result.code, result.stderr || result.stdout, { command: commandOf(args), secrets: secretsOf(env, config) });
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new KataError("failed", `kata ${args[0]} printed output that is not JSON`);
    }
  }
}

/** The kata command, without its values: those may be the user's text. */

const commandOf = (args: readonly string[]) => (["meta", "audit", "projects"].includes(args[0]!) ? args.slice(0, 2) : args.slice(0, 1)).join(" ");
function parseOutput<T>(schema: z.ZodType<T>, raw: unknown, command: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new KataError("failed", `kata ${command} printed JSON in an unexpected shape`);
  return parsed.data;
}

/** kata's own time limit: at most 5s (its default), and at most half the watchdog. */
export function connectSeconds(timeoutMs: number): number {
  return Math.max(1, Math.min(5, Math.floor(timeoutMs / 2000)));
}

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
 * Map kata's failure to a KataError. Exit 5 is a conflict. The outcome is classified on kata's raw
 * output, before any redaction, since a configured value can be any word. When kata printed its
 * error envelope, only the envelope's code and message count, never a preamble. Otherwise its last
 * three lines decide a connect failure (so a help line after it does not hide it), and the "may be
 * unknown" marker counts anywhere. Only the text shown is redacted, before anything shortens it,
 * or withheld whole when it holds a secret too short to redact.
 */
export function kataFailure(code: number | null, output: string, shown: { command?: string; secrets?: string[] } = {}): KataError {
  let kind: KataErrorKind = code === 7 ? "daemon_unavailable" : code === 5 ? "conflict" : "failed";
  let envelopeCode: string | null = null;
  let envelopeMessage: string | null = null;
  const envelope = errorEnvelope(output);
  const structured = envelope !== null;
  if (envelope) {
    if (typeof envelope.code === "string") envelopeCode = envelope.code;
    if (typeof envelope.message === "string" && envelope.message) envelopeMessage = envelope.message;
    if (envelope.code === "daemon_unavailable") kind = "daemon_unavailable";
  }
  const error = structured ? `${envelopeCode ?? ""} ${envelopeMessage ?? ""}` : output.trim().split("\n").slice(-3).join(" ");
  const connect = CONNECT_TIMEOUT.test(error) ? "timeout" as const : CONNECT_REFUSED.test(error) ? "refused" as const : null;
  const maybeSent = MAYBE_SENT.test(structured ? error : output);
  const secrets = shown.secrets ?? [];
  const text = envelopeMessage ?? output;
  let message: string;
  const header = /\bauthorization["']?\s*[:=]\s*\S/i.test(text);
  if (header || holdsShortSecret(text, secrets)) {
    const phrases = [connect === "timeout" ? "timed out while connecting" : connect === "refused" ? "connection refused" : null, maybeSent ? "mutation result may be unknown" : null].filter(Boolean);
    message = `kata ${shown.command ?? "command"} failed${phrases.length ? ` (${phrases.join("; ")})` : ""}`
      + (header ? " (credential withheld)" : "; its diagnostic was withheld because it may contain a credential too short to redact");
  } else {
    const clean = redact(text, secrets);
    message = envelopeMessage !== null ? clean : clean.trim().split("\n").slice(-3).join(" ").slice(0, 400) || `kata exited with ${code}`;
  }
  return new KataError(kind, message, code, envelopeCode, { maybeSent, connect, structured });
}
