import { useCallback, useSyncExternalStore } from "react";
import { DEFAULT_FILTERS, filtersSchema, LIST_FILTERS, type ListFilter, type Tab, type TaskFilters } from "../contract.ts";

/**
 * The page's tabs, in order. All tasks is a page of its own beside them. The server's Ready,
 * Blocked and By initiative views stay readable from the CLI.
 */
export const PAGE_TABS = ["decisions", "in-progress", "recent"] as const satisfies readonly Tab[];
export type PageTab = typeof PAGE_TABS[number];
/** What the panel shows: a tab, or All tasks. */
export type PageView = PageTab | "all";
export const DEFAULT_TAB: PageTab = "decisions";
const isPageTab = (value: string | undefined): value is PageTab => (PAGE_TABS as readonly string[]).includes(value ?? "");

/**
 * The page's location inside the panel, the route other plugins link to. Segments are
 * percent-encoded (`#` as `%23`); the item is always a project-qualified ref, and with a UID the
 * page shows that issue only.
 *
 * - `<tab>[/<project#short>[/<uid>]]` for Decisions, In progress and Recent.
 * - `all[/<filter>...][/<project#short>[/<uid>]]` for All tasks, each filter a `<key>=<values>`
 *   segment (see `filterSegments`), such as `all/initiative=acme%23i1/acme%23t1/uid-t1`.
 *   Missing filters take their defaults: every open task.
 * - The retired By initiative's `initiatives[/<initiative>|all[/<project#short>[/<uid>]]]` opens
 *   All tasks filtered to that initiative, with the same item.
 * - Any other first segment opens the default tab with the item it names: the retired `ready` and
 *   `blocked` tabs older links name. A path with no tab opens the default tab with no item.
 */
export type Route = { tab: PageView; filters: TaskFilters; open: string | null; uid: string | null };

const decode = (segment: string) => { try { return decodeURIComponent(segment); } catch { return segment; } };

/** The route keys of the filters; `closed` is `closedWithin`. A Map, so a key such as `constructor` is no filter. */
const KEYS = new Map<string, keyof TaskFilters>([["text", "text"], ["status", "status"], ["state", "state"], ["closed", "closedWithin"], ...LIST_FILTERS.map(key => [key, key] as const)]);

/**
 * The filters a route spells out, each one not at its default, as `<key>=<value>[,<value>...]`
 * with each value percent-encoded, so a value never splits a segment or the list. A segment such
 * as `initiative=acme%23i1` from another plugin reads the same as the page's own.
 */
export function filterSegments(filters: TaskFilters): string[] {
  const out: string[] = [];
  const add = (key: string, values: readonly (string | number)[]) => { if (values.length > 0) out.push(`${key}=${values.map(value => encodeURIComponent(String(value))).join(",")}`); };
  // The text exactly as typed, spaces included, so the search box reads back what it sent.
  if (filters.text) add("text", [filters.text]);
  if (filters.status !== DEFAULT_FILTERS.status) add("status", [filters.status]);
  for (const key of LIST_FILTERS) add(key, filters[key]);
  if (filters.state !== DEFAULT_FILTERS.state) add("state", [filters.state]);
  if (filters.closedWithin !== null) add("closed", [filters.closedWithin]);
  return out;
}

/** Filters from decoded `<key>=<values>` segments; an unknown key or a value a filter does not take is left out. */
export function parseFilters(segments: readonly string[]): TaskFilters {
  const filters: Record<string, unknown> = { ...DEFAULT_FILTERS };
  for (const segment of segments) {
    const at = segment.indexOf("=");
    const field = KEYS.get(segment.slice(0, at));
    if (!field) continue;
    const raw = segment.slice(at + 1);
    const values = raw.split(",").map(decode).map(value => value.trim()).filter(Boolean);
    const value = field === "text" ? decode(raw) : field === "closedWithin" ? Number(values[0]) : field === "status" || field === "state" ? values.join(",") : [...new Set(values)];
    const parsed = filtersSchema.shape[field].safeParse(value);
    if (parsed.success) filters[field] = parsed.data;
  }
  return filters as TaskFilters;
}

