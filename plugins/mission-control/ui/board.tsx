import { UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { Coordinator, Initiative, MissionSnapshot, NextItem } from "../contract.ts";
import { ago, cx, type RefLink } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { NeedsYouTag } from "./decisions.tsx";
import { Panel, SectionLabel, StatusMark, statusLabel } from "./primitives.tsx";

/** An arc with a dot on the uphill (figuring it out) or downhill (making it happen) side. */
export function HillGlyph({ hill }: { hill: Initiative["hill"] }) {
  if (!hill) return <span className="w-10 text-center text-xs text-muted-foreground/60" role="img" aria-label="No hill position">·</span>;
  if (!hill.direction) {
    return <span className="max-w-24 truncate rounded bg-surface-recessed px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground" title={`Hill: ${hill.raw}`}>
      <span className="sr-only">Hill: </span>{hill.raw}
    </span>;
  }
  const up = hill.direction === "up";
  return <span className="inline-flex w-10 justify-center" title={`Hill: ${hill.raw}`}>
    <svg viewBox="0 0 40 18" className="h-[18px] w-10" role="img" aria-label={up ? "Uphill" : "Downhill"}>
      <path d="M3 16 C 11 -3, 29 -3, 37 16" fill="none" className="stroke-muted-foreground/50" strokeWidth="1.5" strokeLinecap="round" />
      <line x1="20" y1="2.5" x2="20" y2="16" className="stroke-muted-foreground/25" strokeWidth="1" strokeDasharray="1.5 2" />
      <circle cx={up ? 10.5 : 29.5} cy="6.5" r="3.2" className={up ? "fill-attention" : "fill-success"} />
    </svg>
  </span>;
}

const APPETITE_SIZE: Record<string, string> = { S: "size-1.5", M: "size-2.5", L: "size-3.5" };

/** Appetite as a square scaled by size, with the letter beside it. */
export function AppetiteMark({ appetite }: { appetite: string | null }) {
  if (!appetite) return <span className="w-8" />;
  const size = APPETITE_SIZE[appetite.toUpperCase()];
  return <span className="inline-flex w-8 items-center gap-1.5" title={`Appetite ${appetite}`}>
    <span className="inline-flex size-3.5 items-center justify-center">
      {size ? <span className={cx("rounded-[2px] bg-foreground/70", size)} /> : null}
    </span>
    <span className="font-mono text-[11px] text-muted-foreground">{appetite}</span>
  </span>;
}

export function StagePill({ stage }: { stage: string | null }) {
  if (!stage) return null;
  return <span className="inline-flex max-w-28 truncate rounded-full border border-border px-2 py-0.5 text-[11px] leading-4 text-muted-foreground">{stage}</span>;
}

export function ChildProgress({ counts: children, error }: { counts: Initiative["children"]; error: string | null }) {
  if (!children || children.total === 0) {
    return <span className={cx("font-mono text-[11px] tabular-nums", error ? "text-warning-text" : "text-muted-foreground/70")} title={error ?? "No child tasks"}>
      {error ? "children ?" : "no tasks"}
    </span>;
  }
  const percent = Math.round((children.closed / children.total) * 100);
  return <span className="flex w-full items-center gap-2" title={`${children.closed} of ${children.total} tasks closed${error ? ` (${error})` : ""}`}>
    <span className="h-1.5 min-w-10 flex-1 overflow-hidden rounded-full bg-surface-recessed">
      <span className="block h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${percent}%` }} />
    </span>
    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{children.closed}/{children.total}</span>
  </span>;
}

export function CoordinatorChip({ coordinator }: { coordinator: Coordinator | null }) {
  const navigate = useBbNavigate();
  if (!coordinator) {
    return <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-dashed border-border px-2 py-0.5 text-xs text-muted-foreground">
      <StatusMark status="unstaffed" />Unstaffed
    </span>;
  }
  const broken = coordinator.status === "missing";
  const unknown = coordinator.status === "unknown";
  const title = coordinator.title ?? (broken ? "Broken thread link" : coordinator.threadId);
  return <button type="button" disabled={broken} onClick={() => navigate.toThread(coordinator.threadId)}
    title={`${statusLabel(coordinator.status)}${coordinator.detail ? ` — ${coordinator.detail}` : ""}`}
    className={cx("inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      broken || coordinator.status === "archived" ? "border-warning/40 text-warning-text"
        : unknown ? "border-dashed border-border text-muted-foreground hover:bg-surface-raised" : "border-border text-foreground hover:bg-surface-raised")}>
    <StatusMark status={coordinator.status} />
    <span className="truncate">{title}</span>
    <span className="sr-only">({statusLabel(coordinator.status)})</span>
  </button>;
}

function Ref({ refText, url }: { refText: string; url: string | null }) {
  const className = "font-mono text-[11px] text-muted-foreground";
  return url ? <UrlLink href={url} className={cx(className, "hover:text-foreground hover:underline")}>{refText}</UrlLink> : <span className={className}>{refText}</span>;
}

/** A visible "Blocked" label, so blocked rows never rely on colour alone. */
function BlockedTag() {
  return <span className="inline-flex shrink-0 items-center gap-1 rounded bg-surface-destructive px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-destructive-text">
    <Glyph name="warning" className="size-3" />Blocked
  </span>;
}

/** The task view's By initiative tab for one initiative, when that plugin is installed. */
export type TasksLink = ((ref: string) => string) | null;

function ReadyTasks({ item, href }: { item: Initiative; href: RefLink }) {
  if (!item.ready) return <span className="text-xs text-warning-text">Ready unavailable</span>;
  if (!item.ready.length && !item.readyPartial) return null;
  const style = "text-foreground underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring";
  return <div className="flex min-w-0 items-baseline gap-2 text-xs">
    <span className={cx("shrink-0 font-medium", item.readyPartial ? "text-warning-text" : "text-muted-foreground")}>
      {item.readyPartial ? "Ready · partial" : "Ready"}
    </span>
    <ul className="min-w-0 space-y-1.5">{item.ready.map(task => {
      const link = href?.(task.ref);
      const title = task.title || task.ref;
      return <li key={task.ref} className="wrap-anywhere" title={task.ref}>
        {link ? <a href={link} className={style}>{title}</a>
          : task.url ? <UrlLink href={task.url} className={style}>{title}</UrlLink> : title}
      </li>;
    })}</ul>
  </div>;
}

export function InitiativeRow({ item, position, now, tasksHref = null, readyHref, needsYou = 0 }: { item: Initiative; readyHref: RefLink; position: number; now: number; tasksHref?: TasksLink; needsYou?: number }) {
  const tasks = tasksHref ? tasksHref(item.ref) : null;
  return <li className={cx("relative grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3 gap-y-2 px-4 py-3 @min-[46rem]/now:grid-cols-[2rem_minmax(0,1fr)_5.5rem_2rem_2.5rem_7rem_minmax(0,11rem)] @min-[46rem]/now:items-center",
    item.blocked && "bg-surface-destructive/40 before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:rounded-r-full before:bg-destructive")}>
    <span className="pt-0.5 text-right font-mono text-xs tabular-nums text-muted-foreground @min-[46rem]/now:pt-0" title={item.rank === null ? "Unranked" : `Rank ${item.rank}`}>
      {item.rank === null ? "—" : position}
    </span>
    <div className="min-w-0">
      <p className="flex min-w-0 flex-wrap items-center gap-2">
        {item.blocked ? <BlockedTag /> : null}
        <NeedsYouTag count={needsYou} />
        <span className="truncate text-sm font-medium text-foreground" title={item.title}>{item.title}</span>
      </p>
      <p className="mt-0.5 flex flex-wrap items-center gap-2"><Ref refText={item.ref} url={item.url} /><span className="text-[11px] text-muted-foreground/70">· {ago(item.updatedAt, now)}</span>
        {tasks ? <a href={tasks} className="text-[11px] text-muted-foreground hover:text-foreground hover:underline">Tasks →</a> : null}</p>
    </div>
    <div className="col-start-2 flex flex-wrap items-center gap-x-3 gap-y-2 @min-[46rem]/now:contents">
      <span className="@min-[46rem]/now:justify-self-start"><StagePill stage={item.stage} /></span>
      <AppetiteMark appetite={item.appetite} />
      <HillGlyph hill={item.hill} />
      <span className="flex w-28 @min-[46rem]/now:w-full">{tasks
        ? <a href={tasks} title="Open this initiative's tasks" className="flex w-full rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><ChildProgress counts={item.children} error={item.childrenError} /></a>
        : <ChildProgress counts={item.children} error={item.childrenError} />}</span>
      <span className="min-w-0 @min-[46rem]/now:justify-self-end"><CoordinatorChip coordinator={item.coordinator} /></span>
    </div>
    <div className="col-start-2 col-end-[-1] empty:hidden"><ReadyTasks item={item} href={readyHref} /></div>
  </li>;
}

export function NextStrip({ items, unavailable, tasksHref = null, needsYou }: { items: NextItem[]; unavailable?: boolean; tasksHref?: TasksLink; needsYou?: Map<string, number> }) {
  if (items.length === 0) return <p className="px-1 text-xs text-muted-foreground">{unavailable ? "Unavailable: Kata could not be read." : "Nothing queued in Next."}</p>;
  return <ul className="flex flex-wrap gap-2">
    {items.map(item => <li key={item.ref} className={cx("flex max-w-full flex-wrap items-center gap-2 rounded-lg border bg-card px-2.5 py-1.5",
      item.blocked ? "border-destructive/40" : "border-border")}>
      {item.blocked ? <><Glyph name="warning" className="size-3 shrink-0 text-destructive" /><span className="sr-only">Blocked:</span></> : null}
      <Ref refText={item.shortId} url={item.url} />
      <NeedsYouTag count={needsYou?.get(item.ref) ?? 0} />
      <span className="min-w-0 max-w-[18rem] truncate text-xs text-foreground" title={item.title}>{item.title}</span>
      {item.stage ? <span className="text-[11px] text-muted-foreground">{item.stage}</span> : null}
      {item.appetite ? <span className="font-mono text-[11px] text-muted-foreground">{item.appetite}</span> : null}
      {tasksHref ? <a href={tasksHref(item.ref)} className="text-[11px] text-muted-foreground hover:text-foreground hover:underline">Tasks →</a> : null}
    </li>)}
  </ul>;
}

export function InactiveThreads({ items, now }: { items: MissionSnapshot["inactive"]; now: number }) {
  const navigate = useBbNavigate();
  if (!items.length) return null;
  return <section aria-label="Inactive threads">
    <SectionLabel>Inactive threads</SectionLabel>
    <Panel>
      <ul className="divide-y divide-border">{items.map(item => <li key={item.threadId}>
        <button type="button" onClick={() => navigate.toThread(item.threadId)}
          className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-xs hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-ring">
          <Glyph name="thread" className="size-3 shrink-0 text-muted-foreground" />
          <span className="shrink-0 text-muted-foreground">{item.role}</span>
          <span className="min-w-0 flex-1 wrap-anywhere">{item.role === "PR owner" ? item.title.slice(item.title.indexOf(":") + 1).trim() || item.threadId : item.title}</span>
          <span className="shrink-0 font-mono text-muted-foreground" title={new Date(item.updatedAt).toLocaleString()}>{ago(item.updatedAt, now)}</span>
        </button>
      </li>)}</ul>
    </Panel>
  </section>;
}
