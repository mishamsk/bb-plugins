import { WebText } from "bb-kata-decision-card/web-text.tsx";
import type { DecisionEntry } from "../contract.ts";
import { AttentionCard } from "./blocked.tsx";
import { cx, type RequestEntry, type tasksLinks } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { CopyRef, Panel } from "./primitives.tsx";

type Review = ReturnType<typeof tasksLinks>["review"];
type Group = { key: string; title: string; lane: DecisionEntry["lane"]; entries: RequestEntry[] };

/** Requests grouped by initiative; the board supplies lane order with Other last. */
export function groupRequests(entries: readonly RequestEntry[]): Group[] {
  const groups = new Map<string, Group>();
  for (const entry of entries) {
    const key = entry.initiativeRef ?? "";
    const group = groups.get(key) ?? { key, title: entry.initiativeTitle ?? entry.initiativeRef ?? "Other", lane: entry.lane, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** "Needs you · N" beside an initiative that has requests waiting. */
export function NeedsYouTag({ count }: { count: number }) {
  if (count <= 0) return null;
  return <span className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-foreground">
    <Glyph name="warning" className="size-3" />Needs you · {count}
  </span>;
}

function ReviewLink({ entry, review }: { entry: RequestEntry; review: Review }) {
  const { href, message } = review(entry);
  if (!href) return <span className="text-xs text-muted-foreground wrap-anywhere">{message}</span>;
  return <a href={href} aria-label={`Review ${"ref" in entry ? entry.ref : entry.itemRef} in Tasks`}
    className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:py-1.5 sm:text-xs">
    Review in Tasks
  </a>;
}

function DecisionCard({ entry, review }: { entry: DecisionEntry; review: Review }) {
  return <li className="px-4 py-3">
    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
      <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wider text-foreground">Decision</span>
      <CopyRef refText={entry.ref} className="font-mono text-[11px] text-muted-foreground wrap-anywhere" />
    </div>
    <p className="text-[15px] font-medium leading-snug text-foreground wrap-anywhere"><WebText text={entry.question ?? entry.title} /></p>
    {entry.question ? <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere"><WebText text={entry.title} /></p> : null}
    <div className="mt-2">
      <ReviewLink entry={entry} review={review} />
    </div>
  </li>;
}

export function NeedsYouList({ entries, review, partial }: { entries: RequestEntry[]; review: Review; partial: boolean }) {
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
        ? <DecisionCard key={entry.id} entry={entry} review={review} />
        : <AttentionCard key={entry.id} entry={entry} request>
          {entry.source === "kata" ? <ReviewLink entry={entry} review={review} /> : null}
        </AttentionCard>)}</ul>
    </section>)}
  </Panel>;
}