export function parseRoute(subPath: string): Route {
  const segments = subPath.split("/").filter(Boolean).map(decode);
  const [first, second, third, fourth] = segments;
  if (first === "all") {
    const filters = segments.slice(1).filter(segment => segment.includes("="));
    const [open, uid] = segments.slice(1).filter(segment => !segment.includes("="));
    return { tab: "all", filters: parseFilters(filters), open: open ?? null, uid: open ? uid ?? null : null };
  }
  if (first === "initiatives") {
    const initiative = second && second !== "all" ? [second] : [];
    return { tab: "all", filters: { ...DEFAULT_FILTERS, initiative }, open: third ?? null, uid: third ? fourth ?? null : null };
  }
  const tab = isPageTab(first) ? first : DEFAULT_TAB;
  return { tab, filters: DEFAULT_FILTERS, open: second ?? null, uid: second ? third ?? null : null };
}

/** Whether the path names a view, rather than falling back to the default tab. */
export const namesTab = (subPath: string) => {
  const first = decode(subPath.split("/").filter(Boolean)[0] ?? "");
  return isPageTab(first) || first === "all" || first === "initiatives";
};

/** Unencoded segments for `toPluginPanel`, which encodes them. */
export function routePath(route: Route): string {
  const item = route.open ? [route.open, ...route.uid ? [route.uid] : []] : [];
  return [route.tab, ...route.tab === "all" ? filterSegments(route.filters) : [], ...item].join("/");
}

/** All tasks with these filters, and the item to open. */
export const allRoute = (filters: TaskFilters, open: string | null = null, uid: string | null = null): Route => ({ tab: "all", filters, open, uid });
/** A tab with no item open. */
export const tabRoute = (tab: PageTab): Route => ({ tab, filters: DEFAULT_FILTERS, open: null, uid: null });

/** The input of a detail read: the ref, and the UID when the link named one. */
export const detailInput = (ref: string, uid: string | null) => ({ ref, refresh: false, ...uid ? { uid } : {} });

/** A project-qualified Kata ref (`project#short`): the only kind of item ref the page opens. */
export const isQualifiedRef = (ref: string) => /^[A-Za-z0-9][\w.-]*#[A-Za-z0-9]+$/.test(ref);

/** How many filters differ from the defaults: each list value, the text, and each other field. */
export const filterCount = (filters: TaskFilters) => LIST_FILTERS.reduce((count, key) => count + filters[key].length, 0)
  + Number(Boolean(filters.text.trim())) + Number(filters.status !== DEFAULT_FILTERS.status) + Number(filters.state !== DEFAULT_FILTERS.state) + Number(filters.closedWithin !== null);

/** The filters with one more value in a list filter, or without it. */
export const withValue = (filters: TaskFilters, key: ListFilter, value: string, on = true): TaskFilters =>
  ({ ...filters, [key]: on ? [...new Set([...filters[key], value])] : filters[key].filter(each => each !== value) });

export type Grouping = "project" | "initiative" | "owner" | "none";
const GROUPINGS: readonly Grouping[] = ["project", "initiative", "owner", "none"];
export type Prefs = {
  density: "comfortable" | "compact";
  /** Show items parked with the someday key. */
  someday: boolean;
  grouping: Partial<Record<Tab, Grouping>>;
  /** Collapsed groups: per list and grouping (see `groupScope`), each group's key and whether it is collapsed. */
  collapsed: Record<string, Record<string, boolean>>;
  /** All tasks: the filters last set on the page, which its entry point opens with. */
  filters: TaskFilters;
  /** All tasks: show one initiative as its tree rather than as a list. */
  tree: boolean;
  /** All tasks: the filter pickers are shown. */
  filtersOpen: boolean;
};

