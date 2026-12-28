import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useId, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { Item, Tab } from "../contract.ts";
import { ago, cx } from "./format.ts";
import type { GroupTarget } from "./groups.ts";
import { Glyph } from "./icons.tsx";
import { ThreadName } from "./names.tsx";
import { CopyRef } from "./primitives.tsx";

/** Priority as text plus four bars; 0 is the highest and fills all four. */
export function PriorityMark({ priority }: { priority: number | null }) {
  if (priority === null) return <span className="inline-flex w-11 items-center font-mono text-[11px] text-muted-foreground/50" title="No priority">—</span>;
  const filled = Math.max(0, 4 - priority);
  return <span className="inline-flex w-11 items-center gap-1.5" title={`Priority ${priority} (0 is highest)`}>
    <span className={cx("font-mono text-[11px] tabular-nums", priority <= 1 ? "font-semibold text-foreground" : "text-muted-foreground")}>P{priority}</span>
    <span aria-hidden className="flex h-2.5 items-end gap-[2px]">
      {[0, 1, 2, 3].map(index => <span key={index} className={cx("w-[3px] rounded-[1px]", index < filled ? priority <= 1 ? "bg-foreground" : "bg-muted-foreground" : "bg-border")}
        style={{ height: `${40 + index * 20}%` }} />)}
    </span>
  </span>;
}

/** The attention value as a labelled badge, never colour alone. */
export function AttentionBadge({ value }: { value: string }) {
  return <span className="inline-flex shrink-0 items-center gap-1 rounded bg-surface-destructive px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-destructive-text">
    <Glyph name="warning" className="size-3" />{value}
  </span>;
}

export function Chip({ children, title, mono }: { children: ReactNode; title?: string; mono?: boolean }) {
  return <span title={title} className={cx("inline-flex max-w-40 shrink-0 items-center gap-1 truncate rounded-full border border-border px-1.5 py-px text-[10.5px] leading-4 text-muted-foreground", mono && "font-mono")}>{children}</span>;
}

function Labels({ labels }: { labels: string[] }) {
  if (labels.length === 0) return null;
  return <>{labels.slice(0, 2).map(label => <Chip key={label}>{label}</Chip>)}
    {labels.length > 2 ? <Chip title={labels.slice(2).join(", ")}>+{labels.length - 2}</Chip> : null}</>;
}

/** What makes the row matter: why it needs attention, or how it closed. */
function Context({ item, tab }: { item: Item; tab: Tab }) {
  if (item.close && (tab === "recent" || item.status === "closed")) {
    const { close } = item;
    return <p className="mt-1 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
      <span className="font-mono text-[10.5px] uppercase tracking-wider text-foreground/80">{close.reason ?? "closed"}</span>
      {close.evidence.length > 0 ? <span className="font-mono text-[10.5px]">[{close.evidence.join(" · ")}]</span> : null}
      {close.message ? <span className="min-w-0 basis-full truncate @min-[560px]/list:basis-auto" title={close.message}>{close.message}</span> : null}
      {close.actor ? <span className="min-w-0 truncate">by <ThreadName id={close.actor} /></span> : null}
    </p>;
  }
  if (!item.attention || !item.attentionMessage) return null;
  // A decision card's question is the point of its row: shown whole, wrapped, never cut.
  return <p className="mt-1 flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
    <span className={cx("min-w-0 text-foreground/90", tab === "decisions" ? "wrap-anywhere" : "truncate")} title={item.attentionMessage}>{item.attentionMessage}</span>
  </p>;
}

/** A click on a link inside a row or group header, which must not also open the row or fold the group. */
const only = (action: () => void) => (event: MouseEvent) => { event.stopPropagation(); action(); };

/**
 * One item: priority, ref, title with its signals, owner and age. A click anywhere opens the detail.
 * The row's button lies under the content, so the copy buttons beside the refs, the owner's thread
 * link and the parent link are not nested in it.
 */
