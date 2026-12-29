import type { Facets, Item, ThreadNames } from "../contract.ts";
import { isCollapsed, withGroup, type Grouping, type Prefs } from "./state.ts";

/**
 * A bb thread's name, or the id itself when bb does not know it (or a value that is no thread).
 * Only the map's own keys count, so an owner such as `constructor` never reads an inherited value.
 */
export const threadName = (names: ThreadNames | undefined, id: string) => names && Object.hasOwn(names, id) ? names[id]! : id;

/** The thread a name opens: only a thread bb named, so a link never leads to one it does not know. */
export const threadLink = (names: ThreadNames | undefined, id: string) => names && Object.hasOwn(names, id) ? id : null;

/** What a group's name opens: its owner's thread, or its initiative's detail. */
export type GroupTarget = { kind: "thread"; threadId: string } | { kind: "item"; ref: string };

export type Group = { key: string; label: string; refText: string | null; hint: string | null; target: GroupTarget | null; items: Item[] };

/**
 * The collapse state with the group holding `ref` opened, or null when no shown group holds it or
 * its group is already open: an item opened from a link always shows its row. `fallback` is
 * whether the list's groups start collapsed.
 */
export function revealItem(collapsed: Prefs["collapsed"], scope: string, groups: readonly Group[], ref: string, fallback = false): Prefs["collapsed"] | null {
  const group = groups.find(each => each.items.some(item => item.ref === ref));
  return group && isCollapsed(collapsed, scope, group.key, fallback) ? withGroup(collapsed, scope, group.key, false) : null;
}

/**
 * Group rows, keeping their order inside each group; groups by size, the catch-all last. Owners
 * show by thread name. With `roots`, the initiatives known by ref, an initiative's own ticket sits
 * in its own group. `none` is one group of everything.
 */
export function groupItems(items: Item[], grouping: Grouping, names?: ThreadNames, roots?: ReadonlyMap<string, Facets["initiatives"][number]>): Group[] {
  const groups = new Map<string, Group>();
  for (const item of items) {
    const own = roots?.get(item.ref);
    const initiative = own ? { ref: own.ref, title: own.title, stage: own.stage } : item.initiative;
    const entry: Omit<Group, "items"> = grouping === "owner"
      ? { key: item.owner ?? "", label: item.owner ? threadName(names, item.owner) : "Unowned", refText: null, hint: null,
        target: item.owner && threadLink(names, item.owner) ? { kind: "thread", threadId: item.owner } : null }
      : grouping === "initiative"
        ? { key: initiative?.ref ?? "", label: initiative?.title ?? initiative?.ref ?? "No initiative", refText: initiative?.ref ?? null,
          hint: initiative?.stage ?? null, target: initiative ? { kind: "item", ref: initiative.ref } : null }
        : grouping === "none" ? { key: "", label: "All", refText: null, hint: null, target: null }
        : { key: item.project, label: item.project, refText: null, hint: null, target: null };
    const group = groups.get(entry.key) ?? { ...entry, items: [] };
    group.items.push(item);
    groups.set(entry.key, group);
  }
  return [...groups.values()].sort((a, b) => (a.key === "" ? 1 : 0) - (b.key === "" ? 1 : 0) || b.items.length - a.items.length || a.label.localeCompare(b.label));
}
