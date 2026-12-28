import type { Item, ThreadNames } from "../contract.ts";
import type { Grouping } from "./state.ts";

/** A bb thread's name, or the id itself when bb does not know it (or a value that is no thread). */
export const threadName = (names: ThreadNames | undefined, id: string) => names?.[id] ?? id;

/** The thread a name opens: only a thread bb named, so a link never leads to one it does not know. */
export const threadLink = (names: ThreadNames | undefined, id: string) => names && Object.hasOwn(names, id) ? id : null;

/** What a group's name opens: its owner's thread, or its initiative's detail. */
export type GroupTarget = { kind: "thread"; threadId: string } | { kind: "item"; ref: string };

export type Group = { key: string; label: string; refText: string | null; hint: string | null; target: GroupTarget | null; items: Item[] };

/** Group rows, keeping their order inside each group; groups by size, the catch-all last. Owners show by thread name. */
export function groupItems(items: Item[], grouping: Grouping, names?: ThreadNames): Group[] {
  const groups = new Map<string, Group>();
  for (const item of items) {
    const entry: Omit<Group, "items"> = grouping === "owner"
      ? { key: item.owner ?? "", label: item.owner ? threadName(names, item.owner) : "Unowned", refText: null, hint: null,
        target: item.owner && threadLink(names, item.owner) ? { kind: "thread", threadId: item.owner } : null }
      : grouping === "initiative"
        ? { key: item.initiative?.ref ?? "", label: item.initiative?.title ?? item.initiative?.ref ?? "No initiative", refText: item.initiative?.ref ?? null,
          hint: item.initiative?.stage ?? null, target: item.initiative ? { kind: "item", ref: item.initiative.ref } : null }
        : { key: item.project, label: item.project, refText: null, hint: null, target: null };
    const group = groups.get(entry.key) ?? { ...entry, items: [] };
    group.items.push(item);
    groups.set(entry.key, group);
  }
  return [...groups.values()].sort((a, b) => (a.key === "" ? 1 : 0) - (b.key === "" ? 1 : 0) || b.items.length - a.items.length || a.label.localeCompare(b.label));
}
