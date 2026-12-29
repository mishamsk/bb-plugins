import { useCallback, useSyncExternalStore } from "react";
import type { Tab } from "../contract.ts";

/** The page's tabs, in order. The server's Ready and Blocked views stay readable from the CLI. */
export const PAGE_TABS = ["decisions", "in-progress", "recent", "initiatives"] as const satisfies readonly Tab[];
export type PageTab = typeof PAGE_TABS[number];
export const DEFAULT_TAB: PageTab = "decisions";
const isPageTab = (value: string | undefined): value is PageTab => (PAGE_TABS as readonly string[]).includes(value ?? "");

/**
 * The page's location inside the panel, the route other plugins link to:
 * `<tab>[/<project#short>[/<uid>]]`, and for By initiative
 * `initiatives[/<initiative>|all[/<project#short>[/<uid>]]]`. Segments are percent-encoded (`#` as
 * `%23`). The item is always a project-qualified ref; with a UID, the page shows that issue only.
 * Any other first segment is read as a tab the page does not show: the retired `ready` and
 * `blocked` tabs Mission control still links to open the default tab with the item they name.
 * A path with no tab opens the default tab with no item.
 */
export type Route = { tab: PageTab; filter: string | null; open: string | null; uid: string | null };

const decode = (segment: string) => { try { return decodeURIComponent(segment); } catch { return segment; } };

export function parseRoute(subPath: string): Route {
  const [first, second, third, fourth] = subPath.split("/").filter(Boolean).map(decode);
  const tab = isPageTab(first) ? first : DEFAULT_TAB;
  if (tab === "initiatives") {
    return { tab, filter: second && second !== "all" ? second : null, open: third ?? null, uid: third ? fourth ?? null : null };
  }
  return { tab, filter: null, open: second ?? null, uid: second ? third ?? null : null };
}

/** Whether the path names one of the page's tabs, rather than falling back to the default one. */
export const namesTab = (subPath: string) => isPageTab(decode(subPath.split("/").filter(Boolean)[0] ?? ""));

/** Unencoded segments for `toPluginPanel`, which encodes them. */
export function routePath(route: Route): string {
  const item = route.open ? [route.open, ...route.uid ? [route.uid] : []].join("/") : null;
  if (route.tab === "initiatives") {
    if (item) return `initiatives/${route.filter ?? "all"}/${item}`;
    return route.filter ? `initiatives/${route.filter}` : "initiatives";
  }
  return item ? `${route.tab}/${item}` : route.tab;
}

/** The input of a detail read: the ref, and the UID when the link named one. */
export const detailInput = (ref: string, uid: string | null) => ({ ref, refresh: false, ...uid ? { uid } : {} });

/** A project-qualified Kata ref (`project#short`): the only kind of item ref the page opens. */
export const isQualifiedRef = (ref: string) => /^[A-Za-z0-9][\w.-]*#[A-Za-z0-9]+$/.test(ref);

export type Grouping = "project" | "initiative" | "owner";
export type Prefs = {
  density: "comfortable" | "compact";
  /** Show items parked with the someday key. */
  someday: boolean;
  /** By initiative: also show children closed in the recent window. */
  closed: boolean;
  grouping: Partial<Record<Tab, Grouping>>;
  /** Collapsed groups: per list and grouping (see `groupScope`), each group's key and whether it is collapsed. */
  collapsed: Record<string, Record<string, boolean>>;
};

const KEY = "kata-task-view:prefs";
const DEFAULTS: Prefs = { density: "comfortable", someday: false, closed: false, grouping: {}, collapsed: {} };
const listeners = new Set<() => void>();
let cache: { raw: string | null; value: Prefs } | null = null;

function read(): Prefs {
  let raw: string | null = null;
  try { raw = globalThis.localStorage?.getItem(KEY) ?? null; } catch { raw = null; }
  if (cache && cache.raw === raw) return cache.value;
  let value = DEFAULTS;
  try {
    const parsed = raw ? JSON.parse(raw) as Partial<Prefs> : {};
    value = {
      density: parsed.density === "compact" ? "compact" : "comfortable",
      someday: parsed.someday === true,
      closed: parsed.closed === true,
      grouping: typeof parsed.grouping === "object" && parsed.grouping ? parsed.grouping : {},
      collapsed: collapsedOf(parsed.collapsed),
    };
  } catch { value = DEFAULTS; }
  cache = { raw, value };
  return value;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Stored collapse state, keeping only well-formed entries. */
function collapsedOf(value: unknown): Prefs["collapsed"] {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
    .map(([scope, groups]) => [scope, Object.fromEntries(Object.entries(groups).filter((group): group is [string, boolean] => typeof group[1] === "boolean"))]));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => { if (event.key === KEY) listener(); };
  globalThis.addEventListener?.("storage", onStorage);
  return () => { listeners.delete(listener); globalThis.removeEventListener?.("storage", onStorage); };
}

/** Display preferences, kept per browser and shared by the page and its header. */
export function usePrefs(): [Prefs, (change: Partial<Prefs>) => void] {
  const prefs = useSyncExternalStore(subscribe, read, () => DEFAULTS);
  const update = useCallback((change: Partial<Prefs>) => {
    const next = { ...read(), ...change };
    try { globalThis.localStorage?.setItem(KEY, JSON.stringify(next)); } catch { /* private mode: keep for this render only */ }
    cache = null;
    for (const listener of listeners) listener();
  }, []);
  return [prefs, update];
}

/** A grouping each tab starts with: owner for In progress, project elsewhere. */
export const groupingFor = (prefs: Prefs, tab: Tab): Grouping => prefs.grouping[tab] ?? (tab === "in-progress" ? "owner" : "project");

export const TAB_LABEL: Record<PageTab, string> = {
  decisions: "Decisions", "in-progress": "In progress", recent: "Recent", initiatives: "By initiative",
};

/** Where a list's collapse state is kept: its tab and grouping, as each grouping has its own groups. */
export const groupScope = (tab: Tab, grouping: Grouping) => `${tab}/${grouping}`;

/** Whether a group is collapsed; groups start open unless `fallback` says otherwise. */
export const isCollapsed = (collapsed: Prefs["collapsed"], scope: string, key: string, fallback = false) => collapsed[scope]?.[key] ?? fallback;

/** One group collapsed or opened, the rest of the list as it was. */
export const withGroup = (collapsed: Prefs["collapsed"], scope: string, key: string, value: boolean): Prefs["collapsed"] =>
  ({ ...collapsed, [scope]: { ...collapsed[scope], [key]: value } });

/** Expand all or Collapse all: every group the list shows now, forgetting groups it no longer has. */
export const withAll = (collapsed: Prefs["collapsed"], scope: string, keys: readonly string[], value: boolean): Prefs["collapsed"] =>
  ({ ...collapsed, [scope]: Object.fromEntries(keys.map(key => [key, value])) });
