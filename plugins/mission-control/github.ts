import { createHash } from "node:crypto";
import { z } from "zod";
import type { PrRow, PrStatus } from "./contract.ts";
import { ExecutableMissingError, resolveExecutable, runProcess, type ExecResult } from "./exec.ts";
import type { PrTarget } from "./prs.ts";

/** Runs `gh` with the given arguments. Rejects with ExecutableMissingError when gh cannot start. */
export type GhExec = (args: string[], signal: AbortSignal) => Promise<ExecResult>;

/** Homebrew's install locations, used when a bare `gh` is not on the bb server's PATH. */
const GH_FALLBACKS = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
const TIMEOUT_MS = 12_000;
const CREDENTIAL_TIMEOUT_MS = 5_000;

/**
 * Run the configured `gh` with the bb server's own login. It never prompts, and its diagnostics
 * are never shown: they can echo request details or credentials, so callers keep only the outcome.
 */
export function ghExec(executable: string, timeoutMs = TIMEOUT_MS): GhExec {
  return (args, signal) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", GH_PAGER: "cat" };
    delete env.GH_DEBUG;
    return runProcess(resolveExecutable(executable, GH_FALLBACKS, env.PATH), args, { env, timeoutMs, signal, maxBytes: 4 * 1024 * 1024 });
  };
}

/** Which github.com login gh uses: a fingerprint of its token, or the setup step it is missing. */
export type GhCredential = { fingerprint: string } | { setup: GhSetup };

/**
 * Fingerprint gh's github.com token, so cached rows and backoff belong to one login. The token is
 * hashed in memory and dropped; it is never stored, logged or returned. Any failure reads as no login.
 */
export async function ghCredential(executable: string, signal: AbortSignal, exec = ghExec(executable, CREDENTIAL_TIMEOUT_MS)): Promise<GhCredential> {
  let result: ExecResult;
  try {
    result = await exec(["auth", "token", "--hostname", "github.com"], signal);
  } catch (error) {
    signal.throwIfAborted();
    return { setup: error instanceof ExecutableMissingError ? "missing" : "login" };
  }
  const token = result.stdout.trim();
  if (result.code !== 0 || result.timedOut || result.truncated || !token) return { setup: "login" };
  return { fingerprint: createHash("sha256").update(token).digest("hex") };
}

/** The query and its arguments. Values are passed as typed fields, never spliced into the query. */
function request(batch: PrTarget[]) {
  const args: string[] = [];
  const params: string[] = [];
  const fields = batch.map(({ owner, repo, number }, i) => {
    params.push(`$o${i}:String!, $r${i}:String!, $n${i}:Int!`);
    // -f sends a string as is; -F turns the PR number into an Int.
    args.push("-f", `o${i}=${owner}`, "-f", `r${i}=${repo}`, "-F", `n${i}=${number}`);
    return `p${i}: repository(owner:$o${i}, name:$r${i}) {
      pullRequest(number:$n${i}) {
        title state isDraft updatedAt mergedAt reviewDecision
        commits(last:1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }`;
  });
  const query = `query(${params.join(",")}) { rateLimit { cost remaining resetAt } ${fields.join("\n")} }`;
  return ["api", "graphql", "--hostname", "github.com", "--include", "-f", `query=${query}`, ...args];
}

type GhResponse = { status: number; headers: Headers; body: unknown };

/** Split `gh api --include` output into the HTTP status, headers and JSON body. */
export function parseIncluded(stdout: string): GhResponse | null {
  const end = /\r?\n\r?\n/.exec(stdout);
  if (!end) return null;
  const [statusLine, ...lines] = stdout.slice(0, end.index).split(/\r?\n/);
  const status = /^HTTP\/[\d.]+ (\d{3})\b/.exec(statusLine ?? "");
  if (!status) return null;
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(":");
    try { if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim()); } catch { /* Skip a malformed header. */ }
  }
  let body: unknown = null;
  try { body = JSON.parse(stdout.slice(end.index + end[0].length)); } catch { /* An unreadable body reads as empty. */ }
  return { status: Number(status[1]), headers, body };
}

/**
 * What a `gh` run answered. Without an HTTP response, exit code 4 means gh has no login, and a
 * rate limit gh reported is kept as one; anything else (a network error, a timeout) is transient.
 */
function responseOf(result: ExecResult): GhResponse | null {
  if (result.timedOut || result.truncated) return null;
  const response = parseIncluded(result.stdout);
  if (response) return response;
  if (result.code === 4) return { status: 401, headers: new Headers(), body: null };
  if (/rate limit|HTTP 429/i.test(result.stderr)) return { status: 429, headers: new Headers(), body: null };
  return null;
}

const envelope = z.object({
  data: z.record(z.string(), z.unknown()).nullish(),
  errors: z.array(z.object({ type: z.string().optional(), message: z.string().optional(), path: z.array(z.unknown()).nullish() })).optional(),
  message: z.string().optional(),
});
const budget = z.object({ cost: z.number(), remaining: z.number(), resetAt: z.string() });
const pull = z.object({ pullRequest: z.object({
  title: z.string().nullish(), state: z.enum(["OPEN", "MERGED", "CLOSED"]), isDraft: z.boolean().nullish(),
  updatedAt: z.string().nullish(), mergedAt: z.string().nullish(),
  reviewDecision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]).nullish(),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({
    statusCheckRollup: z.object({ state: z.enum(["SUCCESS", "PENDING", "EXPECTED", "FAILURE", "ERROR"]) }).nullish(),
  }).nullish() }).nullable()).nullish() }).nullish(),
}) });

