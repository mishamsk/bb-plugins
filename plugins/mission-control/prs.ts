import type { PrRow, PrStatus } from "./contract.ts";
import { KataError, type KataClient, type KataIssue, type KataList } from "./kata.ts";
import type { initiativeIndex } from "./model.ts";

export type PrTarget = Pick<PrRow, "url" | "label" | "issues"> & { owner: string; repo: string; number: number };

export function parsePr(value: unknown): PrTarget | null {
  if (typeof value !== "string") return null;
  const match = /^https:\/\/github\.com\/([a-z0-9-]+)\/([a-z0-9_.-]+)\/pull\/(\d+)\/?$/i.exec(value.trim());
  if (!match) return null;
  const owner = match[1].toLowerCase(), repo = match[2].toLowerCase(), number = Number(match[3]);
  if (repo === "." || repo === ".." || number < 1 || number > 2147483647) return null;
  return { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}`, label: `${owner}/${repo}#${number}`, issues: [] };
}

const link = (issue: KataIssue) => ({ ref: issue.qualified_id, title: issue.title, url: issue.web_url });
const updated = (issue: KataIssue) => Date.parse(issue.updated_at ?? "") || 0;

/** Only URLs recorded on this issue. A title or another ticket's metadata is never evidence. */
export function recordedPrs(issue: KataIssue) {
  const values: unknown[] = [];
  let malformed = 0;
  if ("work.pr_url" in issue.metadata) values.push(issue.metadata["work.pr_url"]);
  if ("pr.urls" in issue.metadata) {
    try {
      const extra: unknown = JSON.parse(issue.metadata["pr.urls"]);
      if (Array.isArray(extra)) for (const value of extra) values.push(value);
      else malformed++;
    } catch { malformed++; }
  }
  const targets = new Map<string, PrTarget>();
  for (const value of values) {
    const target = parsePr(value);
    if (target) targets.set(target.url, target);
    else malformed++;
  }
  return { targets: [...targets.values()], malformed };
}

// --all only pages in creation order. Apply the cap after merging both complete cursor reads.
export async function linkedPrs(kata: Pick<KataClient, "list">, excluded: string[], signal: AbortSignal, index?: ReturnType<typeof initiativeIndex>) {
  const issues = new Map<string, KataIssue>();
  let truncated = false, failed = 0, malformed = 0;
  // Both keys are read together, as far as Kata's queue lets, and merged in this order.
  const keys = ["work.pr_url", "pr.urls"];
  const reads = await Promise.all(keys.map(key => kata.list({ all: true, status: "all", noLabels: excluded, meta: [key] }, signal)
    .then((list): KataList | null => list, (error: unknown) => {
      if (signal.aborted || (error instanceof KataError && error.kind === "daemon_unavailable")) throw error;
      return null;
    })));
  for (const list of reads) {
    if (!list) {
      failed++;
      continue;
    }
    truncated ||= list.truncated;
    for (const issue of list.issues) {
      if (issue.labels.some(label => excluded.includes(label))) continue;
      if (index?.issues.has(issue.qualified_id) && !index.rolled.placement.has(issue.qualified_id)) continue;
      const prior = issues.get(issue.qualified_id);
      issues.set(issue.qualified_id, prior ? { ...issue, metadata: { ...prior.metadata, ...issue.metadata } } : issue);
    }
  }
  const targets = new Map<string, PrTarget>();
  const newest = [...issues.values()].sort((a, b) => updated(b) - updated(a) || a.qualified_id.localeCompare(b.qualified_id));
  for (const issue of newest.slice(0, 200)) {
    const ref = index?.initiativeFor(issue.qualified_id);
    const initiative = ref && index?.lanes.get(ref)?.issue;
    const links = recordedPrs(issue);
    malformed += links.malformed;
    for (const target of links.targets) {
      const entry = targets.get(target.url) ?? target;
      entry.issues.push({ item: link(issue), initiative: initiative ? link(initiative) : null });
      targets.set(target.url, entry);
    }
  }
  return { targets: [...targets.values()], truncated: truncated || newest.length > 200, failed, malformed };
}

export function emptyPrs(days: number, state: PrStatus["state"]): PrStatus {
  return { state, days, active: [], merged: [], failed: 0, malformed: 0, truncated: false, incompleteAncestry: false, fetchedAt: null, retryAt: null };
}

export function groupPrs(rows: PrRow[], limit: number, days: number, now = Date.now()) {
  const sorted = rows.filter(row => row.at >= now - days * 86_400_000)
    .sort((a, b) => b.at - a.at || a.url.localeCompare(b.url));
  const firstActive = sorted.find(row => row.state !== "Merged");
  const firstMerged = sorted.find(row => row.state === "Merged");
  const selected = new Set<PrRow>();
  if (firstActive) selected.add(firstActive);
  if (firstMerged && selected.size < limit) selected.add(firstMerged);
  for (const row of sorted) {
    if (selected.size >= limit) break;
    selected.add(row);
  }
  return {
    active: [...selected].filter(row => row.state !== "Merged"),
    merged: [...selected].filter(row => row.state === "Merged"),
  };
}
