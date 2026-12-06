import { useEffect, useState } from "react";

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

/** A link into the Kata task view for one ref; null when there is none to offer. */
export type RefLink = ((ref: string) => string) | null;

/**
 * What the Kata task view offers this page, from the methods it publishes and whether it says it
 * can reply now; `methods` is null until it was asked. `known`: it was asked. `read`: the card
 * modal can read the whole card through its `detail`. `reply`: the modal can also answer it,
 * through its `reply`. `card`: the card's page in the task view. `item`: any Kata item's detail
 * there, on its Blocked tab.
 */
export type TaskViewLinks = { known: boolean; tasks: RefLink; card: RefLink; item: RefLink; read: boolean; reply: boolean };
export function tasksLinks(found: readonly string[] | null, canReply: boolean): TaskViewLinks {
  const methods = found ?? [];
  const read = methods.includes("detail");
  return {
    known: found !== null,
    tasks: methods.includes("view") ? ref => `/plugins/kata-task-view/tasks/initiatives/${encodeURIComponent(ref)}` : null,
    card: methods.includes("view") ? ref => `/plugins/kata-task-view/tasks/decisions/${encodeURIComponent(ref)}` : null,
    item: methods.includes("view") ? ref => `/plugins/kata-task-view/tasks/blocked/${encodeURIComponent(ref)}` : null,
    read,
    reply: read && canReply && methods.includes("reply"),
  };
}
