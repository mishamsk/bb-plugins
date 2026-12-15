import { WebText } from "bb-kata-decision-card/web-text.tsx";
import { isTask, type ReviewEntry } from "./card.ts";
import type { BlockedEntry, DecisionEntry } from "../contract.ts";
import { AttentionCard } from "./blocked.tsx";
import { cx, type RefLink } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { Panel } from "./primitives.tsx";

type Request = DecisionEntry | BlockedEntry;
type Group = { key: string; title: string; lane: DecisionEntry["lane"]; entries: Request[] };

/** Requests grouped by initiative; the board supplies lane order with Other last. */
export function groupRequests(entries: readonly Request[]): Group[] {
  const groups = new Map<string, Group>();
  for (const entry of entries) {
    const key = entry.initiativeRef ?? "";
    const group = groups.get(key) ?? { key, title: entry.initiativeTitle ?? entry.initiativeRef ?? "Other", lane: entry.lane, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** Cards and requests per initiative. */
export function needsYouByInitiative(entries: readonly Request[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) if (entry.initiativeRef) counts.set(entry.initiativeRef, (counts.get(entry.initiativeRef) ?? 0) + 1);
  return counts;
}

/** "Needs you · N" beside an initiative that has requests waiting. */
export function NeedsYouTag({ count }: { count: number }) {
  if (count <= 0) return null;
  return <span className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-foreground">
    <Glyph name="warning" className="size-3" />Needs you · {count}
  </span>;
}

function ReviewButton({ entry, enabled, onReview }: { entry: ReviewEntry; enabled: boolean; onReview: (entry: ReviewEntry) => void }) {
  return <button type="button" onClick={() => onReview(entry)} aria-haspopup="dialog" data-card={"ref" in entry ? entry.ref : entry.itemRef}
        className={cx("inline-flex min-h-11 items-center gap-1.5 rounded-md px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:py-1.5 sm:text-xs",
          enabled ? "bg-primary text-primary-foreground hover:opacity-90" : "border border-border bg-card text-foreground hover:bg-surface-raised")}>
        {enabled ? ("ref" in entry ? "Review & reply" : "Review & resolve") : "Review card"}
      </button>;
}

function DecisionCard({ entry, canReply, onReview }: { entry: DecisionEntry; canReply: boolean; onReview: (entry: ReviewEntry) => void }) {
  return <li className="px-4 py-3">
    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
      <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wider text-foreground">Decision</span>
      <span className="font-mono text-[11px] text-muted-foreground">{entry.ref}</span>
    </div>
    <p className="text-[15px] font-medium leading-snug text-foreground wrap-anywhere"><WebText text={entry.question ?? entry.title} /></p>
    {entry.question ? <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere"><WebText text={entry.title} /></p> : null}
    <div className="mt-2">
      <ReviewButton entry={entry} enabled={canReply} onReview={onReview} />
    </div>
  </li>;
}

/**
 * Cards, flags and waits grouped as "Needs you · N" per initiative. Review & reply
 * opens the card in a modal over the board, read and answered through the Kata task view's RPCs;
 * this plugin writes nothing. When the task view cannot reply now, the button reads Review card
 * and the modal is read-only.
 */
export function NeedsYouList({ entries, itemHref, canReply, taskWrites, onReview, partial }: { entries: Request[]; itemHref: RefLink; canReply: boolean; taskWrites: boolean; onReview: (entry: ReviewEntry) => void; partial: boolean }) {
  const groups = groupRequests(entries);
  return <Panel className="overflow-hidden">
    {partial ? <p className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-warning-text">
      <Glyph name="warning" className="size-3 shrink-0" />Some requests may be missing or out of date.
    </p> : null}
    {groups.map((group, index) => <section key={group.key} aria-label={group.title} className={cx(index > 0 && "border-t border-border")}>
      <div className="flex items-baseline gap-2 bg-surface-recessed/40 px-4 py-2">
        <h3 className="min-w-0 text-xs font-medium text-foreground wrap-anywhere">{group.title}</h3>
        {group.lane === "next" ? <span className="rounded border border-border px-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">Next</span> : null}
        <span className="ml-auto shrink-0 text-[11px] font-medium text-foreground">Needs you · {group.entries.length}</span>
      </div>
      <ul className="divide-y divide-border border-t border-border">{group.entries.map(entry => "ref" in entry
        ? <DecisionCard key={entry.id} entry={entry} canReply={canReply} onReview={onReview} />
        : <AttentionCard key={entry.id} entry={entry} itemHref={itemHref} request>
          {isTask(entry) ? <ReviewButton entry={entry} enabled={taskWrites} onReview={onReview} /> : null}
        </AttentionCard>)}</ul>
    </section>)}
  </Panel>;
}
