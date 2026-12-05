import { UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { BlockedEntry, UnavailablePart } from "../contract.ts";
import { Glyph } from "./icons.tsx";
import { cx } from "./format.ts";
import { EmptyState, Panel } from "./primitives.tsx";

function BlockedCard({ entry }: { entry: BlockedEntry }) {
  const navigate = useBbNavigate();
  return <li className="relative px-4 py-3.5 before:absolute before:inset-y-3 before:left-0 before:w-[3px] before:rounded-r-full before:bg-destructive">
    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
      <span className="rounded bg-surface-destructive px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-destructive-text">
        {entry.source === "kata" ? "Kata" : "bb"} · {entry.signal}
      </span>
      {entry.lane === "next" ? <span className="rounded border border-border px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">Next</span> : null}
    </div>
    <p className="text-[15px] font-medium leading-snug text-foreground">{entry.reason}</p>
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {entry.initiativeTitle ? <span className="min-w-0 max-w-full truncate" title={entry.initiativeTitle}>{entry.initiativeTitle}</span> : null}
      {entry.itemRef ? <ItemLink refText={entry.itemRef} url={entry.itemUrl} /> : null}
      {entry.threadId ? <button type="button" onClick={() => navigate.toThread(entry.threadId!)}
        className="inline-flex items-center gap-1 text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <Glyph name="thread" className="size-3" />Open thread
      </button> : null}
    </div>
  </li>;
}

function ItemLink({ refText, url }: { refText: string; url: string | null }) {
  return url
    ? <UrlLink href={url} className="inline-flex items-center gap-1 font-mono hover:text-foreground hover:underline">{refText}<Glyph name="external" className="size-3" /></UrlLink>
    : <span className="font-mono">{refText}</span>;
}

const PART_LABEL: Record<UnavailablePart, string> = { attention: "attention flags", coordinators: "coordinator threads", children: "child tasks" };

/**
 * `unavailable`: what could not be read; `"all"` when Kata itself could not be read and there is
 * no board. `truncated`: Kata cut a lane off, so entries under the missing initiatives are unknown.
 */
export function BlockedList({ blocked, other, unavailable, truncated = false }: {
  blocked: BlockedEntry[]; other: BlockedEntry[]; unavailable: UnavailablePart[] | "all"; truncated?: boolean;
}) {
  const missing = unavailable === "all" ? "Kata" : unavailable.map(part => PART_LABEL[part]).join(", ");
  if (blocked.length === 0 && other.length === 0) {
    if (!missing && truncated) {
      return <Panel><EmptyState icon="warning" title="Blocked work may be incomplete">
        Kata cut a lane off at its row limit, so blocked work may be missing.
      </EmptyState></Panel>;
    }
    if (missing) {
      return <Panel><EmptyState icon="warning" title="Blocked work is unavailable">
        {unavailable === "all" ? "Kata could not be read, so blocked work is not known." : `Could not read ${missing}, so blocked work may be missing.`}
      </EmptyState></Panel>;
    }
    return <Panel><EmptyState icon="shield" title="Nothing is blocked">No Kata attention flags, open blockers or coordinators waiting on you.</EmptyState></Panel>;
  }
  return <Panel className="overflow-hidden">
    {missing ? <p className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-warning-text">
      <Glyph name="warning" className="size-3 shrink-0" />Could not read {missing}; showing what was last known.
    </p> : truncated ? <p className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-warning-text">
      <Glyph name="warning" className="size-3 shrink-0" />Kata cut a lane off at its row limit; some blocked work may be missing.
    </p> : null}
    {blocked.length > 0 ? <ul className="divide-y divide-border">{blocked.map(entry => <BlockedCard key={entry.id} entry={entry} />)}</ul> : null}
    {other.length > 0 ? <details className={cx("group", blocked.length > 0 && "border-t border-border")}>
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-xs text-muted-foreground hover:text-foreground">
        <Glyph name="chevron" className="size-3 transition-transform group-open:rotate-90" />
        Other <span className="font-mono tabular-nums">{other.length}</span>
        <span className="text-muted-foreground/70">— not under a Now or Next initiative</span>
      </summary>
      <ul className="divide-y divide-border border-t border-border">{other.map(entry => <BlockedCard key={entry.id} entry={entry} />)}</ul>
    </details> : null}
  </Panel>;
}
