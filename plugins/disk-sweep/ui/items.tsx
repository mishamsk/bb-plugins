// Owner: C. Selectable rows by section and group, bulk selection and the archived-thread shortcuts.
import { useId, useState, type ReactNode } from "react";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import { Icon } from "../components/ui/icon.tsx";
import { cn } from "../lib/utils.ts";
import { isBranchDecision, type Item, type Report, type ThreadLink } from "../src/shared/model.ts";
import {
  activeShortcut, allocatedTotal, archivedCounts, blockedReason, enabledActions, estimateKindLabel, formatBytes, gainText,
  bulkAction, isGtPending, isRisky, isRiskyAction, isUserHeld, relationLabel, sections, threadName, threadState, type ArchivedShortcut, type Overlap, type Section, type SelectionMap,
} from "./logic.ts";
import { Mono, Panel, Tag } from "./primitives.tsx";

export type ItemHandlers = {
  onToggle: (item: Item, on: boolean) => void;
  onAction: (item: Item, actionId: string) => void;
  onSelectAll: (items: Item[]) => void;
  onClear: (items: Item[]) => void;
  onShortcut: (shortcut: ArchivedShortcut) => void;
  onOpenThread: (threadId: string) => void;
};

export function ItemSections({ report, selection, overlap, disabled, handlers }: {
  report: Report; selection: SelectionMap; overlap: Map<string, Overlap>; disabled: boolean; handlers: ItemHandlers;
}) {
  const list = sections(report);
  if (list.length === 0) return <Panel className="p-6 text-center text-sm text-muted-foreground">Nothing to review was found on this machine.</Panel>;
  const hasArchived = list.some(section => section.id === "worktrees" || section.id === "thread-storage");
  return <div className="space-y-4">
    <BulkControls label="All items" items={list.flatMap(section => section.items)} selection={selection} disabled={disabled} handlers={handlers} />
    {list.map(section => <div key={section.id} className="space-y-4">
      {section.id === (list.find(entry => entry.id === "worktrees" || entry.id === "thread-storage")?.id) && hasArchived
        ? <ArchivedShortcuts report={report} selection={selection} disabled={disabled} onShortcut={handlers.onShortcut} /> : null}
      <SectionPanel section={section} selection={selection} overlap={overlap} disabled={disabled} handlers={handlers} />
    </div>)}
  </div>;
}

function ArchivedShortcuts({ report, selection, disabled, onShortcut }: { report: Report; selection: SelectionMap; disabled: boolean; onShortcut: (shortcut: ArchivedShortcut) => void }) {
  const counts = archivedCounts(report);
  const active = activeShortcut(selection, report);
  const options: { key: ArchivedShortcut; label: string; count: number }[] = [
    { key: "worktrees", label: "Worktrees only", count: counts.worktree.eligible },
    { key: "storage", label: "Storage only", count: counts.storage.eligible },
    { key: "both", label: "Both", count: counts.worktree.eligible + counts.storage.eligible },
  ];
  return <Panel className="space-y-3 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-archived">
    <div className="space-y-1">
      <h2 id="disk-sweep-archived" className="text-base font-semibold text-foreground">Archived threads</h2>
      <p className="text-xs text-muted-foreground">Select rows whose linked threads are all archived, to remove worktrees or clear thread storage. Worktrees you keep, worktrees without a linked thread, Recover, risky actions and gt Worktrees decisions are never picked. Each shortcut replaces only the archived part of the selection; one scope never selects the other.</p>
    </div>
    <div role="group" aria-label="Archived shortcut" className="flex flex-wrap gap-2">
      {options.map(option => <Button key={option.key} variant="outline" size="sm" aria-pressed={active === option.key}
        disabled={disabled || option.count === 0} onClick={() => onShortcut(option.key)}
        className={cn(active === option.key && "border-foreground/60 bg-state-active")}>
        {option.label}<span className="font-mono tabular-nums text-muted-foreground">{option.count}</span>
      </Button>)}
    </div>
    <p className="text-xs text-muted-foreground" role="status">
      Worktrees: {counts.worktree.eligible} eligible · {counts.worktree.blocked} blocked. Storage: {counts.storage.eligible} eligible · {counts.storage.blocked} blocked.
    </p>
  </Panel>;
}

function SectionPanel({ section, selection, overlap, disabled, handlers }: {
  section: Section; selection: SelectionMap; overlap: Map<string, Overlap>; disabled: boolean; handlers: ItemHandlers;
}) {
  const headingId = useId();
  const single = section.groups.length === 1 ? section.groups[0] : null;
  const title = single && single.label !== section.title ? section.title + " · " + single.label : section.title;
  const controls = { selection, disabled, handlers };
  return <Panel labelledBy={headingId}>
    <InventoryBlock headingId={headingId} title={title} items={section.items} blurb={section.blurb} {...controls}>
      {section.groups.map(group => {
        const rows = <ul key={group.group} className="divide-y divide-border">
          {group.items.map(item => <ItemRow key={item.id} item={item} actionId={selection.get(item.id) ?? null} overlap={overlap.get(item.id) ?? "none"} disabled={disabled} handlers={handlers} />)}
        </ul>;
        return single ? rows : <InventoryBlock key={group.group} title={group.label} items={group.items} {...controls}>
          {rows}
        </InventoryBlock>;
      })}
    </InventoryBlock>
  </Panel>;
}