export function ItemRow({ item, tab, selected, compact, now, onOpen, depth = 0, extra }: {
  item: Item; tab: Tab; selected: boolean; compact: boolean; now: number; onOpen: (ref: string, uid?: string | null) => void; depth?: number;
  /** Chips after the title, such as a delivery's state. */
  extra?: ReactNode;
}) {
  const flagged = item.attention !== null;
  const button = useRef<HTMLButtonElement>(null);
  const contentId = useId();
  // A click on the content focuses the row too, so j/k go on from it.
  const open = () => { button.current?.focus({ preventScroll: true }); onOpen(item.ref, item.uid); };
  return <li onClick={open} className={cx("group/row relative isolate cursor-default select-none transition-colors", selected ? "bg-surface-raised" : "hover:bg-surface-raised/60",
    flagged && "before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:rounded-r-full before:bg-destructive")}>
    <button ref={button} type="button" data-row={item.ref} aria-current={selected ? "true" : undefined} aria-labelledby={contentId}
      className="absolute inset-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" />
    <div id={contentId}
      className={cx("relative grid grid-cols-[auto_minmax(0,1fr)] gap-x-3",
        "@min-[560px]/list:grid-cols-[2.75rem_8rem_minmax(0,1fr)_4rem] @min-[560px]/list:items-start @min-[800px]/list:grid-cols-[2.75rem_9.5rem_minmax(0,1fr)_minmax(0,7rem)_4rem]",
        compact ? "py-1.5" : "py-2.5", depth === 0 ? "px-4" : depth === 1 ? "pl-9 pr-4" : "pl-14 pr-4",
        item.status === "closed" && "opacity-75")}>
      <span className="pt-px"><PriorityMark priority={item.priority} /></span>
      <span className="flex min-w-0 items-baseline justify-between gap-4 pt-px @min-[560px]/list:contents">
        <CopyRef refText={item.ref} className="min-w-0 justify-self-start font-mono text-[11px] text-muted-foreground group-hover/row:text-foreground @min-[560px]/list:pt-px"><span className="block truncate" title={item.ref}>{item.ref}</span></CopyRef>
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/80 @min-[560px]/list:hidden">{ago(item.updatedAt, now)}</span>
      </span>
      <span className="col-span-2 min-w-0 @min-[560px]/list:col-span-1">
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          {item.status === "closed" ? <span className="sr-only">Closed: </span> : null}
          <span className={cx("min-w-0 text-sm text-foreground", tab === "decisions" ? "wrap-anywhere" : compact ? "truncate" : "line-clamp-2", item.status === "closed" && "line-through decoration-muted-foreground/40")}>{item.title}</span>
          {flagged ? <AttentionBadge value={item.attention!} /> : null}
          {item.decision === "answered" && tab !== "decisions" ? <Chip title="Answered; open until its creator handles it">answered</Chip> : null}
          {extra}
          {item.blockedBy.length > 0 ? <Chip title={`Blocked by ${item.blockedBy.map(peer => peer.ref).join(", ")}`}><Glyph name="lock" className="size-2.5" />{item.blockedBy.length}</Chip> : null}
          {item.someday && tab !== "decisions" ? <Chip>someday</Chip> : null}
          {compact ? null : <Labels labels={item.labels} />}
          <span className={cx("min-w-0 text-xs text-muted-foreground @min-[800px]/list:hidden", !item.owner && "text-muted-foreground/50")}>{item.owner ? <>· <ThreadName id={item.owner} /></> : "· unowned"}</span>
          {!compact && item.parent && depth === 0 ? <button type="button" onClick={only(() => onOpen(item.parent!.ref))} title={`Open the parent, ${item.parent.ref}`}
            className="max-w-40 shrink-0 rounded-full hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&>span]:hover:border-foreground/40 [&>span]:hover:text-foreground">
            <Chip mono={!item.parent.title}>↑ {item.parent.title ?? item.parent.ref}</Chip></button> : null}
        </span>
        {compact ? null : <Context item={item} tab={tab} />}
      </span>
      <span className="hidden truncate pt-0.5 text-xs text-muted-foreground @min-[800px]/list:block">
        {item.owner ? <ThreadName id={item.owner} /> : <span className="text-muted-foreground/50">unowned</span>}
      </span>
      <span className="hidden pt-0.5 text-right text-[11px] tabular-nums text-muted-foreground/80 @min-[560px]/list:block" title={item.updatedAt ?? undefined}>
        {ago(item.status === "closed" ? item.close?.at ?? item.updatedAt : item.updatedAt, now)}
      </span>
    </div>
  </li>;
}

