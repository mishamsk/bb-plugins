import { useSyncExternalStore } from "react";
import { entryOf, readNoteCount, subscribe, type WriteEntry } from "./store.ts";

/** One item's draft, send in flight and last result, kept up to date. */
export function useWriteEntry(ref: string): WriteEntry {
  return useSyncExternalStore(subscribe, () => entryOf(ref));
}

/** How many notes an item's draft holds (0 for none, or no item), kept up to date. */
export function useNoteCount(ref: string | null): number {
  return useSyncExternalStore(subscribe, () => ref === null ? 0 : readNoteCount(ref));
}
