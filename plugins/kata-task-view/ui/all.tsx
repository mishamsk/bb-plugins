import { useEffect, useRef, useState, type ReactNode } from "react";
import { ANY, DEFAULT_FILTERS, LIST_FILTERS, NONE, type Facets, type ListFilter, type TaskFilters, type TaskView, type ThreadNames } from "../contract.ts";
import { cx } from "./format.ts";
import { threadName } from "./groups.ts";
import { Glyph } from "./icons.tsx";
import { filterCount, withValue } from "./state.ts";

const FIELD_LABEL: Record<ListFilter, string> = {
  project: "Project", label: "Label", owner: "Owner", thread: "Thread", initiative: "Initiative", lane: "Lane", stage: "Stage", attention: "Attention", priority: "Priority",
};
const NONE_LABEL: Partial<Record<ListFilter, string>> = {
  owner: "Unowned", thread: "No thread", initiative: "No initiative", lane: "No lane", stage: "No stage", attention: "No flag", priority: "No priority",
};
const CLOSED_WITHIN = [1, 7, 30, 90];

type Option = { value: string; label: string };

/** How a filter value reads: thread names, initiative titles, P0 and the none and any tokens spelled out. */
export function valueLabel(key: ListFilter, value: string, facets: Facets | null, names: ThreadNames | undefined): string {
  if (value === NONE && NONE_LABEL[key]) return NONE_LABEL[key]!;
  if (key === "attention" && value === ANY) return "Any flag";
  if (key === "owner" || key === "thread") return threadName(names, value);
  if (key === "initiative") return facets?.initiatives.find(each => each.ref === value)?.title ?? value;
  if (key === "priority") return `P${value}`;
  return value;
}

/** What each picker offers: the values in use among the tasks in scope, then none (and any flag), without those already picked. */
function optionsFor(key: ListFilter, filters: TaskFilters, facets: Facets, names: ThreadNames | undefined, attention: boolean): Option[] {
  const label = (value: string) => ({ value, label: valueLabel(key, value, facets, names) });
  const byName = (values: string[]) => values.map(label).sort((a, b) => a.label.localeCompare(b.label));
  const none = NONE_LABEL[key] ? [label(NONE)] : [];
  let options: Option[];
  switch (key) {
    case "project": options = facets.projects.map(label); break;
    case "label": options = facets.labels.map(label); break;
    case "owner": options = [...byName(facets.owners), ...none]; break;
    case "thread": options = facets.threads.length ? [...byName(facets.threads), ...none] : []; break;
    case "initiative": options = [...facets.initiatives.map(each => ({ value: each.ref, label: each.open ? each.title : `${each.title} (closed)` })), ...none]; break;
    case "lane": options = facets.lanes.length ? [...facets.lanes.map(label), ...none] : []; break;
    case "stage": options = facets.stages.length ? [...facets.stages.map(label), ...none] : []; break;
    case "attention": options = attention ? [label(ANY), ...facets.attention.map(label), ...none] : []; break;
    case "priority": options = [...["0", "1", "2", "3", "4"].map(label), ...none]; break;
  }
  return options.filter(option => !filters[key].includes(option.value));
}

