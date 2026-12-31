// Owner: C. Selectable rows by section and group, bulk selection and the archived-thread shortcuts.
import { useId, useMemo, useState, type ReactNode } from "react";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import { Icon } from "../components/ui/icon.tsx";
import { cn } from "../lib/utils.ts";
import { isBranchDecision, type Item, type Report, type ThreadLink } from "../src/shared/model.ts";
import {
  activeShortcut, allocatedTotal, archivedCounts, blockedReason, enabledActions, estimateKindLabel, formatBytes, gainText,
  defaultAction, forcedReason, inStorageView, isForceAction, isGtPending, isLiveWorktree, isReportOnly, isRisky, isRiskyAction, isUserHeld, relationLabel, rowGain, sections, threadName, threadState, type ArchivedShortcut, type Overlap, type Section, type SelectionMap, type StorageView, splitNotes, viewAction,
} from "./logic.ts";
import { Mono, Panel, Tag, useHelp } from "./primitives.tsx";

export type ItemHandlers = {
  onToggle: (item: Item, on: boolean) => void;
  onAction: (item: Item, actionId: string) => void;
  onSelectAll: (items: Item[], view?: StorageView) => void;
  onClear: (items: Item[]) => void;
  onShortcut: (shortcut: ArchivedShortcut) => void;
  onOpenThread: (threadId: string) => void;
};