const KEY = "kata-task-view:prefs";
const DEFAULTS: Prefs = { density: "comfortable", someday: false, grouping: {}, collapsed: {}, filters: DEFAULT_FILTERS, tree: true, filtersOpen: true };
const listeners = new Set<() => void>();
let cache: { raw: string | null; value: Prefs } | null = null;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Stored preferences, keeping only well-formed values; anything else takes its default. */
export function prefsOf(raw: string | null): Prefs {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!isRecord(parsed)) return DEFAULTS;
    return {
      density: parsed.density === "compact" ? "compact" : "comfortable",
      someday: parsed.someday === true,
      grouping: isRecord(parsed.grouping) ? Object.fromEntries(Object.entries(parsed.grouping).filter(entry => GROUPINGS.includes(entry[1] as Grouping))) : {},
      collapsed: collapsedOf(parsed.collapsed),
      filters: storedFilters(parsed.filters),
      tree: parsed.tree !== false,
      filtersOpen: parsed.filtersOpen !== false,
    };
  } catch { return DEFAULTS; }
}

/** Stored filters, field by field: a field that does not read takes its default. */
function storedFilters(value: unknown): TaskFilters {
  if (!isRecord(value)) return DEFAULT_FILTERS;
  return Object.fromEntries(Object.entries(DEFAULT_FILTERS).map(([key, fallback]) => {
    const parsed = filtersSchema.shape[key as keyof TaskFilters].safeParse(value[key]);
    return [key, parsed.success ? parsed.data : fallback];
  })) as TaskFilters;
}

/** Stored collapse state, keeping only well-formed entries. */
function collapsedOf(value: unknown): Prefs["collapsed"] {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
    .map(([scope, groups]) => [scope, Object.fromEntries(Object.entries(groups).filter((group): group is [string, boolean] => typeof group[1] === "boolean"))]));
}

/** The preferences kept in this browser. */
export function readPrefs(): Prefs {
  let raw: string | null = null;
  try { raw = globalThis.localStorage?.getItem(KEY) ?? null; } catch { raw = null; }
  if (cache && cache.raw === raw) return cache.value;
  const value = prefsOf(raw);
  cache = { raw, value };
  return value;
}

/** Keep a change to the preferences, and tell every page and header that reads them. */
export function savePrefs(change: Partial<Prefs>) {
  const next = { ...readPrefs(), ...change };
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(next)); } catch { /* private mode: keep for this render only */ }
  cache = null;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => { if (event.key === KEY) listener(); };
  globalThis.addEventListener?.("storage", onStorage);
  return () => { listeners.delete(listener); globalThis.removeEventListener?.("storage", onStorage); };
}

/** Display preferences, kept per browser and shared by the page and its header. */
export function usePrefs(): [Prefs, (change: Partial<Prefs>) => void] {
  const prefs = useSyncExternalStore(subscribe, readPrefs, () => DEFAULTS);
  const update = useCallback((change: Partial<Prefs>) => savePrefs(change), []);
  return [prefs, update];
}

/** A grouping each view starts with: owner for In progress, none for All tasks, project elsewhere. */
export const groupingFor = (prefs: Prefs, tab: Tab): Grouping =>
  prefs.grouping[tab] ?? (tab === "in-progress" ? "owner" : tab === "all" ? "none" : "project");

export const TAB_LABEL: Record<PageView, string> = {
  decisions: "Decisions", "in-progress": "In progress", recent: "Recent", all: "All tasks",
};

/** Where a list's collapse state is kept: its tab and grouping, as each grouping has its own groups. */
export const groupScope = (tab: Tab, grouping: Grouping) => `${tab}/${grouping}`;

/** Whether a view's groups start collapsed: All tasks', as it can hold every task. */
export const foldedByDefault = (tab: Tab) => tab === "all";

/** Whether a group is collapsed; groups start open unless `fallback` says otherwise. */
export const isCollapsed = (collapsed: Prefs["collapsed"], scope: string, key: string, fallback = false) => collapsed[scope]?.[key] ?? fallback;

/** One group collapsed or opened, the rest of the list as it was. */
export const withGroup = (collapsed: Prefs["collapsed"], scope: string, key: string, value: boolean): Prefs["collapsed"] =>
  ({ ...collapsed, [scope]: { ...collapsed[scope], [key]: value } });

/** Expand all or Collapse all: every group the list shows now, forgetting groups it no longer has. */
export const withAll = (collapsed: Prefs["collapsed"], scope: string, keys: readonly string[], value: boolean): Prefs["collapsed"] =>
  ({ ...collapsed, [scope]: Object.fromEntries(keys.map(key => [key, value])) });
