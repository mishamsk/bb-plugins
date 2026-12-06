import { useSyncExternalStore } from "react";
import { entryOf, subscribe, type WriteEntry } from "./store.ts";

/** One item's draft, send in flight and last result, kept up to date. */
export function useWriteEntry(ref: string): WriteEntry {
  return useSyncExternalStore(subscribe, () => entryOf(ref));
}
