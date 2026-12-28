import { WebText } from "bb-kata-decision-card/web-text.tsx";
import type { ReactNode } from "react";
import { UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { BlockedEntry, UnavailablePart } from "../contract.ts";
import { Glyph } from "./icons.tsx";
import { cx, type RefLink } from "./format.ts";
import { CopyRef, EmptyState, Panel } from "./primitives.tsx";

export function AttentionCard({ entry, itemHref, children, request = false }: { entry: BlockedEntry; itemHref?: RefLink; request?: boolean; children?: ReactNode }) {
  const navigate = useBbNavigate();
  return <li className={cx("relative px-4 py-3.5", !request && "before:absolute before:inset-y-3 before:left-0 before:w-[3px] before:rounded-r-full before:bg-destructive")}>
    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
      <span className={cx("rounded px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider", request ? "bg-primary/15 text-foreground" : "bg-surface-destructive text-destructive-text")}>
        {entry.source === "kata" ? "Kata" : "bb"} · {entry.signal}
      </span>
      {request && entry.itemRef ? <CopyRef refText={entry.itemRef} className="font-mono text-[11px] text-muted-foreground wrap-anywhere" /> : null}
      {!request && entry.lane === "next" ? <span className="rounded border border-border px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">Next</span> : null}
    </div>
    <p className="text-[15px] font-medium leading-snug text-foreground wrap-anywhere"><WebText text={entry.reason} /></p>
    {entry.itemTitle ? <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere"><WebText text={entry.itemTitle} /></p> : null}
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {children}
      {!request && entry.initiativeTitle && entry.itemRef !== entry.initiativeRef ? <span className="min-w-0 max-w-full truncate" title={entry.initiativeTitle}>{entry.initiativeTitle}</span> : null}
      {!request && entry.itemRef ? <ItemLink refText={entry.itemRef} url={entry.itemUrl} href={itemHref?.(entry.itemRef, entry.uid) ?? null} /> : null}
      {entry.threadId ? <button type="button" onClick={() => navigate.toThread(entry.threadId!)}
        className="inline-flex items-center gap-1 text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <Glyph name="thread" className="size-3" />Open thread
      </button> : null}
    </div>
  </li>;
}

/**
 * A Kata item: opened in bb, in the Kata task view's detail, when that plugin is there, with a
 * small "Kata web UI ↗" beside it; otherwise in Kata's web UI, as the only way to open it.
 */
function ItemLink({ refText, url, href }: { refText: string; url: string | null; href: string | null }) {
  if (href) {
    return <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <CopyRef refText={refText}><a href={href} title="Open this item in the Kata task view" className="inline-flex items-center gap-1 font-mono text-foreground underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Tasks · {refText}</a></CopyRef>
      {url ? <UrlLink href={url} title="Opens this item in Kata's own web UI, in your browser" className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:underline">
        Kata web UI<Glyph name="external" className="size-2.5" />
      </UrlLink> : null}
    </span>;
  }
  return <CopyRef refText={refText} className="font-mono">
    {url ? <UrlLink href={url} className="inline-flex items-center gap-1 hover:text-foreground hover:underline">{refText}<Glyph name="external" className="size-3" /></UrlLink> : refText}
  </CopyRef>;
}

const PART_LABEL: Record<UnavailablePart, string> = { coordinators: "owner threads", work: "all Kata tickets", ready: "Ready tasks" };

/**
 * `unavailable`: what could not be read; `"all"` when Kata itself could not be read and there is
 * no board. `truncated`: Kata cut the list off, so entries under the missing initiatives are unknown.
 */
export function BlockedList({ blocked, other, unavailable, stale, truncated = false, itemHref = null }: {
  stale: boolean; blocked: BlockedEntry[]; other: BlockedEntry[]; unavailable: UnavailablePart[] | "all"; truncated?: boolean;
  /** An item's detail in the Kata task view; null without it (the item opens in Kata's web UI). */
  itemHref?: RefLink;
}) {
  const missing = unavailable === "all" ? "Kata" : unavailable.filter(part => part !== "ready").map(part => PART_LABEL[part]).join(", ");
  if (blocked.length === 0 && other.length === 0) {
    if (stale) return <Panel><EmptyState icon="warning" title="Blocked work is out of date" /></Panel>;
    if (!missing && truncated) {
      return <Panel><EmptyState icon="warning" title="Blocked work may be incomplete">
        Kata cut the list off at its row limit, so blocked work may be missing.
      </EmptyState></Panel>;
    }
    if (missing) {
      return <Panel><EmptyState icon="warning" title="Blocked work is unavailable">
        {unavailable === "all" ? "Kata could not be read, so blocked work is not known." : `Could not read ${missing}, so blocked work may be missing.`}
      </EmptyState></Panel>;
    }
    return <Panel><EmptyState icon="shield" title="Nothing is blocked">No reported stalls or failed owner threads.</EmptyState></Panel>;
  }
  return <Panel className="overflow-hidden">
    {missing ? <p className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-warning-text">
      <Glyph name="warning" className="size-3 shrink-0" />Could not read {missing}. Some entries may be missing.
    </p> : truncated ? <p className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-warning-text">
      <Glyph name="warning" className="size-3 shrink-0" />Kata cut the list off at its row limit; some blocked work may be missing.
    </p> : null}
    {blocked.length > 0 ? <ul className="divide-y divide-border">{blocked.map(entry => <AttentionCard key={entry.id} entry={entry} itemHref={itemHref} />)}</ul> : null}
    {other.length > 0 ? <details className={cx("group", blocked.length > 0 && "border-t border-border")}>
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-xs text-muted-foreground hover:text-foreground">
        <Glyph name="chevron" className="size-3 transition-transform group-open:rotate-90" />
        Other <span className="font-mono tabular-nums">{other.length}</span>
        <span className="text-muted-foreground/70">— not under a Now or Next initiative</span>
      </summary>
      <ul className="divide-y divide-border border-t border-border">{other.map(entry => <AttentionCard key={entry.id} entry={entry} itemHref={itemHref} />)}</ul>
    </details> : null}
  </Panel>;
}
