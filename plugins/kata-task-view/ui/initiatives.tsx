import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { Coordinator, InitiativeNode } from "../contract.ts";
import { cx } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { StatusMark, statusLabel } from "./primitives.tsx";
import { ItemRow } from "./rows.tsx";

/** The coordinating bb thread: a click opens it. */
export function CoordinatorCard({ coordinator }: { coordinator: Coordinator }) {
  const navigate = useBbNavigate();
  const broken = coordinator.status === "missing";
  const title = coordinator.title ?? (broken ? "Broken thread link" : coordinator.threadId);
  return <button type="button" disabled={broken} onClick={() => navigate.toThread(coordinator.threadId)} title={statusLabel(coordinator.status)}
    className={cx("inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      broken || coordinator.status === "archived" ? "border-warning/40 text-warning-text"
        : coordinator.status === "unknown" ? "border-dashed border-border text-muted-foreground hover:bg-surface-raised" : "border-border text-foreground hover:bg-surface-raised")}>
    <StatusMark status={coordinator.status} />
    <span className="truncate">{title}</span>
    <span className="sr-only">({statusLabel(coordinator.status)})</span>
  </button>;
}

function Progress({ open, closed }: { open: number; closed: number }) {
  const total = open + closed;
  if (total === 0) return <span className="font-mono text-[11px] text-muted-foreground/70">no tasks</span>;
  return <span className="flex items-center gap-2" title={`${closed} of ${total} tasks closed`}>
    <span className="h-1.5 w-20 overflow-hidden rounded-full bg-surface-recessed">
      <span className="block h-full rounded-full bg-primary" style={{ width: `${Math.round((closed / total) * 100)}%` }} />
    </span>
    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{open} open · {closed} closed</span>
  </span>;
}

/** Each initiative with its children and grandchildren, in lane order. */
export function InitiativeTree({ nodes, selected, compact, now, onOpen, onFilter, missionControlHref }: {
  nodes: InitiativeNode[]; selected: string | null; compact: boolean; now: number;
  onOpen: (ref: string) => void; onFilter: (ref: string) => void;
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
        <button type="button" onClick={() => onOpen(node.item.ref)} className="font-mono text-[11px] text-muted-foreground hover:text-foreground hover:underline">{node.item.ref}</button>
        {node.item.attention ? <span className="inline-flex items-center gap-1 rounded bg-surface-destructive px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-destructive-text">
          <Glyph name="warning" className="size-3" />{node.item.attention}</span> : null}
        <span className="ml-auto flex flex-wrap items-center gap-3">
          <Progress {...node.counts} />
          {node.coordinator ? <CoordinatorCard coordinator={node.coordinator} /> : null}
          {missionControlHref ? <a href={missionControlHref()} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline">
            Mission control<Glyph name="chevron" className="size-3" /></a> : null}
        </span>
      </header>
      {node.children.length === 0 ? <p className="px-4 py-3 pl-9 text-xs text-muted-foreground">No open tasks under this initiative.</p>
        : <ul className="divide-y divide-border/60">{node.children.flatMap(child => [
          <ItemRow key={child.item.ref} item={child.item} tab="initiatives" selected={selected === child.item.ref} compact={compact} now={now} onOpen={onOpen} depth={1} />,
          ...child.children.map(grandchild => <ItemRow key={`${child.item.ref}/${grandchild.ref}`} item={grandchild} tab="initiatives" selected={selected === grandchild.ref} compact={compact} now={now} onOpen={onOpen} depth={2} />),
        ])}</ul>}
    </section>)}
  </div>;
}
