import { UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { Coordinator, DeliveryState, InitiativeNode, Totals } from "../contract.ts";
import { cx } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { CopyRef, StatusMark, statusLabel } from "./primitives.tsx";
import { Chip, ItemRow } from "./rows.tsx";

/** A bb thread (an initiative's lead): a click opens it. */
export function CoordinatorCard({ coordinator }: { coordinator: Coordinator }) {
  const navigate = useBbNavigate();
  const broken = coordinator.status === "missing";
  const title = coordinator.title ?? (broken ? "Broken thread link" : coordinator.threadId);
  return <button type="button" disabled={broken} onClick={() => navigate.toThread(coordinator.threadId)} title={`Lead · ${statusLabel(coordinator.status)}`}
    className={cx("inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      broken || coordinator.status === "archived" ? "border-warning/40 text-warning-text"
        : coordinator.status === "unknown" ? "border-dashed border-border text-muted-foreground hover:bg-surface-raised" : "border-border text-foreground hover:bg-surface-raised")}>
    <StatusMark status={coordinator.status} />
    <span className="truncate">{title}</span>
    <span className="sr-only">({statusLabel(coordinator.status)})</span>
  </button>;
}

const STATE_LABEL: Record<DeliveryState, string> = { done: "done", "in-progress": "in progress", waiting: "waiting", ready: "ready", dropped: "dropped" };

/** The shared counts: deliveries done out of those that count, then the rest. Partial when some work could not be read. */
function TotalsLine({ totals }: { totals: Totals }) {
  const { deliveries, done } = totals;
  const rest = [`${totals.inProgress} in progress`, `${totals.waiting} waiting`, `${totals.ready} ready`, ...totals.dropped ? [`${totals.dropped} dropped`] : []];
  return <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] tabular-nums text-muted-foreground"
    title={totals.partial ? "Some of this initiative's work could not be read, so these totals may be low." : undefined}>
    <span className="h-1.5 w-16 overflow-hidden rounded-full bg-surface-recessed" aria-hidden>
      <span className="block h-full rounded-full bg-primary" style={{ width: `${deliveries ? Math.round((done / deliveries) * 100) : 0}%` }} />
    </span>
    <span className="text-foreground">{done} of {deliveries} done</span>
    <span>{rest.join(" · ")}</span>
    <span className={totals.needsYou ? "text-destructive-text" : undefined}>{totals.needsYou} needs you</span>
    <span className={totals.stalled ? "text-warning-text" : undefined}>{totals.stalled} stalled</span>
    {totals.partial ? <span className="inline-flex items-center gap-1 text-warning-text"><Glyph name="warning" className="size-3" />partial</span> : null}
  </span>;
}

const threadName = (thread: Coordinator) => thread.title ?? thread.threadId;

/** Each initiative with its deliveries (and the reviews and fixes under them), its other work and nested initiatives, in lane order. */
export function InitiativeTree({ nodes, selected, compact, now, onOpen, onFilter, missionControlHref }: {
  nodes: InitiativeNode[]; selected: string | null; compact: boolean; now: number;
  onOpen: (ref: string, uid?: string | null) => void; onFilter: (ref: string) => void;
  /** Builds the link back to Mission control; null when it is not installed. */
  missionControlHref: (() => string) | null;
}) {
  return <div className="divide-y divide-border">
    {nodes.map(node => <section key={node.item.ref} aria-label={node.item.title}>
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 bg-surface-recessed/40 px-4 py-3">
        <span className="rounded border border-border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">{node.lane}</span>
        <button type="button" onClick={() => onFilter(node.item.ref)} className="min-w-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span className="block truncate text-sm font-semibold text-foreground hover:underline">{node.item.title}</span>
        </button>
        <CopyRef refText={node.item.ref} className="font-mono text-[11px] text-muted-foreground"><button type="button" onClick={() => onOpen(node.item.ref, node.item.uid)} className="hover:text-foreground hover:underline">{node.item.ref}</button></CopyRef>
        {node.stage ? <Chip title="Stage">{node.stage}</Chip> : null}
        {node.target ? <Chip title="Target repository" mono>→ {node.target}</Chip> : null}
        {node.parent ? <button type="button" onClick={() => onFilter(node.parent!.ref)} className="text-[11px] text-muted-foreground hover:text-foreground hover:underline">in {node.parent.title ?? node.parent.ref}</button> : null}
        {node.item.attention ? <span className="inline-flex items-center gap-1 rounded bg-surface-destructive px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-destructive-text">
          <Glyph name="warning" className="size-3" />{node.item.attention}</span> : null}
        <span className="ml-auto flex flex-wrap items-center gap-3">
          <TotalsLine totals={node.totals} />
          {node.lead ? <CoordinatorCard coordinator={node.lead} /> : null}
          <span className={cx("text-xs", node.item.owner ? "text-muted-foreground" : "text-muted-foreground/50")} title="Kata assignee">{node.item.owner ? `assigned ${node.item.owner}` : "unassigned"}</span>
          {node.site ? <UrlLink href={node.site} title="Opens this initiative's site in your browser" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline">
            Site<Glyph name="external" className="size-3" /></UrlLink> : null}
          {missionControlHref ? <a href={missionControlHref()} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline">
            Mission control<Glyph name="chevron" className="size-3" /></a> : null}
        </span>
      </header>
      {node.deliveries.length + node.members.length === 0
        ? <p className={cx("px-4 py-3 pl-9 text-xs", node.totals.partial ? "text-warning-text" : "text-muted-foreground")}>
          {node.totals.partial ? "Nothing listed, but some work could not be read, so some may be missing." : "Nothing open is listed under this initiative."}</p>
        : <ul className="divide-y divide-border/60">{[
          ...node.deliveries.flatMap(delivery => [
            <ItemRow key={delivery.item.ref} item={delivery.item} tab="initiatives" selected={selected === delivery.item.ref} compact={compact} now={now} onOpen={onOpen} depth={1}
              extra={<>
                <Chip title="Delivery state">{STATE_LABEL[delivery.state]}</Chip>
                {delivery.stalled ? <Chip title="Flagged as stalled">stalled</Chip> : null}
                {delivery.target ? <Chip title="Target repository" mono>→ {delivery.target}</Chip> : null}
                {delivery.owner ? <Chip title={`Delivery owner · ${statusLabel(delivery.owner.status)}`}>{threadName(delivery.owner)}</Chip> : null}
              </>} />,
            ...delivery.members.map(member => <ItemRow key={`${delivery.item.ref}/${member.ref}`} item={member} tab="initiatives" selected={selected === member.ref} compact={compact} now={now} onOpen={onOpen} depth={2} />),
          ]),
          ...node.members.map(member => <ItemRow key={member.ref} item={member} tab="initiatives" selected={selected === member.ref} compact={compact} now={now} onOpen={onOpen} depth={1} />),
        ]}</ul>}
      {node.nested.length > 0 ? <p className="flex flex-wrap items-center gap-x-2 border-t border-border/60 px-4 py-2 pl-9 text-xs text-muted-foreground">
        <Glyph name="tree" className="size-3.5" />Nested, counted on their own:
        {node.nested.map(nested => <button key={nested.ref} type="button" onClick={() => onFilter(nested.ref)} className="text-foreground hover:underline">{nested.title ?? nested.ref}</button>)}
      </p> : null}
    </section>)}
  </div>;
}
