import { useCallback, useSyncExternalStore } from "react";
import { TABS, type Tab } from "../contract.ts";

/**
 * The page's location inside the panel: `<tab>[/<item>]`, and for By initiative
 * `initiatives[/<initiative>|all[/<item>]]`. Segments arrive percent-encoded.
 */
export type Route = { tab: Tab; filter: string | null; open: string | null };

const decode = (segment: string) => { try { return decodeURIComponent(segment); } catch { return segment; } };

export function parseRoute(subPath: string): Route {
  const [first, second, third] = subPath.split("/").filter(Boolean).map(decode);
  const tab = (TABS as readonly string[]).includes(first ?? "") ? first as Tab : "ready";
  if (tab === "initiatives") {
    return { tab, filter: second && second !== "all" ? second : null, open: third ?? null };
  }
  return { tab, filter: null, open: second ?? null };
}

/** Unencoded segments for `toPluginPanel`, which encodes them. */
export function routePath(route: Route): string {
  if (route.tab === "initiatives") {
    if (route.open) return `initiatives/${route.filter ?? "all"}/${route.open}`;
    return route.filter ? `initiatives/${route.filter}` : "initiatives";
  }
  return route.open ? `${route.tab}/${route.open}` : route.tab;
}

export type Grouping = "project" | "initiative" | "owner";
export type Prefs = {
  density: "comfortable" | "compact";
  /** Show items parked with the someday key. */
  someday: boolean;
  /** By initiative: also show children closed in the recent window. */
  closed: boolean;
  grouping: Partial<Record<Tab, Grouping>>;
};

const KEY = "kata-task-view:prefs";
const DEFAULTS: Prefs = { density: "comfortable", someday: false, closed: false, grouping: {} };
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
    };
  } catch { value = DEFAULTS; }
  cache = { raw, value };
  return value;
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

export const TAB_LABEL: Record<Tab, string> = {
  decisions: "Decisions", ready: "Ready", "in-progress": "In progress", blocked: "Blocked", initiatives: "By initiative", recent: "Recent",
};
