import { UrlLink } from "@get-bb/plugin-sdk/app";
import type { PrRow, PrStatus } from "../contract.ts";
import { ago, countdown, cx, type RefLink } from "./format.ts";
import { CopyRef, Panel, SectionLabel, SkeletonRows } from "./primitives.tsx";

const checks: Record<string, string> = {
  SUCCESS: "Checks passed", FAILURE: "Checks failed", ERROR: "Checks errored", PENDING: "Checks pending", EXPECTED: "Checks expected",
};
const reviews: Record<string, string> = {
  APPROVED: "Approved", CHANGES_REQUESTED: "Changes requested", REVIEW_REQUIRED: "Review required",
};

const setupHints: Record<NonNullable<PrStatus["setup"]>, string> = {
  off: "Set gh executable in Mission control settings.",
  missing: "Install gh on the bb server, or set gh executable to its absolute path.",
  login: "Run gh auth login on the bb server.",
};

function KataLink({ item, href, title }: { item: PrRow["issues"][number]["item"]; href: RefLink; title?: boolean }) {
  const label = title && item.title || item.ref;
  const style = "underline decoration-muted-foreground/40 underline-offset-2 hover:text-foreground";
  const link = href?.(item.ref);
  if (link) return <a className={style} href={link}>{label}</a>;
  if (href) return <span>{label}</span>;
  return item.url ? <UrlLink className={style} href={item.url}>{label}</UrlLink> : <span>{label}</span>;
}

function Row({ row, now, tasks, item }: { row: PrRow; now: number; tasks: RefLink; item: RefLink }) {
  const badge = "rounded bg-surface-recessed px-1.5 py-0.5";
  return <li className="space-y-2 px-4 py-3 text-xs text-muted-foreground [overflow-wrap:anywhere]">
    <UrlLink href={row.url} className="block text-sm font-medium leading-snug text-foreground hover:underline">
      <span className="mr-2 font-mono text-xs text-muted-foreground">{row.label}</span>{row.title}
    </UrlLink>
    <div className="flex flex-wrap items-center gap-1.5">
      <span className={cx(badge, row.state === "Open" && "text-success")}>{row.state}</span>
      <span className={cx(badge, row.checks === "SUCCESS" && "text-success",
        (row.checks === "FAILURE" || row.checks === "ERROR") && "text-destructive-text",
        row.checks === "PENDING" && "text-warning-text")}>{checks[row.checks ?? ""] ?? "Checks unknown"}</span>
      {row.review ? <span className={cx(badge, row.review === "APPROVED" && "text-success",
        row.review === "CHANGES_REQUESTED" && "text-warning-text")}>{reviews[row.review] ?? "Review unknown"}</span> : null}
      <span>{row.state === "Merged" ? "Merged" : "Updated"} {ago(row.at, now)}</span>
    </div>
    {row.issues.map(link => <div key={link.item.ref}>
      {link.initiative ? <KataLink item={link.initiative} href={tasks} title /> : "Other"}
      {" · "}<CopyRef refText={link.item.ref}><KataLink item={link.item} href={item} /></CopyRef>
    </div>)}
  </li>;
}

export function PrPanel({ data, error, now, tasks, item, onRetry }: {
  data?: PrStatus; error: boolean; now: number; tasks: RefLink; item: RefLink; onRetry: () => void;
}) {
  const wait = data?.retryAt && data.retryAt > now ? countdown(new Date(data.retryAt).toISOString(), now) : null;
  const unavailable = error || data?.state === "error";
  const stale = data?.state === "stale";
  const retry = <button type="button" onClick={onRetry} className="ml-2 font-medium text-foreground underline">Retry</button>;
  return <section aria-label="Pull requests">
    <SectionLabel aside={data && data.state !== "setup" ? `Last ${data.days}d` : null}>Pull requests</SectionLabel>
    {data?.state === "setup" && !error
      ? <Panel className="px-4 py-3 text-xs text-muted-foreground"><strong>Connect GitHub</strong> · {setupHints[data.setup ?? "off"]}</Panel>
      : !data && !error ? <Panel><SkeletonRows rows={2} /></Panel> : <>
        {unavailable || stale || data?.state === "partial" || data?.malformed || wait ? <div role="status" className="mb-2 px-1 text-xs text-warning-text">
          {unavailable ? "Pull requests unavailable. " : stale ? `Showing data from ${ago(data?.fetchedAt, now)}. ` : null}
          {data?.failed ? `${data.failed} incomplete or failed lookup${data.failed === 1 ? "" : "s"}. ` : null}
          {data?.malformed ? `Skipped ${data.malformed} invalid PR metadata entr${data.malformed === 1 ? "y" : "ies"}. ` : null}
          {data?.truncated ? "Kata results truncated to at most 200 recently updated issues. " : null}
          {data?.incompleteAncestry ? "Some initiative links may be missing. " : null}
          {wait ? `GitHub rate limit. Retry in ${wait}.` : retry}
        </div> : null}
        {data && !unavailable ? <div className={cx("grid gap-6 @min-[900px]:grid-cols-2", stale && "opacity-60")}>
          {(["active", "merged"] as const).map(group => {
            const rows = data[group].filter(row => row.at >= now - data.days * 86_400_000);
            return <Panel key={group} className="min-w-0 self-start">
              <h3 className="px-4 py-3 text-sm font-medium text-foreground">{group === "active" ? "Active" : "Merged"}
                <span className="ml-2 font-mono text-xs text-muted-foreground">{rows.length}</span>
              </h3>
              {rows.length ? <ul className="divide-y divide-border border-t border-border">
                {rows.map(row => <Row key={row.url} row={row} now={now} tasks={tasks} item={item} />)}
              </ul> : <p className="px-4 pb-3 text-xs text-muted-foreground">{data.state === "ok" ? "No recent pull requests shown" : "No rows to show from this reading"}</p>}
            </Panel>;
          })}
        </div> : null}
      </>}
  </section>;
}
