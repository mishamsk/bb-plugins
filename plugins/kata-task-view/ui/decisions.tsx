import type { DecisionGroups, Item } from "../contract.ts";
import { Glyph } from "./icons.tsx";
import { EmptyState } from "./primitives.tsx";
import { GroupHeader, ItemRow } from "./rows.tsx";

/**
 * The Decisions tab: tickets that need you, tickets answered and waiting for their creator, open
 * tickets with neither, and recent closes.
 */
export function DecisionList({ groups, selected, compact, now, onOpen, recentDays, complete, closedUnavailable }: {
  groups: DecisionGroups; selected: string | null; compact: boolean; now: number; onOpen: (ref: string, uid?: string | null) => void; recentDays: number; complete: boolean;
  /** The recent closes could not be read; the open cards still show. */
  closedUnavailable: boolean;
}) {
  const rows = (items: Item[]) => <ul className="divide-y divide-border/60">{items.map(item =>
    <ItemRow key={item.ref} item={item} tab="decisions" selected={selected === item.ref} compact={compact} now={now} onOpen={onOpen} />)}</ul>;
  const closedNote = closedUnavailable
    ? <p className="border-t border-border px-4 py-2.5 text-xs text-warning-text">Cards closed in the last {recentDays} days could not be read.</p> : null;
  if (groups.needsYou.length + groups.answered.length + groups.open.length + groups.closed.length === 0) {
    return <>
      <EmptyState icon="inbox" title={complete ? "No decision cards" : "No decision cards found"}>
        {complete ? closedUnavailable ? "Nothing needs you and nothing is waiting on an answer." : `Nothing needs you, nothing is waiting on an answer, and no card closed in the last ${recentDays} days.` : "The list was cut off or is an older copy, so some may be missing; see above."}
      </EmptyState>
      {closedNote}
    </>;
  }
  return <>
    <section aria-label="Needs you">
      <GroupHeader label="Needs you" count={groups.needsYou.length} />
      {groups.needsYou.length > 0 ? rows(groups.needsYou) : <p className="px-4 py-3 text-xs text-muted-foreground">Nothing needs you right now.</p>}
    </section>
    {groups.answered.length > 0 ? <section aria-label="Answered, awaiting the creator">
      <GroupHeader label="Answered, awaiting the creator" hint="open until its creator handles the answer" count={groups.answered.length} />
      {rows(groups.answered)}
    </section> : null}
    {groups.open.length > 0 ? <section aria-label="Open, not asking you">
      <GroupHeader label="Open, not asking you" hint="not flagged needs-human, no answer recorded" count={groups.open.length} />
      {rows(groups.open)}
    </section> : null}
    {groups.closed.length > 0 ? <details className="group border-t border-border">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-xs text-muted-foreground hover:text-foreground">
        <Glyph name="chevron" className="size-3 transition-transform group-open:rotate-90" />
        Closed in the last {recentDays} days <span className="ml-auto font-mono tabular-nums">{groups.closed.length}</span>
      </summary>
      <div className="border-t border-border">{rows(groups.closed)}</div>
    </details> : null}
    {closedNote}
  </>;
}