const control = "rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A list filter's picker: choosing a value adds it, and the picker reads its name again. */
function Picker({ label, options, onPick }: { label: string; options: Option[]; onPick: (value: string) => void }) {
  if (options.length === 0) return null;
  return <select aria-label={`Add a ${label.toLowerCase()} filter`} value="" onChange={event => { if (event.target.value) onPick(event.target.value); }}
    className={cx(control, "max-w-44 text-muted-foreground hover:text-foreground")}>
    <option value="">{label}</option>
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>;
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (value: T) => void }) {
  return <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-border p-0.5">
    {options.map(option => <button key={option.value} type="button" role="radio" aria-checked={value === option.value} onClick={() => onChange(option.value)}
      className={cx("rounded px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        value === option.value ? "bg-surface-raised font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>{option.label}</button>)}
  </div>;
}

function Chip({ children, onRemove, label }: { children: ReactNode; onRemove: () => void; label: string }) {
  return <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-surface-raised/60 py-px pl-2 pr-0.5 text-[11px] text-foreground">
    <span className="min-w-0 truncate">{children}</span>
    <button type="button" aria-label={`Remove ${label}`} title="Remove" onClick={onRemove}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-recessed hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <Glyph name="close" className="size-2.5" />
    </button>
  </span>;
}

/**
 * The text filter, sent once typing pauses. A change from elsewhere (Clear, a link) replaces what
 * the box holds, but never what is still being typed.
 */
function SearchBox({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const [text, setText] = useState(value);
  const sent = useRef(value);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => { if (value !== sent.current) { sent.current = value; setText(value); } }, [value]);
  useEffect(() => {
    if (text === sent.current) return;
    const timer = setTimeout(() => { sent.current = text; latest.current(text); }, 300);
    return () => clearTimeout(timer);
  }, [text]);
  return <label className="relative flex min-w-40 flex-1 items-center">
    <Glyph name="search" className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
    <input type="search" value={text} maxLength={200} onChange={event => setText(event.target.value)} placeholder="Filter by title or ref" aria-label="Filter by title or ref"
      className={cx(control, "w-full pl-7 placeholder:text-muted-foreground/70")} />
  </label>;
}

/**
 * All tasks' filters: text and status always; the pickers, the ready or blocked state and the
 * closed window behind Filters; each picked value as a chip that removes it; Clear for the defaults.
 */
export function FilterPanel({ filters, facets, names, features, open, onOpenChange, onChange }: {
  filters: TaskFilters; facets: Facets | null; names: ThreadNames | undefined; features: TaskView["features"] | null;
  open: boolean; onOpenChange: (open: boolean) => void; onChange: (filters: TaskFilters) => void;
}) {
  const count = filterCount(filters);
  const chips = LIST_FILTERS.flatMap(key => filters[key].map(value => ({ key, value })));
  const closedOptions = [...new Set([...CLOSED_WITHIN, ...filters.closedWithin ? [filters.closedWithin] : []])].sort((a, b) => a - b);
  return <div className="space-y-2 border-b border-border px-4 py-2">
    <div className="flex flex-wrap items-center gap-2">
      <SearchBox value={filters.text} onChange={text => onChange({ ...filters, text })} />
      <Choice label="Status" value={filters.status} options={[{ value: "open", label: "Open" }, { value: "closed", label: "Closed" }, { value: "all", label: "All" }]}
        onChange={status => onChange({ ...filters, status })} />
      <button type="button" aria-expanded={open} onClick={() => onOpenChange(!open)}
        className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <Glyph name="filter" className="size-3.5" />Filters{count > 0 ? <span className="font-mono tabular-nums text-foreground">{count}</span> : null}
      </button>
      <button type="button" disabled={count === 0} onClick={() => onChange(DEFAULT_FILTERS)}
        className="rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 disabled:hover:text-muted-foreground">Clear</button>
    </div>
    {open && facets ? <div className="flex flex-wrap items-center gap-2">
      {LIST_FILTERS.map(key => <Picker key={key} label={FIELD_LABEL[key]} options={optionsFor(key, filters, facets, names, Boolean(features?.attention))}
        onPick={value => onChange(withValue(filters, key, value))} />)}
      <Choice label="State" value={filters.state} options={[{ value: "any", label: "Any state" }, { value: "ready", label: "Ready" }, { value: "blocked", label: "Blocked" }]}
        onChange={state => onChange({ ...filters, state })} />
      {filters.status !== "open" ? <select aria-label="Closed within" value={filters.closedWithin ?? ""} onChange={event => onChange({ ...filters, closedWithin: event.target.value ? Number(event.target.value) : null })}
        className={cx(control, "text-muted-foreground hover:text-foreground")}>
        <option value="">Closed any time</option>
        {closedOptions.map(days => <option key={days} value={days}>Closed in the last {days === 1 ? "day" : `${days} days`}</option>)}
      </select> : null}
    </div> : null}
    {chips.length > 0 ? <div className="flex flex-wrap items-center gap-1.5">
      {chips.map(({ key, value }) => {
        const text = `${FIELD_LABEL[key]}: ${valueLabel(key, value, facets, names)}`;
        return <Chip key={`${key}=${value}`} label={text} onRemove={() => onChange(withValue(filters, key, value, false))}>
          <span className="text-muted-foreground">{FIELD_LABEL[key]}:</span> {valueLabel(key, value, facets, names)}
        </Chip>;
      })}
    </div> : null}
  </div>;
}