/** Move focus between rows with j/k or the arrow keys; Enter opens the focused row. */
export function useRowKeys() {
  const ref = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, select")) return;
    const step = event.key === "j" || event.key === "ArrowDown" ? 1 : event.key === "k" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    const rows = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button[data-row]") ?? []);
    if (rows.length === 0) return;
    event.preventDefault();
    const index = rows.findIndex(row => row.parentElement!.contains(target));
    const next = index < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, index + step));
    rows[next]!.focus();
    rows[next]!.scrollIntoView({ block: "nearest" });
  };
  return { ref, onKeyDown };
}

/**
 * A group's header: its name, which opens the owner's thread or the initiative's detail, the
 * initiative's ref and stage, and the count. With `onToggle` the group folds: from the chevron, or
 * a click anywhere else on the header.
 */
export function GroupHeader({ label, refText, hint, count, target, onOpen, collapsed, onToggle }: {
  label: string; refText?: string | null; hint?: string | null; count: number;
  target?: GroupTarget | null; onOpen?: (ref: string) => void;
  collapsed?: boolean; onToggle?: () => void;
}) {
  const navigate = useBbNavigate();
  const open = target?.kind === "thread" ? () => navigate.toThread(target.threadId)
    : target?.kind === "item" && onOpen ? () => onOpen(target.ref) : null;
  const link = "rounded hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return <div onClick={onToggle} className={cx("sticky top-0 z-[1] flex items-baseline gap-2 border-b border-border bg-card/95 px-4 py-1.5 backdrop-blur-sm", onToggle && "cursor-pointer select-none")}>
    {onToggle ? <button type="button" aria-expanded={!collapsed} aria-label={`${collapsed ? "Expand" : "Collapse"} ${label}`} title={collapsed ? "Expand" : "Collapse"} onClick={only(onToggle)}
      className="-ml-1.5 inline-flex size-4 shrink-0 items-center justify-center self-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <Glyph name="chevron" className={cx("size-3 transition-transform motion-reduce:transition-none", !collapsed && "rotate-90")} />
    </button> : null}
    {/* On a narrow screen the hint gives way first (it takes only spare room), then the label is
        cut; the count always stays inside the panel. The stage gives way before the ref, and the
        padding keeps the ref's copy button off the count. */}
    <h3 className="min-w-0 truncate text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground" title={label}>
      {open ? <button type="button" onClick={only(open)} title={target?.kind === "thread" ? `Open thread ${label}` : `Open ${label}`} className={cx("max-w-full truncate uppercase tracking-[0.14em]", link)}>{label}</button> : label}
    </h3>
    <span className={cx("flex min-w-0 flex-1 basis-0 gap-[1ch] font-mono text-[10.5px] text-muted-foreground/60", refText && "pr-2")}>
      {refText ? <CopyRef refText={refText} className="min-w-0">{onOpen
        ? <button type="button" onClick={only(() => onOpen(refText))} title={`Open ${refText}`} className={cx("block max-w-full truncate", link)}>{refText}</button>
        : <span className="block truncate" title={refText}>{refText}</span>}</CopyRef> : null}
      {hint ? <span className="min-w-0 shrink-[999] truncate">{refText ? "· " : ""}{hint}</span> : null}
    </span>
    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{count}</span>
  </div>;
}