/** Why GitHub cannot be read until the bb server is set up: gh is missing, or has no login. */
export type GhSetup = "missing" | "login";
export type GithubRead = { rows: PrRow[]; failed: number; read: number; stale: boolean; retryAt: number | null; setup?: GhSetup };

/** Retained per gh executable and login so even an explicit refresh respects GitHub's backoff. */
export class GithubReads {
  retryAt = 0;
  private delay = 60_000;
  private readonly exec: GhExec;

  constructor(exec: GhExec) {
    this.exec = exec;
  }

  async read(targets: PrTarget[], signal: AbortSignal, previous: PrStatus | null): Promise<GithubRead> {
    const rows: PrRow[] = [];
    let failed = 0, read = 0, stale = false;
    const cached = new Map([...previous?.active ?? [], ...previous?.merged ?? []].map(row => [row.url, row]));
    const keep = (target: PrTarget) => {
      failed++;
      const prior = cached.get(target.url);
      if (prior) {
        rows.push({ ...prior, issues: target.issues });
        stale = true;
      }
    };
    const setup = (reason: GhSetup): GithubRead => ({ rows: [], failed: 0, read: 0, stale: false, retryAt: null, setup: reason });
    let hitLimit = false;
    for (let offset = 0; offset < targets.length; offset += 20) {
      signal.throwIfAborted();
      if (this.retryAt > Date.now()) {
        targets.slice(offset).forEach(keep);
        break;
      }
      const batch = targets.slice(offset, offset + 20);
      let response: GhResponse | null;
      try {
        response = responseOf(await this.exec(request(batch), signal));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ExecutableMissingError) return setup("missing");
        response = null;
      }
      signal.throwIfAborted();
      if (!response) {
        targets.slice(offset).forEach(keep);
        break;
      }
      if (response.status === 401) return setup("login");
      const body = envelope.safeParse(response.body).data ?? {};
      const quota = budget.safeParse(body.data?.rateLimit).data;
      const retry = response.headers.get("retry-after");
      const exhausted = response.headers.get("x-ratelimit-remaining") === "0" || (quota && quota.remaining < Math.max(1, quota.cost));
      const limited = response.status === 429 || retry || exhausted || /rate limit/i.test(body.message ?? "")
        || body.errors?.some(error => error.type === "RATE_LIMITED" || /rate limit/i.test(error.message ?? ""));
      if (limited) {
        hitLimit = true;
        const reset = exhausted ? Date.parse(quota?.resetAt ?? "") || Number(response.headers.get("x-ratelimit-reset")) * 1000 : 0;
        const now = Date.now();
        const wait = retry ? Number(retry) * 1000 || Date.parse(retry) - now : 0;
        this.retryAt = Math.max(reset || 0, now + (wait > 0 ? wait : reset > now ? 0 : this.delay));
        this.delay = Math.min(this.delay * 2, 3600_000);
      } else {
        this.retryAt = 0;
      }
      if (response.status >= 300 || !body.data) {
        if (response.status === 403 && !limited) {
          rows.length = 0;
          read = 0;
          failed = targets.length;
        } else if (limited || response.status >= 500 || response.status === 408) {
          targets.slice(offset).forEach(keep);
        } else failed += targets.length - offset;
        break;
      }
      const errors = body.errors ?? [];
      if (errors.some(error => !error.path?.length || error.path[0] === "rateLimit")) failed++;
      for (const [i, { url, label, issues }] of batch.entries()) {
        const alias = `p${i}`;
        const pr = pull.safeParse(body.data[alias]).data?.pullRequest;
        const affected = errors.filter(error => error.path?.[0] === alias);
        if (!pr) {
          if (limited && !affected.some(error => error.type === "FORBIDDEN" || error.type === "NOT_FOUND")) keep(batch[i]);
          else failed++;
          continue;
        }
        if (pr.state === "CLOSED") { read++; continue; }
        const merged = pr.state === "MERGED";
        const at = Date.parse((merged ? pr.mergedAt : pr.updatedAt) ?? "");
        if (!Number.isFinite(at)) { failed++; continue; }
        read++;
        const commit = pr.commits?.nodes?.[0]?.commit;
        rows.push({
          url, label, issues, at, title: pr.title ?? "Title unknown",
          state: merged ? "Merged" : pr.isDraft == null ? "Unknown" : pr.isDraft ? "Draft" : "Open",
          checks: affected.some(error => error.path?.includes("commits")) ? null : commit?.statusCheckRollup?.state ?? null,
          review: affected.some(error => error.path?.includes("reviewDecision")) ? "UNKNOWN" : pr.reviewDecision ?? null,
        });
      }
      // A completed pass can include individual PRs that are missing or inaccessible.
      if (!hitLimit && offset + batch.length === targets.length) this.delay = 60_000;
    }
    return { rows, failed, read, stale, retryAt: this.retryAt > Date.now() ? this.retryAt : null };
  }
}
