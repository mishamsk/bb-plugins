import { UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { Coordinator, Initiative, MissionSnapshot, Work } from "../contract.ts";
import { ago, cx, type RefLink } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { NeedsYouTag } from "./decisions.tsx";
import { CopyButton, CopyRef, Panel, SectionLabel, StatusMark, statusLabel } from "./primitives.tsx";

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

export function CoordinatorChip({ coordinator }: { coordinator: Coordinator }) {
  const navigate = useBbNavigate();
  const broken = coordinator.status === "missing";
  const unknown = coordinator.status === "unknown";
  const title = coordinator.title ?? coordinator.threadId;
  return <button type="button" disabled={broken} onClick={() => navigate.toThread(coordinator.threadId)}
    title={`${coordinator.threadId} · ${statusLabel(coordinator.status)}${coordinator.detail ? ` — ${coordinator.detail}` : ""}`}
    className={cx("inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      broken || coordinator.status === "archived" ? "border-warning/40 text-warning-text"
        : unknown ? "border-dashed border-border text-muted-foreground hover:bg-surface-raised" : "border-border text-foreground hover:bg-surface-raised")}>
    <StatusMark status={coordinator.status} />
    <span className="truncate">{title}</span>
    <span className={broken || unknown || coordinator.status === "archived" ? "shrink-0" : "sr-only"}>({statusLabel(coordinator.status)})</span>
  </button>;
}

function Ref({ refText, url }: { refText: string; url: string | null }) {
  const className = "font-mono text-[11px] text-muted-foreground";
  return <CopyRef refText={refText} className={className}>
    {url ? <UrlLink href={url} className="hover:text-foreground hover:underline">{refText}</UrlLink> : refText}
  </CopyRef>;
}

/** A visible "Blocked" label, so blocked rows never rely on colour alone. */
function BlockedTag() {
  return <span className="inline-flex shrink-0 items-center gap-1 rounded bg-surface-destructive px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-destructive-text">
    <Glyph name="warning" className="size-3" />Blocked
  </span>;
}

/** The task view's All tasks page for one initiative (its tree), when that plugin is installed. */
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
      const link = href?.(task.ref, task.uid);
      const title = task.title || task.ref;
      return <li key={task.ref} className="wrap-anywhere" title={task.ref}>
        {link ? <a href={link} className={style}>{title}</a>
          : task.url ? <UrlLink href={task.url} className={style}>{title}</UrlLink> : title}
      </li>;
    })}</ul>
  </div>;
}

function ThreadLink({ id }: { id: string | null }) {
  const navigate = useBbNavigate();
  return id ? <button type="button" className="font-mono hover:underline text-foreground" onClick={() => navigate.toThread(id)}>{id}</button> : <>Unassigned</>;
}

function TicketLink({ item, href }: { item: Pick<Work, "ref" | "uid" | "title" | "url">; href: RefLink }) {
  const label = <><span className="mr-3 font-mono text-muted-foreground">{item.ref}</span> {item.title}</>;
  const style = "text-foreground hover:underline wrap-anywhere";
  const link = href?.(item.ref, item.uid);
  return <span className="group/copy relative">
    {link ? <a className={style} href={link}>{label}</a>
      : href ? <span className="wrap-anywhere">{label}</span>
        : item.url ? <UrlLink className={style} href={item.url}>{label}</UrlLink> : <span className={style}>{label}</span>}
    <CopyButton refText={item.ref} afterRef />
  </span>;
}

export function WorkList({ items, href }: { items: Work[]; href: RefLink }) {
  if (!items.length) return null;
  return <ul className="space-y-2 text-xs text-muted-foreground">{items.map(item =>
    <li key={item.ref} className="wrap-anywhere">
      <span className="capitalize">{item.kind}</span> · {item.status === "answered" ? "awaiting creator" : item.status.replace("-", " ")} · <TicketLink item={item} href={href} />
      {item.target && <> · {item.target}</>}{item.thread && <> · <ThreadLink id={item.thread} /></>}
      {item.missingParent && <span className="text-warning-text"> · Parent unavailable (<CopyRef refText={item.missingParent} />)</span>}
    </li>)}</ul>;
}