export function ItemSections({ report, selection, overlap, disabled, handlers }: {
  report: Report; selection: SelectionMap; overlap: Map<string, Overlap>; disabled: boolean; handlers: ItemHandlers;
}) {
  const list = useMemo(() => sections(report), [report]);
  if (list.length === 0) return <Panel className="p-6 text-center text-sm text-muted-foreground">Nothing to review was found on this machine.</Panel>;
  const hasArchived = list.some(section => section.id === "worktrees" || section.id === "thread-storage");
  return <div className="space-y-4">
    <BulkControls label="All items" items={list.flatMap(section => section.items).filter(item => !isReportOnly(item) && !isLiveWorktree(item))} selection={selection} disabled={disabled} handlers={handlers} />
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
  const help = useHelp("the archived shortcuts", <p>Select rows whose linked threads are all archived, to remove worktrees or clear thread storage. Worktrees you keep, worktrees without a linked thread, Recover, risky actions and gt Worktrees decisions are never picked. Each shortcut replaces only the archived part of the selection; one scope never selects the other.</p>);
  return <Panel className="space-y-3 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-archived">
    <div className="space-y-1">
      <div className="flex items-center gap-2"><h2 id="disk-sweep-archived" className="text-base font-semibold text-foreground">Archived threads</h2>{help.button}</div>
      {help.text}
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
  const [showLive, setShowLive] = useState(false);
  const [view, setView] = useState<StorageView>("all");
  const live = section.items.filter(isLiveWorktree);
  const visible = (item: Item) => (showLive || !isLiveWorktree(item)) && (section.id !== "thread-storage" || inStorageView(item, view));
  const items = section.items.filter(visible);
  const controls = { selection, disabled, handlers, view };
  return <Panel labelledBy={headingId}>
    <InventoryBlock headingId={headingId} title={title} items={items} blurb={section.blurb} {...controls}>
      {live.length > 0 ? <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2 text-xs text-muted-foreground @min-[40rem]:px-5">
        <span>{live.length} worktree{live.length === 1 ? "" : "s"} with open threads {showLive ? "shown" : "hidden"} · {formatBytes(allocatedTotal(live).bytes)}</span>
        <Button variant="outline" size="sm" aria-pressed={showLive} onClick={() => setShowLive(!showLive)}>{showLive ? "Hide" : "Show"}</Button>
      </div> : null}
      {section.id === "thread-storage" ? <StorageViews items={section.items} view={view} selection={selection} onView={setView} /> : null}
      {section.groups.map(entry => ({ ...entry, items: entry.items.filter(visible) })).filter(group => group.items.length > 0).map(group => {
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

const viewNames: { key: StorageView; label: string }[] = [{ key: "all", label: "All" }, { key: "idle", label: "Idle" }, { key: "archived", label: "Archived" }, { key: "leftover", label: "Leftover" }];

function StorageViews({ items, view, selection, onView }: { items: Item[]; view: StorageView; selection: SelectionMap; onView: (view: StorageView) => void }) {
  const outside = items.filter(item => selection.has(item.id) && !inStorageView(item, view)).length;
  return <div className="space-y-1.5 border-b border-border px-4 py-2 text-xs text-muted-foreground @min-[40rem]:px-5">
    <div role="group" aria-label="Show thread storage" className="flex flex-wrap items-center gap-2">
      {viewNames.filter(option => option.key !== "leftover" || view === "leftover" || items.some(item => inStorageView(item, "leftover"))).map(option => <Button key={option.key} variant="outline" size="sm" aria-pressed={view === option.key} onClick={() => onView(option.key)}
        className={cn(view === option.key && "border-foreground/60 bg-state-active")}>
        {option.label}<span className="font-mono tabular-nums text-muted-foreground">{items.filter(item => inStorageView(item, option.key)).length}</span>
      </Button>)}
      {outside > 0 ? <span>{outside} selected outside this view</span> : null}
    </div>
    <p className="text-warning-text">Clearing deletes saved files, which may be the only copy.{view === "idle" ? " A thread you continue will not find them." : ""}</p>
  </div>;
}

type ScopeProps = { view?: StorageView; items: Item[]; selection: SelectionMap; disabled: boolean; handlers: ItemHandlers };

function BulkControls({ label, items, selection, disabled, handlers, view = "all" }: ScopeProps & { label: string }) {
  const chosen = items.filter(item => selection.has(item.id)).length;
  const canAdd = items.some(item => !selection.has(item.id) && viewAction(item, view));
  if (items.every(isReportOnly)) return items.length ? <Tag>Report only</Tag> : null;
  const risky = items.filter(item => isRisky(item) && enabledActions(item).length > 0).length;
  return <div role="group" aria-label={label} className="flex flex-wrap items-center gap-x-2 gap-y-1">
    <span className="font-mono text-xs tabular-nums text-muted-foreground">{chosen}/{items.length} selected</span>
    <Button variant="outline" size="sm" disabled={disabled || !canAdd} onClick={() => handlers.onSelectAll(items, view)}>Select all eligible</Button>
    <Button variant="ghost" size="sm" disabled={disabled || !chosen} onClick={() => handlers.onClear(items)}>Clear</Button>
    {risky > 0 ? <span className="text-xs text-destructive-text">{risky} risky, not included</span> : null}
  </div>;
}

function InventoryBlock({ headingId, title, blurb, children, ...scope }: ScopeProps & {
  headingId?: string; title: string; blurb?: string; children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const bodyId = useId();
  const help = useHelp(title, blurb);
  const Heading = headingId ? "h2" : "h3";
  const storage = headingId ? scope.items.filter(item => !isBranchDecision(item) && item.group !== "bb-artifact") : [];
  const total = storage.length ? allocatedTotal(storage) : null;
  const pending = scope.items.length > 0 && scope.items.every(isGtPending);
  return <>
    <div className={cn("flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border px-4 @min-[40rem]:px-5",
      headingId ? "py-3" : "bg-surface-recessed/50 py-1.5", pending && "bg-warning/5")}>
      <div className="flex min-w-0 items-center gap-2"><Heading id={headingId} className={cn("min-w-0 font-semibold", headingId ? "text-base" : "text-sm", pending && "text-warning-text")}>
        <button type="button" className="flex items-center gap-2 rounded py-1 text-left hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
          <span aria-hidden="true" className={cn("size-2 shrink-0 rotate-45 border-r-2 border-t-2", open && "rotate-135")}/>
          {title}
        </button>
      </Heading>{blurb ? help.button : null}</div>
      <BulkControls label={title} {...scope} />
      {total ? <span className="w-full font-mono text-xs tabular-nums text-muted-foreground">
        {formatBytes(total.bytes)} allocated{total.unmeasured > 0 ? " · " + total.unmeasured + " unmeasured" : ""}{total.contested > 0 ? " · " + total.contested + " overlapping" : ""}
      </span> : null}
    </div>
    {blurb ? <div hidden={!help.open} className="border-b border-border px-4 py-2 @min-[40rem]:px-5">{help.text}</div> : null}
    <div id={bodyId} hidden={!open}>
      {children}
    </div>
  </>;
}

function ItemRow({ item, actionId, overlap, disabled, handlers }: {
  item: Item; actionId: string | null; overlap: Overlap; disabled: boolean; handlers: ItemHandlers;
}) {
  const id = useId();
  const reportOnly = isReportOnly(item);
  const blocked = blockedReason(item);
  const reason = reportOnly ? null : blocked ?? forcedReason(item);
  const actions = enabledActions(item);
  const selected = actionId !== null;
  const chosen = item.actions.find(action => action.id === actionId) ?? null;
  const pending = isGtPending(item);
  const branch = isBranchDecision(item);
  const risky = isRisky(item);
  const notes = splitNotes(item);
  const gain = reportOnly ? null : rowGain(item, actionId);
  // An artifact's detail says what the folder is for, on every scan alike.
  const purpose = item.source === "artifacts" ? item.detail : null;
  const more = [...purpose ? [purpose] : [], ...notes.fixed, ...item.provenance];
  return <li className={cn("grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3 gap-y-2 px-4 py-3 @min-[40rem]:px-5 @min-[48rem]:grid-cols-[1.25rem_minmax(0,1fr)_auto]",
    selected && "bg-state-active/40", risky && "border-l-2 border-l-destructive/60")}>
    <Checkbox id={`${id}-check`} checked={selected} disabled={disabled || blocked !== null || (!selected && defaultAction(item) === null)}
      onCheckedChange={value => handlers.onToggle(item, value === true)} className="mt-0.5" aria-describedby={branch ? undefined : `${id}-gain`} />
    <div className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <label htmlFor={`${id}-check`} className={cn("text-sm font-medium text-foreground", blocked === null && !disabled && defaultAction(item) !== null && "cursor-pointer")}>{item.label}</label>
        {risky ? <Tag tone="critical"><Icon name="TriangleAlert" className="size-3 shrink-0" />Risky</Tag> : null}
        {pending ? <Tag tone="warning">{branch ? "Branch decision" : "Needs a decision"}</Tag> : null}
        {reportOnly && item.source !== "artifacts" ? <Tag>Report only</Tag> : null}
        {isUserHeld(item) ? <Tag tone="info">You keep this</Tag> : null}
        {item.source === "worktrees" && !pending && item.threads.length === 0 ? <Tag>No linked thread</Tag> : null}
        {chosen?.mode === "preview" ? <Tag tone="info">Preview only</Tag> : null}
        {overlap === "covered" ? <Tag>Inside another selection · counted once</Tag> : overlap === "partial" ? <Tag tone="warning">Overlaps another selection</Tag> : null}
      </div>
      {item.detail && !purpose && !item.paths.includes(item.detail) ? <p className="whitespace-pre-wrap text-xs text-muted-foreground">{item.detail}</p> : null}
      {item.parts ? <PartList parts={item.parts} /> : item.paths.length > 0 ? <ul className="space-y-0.5">{item.paths.map(path => <li key={path}><Mono>{path}</Mono></li>)}</ul> : null}
      {item.threads.length > 0 ? <ThreadList threads={item.threads} onOpen={handlers.onOpenThread} /> : null}
      {reason ? <p className="flex items-start gap-1.5 whitespace-pre-wrap text-xs text-warning-text"><Icon name="Ban" className="mt-0.5 size-3 shrink-0" />{reason}</p> : null}
      {actions.length === 1 && item.actions.length === 1 ? <div className="space-y-0.5 text-xs">
        <p className="text-muted-foreground"><span className="sr-only">Action: </span><span className="font-medium text-foreground">{actions[0]!.label}</span>{actions[0]!.individual ? " · only picked here, never by Select all" : ""}</p>
        {actions[0]!.command ? <Command text={actions[0]!.command} /> : null}
      </div> : null}
      {actions.length > 1 || (actions.length === 1 && item.actions.length > 1) ? <ActionChoice item={item} actionId={actionId} disabled={disabled} onAction={handlers.onAction} /> : null}
      {chosen?.extraConfirm && !item.notes.includes(chosen.extraConfirm) ? <p className="whitespace-pre-wrap text-xs text-warning-text">Asks for a second confirmation: {chosen.extraConfirm}</p> : null}
      {notes.state.length > 0 ? <ul className={cn("list-disc space-y-0.5 whitespace-pre-wrap pl-4 text-xs", risky ? "text-destructive-text" : "text-muted-foreground")}>{notes.state.map((note, index) => <li key={index}>{note}</li>)}</ul> : null}
      {more.length > 0 ? <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none hover:text-foreground">Details</summary>
        <ul className="mt-1 space-y-0.5 pl-1">{more.map((line, index) => <li key={index}>{line}</li>)}</ul>
      </details> : null}
    </div>
    {branch ? null : <div id={`${id}-gain`} className="col-start-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs @min-[48rem]:col-start-3 @min-[48rem]:row-start-1 @min-[48rem]:flex-col @min-[48rem]:items-end">
      <span className="font-mono text-sm font-semibold tabular-nums text-foreground"><span className="sr-only">Allocated: </span>{item.allocatedBytes === null ? "Unmeasured" : formatBytes(item.allocatedBytes)}</span>
      {gain ? <span className="text-muted-foreground">
        {gain}
        {item.gain.kind !== "unknown" ? <span className="sr-only"> ({estimateKindLabel[item.gain.kind]})</span> : null}
      </span> : null}
    </div>}
  </li>;
}

/** The largest folders of a grouped row; the rest unfold. */
function PartList({ parts }: { parts: NonNullable<Item["parts"]> }) {
  const line = (part: { path: string; bytes: number }) => <li key={part.path} className="flex items-baseline justify-between gap-3">
    <Mono className="min-w-0">{part.path}</Mono><span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{formatBytes(part.bytes)}</span>
  </li>;
  return <>
    <ul className="space-y-0.5">{parts.slice(0, 3).map(line)}</ul>
    {parts.length > 3 ? <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none hover:text-foreground">{parts.length - 3} more folder{parts.length === 4 ? "" : "s"}</summary>
      <ul className="mt-1 space-y-0.5">{parts.slice(3).map(line)}</ul>
    </details> : null}
  </>;
}

/** A tool's own command, wrapped so it never widens a phone screen. */
export function Command({ text }: { text: string }) {
  return <p className="rounded-md bg-surface-recessed px-2 py-1"><span className="sr-only">Command: </span><Mono>{text}</Mono></p>;
}

export function ActionChoice({ item, actionId, disabled, onAction }: { item: Item; actionId: string | null; disabled: boolean; onAction: (item: Item, actionId: string) => void }) {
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
          {action.label}{action.mode === "preview" ? " (preview)" : ""}{isRiskyAction(action.id) || isForceAction(action.id) ? <Tag tone="critical">Risky</Tag> : null}
        </label>;
      })}
    </div>
    {item.disabledReason ? null : item.actions.filter(action => action.command && !action.disabledReason).map(action => <div key={action.id} className="space-y-0.5 text-xs">
      <p className="text-muted-foreground">{action.label}{action.individual ? " · only picked here, never by Select all" : ""}{action.gain ? ` · ${gainText(action.gain)}` : ""}</p>
      <Command text={action.command!} />
    </div>)}
    {forcedReason(item) ? null : item.actions.filter(action => action.disabledReason).map(action => <p key={action.id} className="text-[11px] text-muted-foreground">{action.label}: {action.disabledReason}</p>)}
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