type ScopeProps = { items: Item[]; selection: SelectionMap; disabled: boolean; handlers: ItemHandlers };

function BulkControls({ label, items, selection, disabled, handlers }: ScopeProps & { label: string }) {
  const chosen = items.filter(item => selection.has(item.id)).length;
  const canAdd = items.some(item => !selection.has(item.id) && bulkAction(item));
  const risky = items.filter(item => isRisky(item) && enabledActions(item).length > 0).length;
  return <div role="group" aria-label={label} className="flex flex-wrap items-center gap-x-2 gap-y-1">
    <span className="font-mono text-xs tabular-nums text-muted-foreground">{chosen}/{items.length} selected</span>
    <Button variant="outline" size="sm" disabled={disabled || !canAdd} onClick={() => handlers.onSelectAll(items)}>Select all eligible</Button>
    <Button variant="ghost" size="sm" disabled={disabled || !chosen} onClick={() => handlers.onClear(items)}>Clear</Button>
    {risky > 0 ? <span className="text-xs text-destructive-text">{risky} risky, not included</span> : null}
  </div>;
}

function InventoryBlock({ headingId, title, blurb, children, ...scope }: ScopeProps & {
  headingId?: string; title: string; blurb?: string; children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const bodyId = useId();
  const Heading = headingId ? "h2" : "h3";
  const storage = headingId ? scope.items.filter(item => !isBranchDecision(item)) : [];
  const total = storage.length ? allocatedTotal(storage) : null;
  const pending = scope.items.every(isGtPending);
  return <>
    <div className={cn("flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border px-4 @min-[40rem]:px-5",
      headingId ? "py-3" : "bg-surface-recessed/50 py-1.5", pending && "bg-warning/5")}>
      <Heading id={headingId} className={cn("min-w-0 font-semibold", headingId ? "text-base" : "text-sm", pending && "text-warning-text")}>
        <button type="button" className="flex items-center gap-2 rounded py-1 text-left hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
          <span aria-hidden="true" className={cn("size-2 shrink-0 rotate-45 border-r-2 border-t-2", open && "rotate-135")}/>
          {title}
        </button>
      </Heading>
      <BulkControls label={title} {...scope} />
      {total ? <span className="w-full font-mono text-xs tabular-nums text-muted-foreground">
        {formatBytes(total.bytes)} allocated{total.unmeasured > 0 ? " · " + total.unmeasured + " unmeasured" : ""}{total.contested > 0 ? " · " + total.contested + " overlapping" : ""}
      </span> : null}
    </div>
    <div id={bodyId} hidden={!open}>
      {blurb ? <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground @min-[40rem]:px-5">{blurb}</p> : null}
      {children}
    </div>
  </>;
}

function ItemRow({ item, actionId, overlap, disabled, handlers }: {
  item: Item; actionId: string | null; overlap: Overlap; disabled: boolean; handlers: ItemHandlers;
}) {
  const id = useId();
  const blocked = blockedReason(item);
  const actions = enabledActions(item);
  const selected = actionId !== null;
  const chosen = item.actions.find(action => action.id === actionId) ?? null;
  const pending = isGtPending(item);
  const branch = isBranchDecision(item);
  const risky = isRisky(item);
  const riskyAction = item.actions.find(action => isRiskyAction(action.id)) ?? null;
  return <li className={cn("grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3 gap-y-2 px-4 py-3 @min-[40rem]:px-5 @min-[48rem]:grid-cols-[1.25rem_minmax(0,1fr)_auto]",
    selected && "bg-state-active/40", risky && "border-l-2 border-l-destructive/60")}>
    <Checkbox id={`${id}-check`} checked={selected} disabled={disabled || blocked !== null}
      onCheckedChange={value => handlers.onToggle(item, value === true)} className="mt-0.5" aria-describedby={branch ? undefined : `${id}-gain`} />
    <div className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <label htmlFor={`${id}-check`} className={cn("text-sm font-medium text-foreground", blocked === null && !disabled && "cursor-pointer")}>{item.label}</label>
        {risky ? <Tag tone="critical"><Icon name="TriangleAlert" className="size-3 shrink-0" />Risky</Tag> : null}
        {pending ? <Tag tone="warning">{branch ? "Branch decision" : "Needs a decision"}</Tag> : null}
        {isUserHeld(item) ? <Tag tone="info">You keep this</Tag> : null}
        {item.source === "worktrees" && !pending && item.threads.length === 0 ? <Tag>No linked thread</Tag> : null}
        {chosen?.mode === "preview" ? <Tag tone="info">Preview only</Tag> : null}
        {overlap === "covered" ? <Tag>Inside another selection · counted once</Tag> : overlap === "partial" ? <Tag tone="warning">Overlaps another selection</Tag> : null}
      </div>
      {item.detail ? <p className="whitespace-pre-wrap text-xs text-muted-foreground">{item.detail}</p> : null}
      {item.paths.length > 0 ? <ul className="space-y-0.5">{item.paths.map(path => <li key={path}><Mono>{path}</Mono></li>)}</ul> : null}
      {item.threads.length > 0 ? <ThreadList threads={item.threads} onOpen={handlers.onOpenThread} /> : null}
      {risky && riskyAction && blocked === null ? <p className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-surface-destructive px-2 py-1.5 text-xs text-destructive-text">
        <Icon name="TriangleAlert" className="mt-0.5 size-3 shrink-0" />
        <span><b className="font-medium">{riskyAction.label}.</b> Select it with its own checkbox; Select all never includes it. Apply asks you to confirm the risk.</span>
      </p> : null}
      {blocked ? <p className="flex items-start gap-1.5 whitespace-pre-wrap text-xs text-warning-text"><Icon name="Ban" className="mt-0.5 size-3 shrink-0" />{blocked}</p> : null}
      {actions.length > 1 || (actions.length === 1 && item.actions.length > 1) ? <ActionChoice item={item} actionId={actionId} disabled={disabled} onAction={handlers.onAction} /> : null}
      {chosen?.extraConfirm && !item.notes.includes(chosen.extraConfirm) ? <p className="whitespace-pre-wrap text-xs text-warning-text">Asks for a second confirmation: {chosen.extraConfirm}</p> : null}
      {item.notes.length > 0 ? <ul className={cn("list-disc space-y-0.5 whitespace-pre-wrap pl-4 text-xs", risky ? "text-destructive-text" : "text-muted-foreground")}>{item.notes.map((note, index) => <li key={index}>{note}</li>)}</ul> : null}
      {item.provenance.length > 0 ? <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none hover:text-foreground">Where this was found</summary>
        <ul className="mt-1 space-y-0.5 pl-1">{item.provenance.map((line, index) => <li key={index}>{line}</li>)}</ul>
      </details> : null}
    </div>
    {branch ? null : <div id={`${id}-gain`} className="col-start-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs @min-[48rem]:col-start-3 @min-[48rem]:row-start-1 @min-[48rem]:flex-col @min-[48rem]:items-end">
      <span className="font-mono text-sm font-semibold tabular-nums text-foreground"><span className="sr-only">Allocated: </span>{item.allocatedBytes === null ? "Unmeasured" : formatBytes(item.allocatedBytes)}</span>
      <span className="text-muted-foreground">
        {gainText(item.gain)}
        {item.gain.kind !== "unknown" ? <span className="sr-only"> ({estimateKindLabel[item.gain.kind]})</span> : null}
      </span>
    </div>}
  </li>;
}

function ActionChoice({ item, actionId, disabled, onAction }: { item: Item; actionId: string | null; disabled: boolean; onAction: (item: Item, actionId: string) => void }) {
  const name = useId();
  return <fieldset className="space-y-1">
    <legend className="sr-only">Action for {item.label}</legend>
    <div className="flex flex-wrap gap-1.5">
      {item.actions.map(action => {
        const off = disabled || item.disabledReason !== null || action.disabledReason !== null;
        return <label key={action.id} title={action.disabledReason ?? undefined} className={cn(
          "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors focus-within:ring-1 focus-within:ring-ring",
          actionId === action.id ? "border-foreground/60 bg-state-active text-foreground" : "border-border text-muted-foreground",
          off ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-state-hover",
        )}>
          <input type="radio" name={name} value={action.id} checked={actionId === action.id} disabled={off}
            onChange={() => onAction(item, action.id)} className="size-3 accent-foreground" />
          {action.label}{action.mode === "preview" ? " (preview)" : ""}{isRiskyAction(action.id) ? <Tag tone="critical">Risky</Tag> : null}
        </label>;
      })}
    </div>
    {item.actions.filter(action => action.disabledReason).map(action => <p key={action.id} className="text-[11px] text-muted-foreground">{action.label}: {action.disabledReason}</p>)}
  </fieldset>;
}

function ThreadList({ threads, onOpen }: { threads: ThreadLink[]; onOpen: (threadId: string) => void }) {
  return <ul aria-label="Linked threads" className="space-y-1 rounded-lg border border-border bg-surface-recessed/40 px-2.5 py-1.5">
    {threads.map(thread => {
      const state = threadState(thread);
      return <li key={`${thread.threadId}:${thread.relation}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
        <button type="button" onClick={() => onOpen(thread.threadId)} className="min-w-0 max-w-full text-left font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
          {threadName(thread)}
        </button>
        <span className="text-muted-foreground">{relationLabel[thread.relation]}</span>
        <Tag tone={state.tone}>{state.label}</Tag>
        {thread.archivedAt ? <span className="text-muted-foreground">archived {new Date(thread.archivedAt).toLocaleDateString()}</span> : null}
      </li>;
    })}
  </ul>;
}