function Deliveries({ item, href }: { item: Initiative; href: RefLink }) {
  const totals = item.totals;
  const percent = totals.deliveries ? Math.round(100 * totals.done / totals.deliveries) : 0;
  return <details className="group text-xs text-muted-foreground">
    <summary className="cursor-pointer list-none rounded focus-visible:ring-2 focus-visible:ring-ring">
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Glyph name="chevron" className="size-3 transition-transform group-open:rotate-90" />
        <span className="h-1.5 w-16 overflow-hidden rounded-full bg-surface-recessed">
          <span className="block h-full rounded-full bg-primary" style={{ width: percent + "%" }} />
        </span>
        {totals.partial && <strong className="text-warning-text">Partial</strong>}
        <span className="font-medium text-foreground">{totals.done} of {totals.deliveries} done</span>
        <span>{totals.inProgress} in progress</span><span>{totals.waiting} waiting</span>
        <span>{totals.ready} ready</span>
        <span className={totals.stalled ? "text-destructive-text" : ""}>{totals.stalled} stalled</span>
        {totals.dropped > 0 && <span>{totals.dropped} dropped</span>}
      </span>
    </summary>
    <ul className="mt-2 divide-y divide-border">{item.deliveries.map(delivery =>
      <li key={delivery.ref} className="space-y-1 py-2 wrap-anywhere">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <strong className={delivery.state === "ready" ? "text-success" : "text-foreground"}>{delivery.state.replace("-", " ")}</strong>
          {delivery.stalled && <strong className="text-destructive-text">Stalled</strong>}
          <TicketLink item={delivery} href={href} />
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>Kata · {delivery.project}</span>
          <span>Repo · {delivery.target ?? "unspecified"}</span>
          <span className="flex min-w-0 items-center gap-1">Owner {delivery.activity ? <CoordinatorChip coordinator={delivery.activity} /> : <ThreadLink id={delivery.thread} />}</span>
          <span>Assignee · {delivery.assignee ?? "Unassigned"}</span>
        </div>
        {delivery.waitingOn.length > 0 && delivery.state === "waiting" && <p>Waiting on {delivery.waitingOn.map((ref, index) => <span key={ref}>{index > 0 && ", "}<CopyRef refText={ref} /></span>)}</p>}
        {delivery.prs.map(pr => <UrlLink key={pr.url} href={pr.url} className="mr-3 font-mono underline">{pr.label}</UrlLink>)}
        {delivery.members.length > 0 && <div className="border-l border-border pl-3"><WorkList items={delivery.members} href={href} /></div>}
      </li>)}</ul>
    <WorkList items={item.members} href={href} />
    {!item.deliveries.length && !item.members.length && <p className="mt-2">{totals.partial ? "Work unavailable" : "No deliveries yet"}</p>}
  </details>;
}

export function InitiativeRow({ item, now, tasksHref, readyHref, itemHref }: {
  item: Initiative; now: number; tasksHref: TasksLink; readyHref?: RefLink; itemHref: RefLink;
}) {
  const tasks = tasksHref?.(item.ref);
  return <li className={cx("space-y-2 px-4 py-3", item.blocked && "bg-surface-destructive/40")}>
    <div className="flex flex-wrap items-center gap-2">
      {item.blocked && <BlockedTag />}
      <NeedsYouTag count={item.totals.needsYou} />
      <span className="min-w-0 flex-1 basis-48 text-sm font-medium text-foreground wrap-anywhere">{item.title}</span>
      <StagePill stage={item.stage} />
      {item.appetite && <AppetiteMark appetite={item.appetite} />}
      {item.hill && <HillGlyph hill={item.hill} />}
    </div>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground wrap-anywhere">
      <Ref refText={item.ref} url={item.url} />
      {item.parent && <span>Within <CopyRef refText={item.parent} /></span>}
      <span>{ago(item.updatedAt, now)}</span>
      {tasks && <a href={tasks} className="hover:text-foreground hover:underline">Tasks →</a>}
      {item.site && <UrlLink href={item.site} title="Opens this initiative's site in your browser" className="inline-flex items-center gap-0.5 hover:text-foreground hover:underline">
        Site<Glyph name="external" className="size-2.5" /></UrlLink>}
      <span className="flex min-w-0 items-center gap-1">Lead {item.coordinator ? <CoordinatorChip coordinator={item.coordinator} /> : <ThreadLink id={item.lead} />}</span>
      <span>Assignee · {item.assignee ?? "Unassigned"}</span>
    </div>
    <Deliveries item={item} href={itemHref} />
    {readyHref !== undefined && <ReadyTasks item={item} href={readyHref} />}
  </li>;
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
          <span className="min-w-0 flex-1 wrap-anywhere">{item.title}</span>
          <span className="shrink-0 font-mono text-muted-foreground" title={new Date(item.updatedAt).toLocaleString()}>{ago(item.updatedAt, now)}</span>
        </button>
      </li>)}</ul>
    </Panel>
  </section>;
}
