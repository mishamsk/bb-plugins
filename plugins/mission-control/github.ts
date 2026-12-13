import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { PrRow, PrStatus } from "./contract.ts";
import type { PrTarget } from "./prs.ts";
import type { Config } from "./settings.ts";

// Read only the requested assignment. Never evaluate shell syntax or surface file errors.
export async function readToken({ file, variable }: Config["prs"]): Promise<string | null> {
  if (!isAbsolute(file) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) return null;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 1024 * 1024) return null;
    const assignment = new RegExp(`^\\s*(?:export\\s+)?${variable}\\s*=\\s*(["']?)([A-Za-z0-9_.-]+)\\1\\s*(?:#.*)?$`);
    for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
      const match = assignment.exec(line);
      if (match) return match[2];
    }
  } catch { /* A missing or unreadable file is a setup state. */ }
  return null;
}

function request(batch: PrTarget[]) {
  const variables: Record<string, string | number> = {};
  const args: string[] = [];
  const fields = batch.map(({ owner, repo, number }, i) => {
    args.push(`$o${i}:String!, $r${i}:String!, $n${i}:Int!`);
    variables[`o${i}`] = owner;
    variables[`r${i}`] = repo;
    variables[`n${i}`] = number;
    return `p${i}: repository(owner:$o${i}, name:$r${i}) {
      pullRequest(number:$n${i}) {
        title state isDraft updatedAt mergedAt reviewDecision
        commits(last:1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }`;
  });
  return { query: `query(${args.join(",")}) { rateLimit { cost remaining resetAt } ${fields.join("\n")} }`, variables };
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

/** Retained per credential so even an explicit refresh respects GitHub's backoff. */
export class GithubReads {
  retryAt = 0;
  private delay = 60_000;

  async read(token: string, targets: PrTarget[], signal: AbortSignal, previous: PrStatus | null) {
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
    let hitLimit = false;
    for (let offset = 0; offset < targets.length; offset += 20) {
      signal.throwIfAborted();
      if (this.retryAt > Date.now()) {
        targets.slice(offset).forEach(keep);
        break;
      }
      const batch = targets.slice(offset, offset + 20);
      const deadline = AbortSignal.timeout(12_000);
      let response: Response, body: z.infer<typeof envelope>;
      try {
        response = await fetch("https://api.github.com/graphql", {
          method: "POST", redirect: "error", signal: AbortSignal.any([signal, deadline]),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "bb-mission-control" },
          body: JSON.stringify(request(batch)),
        });
        body = envelope.safeParse(await response.json().catch(() => null)).data ?? {};
        deadline.throwIfAborted();
      } catch {
        signal.throwIfAborted();
        targets.slice(offset).forEach(keep);
        break;
      }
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
      if (!response.ok || !body.data) {
        if (response.status === 401 || (response.status === 403 && !limited)) {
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
