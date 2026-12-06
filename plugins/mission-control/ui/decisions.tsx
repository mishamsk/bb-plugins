import type { DecisionEntry } from "../contract.ts";
import { cx } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { Panel } from "./primitives.tsx";

type Group = { key: string; title: string; lane: DecisionEntry["lane"]; entries: DecisionEntry[] };

/** Cards grouped by initiative, in the board's order; cards under no Now or Next initiative last. */
export function groupDecisions(decisions: readonly DecisionEntry[]): Group[] {
  const groups = new Map<string, Group>();
  for (const entry of decisions) {
    const key = entry.initiativeRef ?? "";
    const group = groups.get(key) ?? { key, title: entry.initiativeTitle ?? entry.initiativeRef ?? "Other", lane: entry.lane, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => (a.key === "" ? 1 : 0) - (b.key === "" ? 1 : 0));
}

/** Open decision cards per initiative, as Needs you counts, from the board's cards. */
export function needsYouByInitiative(decisions: readonly DecisionEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of decisions) if (entry.initiativeRef) counts.set(entry.initiativeRef, (counts.get(entry.initiativeRef) ?? 0) + 1);
  return counts;
}

/** "Needs you · N" beside an initiative that has decision cards waiting. */
export function NeedsYouTag({ count }: { count: number }) {
  if (count <= 0) return null;
  return <span className="inline-flex shrink-0 items-center gap-1 rounded bg-surface-destructive px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-destructive-text">
    <Glyph name="warning" className="size-3" />Needs you · {count}
  </span>;
}

function DecisionCard({ entry, canReply, onReview }: { entry: DecisionEntry; canReply: boolean; onReview: (entry: DecisionEntry) => void }) {
  return <li className="px-4 py-3">
    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
      <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wider text-foreground">Decision</span>
      <span className="font-mono text-[11px] text-muted-foreground">{entry.ref}</span>
    </div>
    <p className="text-[15px] font-medium leading-snug text-foreground wrap-anywhere">{entry.question ?? entry.title}</p>
    {entry.question ? <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere">{entry.title}</p> : null}
    <div className="mt-2">
      <button type="button" onClick={() => onReview(entry)} aria-haspopup="dialog" data-card={entry.ref}
        className={cx("inline-flex min-h-11 items-center gap-1.5 rounded-md px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:py-1.5 sm:text-xs",
          canReply ? "bg-primary text-primary-foreground hover:opacity-90" : "border border-border bg-card text-foreground hover:bg-surface-raised")}>
        {canReply ? "Review & reply" : "Review card"}
      </button>
    </div>
  </li>;
}

/**
 * Decision cards that need the user, grouped as "Needs you · N" per initiative. Review & reply
 * opens the card in a modal over the board, read and answered through the Kata task view's RPCs;
 * this plugin writes nothing. When the task view cannot reply now, the button reads Review card
 * and the modal is read-only.
 */
export function NeedsYouList({ decisions, canReply, onReview, partial }: { decisions: DecisionEntry[]; canReply: boolean; onReview: (entry: DecisionEntry) => void; partial: boolean }) {
  const groups = groupDecisions(decisions);
  return <Panel className="overflow-hidden">
    {partial ? <p className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-warning-text">
      <Glyph name="warning" className="size-3 shrink-0" />Could not read every attention flag; showing what was last known.
    </p> : null}
    {groups.map((group, index) => <section key={group.key} aria-label={group.title} className={cx(index > 0 && "border-t border-border")}>
      <div className="flex items-baseline gap-2 bg-surface-recessed/40 px-4 py-2">
        <h3 className="min-w-0 text-xs font-medium text-foreground wrap-anywhere">{group.key ? group.title : "Not under a Now or Next initiative"}</h3>
        {group.lane === "next" ? <span className="rounded border border-border px-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">Next</span> : null}
        <span className="ml-auto shrink-0 text-[11px] font-medium text-destructive-text">Needs you · {group.entries.length}</span>
      </div>
      <ul className="divide-y divide-border border-t border-border">{group.entries.map(entry => <DecisionCard key={entry.id} entry={entry} canReply={canReply} onReview={onReview} />)}</ul>
    </section>)}
  </Panel>;
}
