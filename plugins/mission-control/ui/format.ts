import { useEffect, useState } from "react";
import type { BlockedEntry, DecisionEntry, UsageAccount } from "../contract.ts";

/** Re-render every `intervalMs` so relative times stay current. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** "just now", "4m ago", "2h ago", "3d ago". */
export function ago(timestamp: number | string | null | undefined, now = Date.now()): string {
  if (timestamp === null || timestamp === undefined) return "never";
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : timestamp;
  if (!Number.isFinite(at)) return "unknown";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Time until `iso`: "3h 12m", "2d 4h", "12m"; null when unknown or past. */
export function countdown(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60), mins = minutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

/** Decimal bytes with one unit: "86 GB", "1.2 TB". Returns [number, unit]. */
export function bytes(value: number): [string, string] {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let index = 0, scaled = value;
  while (scaled >= 1000 && index < units.length - 1) { scaled /= 1000; index++; }
  return [scaled >= 10 || index === 0 ? Math.round(scaled).toString() : scaled.toFixed(1), units[index]!];
}

export const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

/** Copy a qualified ref, without setting off the link or row around the button. */
export async function copyRef(event: Pick<Event, "preventDefault" | "stopPropagation">, ref: string,
  write: (content: { text: string }) => Promise<boolean>): Promise<"copied" | "failed"> {
  event.preventDefault();
  event.stopPropagation();
  return await write({ text: ref }) ? "copied" : "failed";
}

/**
 * What a panel shows for a read: kept data is never presented as current while a newer read runs
 * (`refreshing`) or after one failed (`stale`, shown with its age and Retry).
 */
export type ReadState = "loading" | "error" | "refreshing" | "stale" | "current";
export function readState({ hasData, error, isLoading, isFetching }: { hasData: boolean; error: boolean; isLoading: boolean; isFetching: boolean }): ReadState {
  if (!hasData) return error && !isLoading ? "error" : "loading";
  if (isFetching) return "refreshing";
  return error ? "stale" : "current";
}

export type RefLink = ((ref: string, uid?: string | null) => string | null) | null;
export type RequestEntry = DecisionEntry | BlockedEntry;

const requestRef = (entry: RequestEntry) => "ref" in entry ? entry.ref : entry.itemRef;
const tasksPath = "/plugins/kata-task-view/tasks";
const itemPath = (tab: string, ref: string, uid?: string | null) =>
  `${tasksPath}/${tab}/${encodeURIComponent(ref)}${uid ? "/" + encodeURIComponent(uid) : ""}`;
/**
 * Tasks' All tasks page: `all`, then filters as `<key>=<value>` segments, then the item. An
 * initiative shows as its tree; a task opens its detail.
 */
const allTasksPath = (filters: string[], ref?: string, uid?: string | null) =>
  [tasksPath, "all", ...filters, ...ref ? [encodeURIComponent(ref), ...uid ? [encodeURIComponent(uid)] : []] : []].join("/");

/** Needs you owns the single review link. Other lists still show the ticket as context. */
export function tasksLinks(methods: readonly string[] | null, entries: readonly RequestEntry[]) {
  const available = methods?.includes("view") && methods.includes("detail");
  const requests = new Set(entries.map(requestRef));
  const review = (entry: RequestEntry) => {
    const ref = requestRef(entry);
    if (!ref || !/^[A-Za-z0-9][\w.-]*#[A-Za-z0-9]+$/.test(ref) || !entry.uid || !/^[A-Za-z0-9-]{1,64}$/.test(entry.uid)) {
      return { href: null, message: "Cannot identify this ticket. Refresh Mission control to check its reference and UID." };
    }
    if (!available) return { href: null, message: methods
      ? "Tasks is unavailable. Install or enable the Kata task view plugin, then reload bb."
      : "Checking for Tasks…" };
    return { href: itemPath("ref" in entry ? "decisions" : "blocked", ref, entry.uid), message: null };
  };
  return {
    review,
    tasks: available ? (ref: string) => allTasksPath([`initiative=${encodeURIComponent(ref)}`]) : null,
    ready: available ? (ref: string, uid?: string | null) => allTasksPath(["state=ready"], ref, uid) : null,
    card: available ? (ref: string, uid?: string | null) => itemPath("decisions", ref, uid) : null,
    item: available ? (ref: string, uid?: string | null) => requests.has(ref) ? null : allTasksPath([], ref, uid) : null,
  };
}

/** An account whose 5-hour window is used up, for the strip at the top of the page. */
export type ReachedLimit = { key: string; label: string; machines: string; resetsAt: string | null; resetsIn: string | null };

/**
 * Accounts that reached their 5-hour limit: a window of kind `five-hour` at 100% or more. One
 * whose reset time has passed is left out (the window has reset, whatever the last read said);
 * one without a reset time stays until a read says otherwise.
 */
export function fiveHourLimitsReached(accounts: readonly UsageAccount[], now = Date.now()): ReachedLimit[] {
  return accounts.flatMap(account => {
    if (account.status !== "ok") return [];
    const window = account.windows.find(item => item.kind === "five-hour" && item.usedPercent !== null && item.usedPercent >= 100);
    if (!window) return [];
    const at = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    if (Number.isFinite(at) && at <= now) return [];
    return [{
      key: account.key, label: account.label,
      machines: account.machines.length > 2 ? `${account.machines.length} machines` : account.machines.join(" · "),
      resetsAt: Number.isFinite(at) ? window.resetsAt : null,
      resetsIn: Number.isFinite(at) ? countdown(window.resetsAt, now) : null,
    }];
  });
}
